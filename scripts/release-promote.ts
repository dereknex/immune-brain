#!/usr/bin/env bun
// Promote a published immune-brain version to the default install channels, or roll back.
//
// Spec docs/specs/e2e-release-gate.spec.md D7. A merged version PR publishes npm `next` only
// (release.yml). This script, run by the manual promote workflow, is the only writer of the
// `stable` branch, the `immune-brain-vX-stable` tags and the npm `latest` dist-tag:
//
//   release-promote.ts <X>             when docs/evidence/e2e-live/<X>.json exists (or --evidence
//                                      is passed), check the live evidence for X (D6: mode "live",
//                                      J1 and J4 passing on every required Host); otherwise verify
//                                      required GitHub Actions CI checks on the immune-brain-vX
//                                      commit via `gh`. Then fast-forward stable to that commit,
//                                      tag immune-brain-vX-stable, run npm dist-tag add ... latest
//   release-promote.ts --rollback      move stable and npm latest back to the newest
//                                      immune-brain-v*-stable tag below the current stable commit
//
// Every refusal happens before the first write and carries a stable code. Every write is
// preceded by a check, so a rerun after a mid-sequence failure performs only the missing steps.
// `--git`, `--npm` and `--gh` replace the executables so tests run against a temp repository
// with a bare remote and stub npm/gh binaries.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export const EVIDENCE_CONTRACT = "immune_brain/e2e_release_evidence/v1";
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const STABLE_TAG_PATTERN = /^immune-brain-v(\d+\.\d+\.\d+)-stable$/;

export type PromoteCode =
  | "invalid_arguments"
  | "invalid_version"
  | "evidence_missing"
  | "evidence_invalid"
  | "evidence_version_mismatch"
  | "evidence_commit_mismatch"
  | "evidence_mode_unsupported"
  | "live_journey_missing"
  | "live_journey_failed"
  | "release_tag_missing"
  | "stable_not_fast_forward"
  | "stable_tag_conflict"
  | "stable_branch_missing"
  | "no_previous_stable_tag"
  | "npm_version_missing"
  | "ci_repo_unresolved"
  | "ci_check_missing"
  | "ci_check_failed"
  | "git_failed"
  | "npm_failed"
  | "gh_failed";

export class PromoteError extends Error {
  constructor(readonly code: PromoteCode, message: string) {
    super(message);
    this.name = "PromoteError";
  }
}

export interface PromoteOptions {
  repo: string;
  remote: string;
  branch: string;
  packageName: string;
  git: string;
  npm: string;
  gh: string;
  githubRepo?: string;
  evidencePath?: string;
}

export interface PromoteResult {
  mode: "promote" | "rollback";
  version: string;
  commit: string;
  /** Writes performed, in order. Empty when the target state already held. */
  actions: string[];
}

interface Runner {
  git(args: string[], allowFailure?: boolean): { status: number; stdout: string };
  npm(args: string[], allowFailure?: boolean): { status: number; stdout: string };
  gh(args: string[], allowFailure?: boolean): { status: number; stdout: string };
}

