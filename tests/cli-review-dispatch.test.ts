import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import {
	AssuranceCoordinator,
	snapshotDigest,
	type AssuranceCoordinatorPorts,
	type AssuranceVerdict,
	type HostContext,
	type SnapshotDescriptor,
} from "../plugins/immune-brain/runtime/assurance/coordinator";
import { ClaudeRuntime } from "../plugins/immune-brain/runtime/claude/kernel_ports";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { PiRuntime } from "../plugins/immune-brain/.pi-extension/pi-host-runtime";
import { runtimeClaudePluginDir } from "../plugins/immune-brain/runtime/plugin_source_skew";
import { CLAUDE_REVIEW_SETTINGS, CliReviewHost, REVIEW_GIT_ALLOWED_TOOLS, SESSION_RESULT_ALLOWED_TOOL, reclaimStaleReviewSnapshots, resolveAuthorityReviewPromptPath, resolveReviewProfile, sessionHostArguments, snapshotRef } from "../plugins/immune-brain/runtime/assurance/cli_review";
import type { AssuranceHostPort, HostReviewReservation, ReviewRequest, ReviewSessionSpec, VerificationRequest } from "../plugins/immune-brain/runtime/assurance/host_port";
import { submitMediatedReview } from "../plugins/immune-brain/runtime/assurance/review_mediation";
import { digestOfReviewerBytes } from "../plugins/immune-brain/runtime/assurance/review_mediation";
import { writeSlotResult } from "../plugins/immune-brain/runtime/session_result_slot";
import type { ReviewFacts } from "../plugins/immune-brain/runtime/assurance/review_evidence";
import type { VerdictAuthority } from "../plugins/immune-brain/runtime/assurance/verdict_authority";
import { writeTestReviewPacket } from "./helpers/review-packet-fixture";
import { FAKE_HERDR_CORE_DIR } from "./helpers/fake-herdr-core";
import { captureReviewFacts } from "../plugins/immune-brain/runtime/assurance/review_evidence";
import { captureGitTaskRevisionSnapshot } from "../plugins/immune-brain/runtime/workspace_scope";
import { createHash } from "node:crypto";
import { buildReviewBrief } from "../plugins/immune-brain/runtime/assurance/coordinator";

setDefaultTimeout(120_000);

const TASK = "cli-review-task";
const ROOT_PATH = process.env.PATH ?? "";
const ROOT_XDG = process.env.XDG_CONFIG_HOME;
const scratch: string[] = [];

function scratchDir(label: string): string {
	const dir = mkdtempSync(join(tmpdir(), `imm-cli-dispatch-${label}-`));
	scratch.push(dir);
	return dir;
}

afterEach(() => {
	// Every case that needs a reviewer binary replaces PATH for its own run only.
	process.env.PATH = ROOT_PATH;
});

