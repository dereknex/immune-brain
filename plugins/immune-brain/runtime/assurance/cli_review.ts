// Host-neutral CLI Review dispatch (Spec review-cli-stage D3-D9, D12).
//
// The runtime prepares one result slot (a brief and a receipt file inside the
// task's own working directory, #565) and one explicit supervised session the
// Parent creates, awaits and stops (Spec explicit-port-review-session D1). The
// receipt is the slot's JSON file, never terminal text; the slot is ignored, so
// the session needs no extra directory and the tree guard never sees it. This is the
// only authority Review path (D11). The reviewer is trusted to return a verdict,
// not to stay read-only, so a tree guard over HEAD, the index and tracked content
// releases any round that changed the reviewed state (D6). The hidden background
// `--print` process transport is retired, so a Host with neither Herdr nor a local
// herdr-core fails closed instead of running an unobserved subprocess (Spec
// retire-process-review-transport D1, D2; Spec review-transport-herdr-core D1).

import { execFileSync } from "node:child_process";
import { accessSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig, type ReviewProfile } from "../config/layered_config";
import { agentRole, type AgentsSection } from "../config/agent_roles";
import { SESSION_RESULT_SLOTS_RELATIVE } from "../kernel/storage_paths";
import { runtimeClaudePluginDir } from "../plugin_source_skew";
import { allocateResultSlot, isStrictJsonObject, readSlotResult, releaseResultSlot, type ResultSlot } from "../session_result_slot";
import {
	ReviewPreparationError,
	type AssuranceHostPort,
	type HostReviewReservation,
	type ReviewRequest,
	type ReviewSessionSpec,
	type VerificationReceipt,
	type VerificationRequest,
} from "./host_port";
import type { ReviewObservation } from "./review_mediation";

const REVIEW_PROFILE_RECOVERY =
	"Set `agents.reviewer` (a user `agents.profiles` name, `host[:model][@effort]` or { host, model?, effort? }) in the user or project configuration, then call `advance_assurance`";

const REVIEW_BINARY: Record<ReviewProfile["host"], string> = {
	"claude-code": "claude",
	pi: "pi",
	antigravity: "agy",
};

/** The slot-local copy of the review contract: a `dontAsk` reviewer may read only inside its cwd. */
export const REVIEW_CONTRACT_NAME = "authority-review.md";

/**
 * The prompt instruction that carries the review contract and brief to a supervised Host
 * session. The contract is copied into the slot beside the brief, inside the session cwd,
 * because a read-only reviewer under `dontAsk` is denied reads of the installed plugin.
 */
export function reviewContractPrompt(slot: Pick<ResultSlot, "directory" | "brief">, moduleDir?: string): string {
	const contractPath = join(slot.directory, REVIEW_CONTRACT_NAME);
	writeFileSync(contractPath, readFileSync(resolveAuthorityReviewPromptPath(moduleDir), "utf8"), { encoding: "utf8", flag: "wx" });
	return `Read the authority-review contract at ${contractPath} and the per-task review brief at ${slot.brief}, follow every rule in the contract, and return your structured JSON verdict.`;
}

/** The verifier's single instruction: the packet carries the whole role contract. */
export function verificationInstruction(packetPath: string): string {
	return `Read ${packetPath} and do exactly what it says. Reply with only the JSON it asks for.`;
}

/** The model a Host runs on when the profile names none; never passed as `--model`. */
const HOST_DEFAULT_MODEL = "host-default";

/**
 * The read-only git rules a claude-code reviewer and verifier may run (#426 D1). One list, so the
 * reviewer and verifier argv cannot drift. `-C`, pipes and redirection stay out: a prefix rule cannot
 * bind the subcommand after `-C`, and allowing a formatter admits non-git commands.
 */
export const REVIEW_GIT_ALLOWED_TOOLS: readonly string[] = Object.freeze([
	"Bash(git show:*)", "Bash(git diff:*)", "Bash(git log:*)", "Bash(git cat-file:*)", "Bash(git rev-parse:*)", "Bash(git ls-tree:*)", "Bash(git grep:*)",
	"Bash(git --no-pager show:*)", "Bash(git --no-pager diff:*)", "Bash(git --no-pager log:*)",
	"Bash(git --no-pager cat-file:*)", "Bash(git --no-pager rev-parse:*)", "Bash(git --no-pager ls-tree:*)", "Bash(git --no-pager grep:*)",
]);

/**
 * The one non-git rule a claude-code reviewer and verifier may use: the MCP tool
 * that writes the receipt into its result slot (Spec review-receipt-mcp-submission
 * D5). A Lane worktree lives under `.git/`, where Claude Code refuses agent file
 * writes, so the receipt leaves through the runtime instead.
 */
export const SESSION_RESULT_ALLOWED_TOOL = "mcp__plugin_immune-brain_immune-brain__submit_session_result";