function makeRunner(options: PromoteOptions): Runner {
  const run = (exe: string, code: PromoteCode, args: string[], allowFailure = false) => {
    const result = spawnSync(exe, args, {
      cwd: options.repo,
      encoding: "utf8",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    if (result.error) throw new PromoteError(code, `${exe} could not run: ${result.error.message}`);
    const status = result.status ?? 1;
    if (status !== 0 && !allowFailure) {
      throw new PromoteError(code, `${exe} ${args.join(" ")} exited ${status}: ${(result.stderr || result.stdout).trim()}`);
    }
    return { status, stdout: result.stdout.trim() };
  };
  return {
    git: (args, allowFailure) => run(options.git, "git_failed", args, allowFailure),
    npm: (args, allowFailure) => run(options.npm, "npm_failed", args, allowFailure),
    gh: (args, allowFailure) => run(options.gh, "gh_failed", args, allowFailure),
  };
}

function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

interface Evidence {
  version: string;
  commit: string;
  mode: string;
  record: Record<string, unknown>;
}

/** Spec D6 live mode: J1 on claude, J4 on claude, pi and antigravity (J2 retired with the unattended batch). */
export const REQUIRED_LIVE_JOURNEYS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["J1", ["claude"]],
  ["J4", ["claude", "pi", "antigravity"]],
];
const REQUIRED_LIVE_HOSTS = ["claude", "pi", "herdr"];
const MAX_LIVE_ATTEMPTS = 2;

export interface LiveFindings {
  /** The record is not well-formed live evidence. */
  invalid: string[];
  /** Required journey/host pairs with no record. */
  missing: string[];
  /** Required pairs whose recorded result is not a pass. */
  failed: string[];
}

/** Checks a live-mode evidence record against Spec D6; the live runner's output and promote share this one rule. */
export function liveEvidenceFindings(record: Record<string, unknown>): LiveFindings {
  const findings: LiveFindings = { invalid: [], missing: [], failed: [] };
  const hosts = record.hosts as Record<string, unknown> | null | undefined;
  for (const name of REQUIRED_LIVE_HOSTS) {
    if (!hosts || typeof hosts !== "object" || typeof hosts[name] !== "string" || !hosts[name]) findings.invalid.push(`hosts.${name} must be a version string`);
  }
  if (!Array.isArray(record.journeys)) {
    findings.invalid.push("journeys must be an array");
    return findings;
  }
  const results = new Map<string, string>();
  for (const [index, journey] of record.journeys.entries()) {
    const entry = journey as Record<string, unknown> | null;
    const label = `journeys[${index}]`;
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || typeof entry.host !== "string") {
      findings.invalid.push(`${label} needs string id and host`);
      continue;
    }
    const key = `${entry.id}/${entry.host}`;
    const attempts = entry.attempts;
    const wellFormed =
      (entry.result === "pass" || entry.result === "fail") &&
      Array.isArray(attempts) &&
      attempts.length >= 1 &&
      attempts.length <= MAX_LIVE_ATTEMPTS &&
      attempts.every((attempt) => attempt && (attempt.result === "pass" || attempt.result === "fail") && typeof attempt.duration_ms === "number" && typeof attempt.log_sha256 === "string" && attempt.log_sha256 !== "");
    if (!wellFormed) {
      findings.invalid.push(`${label} (${key}) needs a pass/fail result and 1..${MAX_LIVE_ATTEMPTS} attempts with result, duration_ms and log_sha256`);
      continue;
    }
    // The result must follow from the attempts: a pass is the last attempt passing, a fail is every attempt failing.
    const attemptList = attempts as { result: string }[];
    if (entry.result !== attemptList.at(-1)?.result || (entry.result === "fail" && attemptList.some((attempt) => attempt.result === "pass"))) {
      findings.invalid.push(`${label} (${key}) result ${entry.result} disagrees with its attempts`);
      continue;
    }
    if (results.has(key)) findings.invalid.push(`${key} is recorded twice`);
    results.set(key, entry.result as string);
  }
  for (const [id, journeyHosts] of REQUIRED_LIVE_JOURNEYS) {
    for (const host of journeyHosts) {
      const result = results.get(`${id}/${host}`);
      if (result === undefined) findings.missing.push(`${id}/${host}`);
      else if (result !== "pass") findings.failed.push(`${id}/${host}`);
    }
  }
  return findings;
}