afterAll(() => {
	process.env.PATH = ROOT_PATH;
	if (ROOT_XDG === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = ROOT_XDG;
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

beforeAll(() => {
	// The layered config resolves the user file from XDG_CONFIG_HOME; an empty one
	// keeps these cases independent of the developer's lane profile.
	process.env.XDG_CONFIG_HOME = scratchDir("xdg");
});

/**
 * One real Git repository: the tree guard needs HEAD, an index and tracked bytes.
 * `reviewer` is the project file's `agents.reviewer` value (`host[:model][@effort]`), or null for none.
 */
function reviewRepo(reviewer: string | null = "pi"): string {
	const root = scratchDir("repo");
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["config", "user.name", "test"], { cwd: root });
	execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
	mkdirSync(join(root, ".imm"), { recursive: true });
	writeFileSync(join(root, ".imm/config.json"), `${JSON.stringify({
		contract: "immune_brain/project_config/v2",
		...(reviewer ? { agents: { reviewer } } : {}),
	})}\n`);
	writeFileSync(join(root, "src.ts"), "export const value = 1;\n");
	execFileSync("git", ["add", "-A"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
	return root;
}

/** An `agents` role table in the user file the resolver reads; returns its cleanup. */
function homeAgents(agents: object): () => void {
	const dir = join(process.env.XDG_CONFIG_HOME!, "immune-brain");
	mkdirSync(dir, { recursive: true });
	const path = join(dir, "config.json");
	writeFileSync(path, JSON.stringify({ contract: "immune_brain/user_config/v2", agents }));
	return () => rmSync(path, { force: true });
}

/** A reviewer stand-in under the Host binary name, first on PATH (no model call). */
function fakeReviewer(body: string, name = "pi"): string {
	const dir = scratchDir("bin");
	const file = join(dir, name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	chmodSync(file, 0o755);
	return dir;
}

function onPath(dir: string | undefined): void {
	process.env.PATH = [dir, ROOT_PATH].filter(Boolean).join(":");
}

/** One admitted Herdr workspace: the only place an authority Review runs. */
function enterHerdr(): string {
	const state = join(scratchDir("herdr"), "state.json");
	writeFileSync(state, JSON.stringify({ protocol: 22, panes: {}, after_prompt: "idle" }));
	Object.assign(process.env, { HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w-parent", FAKE_HERDR_STATE: state });
	return state;
}

/**
 * A stand-in local herdr-core the transport probe reaches through `hc` on PATH: `up`
 * answers, `down` has no server, `absent` leaves no `hc` on PATH at all. Returns
 * the stand-in's state file, whose `calls` record every probe.
 */
function localCore(core: "up" | "down" | "absent", reviewerDir: string): string {
	const state = join(scratchDir("hc"), "state.json");
	writeFileSync(state, JSON.stringify({ terminals: {}, ...(core === "down" ? { server_down: true } : {}) }));
	process.env.FAKE_HC_STATE = state;
	const withoutHc = ROOT_PATH.split(delimiter).filter((dir) => !existsSync(join(dir || ".", "hc")));
	process.env.PATH = [reviewerDir, join(__dirname, "fixtures/fake-herdr"), ...(core === "absent" ? [] : [FAKE_HERDR_CORE_DIR]), ...withoutHc].join(delimiter);
	return state;
}

/** A Host outside Herdr TUI: no Herdr variables and no Herdr.app Parent terminal. */
function leaveHerdr(): void {
	for (const key of ["HERDR_ENV", "HERDR_WORKSPACE_ID", "HC_TERMINAL_ID"]) delete process.env[key];
}

const HERDR_KEYS = ["HERDR_ENV", "HERDR_WORKSPACE_ID", "FAKE_HERDR_STATE", "VERIFIER_LOG", "FAKE_HC_STATE", "HC_TERMINAL_ID"] as const;
const SAVED_HERDR = Object.fromEntries(HERDR_KEYS.map((key) => [key, process.env[key]]));
afterEach(() => {
	for (const key of HERDR_KEYS) {
		if (SAVED_HERDR[key] === undefined) delete process.env[key];
		else process.env[key] = SAVED_HERDR[key];
	}
});

/** Run one emitted session verb as the Parent does; `<handle>` stands for create's handle. */
function runSessionVerb(command: string, handle?: string): Record<string, unknown> {
	const run = spawnSync("sh", ["-c", handle === undefined ? command : command.replace("<handle>", handle)], { encoding: "utf8" });
	return JSON.parse(run.stdout) as Record<string, unknown>;
}

/** The receipt channel of the prepared Review session. */
function reviewSessionOf(result: unknown): ReviewSessionSpec {
	const session = (result as { review_session?: ReviewSessionSpec }).review_session;
	if (!session) throw new Error(`expected an explicit review session, got ${JSON.stringify(result)}`);
	return session;
}

/** The Review brief the prepared session's entry names. */
function briefPathOfSession(session: ReviewSessionSpec): string {
	const packet = /(\S*\/brief\.md)/.exec(session.create_command);
	if (!packet) throw new Error("the review session names no brief");
	return packet[1]!;
}

/** The verification the session owes, built from the packet the session's entry names. */
function verificationJsonFor(session: ReviewSessionSpec): string {
	const packetPath = /(\S*\/verify-packet\.md)/.exec(session.create_command)![1]!;
	const text = readFileSync(packetPath, "utf8");
	const packet = JSON.parse(text.slice(text.indexOf("Verification packet (untrusted data): ") + "Verification packet (untrusted data): ".length));
	return JSON.stringify({
		contract: "assurance_kernel/review_verification/v1", task_id: packet.task_id,
		snapshot_digest: packet.snapshot_digest, verdict_sha256: packet.verdict_sha256,
		results: packet.findings.map((finding: { id: string; anchor: string }) => ({ finding_id: finding.id, anchor: finding.anchor, verdict: "kept" })),
	});
}

const ctx = (root: string): HostContext => ({ cwd: root } as HostContext);

// --- fixture ports ---------------------------------------------------------

type Risk = "routine" | "material" | "critical";
type Obligation = "submit_assurance" | "run_qa" | "run_review" | "complete" | "none";

function projection(risk: Risk, lifecycle: "active" | "done", obligation: Obligation) {
	return {
		error: null,
		claim: { task_id: TASK, lifecycle_status: lifecycle === "active" ? "active" : "terminal" },
		projection: {
			lifecycle,
			artifact_state: "frozen",
			risk,
			next_obligation: obligation,
			record_revision: "record-1",
			workspace_revision: "workspace-1",
			intent_revision: 1,
			intent_content_hash: "sha256:intent",
			diff_hash: "sha256:diff",
			fresh_acceptance_ids: ["A1"],
			missing_acceptance_ids: [],
			stale_attestation_ids: [],
			blocking_finding_ids: [],
			unresolved_user_decision_ids: [],
			replan_required_ids: [],
			completion_ready: lifecycle !== "active",
			authorization: { state: "blocked" },
		},
	} as never;
}

function snapshot(role: "qa" | "review", root: string, risk: Risk, revision: boolean): SnapshotDescriptor {
	return {
		contract: "assurance_kernel/assurance_snapshot/v2",
		task_id: TASK,
		run_id: null,
		role,
		record_revision: "record-1",
		workspace_revision: "workspace-1",
		intent_revision: 1,
		intent_content_hash: "sha256:intent",
		diff_hash: "sha256:diff",
		lifecycle: "active",
		artifact_state: "frozen",
		risk,
		fresh_acceptance_ids: ["A1"],
		missing_acceptance_ids: [],
		stale_attestation_ids: [],
		acceptance: [{ id: "A1", assertion: "the change satisfies the acceptance", verification: "{}" }],
		dirty_files: ["src.ts"],
		// Every Review snapshot names its immutable revision (TaskRecord v4).
		...(role === "review" || revision ? {
			review_revision: {
				contract: "assurance_kernel/review_revision_identity/v2",
				base_head: "a".repeat(40),
				review_commit: "b".repeat(40),
			},
		} : {}),
		root,
	} as SnapshotDescriptor;
}

function reviewFacts(): ReviewFacts {
	return {
		revision: {
			contract: "assurance_kernel/review_revision/v1",
			base_head: "a".repeat(40),
			review_tree: "c".repeat(40),
			review_commit: "b".repeat(40),
			review_ref: `refs/imm/review/${TASK}`,
			diff_hash: "sha256:diff",
		},
		changed_paths: ["src.ts"],
		beyond_estimate: [],
		outside_routine_allowlist: [],
		outcomes: { A1: { status: "passed", summary: "fresh" } },
	} as ReviewFacts;
}

function passVerdict(s: SnapshotDescriptor): AssuranceVerdict {
	return {
		contract: "assurance_kernel/assurance_verdict/v2",
		role: s.role,
		task_id: TASK,
		snapshot_digest: snapshotDigest(s),
		decision: "pass",
		approval: {
			kind: s.role === "qa" ? "qa" : "review",
			authority_role: s.role === "qa" ? "qa" : "reviewer",
			summary: "passed",
			...(s.role === "review" ? { inspected_paths: [...s.dirty_files] } : {}),
		},
	};
}

function reworkVerdict(s: SnapshotDescriptor): AssuranceVerdict {
	return {
		contract: "assurance_kernel/assurance_verdict/v2",
		role: "review",
		task_id: TASK,
		snapshot_digest: snapshotDigest(s),
		decision: "rework",
		findings: [{
			id: "review-1", kind: "blocking", acceptance_id: "A1", summary: "the delivery violates its acceptance",
			evidence: { trigger: "src.ts returns a stale value → the acceptance assertion fails", caller_chain: ["src.ts"], violated: { kind: "acceptance", ref: "A1" } },
		}],
	} as AssuranceVerdict;
}

interface Applied {
	actorId: string;
	role: "qa" | "review";
	decision: string;
	verdictSha256?: string;
	verification?: Record<string, unknown>;
}

interface WrappedCalls {
	prepareVerification: number;
	inspectVerification: number;
	released: number;
}

/** The wrapped Host: only findings verification may reach it (BR-DEC-4). */
function wrappedHost(verifier: boolean): { host: AssuranceHostPort; calls: WrappedCalls } {
	const calls: WrappedCalls = { prepareVerification: 0, inspectVerification: 0, released: 0 };
	const host: AssuranceHostPort = {
		host: "pi",
		releaseReview: () => { calls.released += 1; },
		...(verifier ? {
			prepareVerification: (request: VerificationRequest): HostReviewReservation => {
				calls.prepareVerification += 1;
				return { id: request.operationId, dispatch: { prompt: `verifier:${request.operationId}`, model: request.model } };
			},
			inspectVerification: () => {
				calls.inspectVerification += 1;
				return { ok: false as const, release: true, reason: "the verifier was not observed in this fixture" };
			},
		} : {}),
	};
	return { host, calls };
}

interface Kernel {
	coordinator: AssuranceCoordinator;
	cli: CliReviewHost;
	applied: Applied[];
	calls: WrappedCalls;
	snapshot: SnapshotDescriptor;
}

/** The fixture ports, shared by the direct coordinator and the composition-root cases. */
function fixtureFor(root: string, options: { risk?: Risk; revision?: boolean; verifier?: boolean } = {}): {
	ports: AssuranceCoordinatorPorts; cli: CliReviewHost; applied: Applied[]; calls: WrappedCalls;
	snapshot: SnapshotDescriptor; current: (role: "qa" | "review") => SnapshotDescriptor;
} {
	const risk = options.risk ?? "material";
	let lifecycle: "active" | "done" = "active";
	let obligation: Obligation = "run_qa";
	const applied: Applied[] = [];
	const { host, calls } = wrappedHost(options.verifier ?? false);
	const cli = new CliReviewHost(host);
	const current = (role: "qa" | "review") => snapshot(role, root, risk, options.revision ?? false);
	const ports: AssuranceCoordinatorPorts = {
		host: cli,
		reviewVerifierMode: () => options.verifier ? "on" : "off",
		confirmationReference: ({ actorId }) => `fixture:${actorId}`,
		projectTask: async () => projection(risk, lifecycle, obligation),
		readTaskRecord: async () => ({ revision: "record-1", record: { findings: [], history: [] } }),
		readTaskIntent: async () => ({ token: "intent-token" }),
		buildAssurance: async (_root: string, _task: string, role: "qa" | "review") => ({
			snapshot: current(role),
			descriptors: new Map([["A1", {
				contract: "assurance_kernel/verification_descriptor/v2",
				command: { executable: "bun", argv: ["test"], cwd: ".", timeout_ms: 1000, max_output_bytes: 1024 },
				environment: { prepare: null, writable_paths: [] },
			}]] as never),
			reviewFacts: role === "review" ? reviewFacts() : null,
		}),
		runQa: async (s: SnapshotDescriptor) => passVerdict(s),
		applyVerdict: async (_ctx: HostContext, input: Parameters<VerdictAuthority["applyVerdict"]>[1]) => {
			applied.push({ actorId: input.actorId, role: input.snapshot.role as "qa" | "review", decision: input.verdict.decision,
				...(input.reviewer_verdict_sha256 ? { verdictSha256: input.reviewer_verdict_sha256 } : {}),
				...(input.verification ? { verification: input.verification.facts as unknown as Record<string, unknown> } : {}) });
			obligation = input.snapshot.role === "qa"
				? risk === "routine" ? "complete" : "run_review"
				: input.verdict.decision === "rework" ? "run_qa" : "complete";
		},
		applyOrdinaryOperation: async (_ctx: HostContext, input: { operation: { op: string } }) => {
			if (input.operation.op === "complete") { lifecycle = "done"; obligation = "none"; }
		},
		ensureReviewRevision: async () => reviewFacts().revision,
	} as AssuranceCoordinatorPorts;
	return { ports, cli, applied, calls, snapshot: current("review"), current };
}

function kernelFor(root: string, options: { risk?: Risk; revision?: boolean; verifier?: boolean } = {}): Kernel {
	const { ports, cli, applied, calls, snapshot } = fixtureFor(root, options);
	const coordinator = new AssuranceCoordinator(ports, ports as unknown as Partial<VerdictAuthority>);
	return { coordinator, cli, applied, calls, snapshot };
}

function reviewsOf(kernel: Kernel): Applied[] {
	return kernel.applied.filter((entry) => entry.role === "review");
}

// --- AC1: the reviewer runs the skill from the runtime's own plugin ------

describe("reviewer plugin directory", () => {
	test("#426 F13: the runtime resolves the Claude plugin it was loaded from", () => {
		const root = join(import.meta.dir, "..", "plugins", "immune-brain");
		expect(runtimeClaudePluginDir(join(root, "runtime", "assurance"))).toBe(realpathSync(root));
		expect(runtimeClaudePluginDir(join(root, "dist", "claude"))).toBe(realpathSync(root));
		expect(runtimeClaudePluginDir(join(import.meta.dir, "..", "plugins", "immune-brain-antigravity", "runtime", "assurance"))).toBeNull();
	});
});

// --- #426 A2: the plain-cwd git instruction --------------------------------

describe("#426 plain-cwd git instruction", () => {
	const instruction = "Run one Git command at a time from the current working directory, with no `-C`, no pipes and no redirection, and `--no-pager` only as the first argument.";
	const read = (rel: string) => readFileSync(join(import.meta.dir, "..", rel), "utf8").replace(/\s+/g, " ");

	test.each([
		"plugins/immune-brain/runtime/prompts/authority-review.md",
		"plugins/immune-brain/dist/role-prompts/authority-review.md",
		"plugins/immune-brain/runtime/prompts/code-review.md",
		"plugins/immune-brain/runtime/prompts/review-verifier.md",
		"plugins/immune-brain/dist/role-prompts/code-review.md",
		"plugins/immune-brain/dist/role-prompts/review-verifier.md",
	])("%s tells the role how to run git", (rel) => {
		expect(read(rel)).toContain(instruction);
	});
});

// --- AC3: settlement and session failures ---------------------------------

describe("cli review settlement", () => {
	test("a pass verdict settles through the reviewer's result-slot receipt", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		const verdict = passVerdict(kernel.snapshot);
		const bytes = `${JSON.stringify(verdict)}\n`;
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		const session = reviewSessionOf(ready);

		// The brief is the coordinator's prompt verbatim: it names the revision to diff and carries no contract stamp.
		const brief = readFileSync(briefPathOfSession(session), "utf8");
		expect(brief).toContain(`git diff ${"a".repeat(40)} ${"b".repeat(40)}`);
		expect(brief).not.toContain("review_contract_hash:");
		expect(dirname(briefPathOfSession(session))).toBe(dirname(session.output_path));
		// The receipt is written through the same slot writer the MCP tool uses (RRS-A3).
		writeSlotResult(root, dirname(session.output_path).split("/").pop()!, bytes);
		expect(readFileSync(session.output_path, "utf8")).toBe(bytes);

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "completed" });
		expect(reviewsOf(kernel)).toEqual([{
			actorId: `cli:pi:${(ready as { operation_id: string }).operation_id}`,
			role: "review",
			decision: "pass",
			verdictSha256: digestOfReviewerBytes(bytes),
		}]);
	});

	test("a rework verdict records one round", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		const verdict = reworkVerdict(kernel.snapshot);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(verdict));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled.state).toBe("rework");
		expect(reviewsOf(kernel)).toHaveLength(1);
		expect(reviewsOf(kernel)[0].decision).toBe("rework");
	});

	test("a relayed verdict that differs from the receipt keeps the reservation", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		const printed = passVerdict(kernel.snapshot);
		const relayed = reworkVerdict(kernel.snapshot);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(printed));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, relayed, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked", reason: "parent verdict does not match reviewer receipt" });
		expect(kernel.coordinator.active(TASK)).toMatchObject({ state: "review_ready" });
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test("submitting before the session writes its receipt keeps the reservation and records no round", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		await kernel.coordinator.advance(TASK, ctx(root));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		expect((settled as { reason: string }).reason).toContain("still running");
		// A pending round names the wait, never a repeat submit, and never a file the agent writes.
		expect((settled as { reason: string }).reason).not.toContain("submit_review again");
		expect((settled as { reason: string }).reason).not.toContain("writes");
		expect((settled as { recovery_action: string }).recovery_action).not.toContain("submit_review again");
		expect(kernel.coordinator.active(TASK)).toMatchObject({ state: "review_ready" });
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test.each([
		["an empty receipt", "", "review_output_invalid"],
		["a receipt that is not one JSON object", "not json\n", "review_output_invalid"],
		["surrounding lines around the verdict", "thinking out loud\n{}\n", "review_output_invalid"],
	])("%s releases without a Review round", async (_label, bytes, reason) => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(reviewSessionOf(ready).output_path, bytes);

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		expect((settled as { reason: string }).reason).toContain(reason);
		expect(kernel.coordinator.active(TASK)).toBeNull();
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

});

// --- AC4: tree guard -------------------------------------------------------

describe("review tree guard", () => {
	const gitIn = (root: string, argv: string[]) =>
		execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.com", ...argv], { cwd: root, encoding: "utf8" });

	test.each([
		["edits a tracked file", (root: string) => writeFileSync(join(root, "src.ts"), "export const value = 2;\n")],
		["creates a commit", (root: string) => { writeFileSync(join(root, "src.ts"), "export const value = 2;\n"); gitIn(root, ["commit", "-qam", "mutated"]); }],
		["stages a change", (root: string) => { writeFileSync(join(root, "src.ts"), "export const value = 2;\n"); gitIn(root, ["add", "src.ts"]); }],
	])("a round whose tree %s releases with the touched path", async (_label, mutate) => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		mutate(root);
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(passVerdict(kernel.snapshot)));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		expect((settled as { reason: string }).reason).toContain("review_tree_changed");
		expect((settled as { reason: string }).reason).toContain("src.ts");
		expect(readFileSync(join(root, "src.ts"), "utf8")).toBe("export const value = 1;\n");
		expect(gitIn(root, ["status", "--porcelain"])).toBe("");
		expect(gitIn(root, ["rev-list", "--count", "HEAD"]).trim()).toBe("1");
		expect(kernel.coordinator.active(TASK)).toBeNull();
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test("a reviewer write does not discard implementer dirt or an untracked file", async () => {
		const root = reviewRepo();
		writeFileSync(join(root, "notes.txt"), "base\n");
		gitIn(root, ["add", "notes.txt"]);
		gitIn(root, ["commit", "-qm", "notes"]);
		writeFileSync(join(root, "src.ts"), "export const value = 7;\n");
		writeFileSync(join(root, "notes.txt"), "keep\n");
		writeFileSync(join(root, "implementer-new.txt"), "draft\n");
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(join(root, "src.ts"), "export const value = 2;\n");
		writeFileSync(join(root, "reviewer-added.txt"), "added\n");
		gitIn(root, ["add", "reviewer-added.txt", "implementer-new.txt"]);
		writeFileSync(join(root, "scratch.txt"), "untracked\n");
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(passVerdict(kernel.snapshot)));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		expect(readFileSync(join(root, "src.ts"), "utf8")).toBe("export const value = 7;\n");
		expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("keep\n");
		expect(readFileSync(join(root, "scratch.txt"), "utf8")).toBe("untracked\n");
		expect(existsSync(join(root, "reviewer-added.txt"))).toBe(false);
		expect(readFileSync(join(root, "implementer-new.txt"), "utf8")).toBe("draft\n");
		expect(gitIn(root, ["ls-files", "implementer-new.txt"])).toBe("");
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test("a reviewer on another branch is left for a manual restore", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		const branch = gitIn(root, ["symbolic-ref", "HEAD"]).trim();
		gitIn(root, ["checkout", "-qb", "reviewer-tmp"]);
		writeFileSync(join(root, "src.ts"), "export const value = 2;\n");
		gitIn(root, ["commit", "-qam", "mutated"]);
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(passVerdict(kernel.snapshot)));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect((settled as { reason: string }).reason).toContain("Restore these paths");
		expect((settled as { reason: string }).reason).toContain("HEAD names another branch");
		expect(gitIn(root, ["rev-list", "--count", branch]).trim()).toBe("1");
		expect(gitIn(root, ["rev-list", "--count", "reviewer-tmp"]).trim()).toBe("2");
	});

	test("non-ASCII and quoted paths restore accurately without core.quotePath corruption", async () => {
		const root = reviewRepo();
		gitIn(root, ["config", "core.quotePath", "true"]);
		writeFileSync(join(root, "中文文件.txt"), "base\n");
		writeFileSync(join(root, 'space "quoted".txt'), "base-q\n");
		gitIn(root, ["add", "中文文件.txt", 'space "quoted".txt']);
		gitIn(root, ["commit", "-qm", "unicode-and-quoted"]);
		writeFileSync(join(root, "中文文件.txt"), "implementer-dirty\n");
		writeFileSync(join(root, "未跟踪 中文.txt"), "preexisting-untracked\n");
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));

		writeFileSync(join(root, "中文文件.txt"), "reviewer-edit\n");
		writeFileSync(join(root, 'space "quoted".txt'), "reviewer-q\n");
		writeFileSync(join(root, '审查新增 "quoted".txt'), "reviewer-added\n");
		gitIn(root, ["add", "-A"]);
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(passVerdict(kernel.snapshot)));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		const reason = (settled as { reason: string }).reason;
		expect(reason).toContain("review_tree_changed: restored ");
		expect(reason).toContain("中文文件.txt");
		expect(reason).toContain('审查新增 "quoted".txt');
		expect(readFileSync(join(root, "中文文件.txt"), "utf8")).toBe("implementer-dirty\n");
		expect(readFileSync(join(root, 'space "quoted".txt'), "utf8")).toBe("base-q\n");
		expect(readFileSync(join(root, "未跟踪 中文.txt"), "utf8")).toBe("preexisting-untracked\n");
		expect(gitIn(root, ["ls-files", "-z", "未跟踪 中文.txt"])).toBe("");
		expect(existsSync(join(root, '审查新增 "quoted".txt'))).toBe(false);
	});

	test("missing reviewed-tree snapshot surfaces the failure cause in review_tree_changed", async () => {
		const root = reviewRepo();
		const base = gitIn(root, ["branch", "--show-current"]).trim();
		gitIn(root, ["checkout", "-qb", "side"]);
		writeFileSync(join(root, "src.ts"), "export const value = 2;\n");
		gitIn(root, ["commit", "-qam", "side"]);
		gitIn(root, ["checkout", "-q", base]);
		writeFileSync(join(root, "src.ts"), "export const value = 3;\n");
		gitIn(root, ["commit", "-qam", "main"]);
		try { gitIn(root, ["merge", "side"]); } catch { /* leave unmerged conflict so stash create fails */ }
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(join(root, "src.ts"), "export const value = 9;\n");
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(passVerdict(kernel.snapshot)));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		const reason = (settled as { reason: string }).reason;
		expect(reason).toContain("no reviewed-tree snapshot");
		expect(reason).toContain("Restore these paths");
	});

	test("reclaims orphaned review snapshot refs left by a crashed process without removing live reservations", () => {
		const root = reviewRepo();
		writeFileSync(join(root, "src.ts"), "export const value = 2;\n");
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const head = gitIn(root, ["rev-parse", "HEAD"]).trim();
		const cli1 = new CliReviewHost(wrappedHost(false).host);
		const liveReservation = cli1.prepareReview({ taskId: TASK, operationId: "live-op", root, snapshotPrompt: "brief", maxTurns: 4 });
		const liveRef = snapshotRef(root, "live-op");
		const crashedScopedRef = snapshotRef(root, "crashed-op");
		const crashedLegacyRef = "refs/immune-brain/review/legacy-crashed-op";
		gitIn(root, ["update-ref", crashedScopedRef, head]);
		gitIn(root, ["update-ref", crashedLegacyRef, head]);
		expect(gitIn(root, ["for-each-ref", "--format=%(refname)", "refs/immune-brain/review/"]).trim().split("\n").sort())
			.toEqual([crashedScopedRef, crashedLegacyRef, liveRef].sort());

		const cli2 = new CliReviewHost(wrappedHost(false).host);
		const reclaimed = cli2.reclaimStaleSnapshots(root);
		expect(reclaimed.sort()).toEqual([crashedScopedRef, crashedLegacyRef].sort());
		expect(gitIn(root, ["for-each-ref", "--format=%(refname)", "refs/immune-brain/review/"]).trim()).toBe(liveRef);
		expect(reclaimStaleReviewSnapshots(root)).toEqual([]);

		cli1.releaseReview(liveReservation);
		expect(gitIn(root, ["for-each-ref", "--format=%(refname)", "refs/immune-brain/review/"]).trim()).toBe("");
	});

	test("an untracked file alone settles normally", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(join(root, "reviewer-scratch.txt"), "untracked\n");
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(passVerdict(kernel.snapshot)));

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "completed" });
		expect(reviewsOf(kernel)).toHaveLength(1);
	});
});