/**
 * Claude Code reviewer and verifier settings: user hooks must not rewrite the allowlisted
 * git commands (a PreToolUse rewrite such as `rtk git show` no longer matches `--allowedTools`
 * and `dontAsk` denies it; #426 F11), and Bash output must hold a whole reviewed file. The
 * receipt is the output file, never a hook observation; user settings, plugins and skills still load.
 */
export const CLAUDE_REVIEW_SETTINGS = JSON.stringify({
	disableAllHooks: true,
	env: { BASH_MAX_OUTPUT_LENGTH: "150000" },
});

/** Resolve the reviewer executable from PATH as the Lane supervisor does; absent means unavailable. */
function reviewBinary(host: ReviewProfile["host"]): string | null {
	const name = REVIEW_BINARY[host];
	return (process.env.PATH ?? "").split(delimiter)
		.map((dir) => join(dir || ".", name))
		.find((path) => {
			try { accessSync(path, constants.X_OK); return true; } catch { return false; }
		}) ?? null;
}

function requireReviewBinary(profile: ReviewProfile): void {
	if (reviewBinary(profile.host)) return;
	throw new ReviewPreparationError("review_host_unavailable",
		`review_host ${profile.host} executable ${REVIEW_BINARY[profile.host]} is not on PATH`,
		`Install ${REVIEW_BINARY[profile.host]} on PATH or bind another host in \`agents.profiles\` in the user config, then call \`advance_assurance\``);
}

interface ReviewTreeState {
	head: string;
	index: string;
	worktree: string;
	/** Worktree commit (`stash create`, or `head` when that tree was clean); empty when `stash create` failed (an unmerged index), which leaves only the manual recovery. */
	snapshot: string;
	/** `symbolic-ref HEAD`, empty when detached; a restore never moves another branch. */
	branch: string;
	/** Index commit (`snapshot^2`, or `head` when the tree was clean). */
	indexCommit: string;
	/** Untracked and ignored paths at reservation (`ls-files --others --directory`), never deleted by a restore. */
	untracked: string[];
}

/** The session runner and the provider literal every command of one round names. */
interface ReviewTransport {
	runner: string;
	provider: string;
}

/** Bound for the one herdr-core admission probe a preparation runs (D4). */
const HERDR_CORE_PROBE_TIMEOUT_MS = 15_000;

const REVIEW_TRANSPORT_RECOVERY =
	"Run this task inside Herdr or Herdr.app, or start a local herdr-core with `hc server start`, then call `advance_assurance`";

function sessionRunnerPath(): string {
	let dir = dirname(fileURLToPath(import.meta.url));
	for (let level = 0; level < 5; level++) {
		const candidate = join(dir, "bin", "imm-kernel");
		if (existsSync(candidate)) return candidate;
		dir = dirname(dir);
	}
	throw new ReviewPreparationError("review_transport_unavailable",
		"imm-kernel is not shipped beside this runtime", "Reinstall the plugin, then call `advance_assurance`");
}

/** The refusal reason a failed `imm-kernel session probe` printed, or how it failed. */
function probeRefusal(error: unknown): string {
	const failed = error as { stdout?: string | Buffer; code?: string; signal?: string; message?: string };
	try {
		const reason = (JSON.parse(String(failed.stdout ?? "")) as { reason?: unknown }).reason;
		if (typeof reason === "string" && reason) return reason;
	} catch { /* not a refusal object */ }
	if (failed.code === "ETIMEDOUT" || failed.signal) return `the probe did not answer within ${HERDR_CORE_PROBE_TIMEOUT_MS} ms`;
	return (failed.message ?? "the probe failed").split("\n")[0]!.slice(0, 300);
}

/**
 * The supervised-session transport every Authority Review and findings Verification
 * runs on (Spec review-transport-herdr-core D1): Herdr TUI (`HERDR_ENV=1` with a
 * workspace) runs on `herdr` without any probe; otherwise one bounded
 * `imm-kernel session probe --provider herdr-core` admits a local core (Herdr.app or
 * a bare core). Neither fails closed, because the hidden `--print` process transport
 * is retired. This module only interpolates the selected literal (D4).
 */
function reviewTransport(env: NodeJS.ProcessEnv = process.env): ReviewTransport {
	const runner = sessionRunnerPath();
	if (env.HERDR_ENV === "1" && env.HERDR_WORKSPACE_ID) return { runner, provider: "herdr" };
	let refusal: string;
	try {
		execFileSync(runner, ["session", "probe", "--provider", "herdr-core"], {
			env, encoding: "utf8", timeout: HERDR_CORE_PROBE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"],
		});
		return { runner, provider: "herdr-core" };
	} catch (error) {
		refusal = probeRefusal(error);
	}
	throw new ReviewPreparationError("review_transport_unavailable",
		`an Authority Review or findings Verification needs an explicit supervised session: this Host is not inside Herdr (HERDR_ENV=1 with HERDR_WORKSPACE_ID) and no local herdr-core answered (${refusal})`,
		REVIEW_TRANSPORT_RECOVERY);
}