function readEvidence(path: string): Evidence {
  if (!existsSync(path)) throw new PromoteError("evidence_missing", `no evidence file at ${path}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new PromoteError("evidence_invalid", `evidence is not valid JSON: ${(error as Error).message}`);
  }
  const record = parsed as Record<string, unknown> | null;
  if (!record || typeof record !== "object" || record.contract !== EVIDENCE_CONTRACT) {
    throw new PromoteError("evidence_invalid", `evidence contract must be ${EVIDENCE_CONTRACT}`);
  }
  if (typeof record.version !== "string" || typeof record.commit !== "string" || typeof record.mode !== "string") {
    throw new PromoteError("evidence_invalid", "evidence needs string version, commit and mode");
  }
  return { version: record.version, commit: record.commit, mode: record.mode, record };
}

function remoteRef(runner: Runner, remote: string, ref: string): string | null {
  const out = runner.git(["ls-remote", remote, ref]).stdout;
  const line = out.split("\n").find((entry) => entry.endsWith(`\t${ref}`));
  return line ? line.split("\t")[0] : null;
}

function localCommit(runner: Runner, ref: string): string | null {
  const result = runner.git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], true);
  return result.status === 0 ? result.stdout : null;
}

function isAncestor(runner: Runner, ancestor: string, descendant: string): boolean {
  return runner.git(["merge-base", "--is-ancestor", ancestor, descendant], true).status === 0;
}

function fetchChannelState(runner: Runner, options: PromoteOptions): string | null {
  runner.git(["fetch", "--quiet", options.remote, "--tags"]);
  const stable = remoteRef(runner, options.remote, `refs/heads/${options.branch}`);
  if (stable) {
    runner.git(["fetch", "--quiet", options.remote, `+refs/heads/${options.branch}:refs/remotes/${options.remote}/${options.branch}`]);
  }
  return stable;
}

function npmLatest(runner: Runner, options: PromoteOptions): string | null {
  const out = runner.npm(["dist-tag", "ls", options.packageName]).stdout;
  const line = out.split("\n").find((entry) => entry.startsWith("latest:"));
  return line ? line.slice("latest:".length).trim() : null;
}

function requireNpmVersion(runner: Runner, options: PromoteOptions, version: string): void {
  const result = runner.npm(["view", `${options.packageName}@${version}`, "version"], true);
  if (result.status !== 0 || result.stdout !== version) {
    throw new PromoteError("npm_version_missing", `${options.packageName}@${version} is not published on npm`);
  }
}

/** Required GitHub Actions CI checks when promoting without a committed live-evidence file. */
export const REQUIRED_CI_CHECKS: readonly string[] = [
  "Typecheck, build and test",
  "Host e2e journeys",
];

const GITHUB_REPO_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseGithubRepo(remoteUrl: string): string | null {
  const trimmed = remoteUrl.trim().replace(/\/+$/, "");
  const match = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([^/]+\/[^/]+?)(?:\.git)?$/.exec(trimmed);
  if (!match) return null;
  const slug = match[1];
  return GITHUB_REPO_SLUG_PATTERN.test(slug) ? slug : null;
}

interface CheckRunEntry {
  id?: unknown;
  name?: unknown;
  status?: unknown;
  conclusion?: unknown;
  app?: { slug?: unknown } | null;
}

export function ciCheckFindings(
  payload: unknown,
  required: readonly string[] = REQUIRED_CI_CHECKS,
): { missing: string[]; failed: string[] } {
  const pages = Array.isArray(payload) ? payload : [payload];
  const checkRuns: CheckRunEntry[] = [];
  for (const page of pages) {
    if (!page || typeof page !== "object" || !Array.isArray((page as { check_runs?: unknown }).check_runs)) {
      throw new PromoteError("gh_failed", "GitHub check-runs response is malformed");
    }
    checkRuns.push(...(page as { check_runs: CheckRunEntry[] }).check_runs);
  }
  const missing: string[] = [];
  const failed: string[] = [];
  for (const name of required) {
    const matches = checkRuns.filter((entry) => {
      if (!entry || typeof entry !== "object" || entry.name !== name) return false;
      const slug = entry.app && typeof entry.app === "object" ? entry.app.slug : undefined;
      return !slug || slug === "github-actions";
    });
    if (!matches.length) {
      missing.push(name);
      continue;
    }
    const latest = matches.some((entry) => typeof entry.id === "number")
      ? matches.reduce((best, current) =>
          typeof current.id === "number" && (typeof best.id !== "number" || current.id > best.id) ? current : best,
        )
      : matches.at(-1)!;
    if (latest.status !== "completed" || latest.conclusion !== "success") {
      failed.push(`${name} (${String(latest.status ?? "unknown")}/${String(latest.conclusion ?? "none")})`);
    }
  }
  return { missing, failed };
}

function resolveGithubRepo(runner: Runner, options: PromoteOptions): string {
  const candidates = [
    options.githubRepo?.trim(),
    process.env.GITHUB_REPOSITORY?.trim(),
    parseGithubRepo(runner.git(["remote", "get-url", options.remote], true).stdout),
  ];
  for (const candidate of candidates) {
    if (candidate && GITHUB_REPO_SLUG_PATTERN.test(candidate)) return candidate;
  }
  throw new PromoteError(
    "ci_repo_unresolved",
    `cannot resolve GitHub repository from --github-repo, GITHUB_REPOSITORY or remote ${options.remote}`,
  );
}

function verifyCiChecks(runner: Runner, options: PromoteOptions, releaseCommit: string): void {
  const repoSlug = resolveGithubRepo(runner, options);
  const out = runner.gh([
    "api",
    "--paginate",
    "--slurp",
    `repos/${repoSlug}/commits/${releaseCommit}/check-runs?per_page=100`,
  ]).stdout;
  let parsed: unknown;
  try {
    parsed = JSON.parse(out);
  } catch (error) {
    throw new PromoteError("gh_failed", `GitHub check-runs output is not valid JSON: ${(error as Error).message}`);
  }
  const findings = ciCheckFindings(parsed);
  if (findings.missing.length) {
    throw new PromoteError(
      "ci_check_missing",
      `required CI checks missing on ${releaseCommit}: ${findings.missing.join(", ")}`,
    );
  }
  if (findings.failed.length) {
    throw new PromoteError(
      "ci_check_failed",
      `required CI checks not passing on ${releaseCommit}: ${findings.failed.join(", ")}`,
    );
  }
}

export function promote(version: string, options: PromoteOptions): PromoteResult {
  if (!VERSION_PATTERN.test(version)) {
    throw new PromoteError("invalid_version", `version must match ${VERSION_PATTERN}: ${JSON.stringify(version)}`);
  }
  const runner = makeRunner(options);
  const releaseTag = `immune-brain-v${version}`;
  const stableTag = `${releaseTag}-stable`;
  const stableSha = fetchChannelState(runner, options);
  const release = localCommit(runner, `refs/tags/${releaseTag}`);
  if (!release) throw new PromoteError("release_tag_missing", `tag ${releaseTag} does not exist`);

  const defaultEvidencePath = resolve(options.repo, "docs/evidence/e2e-live", `${version}.json`);
  if (options.evidencePath !== undefined || existsSync(defaultEvidencePath)) {
    const evidence = readEvidence(options.evidencePath ?? defaultEvidencePath);
    if (evidence.commit !== release) {
      throw new PromoteError("evidence_commit_mismatch", `evidence commit ${evidence.commit} is not the ${releaseTag} commit ${release}`);
    }
    if (evidence.version !== version) {
      throw new PromoteError("evidence_version_mismatch", `evidence version ${evidence.version} is not ${version}`);
    }
    if (evidence.mode !== "live") {
      throw new PromoteError("evidence_mode_unsupported", `evidence mode ${JSON.stringify(evidence.mode)} is not accepted: promote needs mode "live" evidence from bun run e2e:live`);
    }
    const findings = liveEvidenceFindings(evidence.record);
    if (findings.invalid.length) throw new PromoteError("evidence_invalid", `live evidence is malformed: ${findings.invalid.join("; ")}`);
    if (findings.missing.length) throw new PromoteError("live_journey_missing", `no live result for: ${findings.missing.join(", ")}`);
    if (findings.failed.length) throw new PromoteError("live_journey_failed", `live journeys not passing: ${findings.failed.join(", ")}`);
  } else {
    verifyCiChecks(runner, options, release);
  }
  if (stableSha && !isAncestor(runner, stableSha, release)) {
    throw new PromoteError("stable_not_fast_forward", `${options.branch} (${stableSha}) is not an ancestor of ${release}`);
  }
  const remoteStableTag = remoteRef(runner, options.remote, `refs/tags/${stableTag}`);
  const localStableTag = localCommit(runner, `refs/tags/${stableTag}`);
  for (const existing of [remoteStableTag, localStableTag]) {
    if (existing && existing !== release) throw new PromoteError("stable_tag_conflict", `${stableTag} already points at ${existing}, not ${release}`);
  }
  requireNpmVersion(runner, options, version);
  const latest = npmLatest(runner, options);

  // Writes. Each is skipped when its target state already holds.
  const actions: string[] = [];
  if (stableSha !== release) {
    runner.git(["push", options.remote, `${release}:refs/heads/${options.branch}`]);
    actions.push(`push ${options.branch} -> ${release}`);
  }
  if (!localStableTag) runner.git(["tag", stableTag, release]);
  if (!remoteStableTag) {
    runner.git(["push", options.remote, `refs/tags/${stableTag}`]);
    actions.push(`tag ${stableTag}`);
  }
  if (latest !== version) {
    runner.npm(["dist-tag", "add", `${options.packageName}@${version}`, "latest"]);
    actions.push(`npm latest -> ${version}`);
  }
  return { mode: "promote", version, commit: release, actions };
}

export function rollback(options: PromoteOptions): PromoteResult {
  const runner = makeRunner(options);
  const stableSha = fetchChannelState(runner, options);
  if (!stableSha) throw new PromoteError("stable_branch_missing", `remote ${options.remote} has no ${options.branch} branch`);

  const tags = runner.git(["tag", "--list", "immune-brain-v*-stable"]).stdout.split("\n").filter(Boolean);
  const candidates = tags
    .map((tag) => ({ tag, version: STABLE_TAG_PATTERN.exec(tag)?.[1], commit: localCommit(runner, `refs/tags/${tag}`) }))
    .filter((entry): entry is { tag: string; version: string; commit: string } => Boolean(entry.version && entry.commit))
    .filter((entry) => entry.commit !== stableSha && isAncestor(runner, entry.commit, stableSha))
    .sort((a, b) => compareVersions(b.version, a.version));
  const target = candidates[0];
  if (!target) throw new PromoteError("no_previous_stable_tag", `no immune-brain-v*-stable tag lies below ${options.branch} (${stableSha})`);
  requireNpmVersion(runner, options, target.version);
  const latest = npmLatest(runner, options);

  // npm first: if the branch push then fails, a rerun resolves the same target from the
  // unmoved branch instead of stepping back one more release.
  const actions: string[] = [];
  if (latest !== target.version) {
    runner.npm(["dist-tag", "add", `${options.packageName}@${target.version}`, "latest"]);
    actions.push(`npm latest -> ${target.version}`);
  }
  runner.git(["push", `--force-with-lease=refs/heads/${options.branch}:${stableSha}`, options.remote, `${target.commit}:refs/heads/${options.branch}`]);
  actions.push(`push ${options.branch} -> ${target.commit} (${target.tag})`);
  return { mode: "rollback", version: target.version, commit: target.commit, actions };
}

export function parseArgs(argv: string[]): { mode: "promote" | "rollback"; version?: string; options: PromoteOptions } {
  const options: PromoteOptions = { repo: process.cwd(), remote: "origin", branch: "stable", packageName: "immune-brain", git: "git", npm: "npm", gh: "gh" };
  const flags: Record<string, keyof PromoteOptions> = {
    "--repo": "repo", "--remote": "remote", "--branch": "branch", "--package": "packageName", "--git": "git", "--npm": "npm", "--gh": "gh", "--github-repo": "githubRepo", "--evidence": "evidencePath",
  };
  const positional: string[] = [];
  let isRollback = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--rollback") isRollback = true;
    else if (arg in flags) {
      const value = argv[(i += 1)];
      if (value === undefined) throw new PromoteError("invalid_arguments", `${arg} needs a value`);
      options[flags[arg]] = arg === "--repo" ? resolve(value) : value;
    } else if (arg.startsWith("--")) throw new PromoteError("invalid_arguments", `unknown option ${arg}`);
    else positional.push(arg);
  }
  if (isRollback) {
    if (positional.length) throw new PromoteError("invalid_arguments", "--rollback takes no version");
    return { mode: "rollback", options };
  }
  if (positional.length !== 1) throw new PromoteError("invalid_arguments", "usage: release-promote.ts <version> | --rollback");
  return { mode: "promote", version: positional[0], options };
}

export function main(argv: string[]): number {
  try {
    const parsed = parseArgs(argv);
    const result = parsed.mode === "rollback" ? rollback(parsed.options) : promote(parsed.version as string, parsed.options);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof PromoteError)) throw error;
    process.stderr.write(`release-promote refused ${error.code}: ${error.message}\n`);
    return error.code === "git_failed" || error.code === "npm_failed" || error.code === "gh_failed" ? 1 : 2;
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