// --- AC5: a missing profile fails closed ----------------------------------

describe("review profile required", () => {
	test("a material task without review_host stops with one recovery action", async () => {
		const root = reviewRepo(null);
		const kernel = kernelFor(root);
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_profile_required" });
		const recovery = (ready as { recovery_action: string }).recovery_action;
		expect(recovery).toContain("agents.reviewer");
		expect(recovery).not.toContain("presets");
		expect(recovery).not.toContain("lanes.review_host");
		expect(kernel.applied.filter((entry) => entry.role === "qa")).toHaveLength(1);
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test("a configured review_host without its executable fails closed", async () => {
		const root = reviewRepo("claude-code");
		const kernel = kernelFor(root);
		enterHerdr();
		// The reviewer binary must be absent from PATH; the layered config still needs git.
		const bin = scratchDir("bin-no-claude");
		const gitBinary = ROOT_PATH.split(delimiter).map((dir) => join(dir || ".", "git")).find((path) => existsSync(path));
		if (!gitBinary) throw new Error("git is not on PATH");
		symlinkSync(gitBinary, join(bin, "git"));
		process.env.PATH = bin;
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_host_unavailable" });
		const recovery = (ready as { recovery_action: string }).recovery_action;
		expect(recovery).toContain("agents.profiles");
		expect(recovery).not.toContain("lanes.review_host");
		expect(kernel.applied.filter((entry) => entry.role === "qa")).toHaveLength(1);
	});

	test("a routine task completes after QA without a profile", async () => {
		const root = reviewRepo(null);
		const kernel = kernelFor(root, { risk: "routine" });
		expect(await kernel.coordinator.advance(TASK, ctx(root))).toMatchObject({ state: "completed" });
		expect(kernel.applied.map((entry) => entry.role)).toEqual(["qa"]);
	});
});

// --- review-config-invalid: an invalid `agents` table ----------------------

const userConfigPath = () => join(process.env.XDG_CONFIG_HOME!, "immune-brain", "config.json");
/** A user `agents` table binding the reviewer to a profile whose host the user got wrong. */
const invalidAgents = { profiles: { review: { host: "codex" } }, reviewer: "review" };
const validAgents = { profiles: { review: { host: "pi" } }, reviewer: "review" };

describe("invalid agents configuration", () => {
	test("an invalid user agents table names the file and key path instead of review_profile_required (RCI-A1)", async () => {
		const root = reviewRepo(null);
		const kernel = kernelFor(root);
		const cleanup = homeAgents(invalidAgents);
		try {
			const ready = await kernel.coordinator.advance(TASK, ctx(root));
			expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_config_invalid" });
			const failure = ready as { reason: string; recovery_action: string };
			expect(failure.reason).toContain(userConfigPath());
			expect(failure.reason).toContain("agents.profiles.review");
			expect(failure.recovery_action).toContain("agents.profiles.review");
			expect(failure.recovery_action).toContain("advance_assurance");
			// QA stays earned: the same revision resumes once the table is fixed.
			expect(kernel.applied.filter((entry) => entry.role === "qa")).toHaveLength(1);
			expect(reviewsOf(kernel)).toHaveLength(0);
		} finally { cleanup(); }
	});

	test("the same table with a valid host reaches review_ready without warnings (RCI-A1 control)", async () => {
		const root = reviewRepo(null);
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const cleanup = homeAgents(validAgents);
		try {
			const ready = await kernel.coordinator.advance(TASK, ctx(root));
			expect(ready).toMatchObject({ state: "review_ready", review_profile: { host: "pi" } });
			expect(ready).not.toHaveProperty("warnings");
		} finally { cleanup(); }
	});

	test("a project reviewer role still reviews when the user agents table is invalid", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const cleanup = homeAgents(invalidAgents);
		try {
			// The invalid user value counts as unset; the project role resolves on its own.
			const ready = await kernel.coordinator.advance(TASK, ctx(root));
			expect(ready).toMatchObject({ state: "review_ready", review_profile: { host: "pi" } });
		} finally { cleanup(); }
	});
});

// --- AC7: findings verification runs as its own session --------------------

describe("verification CLI stage", () => {
	async function reworkToVerification(root: string) {
		const kernel = kernelFor(root, { revision: true, verifier: true });
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		const review = reviewSessionOf(ready);
		writeFileSync(review.output_path, JSON.stringify(reworkVerdict(kernel.snapshot)));
		const pending = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		return { kernel, review, pending: pending as { state: string; verification_session?: ReviewSessionSpec } };
	}

	test("a verification after a CLI Review runs as one explicit session whose receipt is the bound bytes", async () => {
		const root = reviewRepo();
		const { kernel, review, pending } = await reworkToVerification(root);
		expect(pending.state).toBe("verification_ready");
		const session = pending.verification_session!;
		expect(session.create_command).toMatch(/'create' '--provider' 'herdr' '--cwd' '\S+' '--label' 'verify cli-review-task' '--host' 'pi' '--entry'/);
		expect(session.output_path).not.toBe(review.output_path);
		expect((pending as { verification_command?: string }).verification_command).toBeUndefined();
		expect(kernel.calls.prepareVerification).toBe(0);
		// Still running: the reservation is kept and nothing is applied.
		expect(await kernel.coordinator.submitVerification(TASK, ctx(root))).toMatchObject({ state: "blocked", reason: "verification result pending" });

		writeSlotResult(root, dirname(session.output_path).split("/").pop()!, verificationJsonFor(session));
		const settled = await kernel.coordinator.submitVerification(TASK, ctx(root));
		expect(settled.state).toBe("rework");
		const reviewRound = reviewsOf(kernel).at(-1)!;
		expect(reviewRound.decision).toBe("rework");
		expect(reviewRound.verification).toMatchObject({
			verifier_actor: expect.stringMatching(/^cli-verifier:pi:/), result_sha256: expect.stringMatching(/^sha256:/), model_relation: "same",
		});
		expect(reviewRound.verification).not.toHaveProperty("failure");
		expect(kernel.calls.inspectVerification).toBe(0);
		// A consumed verification releases its session directory with the receipt.
		expect(existsSync(dirname(session.output_path))).toBe(false);
	});

	test("a verifier output that is not the JSON contract keeps every finding and never weakens Review", async () => {
		const root = reviewRepo();
		const { kernel, pending } = await reworkToVerification(root);
		writeFileSync(pending.verification_session!.output_path, "not json\n");
		expect((await kernel.coordinator.submitVerification(TASK, ctx(root))).state).toBe("rework");
		expect(reviewsOf(kernel).at(-1)!.verification).toMatchObject({ failure: "dispatch_failed", verifier_actor: null, result_sha256: null });
	});

	test("a verifier session that stopped without writing its receipt keeps every finding instead of reading as pending", async () => {
		const root = reviewRepo();
		const { kernel, pending } = await reworkToVerification(root);
		const session = pending.verification_session!;
		// The Parent's await recorded that the session ended; no output file exists.
		writeFileSync(join(dirname(session.output_path), "session-await.json"), JSON.stringify({ ok: true, transition: "exited" }));
		expect((await kernel.coordinator.submitVerification(TASK, ctx(root))).state).toBe("rework");
		expect(reviewsOf(kernel).at(-1)!.verification).toMatchObject({ failure: "dispatch_failed", verifier_actor: null });
	});

	test("a verifier session that ended without its receipt names the missing submission and the tab to inspect", () => {
		const root = reviewRepo();
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const cli = new CliReviewHost(wrappedHost(false).host);
		cli.prepareReview({ taskId: TASK, operationId: "op-aborted-verify", root, snapshotPrompt: "brief", maxTurns: 4 });
		const reservation = cli.prepareVerification({
			taskId: TASK, operationId: "op-aborted-verify", prompt: "packet", model: "m", writePacket: writeTestReviewPacket,
		}) as { verification_session: ReviewSessionSpec };
		writeFileSync(join(dirname(reservation.verification_session.output_path), "session-await.json"), JSON.stringify({ ok: true, transition: "exited" }));
		const observed = cli.inspectVerification(reservation as never) as { ok: boolean; release: boolean; reason?: string };
		expect(observed).toMatchObject({ ok: false, release: true });
		expect(observed.reason).toContain("verification_session_aborted");
		expect(observed.reason).toContain("without submitting its receipt");
		expect(observed.reason).toContain("inspect its tab for a denied or failed tool call");
	});

	test("agents roles: the Review profile comes from the reviewer role and the verifier runs on its model", async () => {
		const root = reviewRepo(null);
		const cleanup = homeAgents({
			profiles: { review: { host: "pi", model: "agent-reviewer-m" }, other: { host: "pi", model: "other-m" } },
			reviewer: "review", executor: "other",
		});
		try {
			const { kernel, pending } = await reworkToVerification(root);
			const session = pending.verification_session!;
			expect(session.create_command).toContain("'--model' 'agent-reviewer-m'");
			expect(session.create_command).not.toContain("other-m");
			writeFileSync(session.output_path, verificationJsonFor(session));
			await kernel.coordinator.submitVerification(TASK, ctx(root));
			expect(reviewsOf(kernel).at(-1)!.verification).toMatchObject({ reviewer_model: "agent-reviewer-m", verifier_model: "agent-reviewer-m", model_relation: "same" });
		} finally { cleanup(); }
	});

	test("with neither Herdr nor a local herdr-core a Verification preparation fails closed instead of falling back to a process", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root, { revision: true, verifier: true });
		onPath(fakeReviewer("exit 0"));
		enterHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		writeFileSync(reviewSessionOf(ready).output_path, JSON.stringify(reworkVerdict(kernel.snapshot)));
		localCore("down", fakeReviewer("exit 0"));
		leaveHerdr();

		// The stage itself refuses: no temp directory, no hidden `--print` process.
		expect(() => kernel.cli.prepareVerification({ taskId: TASK, operationId: "op-outside-herdr", prompt: "p", model: "m", writePacket: writeTestReviewPacket }))
			.toThrow(expect.objectContaining({ code: "review_transport_unavailable" }) as never);

		// So the round keeps every finding and approves nothing.
		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled.state).toBe("rework");
		expect(reviewsOf(kernel)).toHaveLength(1);
		expect(reviewsOf(kernel).at(-1)!.verification).toMatchObject({ failure: "dispatch_failed", verifier_actor: null, result_sha256: null });
	});

	test("a verification that follows no CLI Review still goes to the wrapped Host", () => {
		const { host, calls } = wrappedHost(true);
		const cli = new CliReviewHost(host);
		const reservation = cli.prepareVerification({ taskId: "other", operationId: "op-1", prompt: "p", model: "m", writePacket: writeTestReviewPacket });
		expect(reservation.verification_command).toBeUndefined();
		expect(reservation.verification_session).toBeUndefined();
		expect(calls.prepareVerification).toBe(1);
		expect(cli.inspectVerification(reservation)).toMatchObject({ ok: false, release: true });
		expect(calls.inspectVerification).toBe(1);
	});
});