function git(root: string, argv: string[]): string {
	return execFileSync("git", argv, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

function digest(bytes: string): string {
	return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/** HEAD, the index and tracked content identity, the three states the guard compares (D6). */
function reviewTreeIdentity(root: string): Pick<ReviewTreeState, "head" | "index" | "worktree"> {
	return {
		head: git(root, ["rev-parse", "HEAD"]).trim(),
		index: digest(git(root, ["ls-files", "-s"])),
		worktree: digest(git(root, ["diff", "--binary", "HEAD"])),
	};
}

function reviewTreeState(root: string): ReviewTreeState {
	const identity = reviewTreeIdentity(root);
	// The reviewed tree may already be dirty. `stash create` records that index and
	// worktree without changing either or capturing untracked files, so a restore
	// does not reset the implementer's work back to HEAD.
	let snapshot: string | null;
	try { snapshot = git(root, ["stash", "create"]).trim(); } catch { snapshot = null; }
	return {
		...identity,
		snapshot: snapshot === null ? "" : snapshot || identity.head,
		indexCommit: snapshot ? git(root, ["rev-parse", `${snapshot}^2`]).trim() : identity.head,
		branch: symbolicHead(root),
		untracked: git(root, ["ls-files", "--others", "--directory", "--full-name", "-z"]).split("\0").filter(Boolean),
	};
}

function symbolicHead(root: string): string {
	try { return git(root, ["symbolic-ref", "-q", "HEAD"]).trim(); } catch { return ""; }
}

const REVIEW_SNAPSHOT_REF_PREFIX = "refs/immune-brain/review";
/** Live snapshot refs held by `CliReviewHost` reservations in this process; never reclaimed while active. */
const activeSnapshotRefs = new Set<string>();

function workspaceSnapshotSegment(root: string): string {
	let canonical: string;
	try { canonical = realpathSync(root); } catch { canonical = resolve(root); }
	return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

export function snapshotRef(root: string, operationId: string): string {
	return `${REVIEW_SNAPSHOT_REF_PREFIX}/${workspaceSnapshotSegment(root)}/${operationId.replace(/[^A-Za-z0-9._-]/g, "_")}`;
}

function pinSnapshot(root: string, operationId: string, tree: ReviewTreeState): void {
	if (!tree.snapshot || tree.snapshot === tree.head) return;
	const ref = snapshotRef(root, operationId);
	activeSnapshotRefs.add(ref);
	try {
		git(root, ["update-ref", ref, tree.snapshot]);
	} catch (error) {
		activeSnapshotRefs.delete(ref);
		throw error;
	}
}

function unpinSnapshot(root: string, operationId: string): void {
	const ref = snapshotRef(root, operationId);
	activeSnapshotRefs.delete(ref);
	try { git(root, ["update-ref", "-d", ref]); } catch { /* No dirty snapshot was pinned. */ }
}

/**
 * Reclaim orphaned `refs/immune-brain/review/*` snapshot pins left behind by a
 * crashed or restarted process. Workspace-scoped refs outside `activeSnapshotRefs`
 * cannot belong to any live in-memory `CliReviewHost` reservation for `root` and are
 * compare-and-deleted; legacy flat refs are reclaimed only when they match a local
 * slot in `root` or the repository has a single worktree.
 */
export function reclaimStaleReviewSnapshots(root: string): string[] {
	const removed: string[] = [];
	try {
		const output = git(root, ["for-each-ref", "--format=%(refname) %(objectname)", `${REVIEW_SNAPSHOT_REF_PREFIX}/`]);
		if (!output.trim()) return removed;
		const scopedPrefix = `${REVIEW_SNAPSHOT_REF_PREFIX}/${workspaceSnapshotSegment(root)}/`;
		let singleWorktree: boolean | null = null;
		const isSingleWorktree = (): boolean => {
			if (singleWorktree !== null) return singleWorktree;
			const count = git(root, ["worktree", "list", "--porcelain"]).split("\n").filter((line) => line.startsWith("worktree ")).length;
			singleWorktree = count <= 1;
			return singleWorktree;
		};
		for (const line of output.split("\n").filter(Boolean)) {
			const space = line.indexOf(" ");
			if (space <= 0) continue;
			const ref = line.slice(0, space);
			const oid = line.slice(space + 1).trim();
			if (!ref || !oid || activeSnapshotRefs.has(ref)) continue;
			const rest = ref.slice(REVIEW_SNAPSHOT_REF_PREFIX.length + 1);
			const isOwnScoped = ref.startsWith(scopedPrefix);
			const isReclaimableLegacy = !rest.includes("/")
				&& (existsSync(join(root, SESSION_RESULT_SLOTS_RELATIVE, `review-${rest}`)) || isSingleWorktree());
			if (!isOwnScoped && !isReclaimableLegacy) continue;
			try {
				git(root, ["update-ref", "-d", ref, oid]);
				removed.push(ref);
			} catch { /* Another process deleted or updated the ref first. */ }
		}
	} catch { /* Non-fatal cleanup: missing git repo or transient git error cannot block assurance. */ }
	return removed;
}

/** Puts tracked reviewer writes back. Untracked files are left alone (#453). */
function restoreReviewedTree(root: string, recorded: ReviewTreeState, paths: string[]): void {
	if (!recorded.snapshot) throw new Error("no reviewed-tree snapshot");
	// A reviewer that switched branches leaves the user's branch elsewhere; resetting the
	// current one would move the wrong branch, so that case stays manual.
	if (symbolicHead(root) !== recorded.branch) throw new Error("HEAD names another branch");
	// `diff --name-only` paths are top-level relative; run every step from there.
	const top = git(root, ["rev-parse", "--show-toplevel"]).trim();
	git(top, ["read-tree", recorded.indexCommit]);
	git(top, ["restore", "--source", recorded.snapshot, "--worktree", "--", "."]);
	const live = new Set(git(top, ["ls-tree", "-r", "--name-only", "-z", recorded.snapshot]).split("\0").filter(Boolean));
	// A reviewer that stages the implementer's untracked files (`git add -A`) lists them as
	// changed; they were on disk before the review, so only the index entry is undone.
	const preexisting = (path: string) => recorded.untracked.some((entry) => entry === path || (entry.endsWith("/") && path.startsWith(entry)));
	for (const path of paths) {
		if (live.has(path) || preexisting(path) || path.startsWith("/") || path.split("/").includes("..")) continue;
		rmSync(join(top, path), { force: true });
	}
	if (git(top, ["rev-parse", "HEAD"]).trim() !== recorded.head) git(top, ["reset", "--soft", recorded.head]);
}

function treeChanged(root: string, recorded: ReviewTreeState): string[] {
	const current = reviewTreeIdentity(root);
	if (current.head === recorded.head && current.index === recorded.index && current.worktree === recorded.worktree) return [];
	const listed = (argv: string[]) => git(root, argv).split("\0").filter(Boolean);
	return [...new Set([
		...listed(["diff", "--no-renames", "--name-only", "-z", recorded.head]),
		...listed(["diff", "--no-renames", "--cached", "--name-only", "-z", recorded.head]),
	])];
}

function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * The Review profile this task's round runs on: the resolved `code-review` role (Spec
 * loop-agent-scheduling D1). The transport is chosen separately (`reviewTransport`).
 */
export function resolveReviewProfile(root: string): ReviewProfile | null {
	return agentReviewProfile(resolveConfig(root).agents);
}

/** The `code-review` role's own profile, or null while no preset binds one. */
function agentReviewProfile(agents: AgentsSection): ReviewProfile | null {
	const role = agentRole(agents, "reviewer");
	if (!role) return null;
	return { host: role.host, ...(role.model ? { model: role.model } : {}), ...(role.effort ? { effort: role.effort } : {}) };
}

/** A diagnostic key path under an `agents` table, in any layer (Spec review-config-invalid D1). */
function isAgentKeyPath(keyPath: string): boolean {
	return keyPath === "agents" || keyPath.startsWith("agents.");
}

/**
 * One supervised session a round runs in: `create` prints the `handle` that
 * `await` and `stop` take. The Parent runs all three from its own shell, so this
 * module still imports nothing from `runtime/session/` (BR-OUT-1, D1). `await`
 * also copies its result beside the receipt, so a round can tell a session that
 * stopped without writing its file from one still running (D5).
 */
/** A slot whose session cannot be described is released, never left behind. */
function withSlot<T>(slot: ResultSlot, build: () => T): T {
	try {
		return build();
	} catch (error) {
		releaseResultSlot(slot);
		throw error;
	}
}

function sessionSpec(transport: ReviewTransport, label: string, input: {
	root: string;
	host: ReviewProfile["host"];
	entry: string;
	hostArgs: string[];
	output: string;
	metaRecord: string;
	awaitRecord: string;
}): ReviewSessionSpec {
	const command = (verb: string, ...argv: string[]) =>
		[transport.runner, "session", verb, "--provider", transport.provider, ...argv].map(shellQuote).join(" ");
	const create = (...extra: string[]) => command("create", "--cwd", input.root, "--label", label, "--host", input.host,
		"--entry", input.entry, "--meta-out", input.metaRecord, ...extra, ...(input.hostArgs.length ? ["--", ...input.hostArgs] : []));
	return {
		output_path: input.output,
		create_command: create(),
		run_command: create("--await-out", input.awaitRecord),
		resume_command: create("--resume", "<handle>"),
		await_command: `${command("await", "<handle>")} | tee ${shellQuote(input.awaitRecord)}`,
		stop_command: command("stop", "<handle>"),
	};
}

export const SESSION_OUTPUT_TAIL_MAX_CHARS = 512;

function boundedSessionOutputTail(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = raw
		.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
		.replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
		.replace(/[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/g, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return null;
	return cleaned.length <= SESSION_OUTPUT_TAIL_MAX_CHARS
		? cleaned
		: `...${cleaned.slice(-(SESSION_OUTPUT_TAIL_MAX_CHARS - 3))}`;
}

function readBoundedSiblingOutputTail(awaitRecord: string): string | null {
	const outputFile = join(dirname(awaitRecord), "session-output.txt");
	let fd: number | undefined;
	try {
		fd = openSync(outputFile, constants.O_RDONLY);
		const size = fstatSync(fd).size;
		if (size <= 0) return null;
		const chunkBytes = Math.min(size, 8192);
		const buffer = Buffer.alloc(chunkBytes);
		readSync(fd, buffer, 0, chunkBytes, size - chunkBytes);
		return boundedSessionOutputTail(buffer.toString("utf8"));
	} catch {
		return null;
	} finally {
		if (fd !== undefined) {
			try { closeSync(fd); } catch { /* ignore close error */ }
		}
	}
}

/**
 * What the Parent's recorded `await` says about a session that has not written its
 * receipt. It `ended` when its process is gone (`exited`) or the agent stopped
 * working (`changed` to `idle` or `done`): it will never write. A `blocked` session
 * waits on a dialog the user answers in its tab, so the round stays open. A missing
 * record, a `timeout`, lost events or a refusal claim nothing, so the round keeps waiting.
 */
type SessionAwaitOutcome =
	| { ended: string; idle: boolean; outputTail: string | null }
	| { blocked: true }
	| null;

function sessionAwaitOutcome(awaitRecord: string): SessionAwaitOutcome {
	let record: unknown;
	try { record = JSON.parse(readFileSync(awaitRecord, "utf8")); } catch { return null; }
	if (!record || typeof record !== "object") return null;
	const { ok, transition, state, output_tail, scrollback_tail, output } = record as {
		ok?: unknown;
		transition?: unknown;
		state?: unknown;
		output_tail?: unknown;
		scrollback_tail?: unknown;
		output?: unknown;
	};
	if (ok !== true) return null;
	const outputTail = boundedSessionOutputTail(output_tail ?? scrollback_tail ?? output) ?? readBoundedSiblingOutputTail(awaitRecord);
	if (transition === "exited") return { ended: `exited, state ${typeof state === "string" ? state : "unknown"}`, idle: false, outputTail };
	if (transition !== "changed") return null;
	if (state === "idle") return { ended: "changed, state idle", idle: true, outputTail };
	if (state === "done") return { ended: "changed, state done", idle: false, outputTail };
	return state === "blocked" ? { blocked: true } : null;
}

/** The pending reason for a session that is still running or waits on its user. */
function sessionPending(outcome: SessionAwaitOutcome, role: "reviewer" | "verifier", submit: string): string {
	if (outcome && "blocked" in outcome)
		return `${role} session is blocked on a dialog: relay it to the user; once they answered it in the session's tab, run \`resume_command\` once if \`create_command\` printed \`entry_submitted: false\` (the entry was never delivered), then \`await_command\` again, then ${submit} once`;
	return `${role === "reviewer" ? "review" : "verification"} session still running; await it with \`imm-kernel session await\`, then ${submit} once`;
}

/** The reason a session that ended without its receipt releases its round (D8). */
function sessionAborted(code: string, outcome: { ended: string; idle: boolean; outputTail: string | null }): string {
	const codeLabel = outcome.idle ? `${code} (session_idle_without_result)` : code;
	const tailNote = outcome.outputTail
		? ` output_tail=${JSON.stringify(outcome.outputTail)}`
		: outcome.idle
			? " output_tail=(none recorded; run `imm-kernel session read <handle> --source scrollback`)"
			: "";
	const resendGuard = outcome.idle ? " (do not auto-resend without inspecting output)" : "";
	return `${codeLabel}: the session ended (${outcome.ended}) without submitting its receipt; inspect its tab for a denied or failed tool call before dispatching another session${resendGuard}${tailNote}`;
}

/** The one sentence that turns any role instruction into a file-only receipt on Pi (D2). */
function writeToOutput(output: string): string {
	return `Write the one JSON object you owe to ${output} as that file's whole content, in a single write, then stop.`
		+ " It is the ignored result slot of this session and the only path you may create; print no verdict.";
}

/** The same sentence on the hosts whose receipt leaves through the runtime (D5). */
function submitToOutput(slotId: string): string {
	return `Call the MCP tool submit_session_result with slot_id ${JSON.stringify(slotId)} and result set to the one JSON object you owe, then stop.`
		+ " Create no file; print no verdict.";
}

/** Claude Code and Antigravity submit; Pi writes. */
function receiptInstruction(host: ReviewProfile["host"], slotId: string, output: string): string {
	return host === "pi" ? writeToOutput(output) : submitToOutput(slotId);
}

/**
 * Resolves the explicit absolute path to the runtime `authority-review.md`
 * contract prompt so supervised reviewer sessions on any Host read it directly.
 */
export function resolveAuthorityReviewPromptPath(moduleDir: string = dirname(fileURLToPath(import.meta.url))): string {
	const candidates = [
		resolve(moduleDir, "../prompts/authority-review.md"),
		resolve(moduleDir, "../../runtime/prompts/authority-review.md"),
		resolve(moduleDir, "../role-prompts/authority-review.md"),
		resolve(moduleDir, "../../dist/role-prompts/authority-review.md"),
		resolve(moduleDir, "runtime/prompts/authority-review.md"),
		resolve(moduleDir, "dist/role-prompts/authority-review.md"),
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}
	throw new ReviewPreparationError("review_host_unavailable",
		`authority-review prompt not found from ${moduleDir}`,
		"Reinstall or rebuild the immune-brain plugin so runtime/prompts/authority-review.md ships, then call `advance_assurance`");
}

/**
 * The Host arguments one supervised session starts with: the profile's model and
 * effort and the reviewer tool boundary. The slot lives in the session cwd, so no
 * extra directory is added and no trust dialog opens (#565).
 * On Claude Code that is the read-only tool set, the git allowlist, the one receipt
 * tool and `dontAsk`, with user hooks off so no rewrite escapes the allowlist
 * (D5, #426 F11). Pi keeps the user's extensions, skills, and MCP so extension-registered
 * model providers resolve (ADR 0044 amendment, reverting the #572 isolation flags) and
 * narrows tools to read-only tools plus `write`; the reviewer entry points at the
 * resolved `authority-review.md` contract.
 * Antigravity carries no CLI tool restriction flag (`review_host: antigravity` is
 * read-only by post-hoc tree guard, #456); the D6 tree guard still backs every Host.
 */
export function sessionHostArguments(
	profile: ReviewProfile,
	options: { model?: string; pluginDir?: string | null } = {},
): string[] {
	const model = options.model ?? profile.model;
	// The sentinel is not a model name; never pass it as one.
	const modelFlag = model && model !== HOST_DEFAULT_MODEL ? ["--model", model] : [];
	if (profile.host === "claude-code")
		return [
			"--settings", CLAUDE_REVIEW_SETTINGS,
			// The MCP server comes from the plugin the Kernel runs, not an older user install (#426 F13).
			...(options.pluginDir ? ["--plugin-dir", options.pluginDir] : []),
			"--tools", "Read,Grep,Glob,Bash",
			"--allowedTools", ...REVIEW_GIT_ALLOWED_TOOLS, SESSION_RESULT_ALLOWED_TOOL,
			"--permission-mode", "dontAsk",
			...modelFlag,
			...(profile.effort ? ["--effort", profile.effort] : []),
		];
	if (profile.host === "pi") {
		return [
			"--tools",
			"read,grep,find,ls,bash,write",
			...modelFlag,
			...(profile.effort ? ["--thinking", profile.effort] : []),
		];
	}
	return [...modelFlag, ...(profile.effort ? ["--effort", profile.effort] : [])];
}

interface CliVerificationReservation {
	taskId: string;
	actorId: string;
	/** The selected verifier model, exactly as the coordinator asked for it. */
	model: string;
	slot: ResultSlot;
	/** Where `create --meta-out` persists `{ provider, handle }` for auto-stop. */
	metaRecord: string;
	/** Where the session's `await_command` / `run_command` copies its result. */
	awaitRecord: string;
	transport: ReviewTransport;
}

interface CliReviewReservation {
	taskId: string;
	operationId: string;
	root: string;
	profile: ReviewProfile;
	actorId: string;
	/** The brief in, the receipt out: the slot's result file. */
	slot: ResultSlot;
	/** Where `create --meta-out` persists `{ provider, handle }` for auto-stop. */
	metaRecord: string;
	/** Where the session's `await_command` / `run_command` copies its result. */
	awaitRecord: string;
	transport: ReviewTransport;
	tree: ReviewTreeState;
}

/**
 * The review-profile CLI dispatcher: one reservation writes the packet and the
 * session spec, and `inspectReview` reads the finished receipt back (D3, D4).
 */
export class CliReviewHost implements AssuranceHostPort {
	readonly host: AssuranceHostPort["host"];
	private readonly reservations = new Map<string, CliReviewReservation>();
	private readonly verifications = new Map<string, CliVerificationReservation>();
	private readonly env: NodeJS.ProcessEnv;

	constructor(private readonly wrapped: AssuranceHostPort, options: { env?: NodeJS.ProcessEnv } = {}) {
		this.host = wrapped.host;
		this.env = options.env ?? process.env;
	}

	/**
	 * Verification CLI stage: a verification that follows a CLI Review runs as one
	 * more explicit supervised session, in the same working directory and with the
	 * same reviewer Host, and its result-slot JSON bytes are the receipt (ADR 0017
	 * binds them by reading twice). One that follows no CLI Review goes to the
	 * wrapped Host as before.
	 */
	prepareVerification(request: VerificationRequest): HostReviewReservation {
		const review = [...this.reservations.values()].reverse().find((item) => item.taskId === request.taskId);
		if (!review) {
			if (!this.wrapped.prepareVerification) throw new Error("host verifier dispatch is unavailable");
			return this.wrapped.prepareVerification(request);
		}
		// The Lane profile the coordinator forwards from the Review reservation, else the one that round ran on.
		const profile = request.profile ?? review.profile;
		// The transport comes first: without Herdr or herdr-core nothing can run, whatever is installed.
		const transport = reviewTransport(this.env);
		requireReviewBinary(profile);
		const slotId = `verify-${request.operationId}`;
		const slot = allocateResultSlot(review.root, slotId, request.prompt, "verify-packet.md");
		const metaRecord = join(slot.directory, "session-meta.json");
		const awaitRecord = join(slot.directory, "session-await.json");
		const label = `verify ${request.taskId}`.slice(0, 32);
		const actorId = `cli-verifier:${profile.host}:${request.operationId}`;
		const session = withSlot(slot, () => sessionSpec(transport, label, {
			root: review.root,
			host: profile.host,
			entry: `${verificationInstruction(slot.brief)}\n\n${receiptInstruction(profile.host, slotId, slot.result)}`,
			hostArgs: sessionHostArguments(profile, { model: request.model, pluginDir: runtimeClaudePluginDir() }),
			output: slot.result,
			metaRecord,
			awaitRecord,
		}));
		this.verifications.set(request.operationId, { taskId: request.taskId, actorId, model: request.model, slot, metaRecord, awaitRecord, transport });
		return {
			id: request.operationId,
			dispatch: { verification_session: session, verifier_model: request.model },
			verification_session: session,
			review_profile: profile,
			review_actor_id: actorId,
		};
	}

	/**
	 * A session that has not written its file keeps the reservation; a receipt that
	 * is not one strict JSON object releases it with no receipt (D2).
	 */
	inspectVerification(reservation: HostReviewReservation): VerificationReceipt {
		const owned = this.verifications.get(reservation.id);
		if (!owned) {
			if (!this.wrapped.inspectVerification) return { ok: false, release: true, reason: "no verification reservation" };
			return this.wrapped.inspectVerification(reservation);
		}
		const bytes = readSlotResult(owned.slot);
		if (bytes === null) {
			const outcome = sessionAwaitOutcome(owned.awaitRecord);
			if (outcome && "ended" in outcome)
				return { ok: false, release: true,
					reason: sessionAborted("verification_session_aborted", outcome) };
			return { ok: false, release: false, reason: sessionPending(outcome, "verifier", "submit_verification") };
		}
		// The session's file is the authority channel, so it must be strict JSON (D2).
		if (!isStrictJsonObject(bytes))
			return { ok: false, release: true, reason: "verification_output_invalid: the verifier's output is not one strict JSON object" };
		return { ok: true, receipt: { actorId: owned.actorId, result: bytes, model: owned.model } };
	}

	prepareReview(request: ReviewRequest): HostReviewReservation {
		if (!request.root) throw new Error("CLI Review requires the task's working directory");
		const root: string = request.root;
		const config = resolveConfig(root);
		const profile = request.profile ?? agentReviewProfile(config.agents);
		const agentErrors = config.diagnostics.filter((item) => item.severity === "error" && isAgentKeyPath(item.key_path));
		if (!profile) {
			// D1: the user's own `agents` table is why nothing resolved, so name it.
			if (!config.agents.valid && agentErrors.length) throw new ReviewPreparationError("review_config_invalid",
				`the \`agents\` configuration is invalid: ${agentErrors.map((item) => `${item.file}: ${item.key_path} (${item.message})`).join("; ")}`,
				`Fix ${agentErrors.map((item) => `\`${item.key_path}\` in ${item.file}`).join(", ")}, then call \`advance_assurance\``);
			throw new ReviewPreparationError("review_profile_required",
				"Review dispatch requires a review profile and none resolves", REVIEW_PROFILE_RECOVERY);
		}
		// The transport comes first: without Herdr or herdr-core nothing can run, whatever is installed.
		const transport = reviewTransport(this.env);
		requireReviewBinary(profile);
		reclaimStaleReviewSnapshots(root);
		const tree = reviewTreeState(root);
		pinSnapshot(root, request.operationId, tree);
		try {
			return this.reserveReview(request, root, profile, transport, tree);
		} catch (error) {
			unpinSnapshot(root, request.operationId);
			throw error;
		}
	}

	reclaimStaleSnapshots(root: string): string[] {
		return reclaimStaleReviewSnapshots(root);
	}

	private reserveReview(request: ReviewRequest, root: string, profile: ReviewProfile, transport: ReviewTransport, tree: ReviewTreeState): HostReviewReservation {
		const slotId = `review-${request.operationId}`;
		const slot = allocateResultSlot(root, slotId, request.snapshotPrompt);
		const metaRecord = join(slot.directory, "session-meta.json");
		const awaitRecord = join(slot.directory, "session-await.json");
		const actorId = `cli:${profile.host}:${request.operationId}`;
		// D1: an explicit interactive session the user can watch; its verdict comes
		// only from the slot's JSON file, never from the terminal.
		const session = withSlot(slot, () => sessionSpec(transport, `review ${request.taskId}`.slice(0, 32), {
			root,
			host: profile.host,
			entry: `${reviewContractPrompt(slot)}\n\n${receiptInstruction(profile.host, slotId, slot.result)}`,
			hostArgs: sessionHostArguments(profile, { pluginDir: runtimeClaudePluginDir() }),
			output: slot.result,
			metaRecord,
			awaitRecord,
		}));
		this.reservations.set(request.operationId, {
			taskId: request.taskId, operationId: request.operationId, root,
			profile, actorId, slot, metaRecord, awaitRecord, transport, tree,
		});
		return {
			id: request.operationId,
			dispatch: { review_session: session, review_profile: profile },
			review_session: session,
			review_profile: profile,
			review_actor_id: actorId,
		};
	}

	/**
	 * D4: a session that has not written its file keeps the reservation unless its
	 * recorded `await` shows it stopped (`review_session_aborted`); a changed tree
	 * or a non-JSON receipt releases it; otherwise the file
	 * bytes are the receipt.
	 */
	inspectReview(taskId: string): ReviewObservation {
		const reservation = [...this.reservations.values()].reverse().find((item) => item.taskId === taskId);
		if (!reservation) return { ok: false, release: true, reason: "no CLI Review reservation for this task" };
		let changed: string[];
		try {
			changed = treeChanged(reservation.root, reservation.tree);
		} catch (error) {
			return { ok: false, release: true, reason: `review_tree_changed: the reviewed tree is unreadable (${(error as Error).message})` };
		}
		if (changed.length) {
			let restored = false;
			let restoreError: string | null = null;
			try {
				restoreReviewedTree(reservation.root, reservation.tree, changed);
				restored = treeChanged(reservation.root, reservation.tree).length === 0;
				if (!restored) restoreError = "the working tree still differs after restore";
			} catch (error) {
				restoreError = error instanceof Error ? error.message : String(error);
			}
			if (restored) return { ok: false, release: true,
				reason: `review_tree_changed: restored ${changed.join(", ")} to the reviewed tree. Call advance_assurance for a fresh review.` };
			const detail = restoreError ? ` (${restoreError.split("\n")[0]!.slice(0, 200)})` : "";
			return { ok: false, release: true,
				reason: `review_tree_changed: ${changed.join(", ")}${detail}. Restore these paths to the reviewed state, then call advance_assurance.` };
		}
		const bytes = readSlotResult(reservation.slot);
		if (bytes === null) {
			const outcome = sessionAwaitOutcome(reservation.awaitRecord);
			if (outcome && "ended" in outcome)
				return { ok: false, release: true,
					reason: sessionAborted("review_session_aborted", outcome) };
			return { ok: false, release: false, reason: sessionPending(outcome, "reviewer", "submit_review") };
		}
		// The session's file is the authority channel, so it must be strict JSON (D2).
		if (!isStrictJsonObject(bytes))
			return { ok: false, release: true, reason: "review_output_invalid: the reviewer's receipt is not one strict JSON object" };
		// The verifier runs on the reviewer's own profile (ADR 0041 retires #284 D1's separate model).
		return { ok: true, receipt: { actorId: reservation.actorId, result: bytes, model: reservation.profile.model ?? HOST_DEFAULT_MODEL } };
	}

	/** Review submission and verifier submission share this entry; see `review_mediation`. */
	inspectReviewForTask(taskId: string): ReviewObservation {
		return this.inspectReview(taskId);
	}

	prepareSessionStop(reservation: HostReviewReservation): (() => boolean) | null {
		const owned = this.verifications.get(reservation.id) ?? this.reservations.get(reservation.id);
		if (!owned) return null;
		let meta: { provider?: unknown; handle?: unknown } | null = null;
		try {
			if (lstatSync(owned.metaRecord).isSymbolicLink()) return null;
			meta = JSON.parse(readFileSync(owned.metaRecord, "utf8")) as { provider?: unknown; handle?: unknown };
		} catch {
			return null;
		}
		const provider = typeof meta?.provider === "string" && meta.provider === owned.transport.provider ? meta.provider : null;
		const handle = typeof meta?.handle === "string" && meta.handle ? meta.handle : null;
		if (!provider || !handle) return null;
		const runner = owned.transport.runner;
		const env = this.env;
		return () => {
			try {
				const out = execFileSync(runner, ["session", "stop", "--provider", provider, handle], {
					env,
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
					timeout: 15_000,
				});
				const parsed = JSON.parse(out.trim()) as { ok?: unknown };
				return parsed?.ok === true;
			} catch {
				return false;
			}
		};
	}

	releaseReview(reservation: HostReviewReservation): void {
		const verification = this.verifications.get(reservation.id);
		if (verification) {
			this.verifications.delete(reservation.id);
			releaseResultSlot(verification.slot);
			return;
		}
		const owned = this.reservations.get(reservation.id);
		if (!owned) {
			this.wrapped.releaseReview(reservation);
			return;
		}
		this.reservations.delete(reservation.id);
		unpinSnapshot(owned.root, owned.operationId);
		releaseResultSlot(owned.slot);
	}
}