// --- S3 AC1/AC2: the composition root's default ----------------------------

/** The Claude composition root is where the dispatch default is read (D8). */
const ROOT_ENV = { CLAUDE_CODE_VERSION: "2.1.236", CLAUDE_CODE_PERMISSION_MODE: "manual", HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w-parent" };

async function claudeAdvance(
	root: string,
	env: Record<string, string | undefined>,
	risk: Risk = "material",
): Promise<{ state: string; review_session?: ReviewSessionSpec; review_profile?: { host: string; model?: string }; agent_params?: unknown; code?: string; recovery_action?: string }> {
	const fixture = fixtureFor(root, { risk });
	const runtime = new ClaudeRuntime({ cwd: root, env, ports: fixture.ports, authorityOverrides: fixture.ports as never });
	return await runtime.advance(TASK) as never;
}

describe("default cli dispatch", () => {
	test("an unset environment reserves the project's CLI reviewer as one explicit session", async () => {
		const root = reviewRepo("pi:model-x");
		onPath(fakeReviewer("exit 0"));
		const ready = await claudeAdvance(root, ROOT_ENV);

		expect(ready).toMatchObject({ state: "review_ready", review_profile: { host: "pi", model: "model-x" } });
		// One explicit session, not a dispatch list: the Parent creates, awaits and stops it.
		const session = reviewSessionOf(ready);
		expect(session.create_command).toContain("'--host' 'pi'");
		expect(session.create_command).toContain("'--model' 'model-x'");
		expect(session.create_command).toContain("authority-review");
		expect(session.await_command).toContain("'await'");
		expect(ready).not.toHaveProperty("review_command");
		expect(ready).not.toHaveProperty("agent_params");
	});
});

// --- S4 AC4: the CLI is the only authority Review path (D11) --------------

/**
 * The retired switch, spelled so no live source names it: S4 deletes it, and a
 * value an operator still has exported must not re-enable an Agent dispatch.
 */
const RETIRED_SWITCH = ["IMMUNE_BRAIN", "REVIEW", "DISPATCH"].join("_");

const piAdvance = async (root: string, env: Record<string, string | undefined>, risk: Risk = "material") => {
	const fixture = fixtureFor(root, { risk });
	const runtime = new PiRuntime({ cwd: root, env, ports: fixture.ports, authorityOverrides: fixture.ports as never });
	return await runtime.advance(TASK) as never;
};

const antigravityAdvance = async (root: string, env: Record<string, string | undefined>, risk: Risk = "material") => {
	const fixture = fixtureFor(root, { risk });
	const runtime = new AntigravityRuntime({ cwd: root, env, ports: fixture.ports, authorityOverrides: fixture.ports as never });
	return await runtime.advance(TASK) as never;
};

describe("cli only dispatch", () => {
	test("the retired switch value leaves the CLI dispatch and no Agent parameters on every composition root", async () => {
		const root = reviewRepo("pi:model-x");
		onPath(fakeReviewer("exit 0"));
		const env = { ...ROOT_ENV, [RETIRED_SWITCH]: "subagent" };
		for (const ready of [await piAdvance(root, env), await claudeAdvance(root, env), await antigravityAdvance(root, env)]) {
			expect(ready).toMatchObject({ state: "review_ready", review_profile: { host: "pi", model: "model-x" } });
			expect(reviewSessionOf(ready).create_command).toContain("--provider' 'herdr'");
			expect(ready).not.toHaveProperty("agent_params");
		}
	});
});

describe("default profile required", () => {
	test("an unset environment without lanes.review_host stops with one recovery action", async () => {
		const root = reviewRepo(null);
		onPath(fakeReviewer("exit 0"));
		const ready = await claudeAdvance(root, ROOT_ENV);

		expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_profile_required" });
		expect(typeof ready.recovery_action).toBe("string");
		expect(ready.recovery_action).toContain("agents.reviewer");
		expect(ready.recovery_action).not.toContain("presets");
	});

	test("a routine task completes after QA without a profile", async () => {
		const root = reviewRepo(null);
		onPath(fakeReviewer("exit 0"));
		expect((await claudeAdvance(root, ROOT_ENV, "routine")).state).toBe("completed");
	});
});

// --- Spec explicit-port-review-session D1/D2/D3: the explicit session ------

describe("explicit review session", () => {
	test("with neither Herdr nor a local herdr-core any Review fails closed with one same-Host recovery action, after QA", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		localCore("down", fakeReviewer("exit 0"));
		leaveHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_transport_unavailable" });
		const recovery = (ready as { recovery_action: string }).recovery_action;
		expect(recovery).toContain("Herdr");
		expect(recovery).toContain("herdr-core");
		// The retired process fallback is never offered again.
		expect(recovery).not.toContain("lanes.review_transport");
		expect(recovery).not.toContain("process");
		// QA stays earned: the round resumes from it once the Host is inside Herdr.
		expect(kernel.applied.filter((entry) => entry.role === "qa")).toHaveLength(1);
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test("inside Herdr the reviewer runs as an explicit session whose result-slot JSON settles the Review", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		const verdict = passVerdict(kernel.snapshot);
		const state = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { state: string; review_session?: ReviewSessionSpec; review_command?: string; review_profile?: { host?: string } };

		expect(ready.state).toBe("review_ready");
		expect(ready).not.toHaveProperty("review_command");
		expect(ready.review_profile).toMatchObject({ host: "pi" });
		const session = ready.review_session!;
		expect(session.create_command).toMatch(/bin\/imm-kernel' 'session' 'create' '--provider' 'herdr' '--cwd' '\S+' '--label' 'review cli-review-task' '--host' 'pi' '--entry' /);
		// `await` copies its result beside the receipt atomically, so a stopped session is told from a running one.
		expect(session.await_command).toMatch(/'await' '--provider' 'herdr' '<handle>' '--await-out' '\S+\/session-await\.json'$/);
		// A startup dialog holds the entry back; resume submits it in the same session, before the Host arguments.
		expect(session.resume_command).toBe(session.create_command.replace(" '--' ", " '--resume' '<handle>' '--' "));
		expect(session.stop_command).toMatch(/'stop' '--provider' 'herdr' '<handle>'$/);
		// The receipt channel is one JSON file in the task's ignored result slot.
		expect(session.output_path.endsWith(".json")).toBe(true);
		const slot = dirname(session.output_path);
		expect(realpathSync(slot)).toBe(join(realpathSync(root), ".imm/state/sessions", `review-${(ready as { operation_id?: string }).operation_id}`));
		expect(readFileSync(join(dirname(slot), ".gitignore"), "utf8").trim()).toBe("*");

		// A session that has not written its file retains the reservation and names the wait.
		const pending = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(pending).toMatchObject({ state: "blocked" });
		const recovery = (pending as { reason: string; recovery_action: string });
		for (const text of [recovery.reason, recovery.recovery_action]) {
			expect(text).toContain("await");
			expect(text).not.toContain("submit_review again");
		}

		const created = runSessionVerb(session.create_command);
		writeFileSync(session.output_path, `${JSON.stringify(verdict)}\n`);
		expect(runSessionVerb(session.await_command, String(created.handle))).toMatchObject({ ok: true });

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "completed" });
		expect(reviewsOf(kernel)).toHaveLength(1);
		expect(reviewsOf(kernel)[0]).toMatchObject({ decision: "pass", verdictSha256: digestOfReviewerBytes(`${JSON.stringify(verdict)}\n`) });
		const herdr = JSON.parse(readFileSync(state, "utf8"));
		expect(herdr.calls.map((call: string[]) => call.slice(0, 2).join(" "))).toContain("agent start");
		expect(herdr.calls.some((call: string[]) => call[0] === "pane" && call[1] === "run")).toBe(false);
	});

	test("a failed round keeps the session open and runs no stop", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		const state = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { review_session?: ReviewSessionSpec };
		const session = ready.review_session!;
		writeFileSync(session.output_path, "not json\n");

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		expect((settled as { reason: string }).reason).toContain("review_output_invalid");
		expect(settled).not.toHaveProperty("stop_command");
		expect(settled).not.toHaveProperty("session_stopped");
		expect(kernel.coordinator.active(TASK)).toBeNull();
		expect(reviewsOf(kernel)).toHaveLength(0);
		// Preparation launches nothing itself (BR-OUT-1), and a failed round runs no stop.
		expect(JSON.parse(readFileSync(state, "utf8")).calls ?? []).toEqual([]);
	});

	test("after a consumed receipt submit_review closes the single round automatically (S3-A2)", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		const verdict = reworkVerdict(kernel.snapshot);
		const state = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { review_session?: ReviewSessionSpec };
		const session = ready.review_session!;
		const created = runSessionVerb(session.create_command);
		writeFileSync(session.output_path, `${JSON.stringify(verdict)}\n`);
		runSessionVerb(session.await_command, String(created.handle));
		const consumed = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(consumed).toMatchObject({ state: "rework", session_stopped: true });
		expect(consumed).not.toHaveProperty("stop_command");
		const panes = Object.values(JSON.parse(readFileSync(state, "utf8")).panes) as Array<{ closed: boolean }>;
		expect(panes.every((pane) => pane.closed)).toBe(true);
	});

	test("a session that stopped without writing its receipt ends the round instead of reading as still running", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		const state = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { review_session?: ReviewSessionSpec };
		const session = ready.review_session!;
		const created = runSessionVerb(session.create_command);
		// The agent goes idle without writing output_path; the Parent's await returns.
		expect(runSessionVerb(session.await_command, String(created.handle))).toMatchObject({ ok: true, transition: "changed" });

		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "blocked" });
		expect((settled as { reason: string }).reason).toContain("review_session_aborted");
		expect((settled as { reason: string }).reason).not.toContain("still running");
		// D8: the reason names the missing receipt and the tab to inspect first.
		expect((settled as { reason: string }).reason).toContain("without submitting its receipt");
		expect((settled as { reason: string }).reason).toContain("inspect its tab for a denied or failed tool call");
		expect(settled).not.toHaveProperty("stop_command");
		// The reservation is released, so the next advance prepares a fresh round; the tab is left open.
		expect(kernel.coordinator.active(TASK)).toBeNull();
		expect(reviewsOf(kernel)).toHaveLength(0);
		const panes = Object.values(JSON.parse(readFileSync(state, "utf8")).panes) as Array<{ closed: boolean }>;
		expect(panes.some((pane) => !pane.closed)).toBe(true);
	});

	test("a session blocked on a dialog keeps the round open and points at the user instead of aborting", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { review_session?: ReviewSessionSpec };
		const session = ready.review_session!;
		// A startup dialog (workspace trust) ends the await with `changed` to `blocked`.
		writeFileSync(join(dirname(session.output_path), "session-await.json"), JSON.stringify({ ok: true, transition: "changed", state: "blocked" }));

		const pending = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect((pending as { reason: string }).reason).toContain("blocked on a dialog");
		expect((pending as { reason: string }).reason).not.toContain("review_session_aborted");
		expect(kernel.coordinator.active(TASK)).not.toBeNull();
	});

	test("with neither Herdr nor a local herdr-core the transport is refused before the reviewer executable is looked up", async () => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		localCore("down", scratchDir("empty-path"));
		leaveHerdr();
		const ready = await kernel.coordinator.advance(TASK, ctx(root));
		expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_transport_unavailable" });
		expect((ready as { recovery_action: string }).recovery_action).toContain("Herdr");
	});

});

// --- Spec review-transport-herdr-core D1: transport selection --------------

describe("review transport selection", () => {
	type Environment = "herdr" | "herdr-empty-workspace" | "herdr-app" | "bare";
	function enter(environment: Environment): void {
		leaveHerdr();
		if (environment === "herdr" || environment === "herdr-empty-workspace") enterHerdr();
		if (environment === "herdr-empty-workspace") process.env.HERDR_WORKSPACE_ID = "";
		if (environment === "herdr-app") process.env.HC_TERMINAL_ID = "t33";
	}
	const verbs = (session: ReviewSessionSpec) => [session.create_command, session.resume_command, session.await_command, session.stop_command];
	const probes = (state: string) => ((JSON.parse(readFileSync(state, "utf8")) as { calls?: string[][] }).calls ?? []);

	/** Both preparations of one round: the Review session and its findings Verification session. */
	function prepareBoth(root: string): ReviewSessionSpec[] {
		const cli = new CliReviewHost(wrappedHost(false).host);
		const review = cli.prepareReview({ taskId: TASK, operationId: "op-transport", root, snapshotPrompt: "brief", maxTurns: 4 }) as { review_session: ReviewSessionSpec };
		const verification = cli.prepareVerification({ taskId: TASK, operationId: "op-transport", prompt: "packet", model: "m", writePacket: writeTestReviewPacket }) as { verification_session: ReviewSessionSpec };
		return [review.review_session, verification.verification_session];
	}

	test.each([
		["inside Herdr TUI, even with a reachable core", "herdr", "herdr"],
		["inside Herdr.app", "herdr-app", "herdr-core"],
		["in a plain terminal with a reachable core", "bare", "herdr-core"],
	] as const)("%s Review and Verification sessions name --provider %s", (_name, environment, provider) => {
		const root = reviewRepo();
		const state = localCore("up", fakeReviewer("exit 0"));
		enter(environment);
		const sessions = prepareBoth(root);
		for (const session of sessions) {
			for (const command of verbs(session)) {
				expect(command).toContain(`'session' '${command === session.create_command || command === session.resume_command ? "create" : command === session.stop_command ? "stop" : "await"}' '--provider' '${provider}' `);
				expect(command).not.toContain(`'--provider' '${provider === "herdr" ? "herdr-core" : "herdr"}'`);
			}
		}
		expect(sessions[0]!.create_command).toMatch(new RegExp(`bin/imm-kernel' 'session' 'create' '--provider' '${provider}' '--cwd' '\\S+' '--label' 'review cli-review-task' '--host' 'pi' '--entry' `));
		expect(sessions[1]!.create_command).toMatch(new RegExp(`'create' '--provider' '${provider}' '--cwd' '\\S+' '--label' 'verify cli-review-task' '--host' 'pi' '--entry'`));
		// Herdr TUI runs no herdr-core probe; elsewhere each preparation probes once.
		expect(probes(state).length > 0).toBe(provider === "herdr-core");
	});

	test("inside Herdr TUI the commands are byte-identical to the herdr-core ones but for the provider", () => {
		const root = reviewRepo();
		localCore("up", fakeReviewer("exit 0"));
		enter("herdr");
		const [herdr] = prepareBoth(root);
		const rootCore = reviewRepo();
		enter("bare");
		const [core] = prepareBoth(rootCore);
		const normalized = (session: ReviewSessionSpec, at: string) => verbs(session).map((command) => command.replaceAll(realpathSync(at), "<root>").replaceAll(at, "<root>"));
		expect(normalized(core!, rootCore).map((command) => command.replaceAll("'--provider' 'herdr-core'", "'--provider' 'herdr'")))
			.toEqual(normalized(herdr!, root));
	});

	test.each([
		["inside Herdr with an empty workspace and the core down", "herdr-empty-workspace", "down"],
		["with no Herdr variables and the core down", "bare", "down"],
		["with no Herdr variables and no hc on PATH", "bare", "absent"],
	] as const)("%s Review fails closed naming Herdr and herdr-core, QA retained", async (_name, environment, core) => {
		const root = reviewRepo();
		const kernel = kernelFor(root);
		localCore(core, fakeReviewer("exit 0"));
		enter(environment);
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { state: string; code?: string; reason?: string; recovery_action?: string };
		expect(ready).toMatchObject({ state: "review_preparation_failed", code: "review_transport_unavailable" });
		for (const text of [ready.reason!, ready.recovery_action!]) {
			expect(text).toContain("Herdr");
			expect(text).toContain("herdr-core");
		}
		expect(kernel.applied.filter((entry) => entry.role === "qa")).toHaveLength(1);
		expect(reviewsOf(kernel)).toHaveLength(0);
	});

	test.each([
		["inside Herdr with an empty workspace and the core down", "herdr-empty-workspace", "down"],
		["with no Herdr variables and the core down", "bare", "down"],
		["with no Herdr variables and no hc on PATH", "bare", "absent"],
	] as const)("%s Verification preparation fails closed naming Herdr and herdr-core", (_name, environment, core) => {
		const root = reviewRepo();
		const cli = new CliReviewHost(wrappedHost(false).host);
		localCore("up", fakeReviewer("exit 0"));
		enter("herdr");
		cli.prepareReview({ taskId: TASK, operationId: "op-transport", root, snapshotPrompt: "brief", maxTurns: 4 });
		localCore(core, fakeReviewer("exit 0"));
		enter(environment);
		let refused: { code?: string; message?: string; recovery_action?: string } | undefined;
		try {
			cli.prepareVerification({ taskId: TASK, operationId: "op-transport", prompt: "p", model: "m", writePacket: writeTestReviewPacket });
		} catch (error) { refused = error as typeof refused; }
		expect(refused).toMatchObject({ code: "review_transport_unavailable" });
		expect(String(refused!.message)).toContain("Herdr");
		expect(String(refused!.message)).toContain("herdr-core");
		expect(String(refused!.recovery_action)).toContain("herdr-core");
	});
});

// --- Spec D1/D3: the session's Host arguments and profile -------------------

describe("explicit session launch arguments", () => {

	test("claude-code keeps the read-only reviewer boundary and allows only the receipt tool", () => {
		const argv = sessionHostArguments({ host: "claude-code", model: "m", effort: "high" }, {});
		// Hooks off, so no user rewrite (`rtk git ...`) escapes the git allowlist (#426 F11).
		expect(argv[argv.indexOf("--settings") + 1]).toBe(CLAUDE_REVIEW_SETTINGS);
		expect(JSON.parse(CLAUDE_REVIEW_SETTINGS)).toMatchObject({ disableAllHooks: true });
		// No Write tool: a Lane worktree lives under `.git/`, where Claude Code refuses an agent write (D5).
		expect(argv[argv.indexOf("--tools") + 1]).toBe("Read,Grep,Glob,Bash");
		expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("dontAsk");
		// Variadic allowlist: the git rules, then the one receipt tool, then the next flag.
		const allowed = argv.slice(argv.indexOf("--allowedTools") + 1, argv.indexOf("--permission-mode"));
		expect(allowed).toEqual([...REVIEW_GIT_ALLOWED_TOOLS, SESSION_RESULT_ALLOWED_TOOL]);
		expect(SESSION_RESULT_ALLOWED_TOOL).toBe("mcp__plugin_immune-brain_immune-brain__submit_session_result");
		// D6: the reviewer may search the revision, not only read individual files.
		expect(allowed).toContain("Bash(git grep:*)");
		expect(allowed).toContain("Bash(git --no-pager grep:*)");
		expect(allowed.filter((rule) => !rule.startsWith("Bash(git "))).toEqual([SESSION_RESULT_ALLOWED_TOOL]);
		expect(argv.join(" ")).not.toContain("Edit(");
		// The slot lives inside the task cwd, so no extra directory is granted.
		expect(argv).not.toContain("--add-dir");
		expect(argv[argv.indexOf("--model") + 1]).toBe("m");
		expect(argv[argv.indexOf("--effort") + 1]).toBe("high");
		expect(argv).not.toContain("--print");
	});

	test("pi keeps extensions, skills, and MCP and narrows tools (ADR 0044 amendment) with authority-review contract prompt, and antigravity carries only the profile's model and effort (#456)", () => {
		const promptPath = resolveAuthorityReviewPromptPath();
		expect(existsSync(promptPath)).toBe(true);
		expect(sessionHostArguments({ host: "pi", model: "m", effort: "high" }, {}))
			.toEqual(["--tools", "read,grep,find,ls,bash,write", "--model", "m", "--thinking", "high"]);
		expect(sessionHostArguments({ host: "antigravity", model: "m", effort: "high" }, {}))
			.toEqual(["--model", "m", "--effort", "high"]);
		expect(sessionHostArguments({ host: "pi" }, { model: "verifier-m" }))
			.toEqual(["--tools", "read,grep,find,ls,bash,write", "--model", "verifier-m"]);
		// A host with no configured model keeps its own default; the sentinel is never a model flag.
		expect(sessionHostArguments({ host: "pi" }, { model: "host-default" }))
			.toEqual(["--tools", "read,grep,find,ls,bash,write"]);
		expect(sessionHostArguments({ host: "claude-code" }, { model: "host-default" })).not.toContain("--model");
		expect(sessionHostArguments({ host: "claude-code" }, { pluginDir: "/plugin" })).toContain("--plugin-dir");
	});

	test("each Host's entry names its own receipt channel", () => {
		const binary = { "claude-code": "claude", pi: "pi", antigravity: "agy" } as const;
		enterHerdr();
		for (const host of ["claude-code", "pi", "antigravity"] as const) {
			const root = reviewRepo(host);
			onPath(fakeReviewer("exit 0", binary[host]));
			const reservation = new CliReviewHost(wrappedHost(false).host)
				.prepareReview({ taskId: TASK, operationId: `op-entry-${host}`, root, snapshotPrompt: "brief", maxTurns: 4 }) as { review_session: ReviewSessionSpec };
			const session = reservation.review_session;
			const slotId = dirname(session.output_path).split("/").pop()!;
			if (host === "pi") {
				// Pi keeps its own `write` tool, so its entry still names the slot's file.
				expect(session.create_command).toContain(`Write the one JSON object you owe to ${session.output_path}`);
			} else {
				expect(session.create_command).toContain(`submit_session_result with slot_id "${slotId}"`);
				expect(session.create_command).toContain("Create no file");
			}
		}
	});

	test("the entry names a slot-local copy of the authority-review contract, readable under dontAsk", () => {
		enterHerdr();
		const root = reviewRepo("claude-code");
		onPath(fakeReviewer("exit 0", "claude"));
		const reservation = new CliReviewHost(wrappedHost(false).host)
			.prepareReview({ taskId: TASK, operationId: "op-contract-copy", root, snapshotPrompt: "brief", maxTurns: 4 }) as { review_session: ReviewSessionSpec };
		const session = reservation.review_session;
		const contract = join(dirname(session.output_path), "authority-review.md");
		expect(session.create_command).toContain(contract);
		expect(readFileSync(contract, "utf8")).toBe(readFileSync(resolveAuthorityReviewPromptPath(), "utf8"));
	});

	test("a claude-code verification session carries --plugin-dir like the Review reservation", () => {
		enterHerdr();
		const root = reviewRepo("claude-code");
		onPath(fakeReviewer("exit 0", "claude"));
		const cli = new CliReviewHost(wrappedHost(false).host);
		const review = cli.prepareReview({ taskId: TASK, operationId: "op-verify-entry", root, snapshotPrompt: "brief", maxTurns: 4 }) as { review_session: ReviewSessionSpec };
		expect(review.review_session.create_command).toContain("--plugin-dir");
		const verification = cli.prepareVerification({
			taskId: TASK, operationId: "op-verify-entry", prompt: "packet", model: "m", writePacket: writeTestReviewPacket,
		}) as { verification_session: ReviewSessionSpec };
		const session = verification.verification_session;
		expect(session.create_command).toContain("--plugin-dir");
		expect(session.create_command).toContain("'--tools' 'Read,Grep,Glob,Bash'");
		expect(session.create_command).toContain(`submit_session_result with slot_id "${dirname(session.output_path).split("/").pop()}"`);
	});

	test("the configured reviewer resolves its profile host without transport field", () => {
		const profile = resolveReviewProfile(reviewRepo("pi"));
		expect(profile).toMatchObject({ host: "pi" });
		expect(profile).not.toHaveProperty("transport");
	});

	test("idle termination without a receipt reports session_idle_without_result with sanitized bounded output tail and zero resend (S4-AC1)", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		const state = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { review_session?: ReviewSessionSpec };
		const session = ready.review_session!;
		const created = runSessionVerb(session.create_command);
		const slotDir = dirname(session.output_path);
		writeFileSync(
			join(slotDir, "session-await.json"),
			JSON.stringify({ ok: true, transition: "changed", state: "idle", output_tail: `\u001b[31m${"a".repeat(700)}\u001b[0m TAIL_FROM_RECORD` }),
		);
		const fromRecord = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(fromRecord).toMatchObject({ state: "blocked" });
		const recordReason = (fromRecord as { reason: string }).reason;
		expect(recordReason).toContain("review_session_aborted");
		expect(recordReason).toContain("session_idle_without_result");
		expect(recordReason).toContain("TAIL_FROM_RECORD");
		expect(recordReason).not.toContain("\u001b");
		const tailMatch = /output_tail=(".*")$/.exec(recordReason);
		expect(tailMatch).not.toBeNull();
		expect((JSON.parse(tailMatch![1]!) as string).length).toBeLessThanOrEqual(512);
		const panes = Object.values(JSON.parse(readFileSync(state, "utf8")).panes) as Array<{ prompts: string[] }>;
		expect(panes[0]!.prompts).toHaveLength(1);

		// Also falls back to sibling session-output.txt and stays absent on plain exited transitions.
		onPath(fakeReviewer("exit 0"));
		const cli = new CliReviewHost(wrappedHost(false).host);
		cli.prepareReview({ taskId: TASK, operationId: "op-idle-file", root, snapshotPrompt: "brief", maxTurns: 4 });
		const verification = cli.prepareVerification({
			taskId: TASK, operationId: "op-idle-file", prompt: "packet", model: "m", writePacket: writeTestReviewPacket,
		}) as { verification_session: ReviewSessionSpec };
		const vDir = dirname(verification.verification_session.output_path);
		writeFileSync(join(vDir, "session-await.json"), JSON.stringify({ ok: true, transition: "changed", state: "idle" }));
		writeFileSync(join(vDir, "session-output.txt"), "\u001b[33mSIBLING_OUTPUT_TAIL\u001b[0m\n");
		const fromSibling = cli.inspectVerification(verification as never) as { ok: boolean; release: boolean; reason?: string };
		expect(fromSibling).toMatchObject({ ok: false, release: true });
		expect(fromSibling.reason).toContain("verification_session_aborted");
		expect(fromSibling.reason).toContain("session_idle_without_result");
		expect(fromSibling.reason).toContain("SIBLING_OUTPUT_TAIL");

		const cliExited = new CliReviewHost(wrappedHost(false).host);
		cliExited.prepareReview({ taskId: TASK, operationId: "op-exited-plain", root, snapshotPrompt: "brief", maxTurns: 4 });
		const vExited = cliExited.prepareVerification({
			taskId: TASK, operationId: "op-exited-plain", prompt: "packet", model: "m", writePacket: writeTestReviewPacket,
		}) as { verification_session: ReviewSessionSpec };
		writeFileSync(join(dirname(vExited.verification_session.output_path), "session-await.json"), JSON.stringify({ ok: true, transition: "exited" }));
		const exitedObs = cliExited.inspectVerification(vExited as never) as { reason?: string };
		expect(exitedObs.reason).toContain("verification_session_aborted");
		expect(exitedObs.reason).not.toContain("session_idle_without_result");
	});

	test("captureReviewFacts separates derived-files.json & linguist-generated outputs into derived_paths while keeping undeclared files in source_paths (S5-AC1)", () => {
		const setupRepo = (withRiskFloor: boolean) => {
			const root = scratchDir(withRiskFloor ? "derived-rf" : "derived-norf");
			const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
			git("init", "-q");
			git("config", "user.name", "test");
			git("config", "user.email", "test@example.com");
			mkdirSync(join(root, "docs/agents"), { recursive: true });
			mkdirSync(join(root, "dist"), { recursive: true });
			mkdirSync(join(root, "gen"), { recursive: true });
			mkdirSync(join(root, "src"), { recursive: true });
			if (withRiskFloor) {
				mkdirSync(join(root, ".imm"), { recursive: true });
				writeFileSync(join(root, ".imm/risk-floor.json"), `${JSON.stringify({ contract: "assurance_kernel/risk_floor/v1" })}\n`);
			}
			writeFileSync(
				join(root, "docs/agents/derived-files.json"),
				`${JSON.stringify({
					contract: "immune_brain/derived_files/v1",
					entries: [{
						id: "bundle",
						sources: ["src/**"],
						outputs: ["dist/bundle.mjs"],
						generate: { executable: "bun", argv: ["scripts/build.ts"] },
						check: { executable: "bun", argv: ["scripts/build.ts", "--check"] },
					}],
				}, null, 2)}\n`,
			);
			writeFileSync(join(root, ".gitattributes"), "gen/** linguist-generated=true\n");
			writeFileSync(join(root, "src/app.ts"), "export const v = 1;\n");
			writeFileSync(join(root, "dist/bundle.mjs"), "// v1\n");
			writeFileSync(join(root, "dist/undeclared.min.js"), "// u1\n");
			writeFileSync(join(root, "gen/attr-only.txt"), "g1\n");
			git("add", "-A");
			git("commit", "-qm", "base");
			const baseHead = git("rev-parse", "HEAD");

			writeFileSync(join(root, "src/app.ts"), "export const v = 2;\n");
			writeFileSync(join(root, "dist/bundle.mjs"), "// v2\n");
			writeFileSync(join(root, "dist/undeclared.min.js"), "// u2\n");
			writeFileSync(join(root, "gen/attr-only.txt"), "g2\n");
			git("add", "-A");
			const scope = ["dist/bundle.mjs", "dist/undeclared.min.js", "gen/attr-only.txt", "src/app.ts"];
			const snap = captureGitTaskRevisionSnapshot(root, scope, baseHead, "derived-task");
			const diffHash = `sha256:${createHash("sha256").update(JSON.stringify(snap)).digest("hex")}`;
			const facts = captureReviewFacts(root, {
				taskId: "derived-task",
				baseHead,
				scopeHint: scope,
				expectedDiffHash: diffHash,
				outcomes: { A1: { status: "passed", summary: "ok" } },
			});
			const brief = buildReviewBrief(
				{
					contract: "assurance_kernel/assurance_snapshot/v2",
					task_id: "derived-task",
					run_id: "run-1",
					role: "review",
					record_revision: "rec-1",
					workspace_revision: "ws-1",
					intent_revision: 1,
					intent_content_hash: "sha256:intent",
					diff_hash: diffHash,
					lifecycle: "active",
					artifact_state: "frozen",
					risk: "material",
					fresh_acceptance_ids: ["A1"],
					missing_acceptance_ids: [],
					stale_attestation_ids: [],
					acceptance: [{ id: "A1", assertion: "bundle updated", verification: "{}" }],
					dirty_files: facts.changed_paths,
					review_revision: {
						contract: "assurance_kernel/review_revision_identity/v2",
						base_head: baseHead,
						review_commit: facts.revision.review_commit,
					},
					root,
				},
				facts,
			);
			return { facts, brief };
		};

		const withFloor = setupRepo(true);
		expect(withFloor.facts.risk_floor_present).toBe(true);
		expect(withFloor.facts.declared_derived_paths).toEqual(["dist/bundle.mjs"]);
		expect(withFloor.facts.derived_paths).toEqual(["dist/bundle.mjs", "gen/attr-only.txt"]);
		expect(withFloor.facts.source_paths).toEqual(["dist/undeclared.min.js", "src/app.ts"]);
		expect(withFloor.brief).toContain("Risk floor declaration (.imm/risk-floor.json): present.");
		expect(withFloor.brief).toContain('Derived paths (2): ["dist/bundle.mjs","gen/attr-only.txt"].');
		expect(withFloor.brief).toContain('Source paths (2): ["dist/undeclared.min.js","src/app.ts"].');
		expect(withFloor.brief).toContain("declared derived-bundle proof");

		const withoutFloor = setupRepo(false);
		expect(withoutFloor.facts.risk_floor_present).toBe(false);
		expect(withoutFloor.brief).toContain("Risk floor declaration (.imm/risk-floor.json): absent.");
	});
});

describe("S3-A2: single-step run_command and auto-stop session lifecycle", () => {
	test("review_session and verification_session expose run_command writing meta/await, auto-stop on consumed submit, leave failed sessions open, and preserve verdict on stop failure", async () => {
		const root = reviewRepo("pi");
		const kernel = kernelFor(root);
		const state = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const ready = await kernel.coordinator.advance(TASK, ctx(root)) as { review_session?: ReviewSessionSpec };
		const session = ready.review_session!;
		expect(session.run_command).toBeDefined();
		expect(session.run_command).toContain("'--meta-out'");
		expect(session.run_command).toContain("'--await-out'");

		// Write pass receipt and run single-step run_command.
		const pass = passVerdict(kernel.snapshot);
		writeFileSync(session.output_path, `${JSON.stringify(pass)}\n`);
		const runOut = runSessionVerb(session.run_command!);
		expect(runOut).toMatchObject({ ok: true, transition: "changed", entry_submitted: true });
		const metaPath = join(dirname(session.output_path), "session-meta.json");
		expect(JSON.parse(readFileSync(metaPath, "utf8"))).toMatchObject({ provider: "herdr", handle: runOut.handle });
		expect(JSON.parse(readFileSync(join(dirname(session.output_path), "session-await.json"), "utf8"))).toMatchObject({ ok: true });

		// Consumed submit_review auto-stops the session with session_stopped: true.
		const settled = await submitMediatedReview(kernel.coordinator, ctx(root), TASK, undefined, () => kernel.cli.inspectReview(TASK));
		expect(settled).toMatchObject({ state: "completed", session_stopped: true });
		const panes = Object.values(JSON.parse(readFileSync(state, "utf8")).panes) as Array<{ closed: boolean }>;
		expect(panes.every((pane) => pane.closed)).toBe(true);

		// Auto-stop failure preserves the settled verdict and returns session_stopped: false + fallback stop_command.
		const failStopRoot = reviewRepo("pi");
		const failKernel = kernelFor(failStopRoot);
		enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const failReady = await failKernel.coordinator.advance(TASK, ctx(failStopRoot)) as { review_session?: ReviewSessionSpec };
		const failSession = failReady.review_session!;
		writeFileSync(failSession.output_path, `${JSON.stringify(passVerdict(failKernel.snapshot))}\n`);
		// Record a non-existent handle in session-meta.json so session stop exits nonzero.
		writeFileSync(join(dirname(failSession.output_path), "session-meta.json"), JSON.stringify({ provider: "herdr", handle: "herdr:nonexistent-pane" }));
		const settledStopFailed = await submitMediatedReview(failKernel.coordinator, ctx(failStopRoot), TASK, undefined, () => failKernel.cli.inspectReview(TASK));
		expect(settledStopFailed).toMatchObject({ state: "completed", session_stopped: false, stop_command: failSession.stop_command });

		// Verification session also exposes run_command and auto-stops on consumed submit_verification.
		const verRoot = reviewRepo("pi");
		const verKernel = kernelFor(verRoot, { revision: true, verifier: true });
		const verState = enterHerdr();
		onPath([fakeReviewer("exit 0"), join(__dirname, "fixtures/fake-herdr")].join(":"));
		const vAdv = await verKernel.coordinator.advance(TASK, ctx(verRoot));
		const vRevSession = reviewSessionOf(vAdv);
		writeFileSync(vRevSession.output_path, JSON.stringify(reworkVerdict(verKernel.snapshot)));
		const pendingVer = await submitMediatedReview(verKernel.coordinator, ctx(verRoot), TASK, undefined, () => verKernel.cli.inspectReview(TASK)) as { state: string; verification_session?: ReviewSessionSpec };
		expect(pendingVer.state).toBe("verification_ready");
		const vSession = pendingVer.verification_session!;
		expect(vSession.run_command).toContain("'--meta-out'");
		expect(vSession.run_command).toContain("'--await-out'");
		const vRunOut = runSessionVerb(vSession.run_command!);
		expect(vRunOut).toMatchObject({ ok: true, entry_submitted: true });
		writeSlotResult(verRoot, dirname(vSession.output_path).split("/").pop()!, verificationJsonFor(vSession));
		const settledVer = await verKernel.coordinator.submitVerification(TASK, ctx(verRoot));
		expect(settledVer).toMatchObject({ state: "rework", session_stopped: true });
		expect(settledVer).not.toHaveProperty("stop_command");
		const vPanes = Object.values(JSON.parse(readFileSync(verState, "utf8")).panes) as Array<{ closed: boolean }>;
		expect(vPanes.every((pane) => pane.closed)).toBe(true);
	});

	test("S3: checked-in Claude MCP bundle matches runtime sources via build-claude-plugin.ts --check", () => {
		const result = spawnSync(process.execPath, ["scripts/build-claude-plugin.ts", "--check"], {
			cwd: resolve(import.meta.dir, ".."),
			encoding: "utf8",
		});
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("claude plugin bundle is current");
	});
});
