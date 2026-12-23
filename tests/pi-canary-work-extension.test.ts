import { installCliReviewer, runReservedReview } from "./helpers/cli-reviewer";
import { EXIT_TASK, HUMAN_EXIT_SCENES, humanExitRoot } from "./helpers/human-exit-scenes";
// Phase 3 foreground Tool and native Review bridge contract.

import { afterAll, describe, expect, mock, setDefaultTimeout, spyOn, test } from "bun:test";

// Several of these tests drive real git repositories and full Kernel flows and
// run 3-4s interactively, so bun's 5s default makes them flake under load (a CI
// runner or the Kernel QA environment). Bound them explicitly instead.
setDefaultTimeout(60_000);
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, rmSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createMutationAuthorityRegistry } from "../plugins/immune-brain/runtime/kernel/authority_port";
import { createCanaryApplication } from "../plugins/immune-brain/runtime/kernel/canary_application";
import { enrollCanaryTask } from "../plugins/immune-brain/runtime/kernel/enrollment";
import { preparePiCanary } from "../plugins/immune-brain/runtime/kernel/pi_canary_prepare";
import { createEnrollmentAuthorityRegistry, type EnrollmentCapabilityBinding } from "../plugins/immune-brain/runtime/kernel/enrollment_authority";
import { canonicalIntentHash, parseTaskIntentV1 as parseDeclaredTaskIntent, readTaskIntent } from "../plugins/immune-brain/runtime/kernel/intent";
import { readBackendClaim } from "../plugins/immune-brain/runtime/kernel/backend_claim";
import { applyScopeRiskFloor, parseRiskFloor, RISK_FLOOR_DECLARATION_PATH } from "../plugins/immune-brain/runtime/kernel/risk_floor";
import { createMutationAuthorityCapabilityForTest } from "./fixtures/mutation-authority-test-seam";
import { readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { writePersistedSerialInitiative } from "../plugins/immune-brain/runtime/host-core/runtime_base";
import { PLUGIN_VERSION } from "../plugins/immune-brain/runtime/plugin_version";
import { watchBundleIdentity } from "../plugins/immune-brain/runtime/plugin_source_skew";
import { createMcpRuntime } from "../plugins/immune-brain/runtime/claude/mcp_server";
import { captureReviewFacts, type ReviewFacts } from "../plugins/immune-brain/.pi-extension/pi-canary-review-bundle";
import { snapshotDigest, type SnapshotDescriptor } from "../plugins/immune-brain/.pi-extension/pi-canary-assurance-progression.ts";
import { mockHostSdkForDeliveryTree } from "./helpers/pi-canary-assurance-harness";
import { QaPreparationError } from "../plugins/immune-brain/runtime/assurance/qa";
import { readRunRowByTask, updateRunRecord, withKernelRead, withKernelTransaction } from "../plugins/immune-brain/runtime/kernel/sqlite_store";

await mockHostSdkForDeliveryTree();
afterAll(() => mock.restore());

const { Check } = await import("typebox/value");
const {
	TASK_RAIL_KEY,
	USER_ATTENTION_EVENT,
	clearTerminalTaskRailOnInput,
	presentTaskRail,
	presentTaskRailResult,
	renderPipelineMilestones,
	boundedPath,
	requestAuthorityDialog,
} = await import("../plugins/immune-brain/.pi-extension/pi-canary-interaction");

afterAll(() => mock.restore());

// Authority Review runs as the reserved CLI process (Spec review-cli-stage D11).
installCliReviewer();

// This repository's risk-floor declaration, committed into each fixture
// repository so its Kernel and Pi extension paths are floored there too.
const FLOOR_TEXT = readFileSync(join(process.cwd(), RISK_FLOOR_DECLARATION_PATH), "utf8");
const FLOOR = parseRiskFloor(JSON.parse(FLOOR_TEXT));
// The intent as the fixture repository records it: the strict parse, then the floor.
const parseTaskIntentV1 = (raw: unknown) => applyScopeRiskFloor(parseDeclaredTaskIntent(raw), FLOOR);
const TASK = "canary-ext-task";
const INTENT = {
	contract: "assurance_kernel/task_intent/v1",
	task_id: TASK,
	goal: "foreground extension surface",
	acceptance: [{
		id: "A1",
		assertion: "a1",
		verification: JSON.stringify({ contract: "assurance_kernel/verification_descriptor/v2", command: { executable: "bun", argv: ["test"], cwd: ".", timeout_ms: 1_000, max_output_bytes: 1_024 } }),
	}],
	scope_hint: [
		"plugins/immune-brain/.pi-extension",
		"docs/specs/canary-ext-task.spec.md",
		"docs/specs/archive/canary-ext-task.spec.md",
	],
	risk: "routine",
	revision: 1,
	owner: "user",
} as const;
const INTENT_HASH = canonicalIntentHash(parseTaskIntentV1(INTENT));

type Handler = (event: unknown, ctx?: unknown) => unknown;
interface RegisteredTool {
	name: string;
	parameters: { type: string; properties?: Record<string, unknown>; anyOf?: unknown[] };
	prepareArguments?: (args: unknown) => unknown;
	execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<any>;
	renderCall?: (args: unknown, theme: any) => { render: (width: number) => string[] };
	renderResult?: (result: unknown, options: unknown, theme: any) => { render: (width: number) => string[] };
}
interface RegisteredCommand { handler: (args: string, ctx: unknown) => Promise<void> }
interface FakeUI {
	confirmCalls: Array<{ title: string; body: string }>;
	selectCalls: Array<{ title: string; options: string[] }>;
	customCalls: Array<{ body: string; collapsedBody: string; closed: boolean }>;
	inputCalls: Array<{ title: string; placeholder?: string }>;
	notifyCalls: Array<{ text: string; kind: string }>;
	widgetCalls: Array<{
		key: string;
		content: string[] | ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined;
		options?: { placement?: string };
	}>;
}

function makeUI(): FakeUI {
	return { confirmCalls: [], selectCalls: [], customCalls: [], inputCalls: [], notifyCalls: [], widgetCalls: [] };
}
function makeCtx(root: string, ui: FakeUI, mode = "tui", decision: string | null = "Approve", note = "Address the requested changes", confirmDecision = true) {
	return {
		mode,
		cwd: root,
		signal: new AbortController().signal,
		ui: {
			notify: (text: string, kind: string) => ui.notifyCalls.push({ text, kind }),
			setStatus: () => { throw new Error("Footer must remain untouched"); },
			setWidget: (
				key: string,
				content: string[] | ((tui: unknown, theme: unknown) => { render(width: number): string[] }) | undefined,
				options?: { placement?: string },
			) => {
				ui.widgetCalls.push({ key, content, options });
			},
			custom: async (factory: any) => {
				let selected: string | undefined;
				let closed = false;
				const component = factory(
					{ requestRender: () => undefined },
					{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
					{},
					(result: string | undefined) => { selected = result; closed = true; },
				);
				const collapsedBody = component.render(120).join("\n");
				component.handleInput?.("d");
				const body = component.render(120).join("\n");
				if (decision === null) component.handleInput?.("\u001b");
				else {
					const downCount = decision === "Request rework" ? 1 : decision === "Reject" ? 2 : confirmDecision ? 0 : 1;
					for (let index = 0; index < downCount; index += 1) component.handleInput?.("\u001b[B");
					component.handleInput?.("\r");
				}
				ui.customCalls.push({ body, collapsedBody, closed });
				return selected;
			},
			select: async (title: string, options: string[]) => {
				ui.selectCalls.push({ title, options });
				return decision ?? undefined;
			},
			input: async (title: string, placeholder?: string) => {
				ui.inputCalls.push({ title, placeholder });
				return note;
			},
			confirm: async (title: string, body: string) => { ui.confirmCalls.push({ title, body }); return confirmDecision; },
		},
	};
}

function makeEnrolledRoot(intent: typeof INTENT = INTENT): string {
	const root = mkdtempSync(join(tmpdir(), "phase3-ext-"));
	mkdirSync(join(root, "docs", "plans"), { recursive: true });
	mkdirSync(join(root, "docs", "specs"), { recursive: true });
	mkdirSync(join(root, "plugins", "immune-brain", ".pi-extension"), { recursive: true });
	mkdirSync(join(root, ".imm/state"), { recursive: true });
	writeFileSync(join(root, ".imm", "config.json"), JSON.stringify({
		contract: "immune_brain/project_config/v2",
		agents: { reviewer: "pi" },
	}) + "\n");
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "docs", "plans", `${TASK}.intent.json`), JSON.stringify(intent, null, 2) + "\n");
	writeFileSync(join(root, "docs", "specs", "canary-ext-task.spec.md"), "# Canary extension task\n");
	writeFileSync(join(root, RISK_FLOOR_DECLARATION_PATH), FLOOR_TEXT);
	writeFileSync(join(root, "plugins", "immune-brain", ".pi-extension", "task.ts"), "export const task = 'baseline';\n");
	execFileSync("git", ["add", "-A"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "intent"], { cwd: root });
	const registry = createEnrollmentAuthorityRegistry();
	const prep = preparePiCanary(root, { task_id: TASK, now: "2026-08-12T10:00:00.000Z" });
	const binding: EnrollmentCapabilityBinding = {
		task_id: TASK,
		intent_path: `docs/plans/${TASK}.intent.json`,
		intent_revision: 1,
		intent_content_hash: canonicalIntentHash(parseTaskIntentV1(intent)),
		preparation_digest: prep.digest,
		actor_id: "user",
		confirmation_ref: "c",
		nonce: "n",
	};
	enrollCanaryTask(root, {
		task_id: TASK,
		intent_path: binding.intent_path,
		intent_revision: 1,
		preparation_digest: binding.preparation_digest,
		capability: registry.issue(binding),
		capability_binding: binding,
		now: "2026-08-12T10:00:00.000Z",
	}, registry);
	// The task's own work, staged after Enrollment: a Review revision that
	// carries no in-scope change is refused.
	writeFileSync(join(root, "plugins", "immune-brain", ".pi-extension", "task.ts"), "export const task = 'delivered';\n");
	execFileSync("git", ["add", "--", "plugins/immune-brain/.pi-extension/task.ts"], { cwd: root });
	return root;
}

/** The run row owns the record; fixtures read and write it through the store. */
function storedRecordBytes(root: string): string {
	const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK));
	if (!run) throw new Error(`fixture run ${TASK} is missing`);
	return run.record_json;
}

/** Replace the stored record bytes through a revision-checked store write. */
function storedRecordBytesFor(root: string, taskId: string): string {
	const run = withKernelRead(root, (db) => readRunRowByTask(db, taskId));
	if (!run) throw new Error(`fixture run ${taskId} is missing`);
	return run.record_json;
}

function writeStoredRecord(root: string, bytes: string): void {
	const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK));
	if (!run) throw new Error(`fixture run ${TASK} is missing`);
	withKernelTransaction(root, (db) => {
		updateRunRecord(db, run.run_id, run.revision, bytes, "2026-08-12T10:00:00.000Z");
	});
}

/** The settled run's terminal record and proof bytes as stored in SQLite. */
function terminalRunBytes(root: string): { record: string; proof: string } {
	const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK));
	if (!run || run.state === "active" || !run.terminal_proof_json) throw new Error("no settled terminal run");
	return { record: run.record_json, proof: run.terminal_proof_json };
}

function makeStaleClaimRoot(): string {
	const root = makeEnrolledRoot();
	const claimPath = join(root, ".imm/state/active-claim.json");
	// The claim is derived: snapshot its bytes from the store projection, then
	// settle the task and put the retired file back to model a leftover.
	const claimBytes = `${JSON.stringify(readBackendClaim(root), null, 2)}\n`;
	const registry = createMutationAuthorityRegistry();
	const app = createCanaryApplication(registry);
	const at = "2026-08-12T10:00:01.000Z";
	const diffHash = `sha256:${"a".repeat(64)}`;
	const record = readTaskRecordRaw(root, TASK);
	const actionDigest = createHash("sha256").update(JSON.stringify({
		type: "stop",
		event_id: `stop:${TASK}:${at}`,
		at,
		actor_id: "user",
		reason: "fixture",
	})).digest("hex");
	const capability = createMutationAuthorityCapabilityForTest(registry, {
		authority_kind: "user",
		task_id: TASK,
		action_digest: actionDigest,
		expected_record_hash: record.revision,
		intent_revision: 1,
		intent_content_hash: INTENT_HASH,
		diff_hash: diffHash,
		actor_id: "user-1",
		confirmation_ref: "stale-fixture-confirmation",
		findings_digest: null,
	});
	app.execute({
		root,
		task_id: TASK,
		operation: { op: "stop", capability, reason: "fixture", actor_id: "user" },
		prior_intent_token: readTaskIntent(root, TASK).token,
		diffProvider: () => diffHash,
		now: at,
	});
	// Default audit_export: "local" keeps the terminal evidence in SQLite only.
	if (existsSync(join(root, ".imm/audit"))) throw new Error("local audit_export must not write .imm/audit/");
	writeFileSync(claimPath, claimBytes);
	return root;
}

function loadSurface(dependencies: Record<string, unknown> = {}) {
	const tools: RegisteredTool[] = [];
	const commands: Record<string, RegisteredCommand> = {};
	const events: Record<string, Handler[]> = {};
	const busEvents: Record<string, Handler[]> = {};
	const emitted: Array<{ name: string; payload: Record<string, unknown> }> = [];
	const mod = require("../plugins/immune-brain/.pi-extension/imm-canary-work.ts");
	const factory = mod.default as (pi: ExtensionAPI, dependencies?: Record<string, unknown>) => void;
	const pi = {
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		registerCommand: (name: string, command: RegisteredCommand) => { commands[name] = command; },
		on: (name: string, handler: Handler) => { (events[name] ??= []).push(handler); },
		events: {
			on: (name: string, handler: Handler) => { (busEvents[name] ??= []).push(handler); },
			emit: (name: string, payload: Record<string, unknown>) => {
				emitted.push({ name, payload });
				for (const handler of busEvents[name] ?? []) handler(payload);
			},
		},
		registerMessageRenderer: () => { throw new Error("follow-up renderer must not be registered"); },
		sendMessage: () => { throw new Error("assurance follow-up must not be sent"); },
	} as unknown as ExtensionAPI;
	// Registration publishes a session singleton; fixture ports must not leak
	// into sibling tests that drive the real shared Pi progression.
	const key = Symbol.for("immune_brain.pi_assurance_progression");
	const previous = Object.getOwnPropertyDescriptor(globalThis, key);
	try { factory(pi, dependencies); }
	finally {
		if (previous) Object.defineProperty(globalThis, key, previous);
		else Reflect.deleteProperty(globalThis, key);
	}
	return {
		tools, commands, events, emitted,
		// Drive the extension's own pi.on handlers (tool_call/tool_result seams).
		emit(name: string, payload: Record<string, unknown>) {
			for (const handler of events[name] ?? []) {
				const result = handler(payload);
				if ((result as { block?: boolean } | undefined)?.block) return result;
			}
		},
	};
}

function minimalAssurance(role: "qa" | "review", root: string, current?: { projection?: Record<string, any> }): { snapshot: SnapshotDescriptor; descriptors: Map<string, never>; reviewFacts: ReviewFacts | null } {
	const state = current?.projection ?? {};
	const record = readTaskRecordRaw(root, TASK).record;
	const reviewFacts = role === "review" && record?.contract === "assurance_kernel/task_record/v4"
		? captureReviewFacts(root, {
				taskId: TASK,
				baseHead: record.git_base_head,
				scopeHint: record.intent_snapshot.scope_hint,
				expectedDiffHash: state.diff_hash ?? "sha256:diff",
				// Mirror the production snapshot builder: the brief states the
				// outcomes of the settled QA attestation, not a synthesized stand-in.
				outcomes: Object.fromEntries(
					record.attestations.filter((item) => item.kind === "qa")
						.flatMap((item) => item.acceptance_results)
						.map((result) => [result.acceptance_id, { status: result.status, summary: result.summary }]),
				),
			})
		: null;
	const reviewRevision = reviewFacts
		? {
				contract: "assurance_kernel/review_revision_identity/v2" as const,
				base_head: reviewFacts.revision.base_head,
				review_commit: reviewFacts.revision.review_commit,
			}
		: undefined;
	const snapshot: SnapshotDescriptor = {
		contract: "assurance_kernel/assurance_snapshot/v2",
		task_id: TASK,
		role,
		record_revision: state.record_revision ?? "record-1",
		workspace_revision: state.workspace_revision ?? "workspace-1",
		intent_revision: state.intent_revision ?? 1,
		intent_content_hash: state.intent_content_hash ?? "sha256:intent",
		diff_hash: state.diff_hash ?? "sha256:diff",
		lifecycle: state.lifecycle ?? "active",
		artifact_state: state.artifact_state ?? "frozen",
		risk: "routine",
		fresh_acceptance_ids: ["A1"],
		missing_acceptance_ids: [],
		stale_attestation_ids: [],
		acceptance: [{ id: "A1", assertion: "a1", verification: "{}" }],
		dirty_files: ["plugins/immune-brain/.pi-extension/task.ts"],
		...(reviewRevision ? { review_revision: reviewRevision } : {}),
		root,
	};
	return { snapshot, descriptors: new Map(), reviewFacts };
}

describe("registered request_stop settlement and UI", () => {
	// ADR 0045: the same scenes tests/human-exit.test.ts runs for the other entries.
	for (const scene of HUMAN_EXIT_SCENES) {
		test(`request_stop settles in every workspace scene: ${scene.name}`, async () => {
			const root = await humanExitRoot();
			try {
				scene.arrange(root);
				const indexBefore = execFileSync("git", ["diff", "--cached", "--name-status"], { cwd: root, encoding: "utf8" }).trim();
				const { tools } = loadSurface();
				const ui = makeUI();
				const result = await tools[0].execute("stop-scene", { task_id: EXIT_TASK, action: { op: "request_stop" } }, undefined, undefined, makeCtx(root, ui));
				expect(JSON.parse(result.content[0].text)).toMatchObject({ state: "applied", operation: "stop", lifecycle: "stopped" });
				expect(ui.customCalls).toHaveLength(1);
				expect(readBackendClaim(root)).toBeNull();
				expect(execFileSync("git", ["diff", "--cached", "--name-status"], { cwd: root, encoding: "utf8" }).trim()).toBe(indexBefore);
				if (scene.recorded) expect(JSON.parse(storedRecordBytesFor(root, EXIT_TASK)).history.at(-1).reason).toMatch(scene.recorded);
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}
	for (const approve of [true, false]) {
		test(`native stop UI preserves its contract (approve=${approve})`, async () => {
			const root = makeEnrolledRoot();
			try {
				const { tools, emitted } = loadSurface();
				const ui = makeUI();
				const context = makeCtx(root, ui, "tui", "Approve", "", approve);
				let footerCalls = 0;
				context.ui.setStatus = () => { footerCalls++; };
				const before = storedRecordBytes(root);
				const result = await tools[0].execute("stop-ui", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, context);
				expect(JSON.parse(result.content[0].text)).toMatchObject(approve
					? { state: "applied", operation: "stop", lifecycle: "stopped" }
					: { state: "cancelled" });
				expect(ui.customCalls).toHaveLength(1);
				expect(ui.customCalls[0].body).toContain("stop");
				const attention = emitted.filter((event) => event.name === USER_ATTENTION_EVENT).map((event) => event.payload);
				expect(attention).toHaveLength(2);
				expect(attention.map((event) => event.active)).toEqual([true, false]);
				expect(attention[0].attention_id).toBe(attention[1].attention_id);
				expect(attention.every((event) => event.task_id === TASK)).toBe(true);
				expect(footerCalls).toBe(0);
				expect(ui.notifyCalls.filter((call) => call.kind === "error")).toEqual([]);
				const lastRail = ui.widgetCalls.filter((call) => call.key === TASK_RAIL_KEY).at(-1)!;
				expect(lastRail).toBeDefined();
				const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
				const lines = typeof lastRail.content === "function" ? lastRail.content({}, theme).render(120) : lastRail.content!;
				if (approve) expect(lines.join("\n")).toContain("Stopped");
				else {
					expect(lines.join("\n")).not.toContain("Stopped");
					expect(storedRecordBytes(root)).toBe(before);
					expect(readBackendClaim(root)).not.toBeNull();
				}
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}

	for (const mode of ["clean", "index_locked", "audit_export_failed"] as const) {
		test(`real stop releases Review and preserves terminal evidence (${mode})`, async () => {
			const root = makeEnrolledRoot();
			try {
				const { tools } = loadSurface({
					buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) =>
						minimalAssurance(role, rootPath, current),
					runQa: async (snapshot: SnapshotDescriptor) => ({
						contract: "assurance_kernel/assurance_verdict/v2", role: "qa", task_id: TASK,
						snapshot_digest: snapshotDigest(snapshot), decision: "pass",
						approval: { kind: "qa", authority_role: "qa", summary: "passed" },
					}),
				});
				const tool = tools[0];
				const context = makeCtx(root, makeUI());
				const ready = JSON.parse((await tool.execute("qa", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, context)).content[0].text);
				expect(ready.state).toBe("review_ready");
				const stopContext = makeCtx(root, makeUI());
				const custom = stopContext.ui.custom;
				stopContext.ui.custom = async (factory: any) => {
					const choice = await custom(factory);
					if (mode === "index_locked") {
						writeFileSync(join(root, ".git/index.lock"), "held by index lock test\n");
					} else if (mode === "audit_export_failed") {
						writeFileSync(join(root, ".imm/config.json"), JSON.stringify({ contract: "immune_brain/project_config/v2", audit_export: "git" }));
						writeFileSync(join(root, ".imm/audit"), "not a directory\n");
					}
					return choice;
				};
				const stopped = JSON.parse((await tool.execute("stop-review", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, stopContext)).content[0].text);
				expect(stopped).toMatchObject({ state: "applied", operation: "stop", lifecycle: "stopped" });
				expect(stopped.delivery_error).toBeUndefined();
				if (mode === "audit_export_failed") {
					expect(stopped.follow_up_warnings?.join(" ")).toContain(".imm/audit");
				} else {
					expect(stopped.follow_up_warnings).toBeUndefined();
				}
				expect(readBackendClaim(root)).toBeNull();
				if (mode !== "audit_export_failed") {
					// Default audit_export: "local": terminal evidence lives in SQLite only.
					expect(existsSync(join(root, ".imm/audit"))).toBe(false);
				}
				const record = terminalRunBytes(root).record;
				const proof = terminalRunBytes(root).proof;
				expect(JSON.parse(record).lifecycle).toBe("stopped");
				expect(JSON.parse(proof).terminal_lifecycle).toBe("stopped");
				expect(existsSync(join(root, `docs/plans/${TASK}.intent.json`))).toBe(true);
				expect(existsSync(join(root, "docs/specs/canary-ext-task.spec.md"))).toBe(true);
				expect(existsSync(join(root, `docs/plans/archive/${TASK}.intent.json`))).toBe(false);
				expect(existsSync(join(root, "docs/specs/archive/canary-ext-task.spec.md"))).toBe(false);
				await capturedToolFailure(tool.execute("late-review", { task_id: TASK, action: { op: "submit_review", verdict: {
					contract: "assurance_kernel/assurance_verdict/v2", role: "review", task_id: TASK,
					snapshot_digest: ready.snapshot_digest, decision: "pass",
					approval: { kind: "review", authority_role: "reviewer", summary: "late" },
				} } }, undefined, undefined, context));
				expect(terminalRunBytes(root)).toEqual({ record, proof });
				if (mode !== "audit_export_failed") {
					expect(existsSync(join(root, ".imm/audit"))).toBe(false);
				}
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}
});

function walkOpKinds(schema: Record<string, unknown>, out: string[]): void {
	if (Array.isArray(schema.anyOf)) for (const item of schema.anyOf as Record<string, unknown>[]) walkOpKinds(item, out);
	const properties = schema.properties as Record<string, unknown> | undefined;
	const op = properties?.op as { const?: string } | undefined;
	if (op?.const) out.push(op.const);
	for (const value of Object.values(properties ?? {})) {
		if (value && typeof value === "object") walkOpKinds(value as Record<string, unknown>, out);
	}
}

async function capturedToolFailure(promise: Promise<unknown>): Promise<Record<string, unknown>> {
	try {
		await promise;
		throw new Error("expected Tool failure");
	} catch (error) {
		const parsed = JSON.parse(error instanceof Error ? error.message : String(error));
		expect(parsed.contract).toBe("immune_brain/tool_failure/v1");
		return parsed;
	}
}



	test("a fresh Parent resumes Review preparation from the Kernel projection after interruption", { timeout: 15000 }, async () => {
		const root = makeEnrolledRoot();
		let qaRuns = 0;
		const dependencies = {
			buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) =>
				minimalAssurance(role, rootPath, current),
			runQa: async (snapshot: SnapshotDescriptor) => {
				qaRuns += 1;
				return { contract: "assurance_kernel/assurance_verdict/v2", role: "qa", task_id: TASK, snapshot_digest: snapshotDigest(snapshot), decision: "pass", approval: { kind: "qa", authority_role: "qa", summary: "passed" } };
			},
		};
		try {
			const first = loadSurface(dependencies);
			const firstResult = await first.tools[0].execute("first", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, makeCtx(root, makeUI()));
			expect(JSON.parse(firstResult.content[0].text).state).toBe("review_ready");
			expect(qaRuns).toBe(1);

			for (const handler of first.events.session_shutdown ?? []) await handler({});

			const freshParent = loadSurface(dependencies);
			const resumed = await freshParent.tools[0].execute("resume", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, makeCtx(root, makeUI()));
			expect(JSON.parse(resumed.content[0].text).state).toBe("review_ready");
			expect(qaRuns).toBe(1);
			const record = JSON.parse(storedRecordBytes(root));
			expect(record.attestations.filter((attestation: { kind: string }) => attestation.kind === "qa")).toHaveLength(1);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	describe("storage layout gate around serial Initiative state", () => {
		const advanceDependencies = {
			buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) =>
				minimalAssurance(role, rootPath, current),
			runQa: async (snapshot: SnapshotDescriptor) => ({ contract: "assurance_kernel/assurance_verdict/v2", role: "qa", task_id: TASK, snapshot_digest: snapshotDigest(snapshot), decision: "pass", approval: { kind: "qa", authority_role: "qa", summary: "passed" } }),
		};
		const persistSession = (root: string) => writePersistedSerialInitiative(root, {
			initiative_id: "pi-serial",
			carrier: "local",
			workspace: realpathSync(root),
			request_id: "req-1",
			plan_digest: "sha256:0",
			queue: [],
			ordered: [],
			halted_at: null,
			cursor: 0,
			completed: [],
			halted: null,
		});

		test("advance_assurance proceeds while the serial Initiative session file persists", async () => {
			const root = makeEnrolledRoot();
			try {
				persistSession(root);
				expect(existsSync(join(root, ".imm/state/serial-initiative.json"))).toBe(true);
				const { tools } = loadSurface(advanceDependencies);
				const result = await tools[0].execute("advance", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, makeCtx(root, makeUI()));
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.code).not.toBe("layout_not_ready");
				expect(parsed.state).toBe("review_ready");
			} finally { rmSync(root, { recursive: true, force: true }); }
		});

		test("an unrecognized state file never blocks and rides along as a warning naming its path", async () => {
			const root = makeEnrolledRoot();
			try {
				writeFileSync(join(root, ".imm/state/unexpected.json"), "{}\n");
				const { tools } = loadSurface(advanceDependencies);
				const result = await tools[0].execute("advance", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, makeCtx(root, makeUI()));
				const parsed = JSON.parse(result.content[0].text);
				expect(parsed.state).toBe("review_ready");
				expect(parsed.warnings).toContainEqual(expect.objectContaining({ code: "unrecognized_state_entry", paths: [".imm/state/unexpected.json"] }));
				expect(existsSync(join(root, ".imm/state/unexpected.json"))).toBe(true);
			} finally { rmSync(root, { recursive: true, force: true }); }
		});

		test("a conflicting Kernel-owned entry blocks layout_not_ready naming it without advising to move or delete it", async () => {
			const root = makeEnrolledRoot();
			try {
				const identity = join(root, ".imm/state/kernel.identity.json");
				rmSync(identity, { force: true });
				mkdirSync(identity);
				const { tools } = loadSurface(advanceDependencies);
				const failure = await capturedToolFailure(tools[0].execute("advance", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, makeCtx(root, makeUI())));
				expect(failure.code).toBe("layout_not_ready");
				expect(failure.next_action).toContain(".imm/state/kernel.identity.json");
				expect(failure.next_action).toContain("do not move or delete it");
				expect(failure.next_action).not.toMatch(/move \S+ out of \.imm\/state/);
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	});

	describe("serial Initiative halted enroll result", () => {
		const haltedEnroll = async (halt: { halt_reason: string; detail: string }) => {
			const root = makeEnrolledRoot();
			const { PiRuntime } = require("../plugins/immune-brain/.pi-extension/pi-host-runtime.ts");
			const enroll = spyOn(PiRuntime.prototype, "enroll").mockResolvedValue({
				contract: "immune_brain/serial_initiative_result/v1",
				state: "halted",
				halted_task_id: TASK,
				...halt,
			});
			try {
				const ctx = Object.assign(makeCtx(root, makeUI()), { sessionManager: { getSessionId: () => `halted-${halt.halt_reason}` } });
				require("../plugins/immune-brain/.pi-extension/imm-canary-work.ts").recordPiPhaseInput({ text: "/skill:drive", source: "interactive" }, ctx);
				const { tools } = loadSurface();
				return await capturedToolFailure(tools[0].execute("enroll", { task_id: TASK, action: { op: "enroll", initiative_slug: "pi-serial" } }, undefined, undefined, ctx));
			} finally {
				enroll.mockRestore();
				rmSync(root, { recursive: true, force: true });
			}
		};

		test("enrollment_refused names the untracked TaskIntents and asks to add or commit them", async () => {
			const failure = await haltedEnroll({ halt_reason: "enrollment_refused", detail: "serial Initiative pi-serial has TaskIntents that are not Git-tracked: docs/plans/pi-b.intent.json; git add or commit them, then enter drive again" });
			expect(failure.state).toBe("blocked");
			expect(failure.code).toBe("enrollment_refused");
			expect(String(failure.summary ?? failure.message ?? JSON.stringify(failure))).toContain("docs/plans/pi-b.intent.json");
			expect(failure.next_action).toBe("git add or commit the listed TaskIntents, then enroll again");
		});

		test("another halt_reason carries its own detail rather than the git add advice", async () => {
			const failure = await haltedEnroll({ halt_reason: "dirty_conflict", detail: "unstaged b.txt overlaps Slice scope" });
			expect(failure.code).toBe("dirty_conflict");
			expect(JSON.stringify(failure)).toContain("unstaged b.txt overlaps Slice scope");
			expect(failure.next_action).not.toContain("git add");
		});
	});

	describe("foreground canary assurance extension", () => {
	test("fixture registration preserves the shared Pi progression", () => {
		const key = Symbol.for("immune_brain.pi_assurance_progression");
		const previous = Object.getOwnPropertyDescriptor(globalThis, key);
		try {
			Reflect.deleteProperty(globalThis, key);
			loadSurface({ runQa: async () => { throw new Error("fixture QA"); } });
			expect(Object.hasOwn(globalThis, key)).toBe(false);
			const shared = {};
			Object.defineProperty(globalThis, key, { value: shared, configurable: true, writable: true });
			loadSurface();
			expect(Reflect.get(globalThis, key)).toBe(shared);
		} finally {
			if (previous) Object.defineProperty(globalThis, key, previous);
			else Reflect.deleteProperty(globalThis, key);
		}
	});

	test("registers the Kernel assurance Tool plus the read-only /imm-tasks command", () => {
		const { tools, commands } = loadSurface();
		expect(tools.map((tool) => tool.name)).toEqual(["imm_kernel_canary"]);
		expect(tools.map((tool) => tool.name)).not.toContain("imm_loop_action");
		expect(Object.keys(commands)).toEqual(["imm-tasks"]);
	});

	test("the Kernel Tool exposes and maps the ordinary refute_finding operation", () => {
		const { tools } = loadSurface();
		const kernel = tools.find((tool) => tool.name === "imm_kernel_canary")!;
		const schema = kernel.parameters as any;
		expect(Check(schema, { task_id: TASK, action: { op: "refute_finding", finding_id: "f-1", attestation_id: "ap-qa" } })).toBe(true);
		// The evidence binding is not optional: a refutation with no QA
		// attestation to bind has nothing the Kernel could validate.
		expect(Check(schema, { task_id: TASK, action: { op: "refute_finding", finding_id: "f-1" } })).toBe(false);
		const mod = require("../plugins/immune-brain/.pi-extension/imm-canary-work.ts") as {
			toCanaryOperation: (action: { op: string }, actorId: string) => unknown;
		};
		expect(mod.toCanaryOperation({ op: "refute_finding", finding_id: "f-1", attestation_id: "ap-qa" }, "executor")).toEqual({
			op: "refute_finding",
			finding_id: "f-1",
			attestation_id: "ap-qa",
			actor_id: "executor",
		});
	});

	test("Pi status reports the shared plugin version", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tools } = loadSurface();
			const result = await tools[0].execute(
				"status",
				{ task_id: TASK, action: { op: "status" } },
				undefined,
				undefined,
				makeCtx(root, makeUI()),
			);
			expect(JSON.parse(result.content[0].text).plugin_version).toBe(PLUGIN_VERSION);
			expect(result.details.plugin_version).toBe(PLUGIN_VERSION);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("compact-task-rail-hierarchy: renders compact Tool rows and keeps one bounded Task Rail lifecycle", async () => {
		const { tools } = loadSurface();
		const theme = {
			fg: (_color: string, text: string) => text,
			bold: (text: string) => text,
		};

		const kernel = tools.find((tool) => tool.name === "imm_kernel_canary")!;
		const finalCard = kernel.renderResult?.({
			content: [],
			details: {
				state: "applied",
				task_state: {
					lifecycle: "done",
					artifact_state: "frozen",
					fresh_acceptance_ids: ["A1", "A2"],
					missing_acceptance_ids: [],
					fresh_approval_kinds: ["qa", "review"],
					blocking_finding_ids: [],
					unresolved_user_decision_ids: [],
					replan_required_ids: [],
					diff_hash: "sha256:1234567890abcdef",
				},
			},
		}, {}, theme).render(120).join("\n") ?? "";
		expect(finalCard).toContain("Acceptance: 2/2 fresh");
		expect(finalCard).toContain("QA / Review: qa, review");
		expect(finalCard).toContain("Residual blockers: 0");
		expect(finalCard).toContain("Repository health: not assessed");
		expect(finalCard).toContain("Git: task diff sha256:12345678");

		const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
		const extractWidgetLines = (callContent: unknown, width = 120): string[] | undefined => {
			if (!callContent) return undefined;
			if (Array.isArray(callContent)) return callContent;
			if (typeof callContent === "function") {
				const comp = callContent({}, fakeTheme);
				return comp?.render ? comp.render(width) : undefined;
			}
			return undefined;
		};

		const ui = makeUI();
		const ctx = makeCtx(process.cwd(), ui);
		const secondUi = makeUI();
		const secondCtx = makeCtx(process.cwd(), secondUi);
		presentTaskRail(ctx, { task_id: "task-rail", state: "Completed", result: "Acceptance complete", next: "No action required" });
		presentTaskRail(secondCtx, { task_id: "task-rail-2", state: "Stopped", result: "Task stopped", next: "No action required" });
		expect(ui.widgetCalls.at(-1)).toMatchObject({ key: TASK_RAIL_KEY, options: { placement: "aboveEditor" } });
		expect(extractWidgetLines(ui.widgetCalls.at(-1)?.content)?.join("\n")).toContain("Task task-rail · ✓ Completed");
		const longUi = makeUI();
		const longTaskId = `task-${"x".repeat(80)}-tail`;
		presentTaskRail(makeCtx(process.cwd(), longUi), { task_id: longTaskId, state: "Working", result: "One result", next: "One action" });
		const longRail = extractWidgetLines(longUi.widgetCalls.at(-1)?.content) ?? [];
		expect(longRail).toHaveLength(3);
		expect(longRail[0]).toContain("task-");
		expect(longRail[0]).toContain("-tail · ● Working");
		expect(longRail[0]).not.toContain(longTaskId);
		expect(longRail[1]).toBe("Result: One result");
		expect(longRail[2]).toBe("Next: One action");
		clearTerminalTaskRailOnInput(ctx);
		expect(ui.widgetCalls.at(-1)).toEqual({ key: TASK_RAIL_KEY, content: undefined, options: undefined });
		expect(secondUi.widgetCalls).toHaveLength(1);
		clearTerminalTaskRailOnInput(secondCtx);
		expect(secondUi.widgetCalls.at(-1)).toEqual({ key: TASK_RAIL_KEY, content: undefined, options: undefined });

		const failedUi = makeUI();
		const failedCtx = makeCtx(process.cwd(), failedUi);
		failedCtx.ui.setWidget = () => { throw new Error("renderer unavailable"); };
		presentTaskRail(failedCtx, { task_id: "task-rail-failure", state: "Blocked", result: "Renderer failed", next: "Use Tool result" });
		presentTaskRail(failedCtx, { task_id: "task-rail-failure", state: "Blocked", result: "Renderer failed", next: "Use Tool result" });
		expect(failedUi.notifyCalls).toEqual([{ text: "Task Rail is unavailable; Tool results remain authoritative.", kind: "warning" }]);

		const source = readFileSync(
			new URL("../plugins/immune-brain/.pi-extension/pi-canary-interaction.ts", import.meta.url),
			"utf8",
		);
		for (const forbidden of ["setStatus(", "setTimeout(", "setInterval(", "HERDR_", "herdr:blocked", "process.stdout", "\\x07"])
			expect(source).not.toContain(forbidden);
		for (const changed of [
			"../plugins/immune-brain/.pi-extension/imm-canary-work.ts",
		] as const) {
			const workSource = readFileSync(new URL(changed, import.meta.url), "utf8");
			for (const forbidden of ["setStatus(", "setTimeout(", "setInterval(", "HERDR_", "herdr:blocked", "\\x07"])
				expect(workSource).not.toContain(forbidden);
		}
	});

	test("Task Rail distinguishes recovery from running work and literal-user approval", () => {
		const kernel = loadSurface().tools.find((tool) => tool.name === "imm_kernel_canary")!;
		const rendered = (ui: FakeUI) => {
			const widget = ui.widgetCalls.at(-1)!.content as (tui: unknown, theme: unknown) => { render(width: number): string[] };
			return widget({}, { fg: (_color: string, text: string) => text, bold: (text: string) => text }).render(160).join("\n");
		};
		for (const [state, recovery] of [
			["review_preparation_failed", "QA already committed"],
			["settlement_unknown", "do not replay writes"],
			["authority_conflict", "Resolve authority conflict"],
			["rework", "Repair blocking findings"],
		] as const) {
			const ui = makeUI();
			presentTaskRailResult(makeCtx(process.cwd(), ui), TASK, {
				state, operation: "advance_assurance", summary: "specific cause", next_action: "one next step",
			});
			const lines = rendered(ui);
			expect(lines).toContain("Blocked");
			expect(lines).toContain(recovery);
			expect(lines).toContain("specific cause");
			expect(lines).not.toContain("Verifying");
			expect(ui.customCalls).toHaveLength(0);
			const colors: string[] = [];
			const toolResult = kernel.renderResult!({ content: [], details: {
				state, task_state: { lifecycle: "active" }, summary: "specific cause",
			} }, {}, {
				fg: (color: string, text: string) => { colors.push(`${color}:${text}`); return text; },
				bold: (text: string) => text,
			}).render(160).join("\n");
			expect(toolResult).toContain("State: Blocked");
			expect(toolResult).not.toContain("State: active");
			expect(colors).toContain("warning:Blocked");
			expect(colors).toContain("warning:specific cause");
		}
		const ui = makeUI();
		presentTaskRailResult(makeCtx(process.cwd(), ui), TASK, { state: "awaiting_user" });
		expect(rendered(ui)).toContain("Approval required");
	});

	test("task-rail-progress: renders optional acceptance-progress and phase rows and stays three rows without them", () => {
		const ui = makeUI();
		const ctx = makeCtx(process.cwd(), ui);
		const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
		presentTaskRail(ctx, {
			task_id: "progress-task",
			state: "Verifying",
			result: "QA running",
			next: "Wait for the foreground Tool result",
			phase: "verifying",
			acceptance_progress: { current: 2, total: 5, acceptance_id: "acc-2", state: "running", elapsed_ms: 340 },
		});
		const widget = ui.widgetCalls.at(-1)?.content;
		expect(typeof widget).toBe("function");
		const lines = (widget as (tui: unknown, theme: unknown) => { render(width: number): string[] })({}, fakeTheme).render(120);
		expect(lines[0]).toContain("Task progress-task · ● Verifying");
		expect(lines[1]).toBe("Phase: verifying");
		expect(lines[2]).toContain("Acceptance: 2/5 ● acc-2 340ms");
		expect(lines[3]).toBe("Result: QA running");
		expect(lines[4]).toBe("Next: Wait for the foreground Tool result");
		expect(lines).toHaveLength(5);

		const passedUi = makeUI();
		presentTaskRail(makeCtx(process.cwd(), passedUi), {
			task_id: "progress-task",
			state: "Verifying",
			result: "QA item done",
			next: "Continue",
			acceptance_progress: { current: 5, total: 5, acceptance_id: "acc-5", state: "passed" },
		});
		const passedLines = ((passedUi.widgetCalls.at(-1)?.content) as (tui: unknown, theme: unknown) => { render(width: number): string[] })({}, fakeTheme).render(120);
		expect(passedLines[1]).toContain("Acceptance: 5/5 ✓ acc-5");

		const bareUi = makeUI();
		presentTaskRail(makeCtx(process.cwd(), bareUi), {
			task_id: "bare-task", state: "Working", result: "No progress", next: "Follow the Obligation",
		});
		const bareLines = ((bareUi.widgetCalls.at(-1)?.content) as (tui: unknown, theme: unknown) => { render(width: number): string[] })({}, fakeTheme).render(120);
		expect(bareLines).toHaveLength(3);
		expect(bareLines[0]).toBe("Task bare-task · ● Working");
		expect(bareLines[1]).toBe("Result: No progress");
		expect(bareLines[2]).toBe("Next: Follow the Obligation");

		const relayedUi = makeUI();
		presentTaskRailResult(makeCtx(process.cwd(), relayedUi), "relay-task", {
			state: "running",
			operation: "qa",
			stage: "verifying",
			current: 1,
			total: 3,
			acceptance_id: "acc-1",
			acceptance_phase: "running",
			elapsed_ms: 12,
			result: "verifying",
			next_action: "wait",
		});
		const relayedLines = ((relayedUi.widgetCalls.at(-1)?.content) as (tui: unknown, theme: unknown) => { render(width: number): string[] })({}, fakeTheme).render(120);
		expect(relayedLines[0]).toContain("relay-task");
		expect(relayedLines[0]).toContain("Verifying");
		expect(relayedLines[1]).toBe("Phase: verifying");
		expect(relayedLines[2]).toContain("Acceptance: 1/3 ● acc-1 12ms");
	});

	test("imm-tasks overlay lists the active task and pending TaskIntent drafts without mutation", async () => {
		const { commands } = loadSurface();
		const command = commands["imm-tasks"];
		expect(command).toBeDefined();
		const ui = makeUI();
		const root = makeEnrolledRoot();
		try {
			// A second, not-enrolled draft sidecar in docs/plans.
			writeFileSync(
				join(root, "docs/plans", "canary-ext-pending.intent.json"),
			JSON.stringify({ ...INTENT, task_id: "canary-ext-pending" }, null, 2) + "\n",
			);
			writeFileSync(join(root, "docs/plans", "malformed.intent.json"), "not json\n");
			writeFileSync(join(root, "docs/plans", "_invalid-name.intent.json"), "{}\n");
			writeFileSync(
				join(root, "docs/plans", "identity-mismatch.intent.json"),
				JSON.stringify({ ...INTENT, task_id: "another-task" }, null, 2) + "\n",
			);
			writeFileSync(
				join(root, "docs/plans", "settled-sidecar.intent.json"),
				JSON.stringify({ ...INTENT, task_id: "settled-sidecar" }, null, 2) + "\n",
			);
			writeFileSync(
				join(root, "docs/plans", "broken-tombstone.intent.json"),
				JSON.stringify({ ...INTENT, task_id: "broken-tombstone" }, null, 2) + "\n",
			);
			mkdirSync(join(root, ".imm/audit/settled-sidecar"), { recursive: true });
			writeFileSync(
				join(root, ".imm/audit/settled-sidecar/terminal-proof.json"),
				JSON.stringify({
					contract: "assurance_kernel/task_tombstone/v2",
					task_id: "settled-sidecar",
					lifecycle_status: "terminal",
					terminal_lifecycle: "done",
					terminal_event_id: "settled-event",
					final_record_hash: `sha256:${"a".repeat(64)}`,
					terminalized_at: "2026-09-04T00:00:00.000Z",
				}, null, 2) + "\n",
			);
			mkdirSync(join(root, ".imm/audit/broken-tombstone"), { recursive: true });
			writeFileSync(join(root, ".imm/audit/broken-tombstone/terminal-proof.json"), "{}\n");
			const ctx = makeCtx(root, ui, "tui", null);
			await command.handler("", ctx);
			expect(ui.customCalls).toHaveLength(1);
			expect(ui.customCalls[0].closed).toBe(true);
			const body = ui.customCalls[0].body;
			expect(body).toContain("Managed Tasks (read-only)");
			expect(body).toContain("Active:");
			expect(body).toContain(TASK);
			expect(body).toContain("Pending enrollment (1):");
			expect(body).toContain("canary-ext-pending");
			expect(body).toContain("Planning");
			expect(body).not.toContain("malformed");
			expect(body).not.toContain("_invalid-name");
			expect(body).not.toContain("identity-mismatch");
			expect(body).not.toContain("another-task");
			expect(body).not.toContain("settled-sidecar");
			expect(body).not.toContain("broken-tombstone");
			// Settled history is excluded (BR-DEC-3): no audit rows appear.
			expect(body).not.toContain("audit");
			// Read-only: the handler mutates no Kernel state; the workspace claim survives.
			const claim = await readBackendClaim(root);
			expect(claim?.task_id).toBe(TASK);
			// Non-TUI hosts get no overlay and no error.
			const rpcUi = makeUI();
			await command.handler("", makeCtx(root, rpcUi, "rpc"));
			expect(rpcUi.customCalls).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("prepareArguments recovers only JSON-string non-array object actions and keeps strict schemas", async () => {
		const { tools } = loadSurface();
		const kernel = tools.find((candidate) => candidate.name === "imm_kernel_canary")!;
		expect(tools.find((candidate) => candidate.name === "imm_loop_action")).toBeUndefined();
		expect(kernel.prepareArguments).toBeDefined();
		expect(kernel.prepareArguments!({ action: { op: "status" } })).toEqual({ action: { op: "status" } });
		expect(kernel.prepareArguments!({ action: "not-json", extra: 1 })).toEqual({ action: "not-json", extra: 1 });
		expect(kernel.prepareArguments!({ action: "[1,2]" })).toEqual({ action: "[1,2]" });
		expect(kernel.prepareArguments!({ action: "null" })).toEqual({ action: "null" });
		expect(kernel.prepareArguments!({ action: "42" })).toEqual({ action: "42" });
		expect(kernel.prepareArguments!({ action: '"str"' })).toEqual({ action: '"str"' });
		expect(kernel.prepareArguments!({})).toEqual({});
		expect(kernel.prepareArguments!(null)).toBeNull();
		expect(kernel.prepareArguments!("x")).toBe("x");
		expect(kernel.prepareArguments!({ action: { op: "status" }, context: "{\"a\":1}" })).toEqual({
			action: { op: "status" },
			context: '{"a":1}',
		});

		const kernelArgs = (action: string) => kernel.prepareArguments!({ task_id: "task-1", action });
		const validKernel = kernelArgs(JSON.stringify({ op: "status" }));
		expect(validKernel).toEqual({ task_id: "task-1", action: { op: "status" } });
		expect(Check(kernel.parameters as any, validKernel)).toBe(true);

		for (const action of ["not-json", "[1,2]", "null", "42", '"str"']) {
			expect(Check(kernel.parameters as any, kernelArgs(action))).toBe(false);
		}
		expect(Check(kernel.parameters as any, kernelArgs(JSON.stringify({ op: "unknown" })))).toBe(false);
		expect(Check(kernel.parameters as any, kernelArgs(JSON.stringify({
			op: "record_finding",
			finding: "nested-string",
		})))).toBe(false);
		expect(Check(kernel.parameters as any, kernelArgs(JSON.stringify({
			op: "record_finding",
			finding: { id: "f-1", kind: "invalid", acceptance_id: null, summary: "bad kind" },
		})))).toBe(false);
	});

	test("keeps the shipped Tool action fix and cleanup Issue contract reference", () => {
		const sourcePath = join(process.cwd(), "plugins", "immune-brain", ".pi-extension", "imm-canary-work.ts");
		const changelogPath = join(process.cwd(), "CHANGELOG.md");
		expect(existsSync(sourcePath)).toBe(true);
		expect(existsSync(changelogPath)).toBe(true);
		const source = readFileSync(sourcePath, "utf8");
		const changelog = readFileSync(changelogPath, "utf8");
		expect(source).toContain("github.com/dereknex/immune-brain/issues/14");
		expect(source).toContain("two consecutive");
		expect(source).toContain("30 days");
		expect(changelog).toContain("Normalize JSON-string Tool action arguments before schema validation");
		expect(changelog).toContain("f0b99a0");
	});

	test("keeps ordinary host input host-native and preserves explicit Skill entry", { timeout: 15000 }, async () => {
		const managed = mkdtempSync(join(tmpdir(), "managed-input-"));
		const readOnly = mkdtempSync(join(tmpdir(), "managed-read-"));
		try {
			const { events } = loadSurface();
			const handler = events.input?.[0];
			expect(handler).toBeDefined();
			const images = [{ type: "image", data: "fixture", mimeType: "image/png" }];
			const mutation = await handler!(
				{ source: "interactive", text: "Implement the login form", images },
				makeCtx(managed, makeUI()),
			);
			expect(mutation).toEqual({ action: "continue" });
			expect(existsSync(join(managed, "AGENTS.md"))).toBe(false);

			const explanation = await handler!(
				{ source: "interactive", text: "Explain the login flow" },
				makeCtx(readOnly, makeUI()),
			);
			expect(explanation).toEqual({ action: "continue" });
			expect(existsSync(join(readOnly, "AGENTS.md"))).toBe(false);
			expect(await handler!(
				{ source: "interactive", text: "/skill:draw-up explicit" },
				makeCtx(readOnly, makeUI()),
			)).toEqual({ action: "continue" });
			expect(await handler!(
				{ source: "interactive", text: "/implement #8" },
				makeCtx(managed, makeUI()),
			)).toEqual({ action: "continue" });
		} finally {
			rmSync(managed, { recursive: true, force: true });
			rmSync(readOnly, { recursive: true, force: true });
		}
	});

	test("does not inspect partial bootstrap state for ordinary host input", { timeout: 15000 }, async () => {
		const root = mkdtempSync(join(tmpdir(), "managed-rejected-"));
		try {
			mkdirSync(join(root, ".imm", "memory"), { recursive: true });
			const { events } = loadSurface();
			const ctx = makeCtx(root, makeUI());
			const images = [{ type: "image", data: "fixture", mimeType: "image/png" }];
			const result = await events.input![0](
				{ source: "interactive", text: "Implement the login form", images },
				ctx,
			) as { action: string };
			expect(result).toEqual({ action: "continue" });
			expect(await events.tool_call![0]({ toolName: "bash", input: { command: "true" } })).not.toHaveProperty("block");

			expect(await events.input![0](
				{ source: "interactive", text: "/help", streamingBehavior: "steer" },
				ctx,
			)).toEqual({ action: "continue" });
			expect(await events.tool_call![0]({ toolName: "read", input: { path: "README.md" } })).not.toHaveProperty("block");

			await events.input![0](
				{ source: "interactive", text: "Implement the login form" },
				ctx,
			);
			expect(await events.input![0](
				{ source: "interactive", text: "/help" },
				ctx,
			)).toEqual({ action: "continue" });
			expect(await events.tool_call![0]({ toolName: "read", input: { path: "README.md" } })).toBeUndefined();
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps an active backend claim visible without rewriting user input", { timeout: 15000 }, async () => {
		const root = makeEnrolledRoot();
		try {
			const { events } = loadSurface();
			const result = await events.input![0](
				{ source: "interactive", text: "Explain what remains" },
				makeCtx(root, makeUI()),
			);
			expect(result).toEqual({ action: "continue" });
			// #201: the only before_agent_start effect is an advisory notice appended
			// to the system prompt. The user's prompt is never rewritten and nothing
			// is routed or resumed.
			const turn = await events.before_agent_start![0]({ prompt: "Explain what remains", systemPrompt: "BASE" }, makeCtx(root, makeUI()));
			expect(turn).toEqual({ systemPrompt: expect.stringMatching(/^BASE\n\nImmune-Brain: Managed task .+ is active/) });
			expect(turn).not.toHaveProperty("prompt");
			expect(turn.systemPrompt).toContain("Ordinary input does not resume it");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("repairs a proven stale claim without user confirmation", { timeout: 15000 }, async () => {
		const root = makeStaleClaimRoot();
		const claimPath = join(root, ".imm/state/active-claim.json");
		try {
			const { tools, emitted } = loadSurface();
			const tool = tools.find((candidate) => candidate.name === "imm_kernel_canary")!;
			const terminalBefore = terminalRunBytes(root);
			const ui = makeUI();
			const repaired = await tool.execute(
				"repair",
				{ task_id: TASK, action: { op: "repair_authority_state" } },
				undefined,
				undefined,
				makeCtx(root, ui),
			);
			expect(repaired.details).toMatchObject({
				state: "recovered_retry",
				operation: "repair_authority_state",
				authority: { state: "terminal_owner", owner_task_id: TASK },
			});
			expect(existsSync(claimPath)).toBe(false);
			expect(terminalRunBytes(root)).toEqual(terminalBefore);
			expect(existsSync(join(root, ".imm/audit"))).toBe(false);
			expect(ui.customCalls).toHaveLength(0);
			expect(emitted.filter((event) => event.name === USER_ATTENTION_EVENT)).toHaveLength(0);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("Claude MCP repairs a proven stale claim without interactive authority", { timeout: 15000 }, async () => {
		const root = makeStaleClaimRoot();
		const claimPath = join(root, ".imm/state/active-claim.json");
		try {
			const terminalBefore = terminalRunBytes(root);
			const mcp = createMcpRuntime({
				cwd: root,
				env: { CLAUDE_CODE_PERMISSION_MODE: "manual" },
				interactive: false,
			});
			mcp.bindClientHandshake({ version: "2.1.236", interactive: false });
			await expect(mcp.callTool("repair_authority_state", { task_id: TASK })).resolves.toMatchObject({
				state: "terminal_owner",
				owner_task_id: TASK,
			});
			expect(existsSync(claimPath)).toBe(false);
			expect(terminalRunBytes(root)).toEqual(terminalBefore);
			expect(existsSync(join(root, ".imm/audit"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("schema removes command-owned cancellation and agent-supplied authority", () => {
		const { tools } = loadSurface();
		const schema = tools[0].parameters as unknown as Record<string, any>;
		const kinds: string[] = [];
		walkOpKinds(schema, kinds);
		expect(kinds).toContain("advance_assurance");
		expect(kinds).toContain("submit_review");
		expect(kinds).toContain("repair_authority_state");
		expect(kinds).not.toContain("freeze_artifacts");
		expect(kinds).not.toContain("cancel_assurance");
		const submitReview = schema.properties.action.anyOf.find(
			(item: Record<string, any>) => item.properties?.op?.const === "submit_review",
		);
		expect(Object.keys(submitReview.properties)).toEqual(["op", "verdict"]);
		expect(submitReview.required).toEqual(["op"]);
		const requestAuthorization = schema.properties.action.anyOf.find(
			(item: Record<string, any>) => item.properties?.op?.const === "request_authorization",
		);
		// record_revision is a staleness precondition for a single-task Lane decision relay (Spec drive-always-lanes D11); it carries no authority.
		expect(Object.keys(requestAuthorization.properties)).toEqual(["op", "record_revision"]);
		const requestStop = schema.properties.action.anyOf.find(
			(item: Record<string, any>) => item.properties?.op?.const === "request_stop",
		);
		expect(Object.keys(requestStop.properties)).toEqual(["op", "record_revision"]);
		expect(requestStop.required).toEqual(["op"]);
	});

	test("omitted task_id falls back to the sole active task and fails closed with task_id_required when none is active", async () => {
		const activeRoot = makeEnrolledRoot();
		const emptyRoot = mkdtempSync(join(tmpdir(), "imm-pi-no-active-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: emptyRoot });
			const { tools } = loadSurface();
			const tool = tools[0];
			let failurePayload: Record<string, unknown> | null = null;
			try {
				await tool.execute(
					"no-active",
					{ action: { op: "advance_assurance" } },
					undefined,
					undefined,
					makeCtx(emptyRoot, makeUI()),
				);
			} catch (error) {
				failurePayload = JSON.parse(error instanceof Error ? error.message : String(error)) as Record<string, unknown>;
			}
			expect(failurePayload).toMatchObject({ state: "blocked", code: "task_id_required" });

			const resolved = await tool.execute(
				"resolved-active",
				{ action: { op: "record_finding", finding: { id: "f-omitted", kind: "advisory", acceptance_id: null, summary: "note" } } },
				undefined,
				undefined,
				makeCtx(activeRoot, makeUI()),
			);
			expect(resolved.details).toMatchObject({ state: "recorded", operation: "record_finding" });
			expect(storedRecordBytesFor(activeRoot, TASK)).toContain("f-omitted");
		} finally {
			rmSync(activeRoot, { recursive: true, force: true });
			rmSync(emptyRoot, { recursive: true, force: true });
		}
	});

	test("revise_intent preserves sidecar identity, passes the old token, persists success, and rolls back precommit failure", { timeout: 15000 }, async () => {
		const successRoot = makeEnrolledRoot();
		const failureRoot = makeEnrolledRoot();
		const nextIntent = {
			...INTENT,
			revision: 2,
			scope_hint: [...INTENT.scope_hint, "plugins/immune-brain/.pi-extension/nested"],
			// A run-parameter change stays compatible; an added acceptance item is breaking (Spec branch-boundary D6).
			acceptance: [{ ...INTENT.acceptance[0], verification: INTENT.acceptance[0].verification.replace('"timeout_ms":1000', '"timeout_ms":2000') }],
		};
		const normalizedNextIntent = { ...nextIntent, scope_hint: [...INTENT.scope_hint] };
		const revise = (tool: RegisteredTool, root: string, intent: unknown) => tool.execute(
			"revise",
			{ task_id: TASK, action: { op: "revise_intent", next_intent: intent } },
			undefined,
			undefined,
			makeCtx(root, makeUI()),
		);
		try {
			const successPath = join(successRoot, "docs", "plans", `${TASK}.intent.json`);
			const successInode = statSync(successPath).ino;
			const success = await revise(loadSurface().tools[0], successRoot, nextIntent);
			expect(success.details).toMatchObject({ state: "recorded", operation: "revise_intent" });
			expect(statSync(successPath).ino).toBe(successInode);
			expect(JSON.parse(readFileSync(successPath, "utf8"))).toEqual(parseTaskIntentV1(normalizedNextIntent));
			expect(JSON.parse(storedRecordBytesFor(successRoot, TASK))).toMatchObject({
				intent_snapshot: { revision: 2 },
				intent_ref: { content_hash: canonicalIntentHash(parseTaskIntentV1(normalizedNextIntent)) },
			});

			const failurePath = join(failureRoot, "docs", "plans", `${TASK}.intent.json`);
			const priorBytes = readFileSync(failurePath, "utf8");
			const failureInode = statSync(failurePath).ino;
			const incompatible = { ...nextIntent, goal: "breaking goal" };
			const failed = await capturedToolFailure(revise(loadSurface().tools[0], failureRoot, incompatible));
			expect(failed).toMatchObject({
				contract: "immune_brain/tool_failure/v1",
				tool: "imm_kernel_canary",
				operation: "revise_intent",
				state: "failed",
				code: "mutation_failed",
			});
			expect(statSync(failurePath).ino).toBe(failureInode);
			expect(readFileSync(failurePath, "utf8")).toBe(priorBytes);
			expect(JSON.parse(storedRecordBytesFor(failureRoot, TASK))).toMatchObject({ intent_snapshot: { revision: 1 } });
		} finally {
			rmSync(successRoot, { recursive: true, force: true });
			rmSync(failureRoot, { recursive: true, force: true });
		}
	});

	test("QA snapshot keeps current-task sidecar ownership after Intent revision", { timeout: 15000 }, async () => {
		const dependencyFreeVerification = (timeout_ms: number) => JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: {
				executable: "git",
				argv: ["diff", "--check", "--cached"],
				cwd: ".",
				timeout_ms,
				max_output_bytes: 1_024,
			},
		});
		// Enrolled with a command QA can run here; the revision then changes only a
		// run parameter, which stays compatible (Spec branch-boundary D6).
		const enrolled = { ...INTENT, acceptance: [{ ...INTENT.acceptance[0], verification: dependencyFreeVerification(1_000) }] };
		const ownRoot = makeEnrolledRoot(enrolled);
		const foreignRoot = makeEnrolledRoot(enrolled);
		try {
			const ownTool = loadSurface().tools[0];
			await ownTool.execute("revise", {
				task_id: TASK,
				action: {
					op: "revise_intent",
					next_intent: {
						...enrolled,
						revision: 2,
						acceptance: [{ ...enrolled.acceptance[0], verification: dependencyFreeVerification(2_000) }],
					},
				},
			}, undefined, undefined, makeCtx(ownRoot, makeUI()));
			const ready = await ownTool.execute(
				"advance",
				{ task_id: TASK, action: { op: "advance_assurance" } },
				undefined,
				undefined,
				makeCtx(ownRoot, makeUI()),
			);
			expect(JSON.parse(ready.content[0].text)).toMatchObject({
				state: "review_ready",
				next_action: "run review_session.run_command (or create_command then await_command), then submit_review",
			});

			// Spec branch-boundary-r2 D23: another task's sidecar is not this task's
			// planning, so it is delivered and disclosed beyond the estimate.
			writeFileSync(join(foreignRoot, "docs", "plans", "other-task.intent.json"), "{}\n");
			execFileSync("git", ["add", "--", "docs/plans/other-task.intent.json"], { cwd: foreignRoot });
			const foreignTool = loadSurface().tools[0];
			const foreign = await foreignTool.execute(
				"advance",
				{ task_id: TASK, action: { op: "advance_assurance" } },
				undefined,
				undefined,
				makeCtx(foreignRoot, makeUI()),
			);
			expect(JSON.parse(foreign.content[0].text)).toMatchObject({ state: "review_ready" });
			const sessions = join(foreignRoot, ".imm", "state", "sessions");
			const slot = readdirSync(sessions).find((name) => name.startsWith("review-"));
			expect(slot).toBeDefined();
			expect(readFileSync(join(sessions, slot!, "brief.md"), "utf8")).toMatch(/Delivered paths outside the TaskIntent estimate: [^\n]*docs\/plans\/other-task\.intent\.json/);
		} finally {
			rmSync(ownRoot, { recursive: true, force: true });
			rmSync(foreignRoot, { recursive: true, force: true });
		}
	});

	for (const [failure, attempts] of [["EINTR", 2], ["EAGAIN", 2], ["EACCES", 1], ["semantic", 1], ["foreign-claim", 1]] as const) {
		test(`registered Tool stops after ${attempts} initial projections on ${failure}`, async () => {
			const root = makeEnrolledRoot();
			const runtime = require("../plugins/immune-brain/runtime/kernel/assurance_projection.ts");
			const project = runtime.projectAssurance;
			const before = await readTaskRecordRaw(root, TASK);
			let qaCalls = 0;
			const probe = spyOn(runtime, "projectAssurance").mockImplementation(async (...args: any[]) => {
				if (failure === "semantic") return { ...await project(...args), error: "authority conflict" };
				if (failure === "foreign-claim") {
					const fresh = await project(...args);
					return { ...fresh, claim: { ...fresh.claim, task_id: "another-task" } };
				}
				throw Object.assign(new Error("read failed"), { code: failure });
			});
			try {
				const tool = loadSurface({ runQa: async () => { qaCalls++; throw new Error("QA must not start"); } }).tools[0];
				const blocked = await capturedToolFailure(tool.execute("advance", {
					task_id: TASK, action: { op: "advance_assurance" },
				}, undefined, undefined, makeCtx(root, makeUI())));
				expect(probe).toHaveBeenCalledTimes(attempts);
				expect(blocked).toMatchObject({ recovery_error: "fresh_kernel_projection_unavailable", next_action: "inspect authority state" });
				expect(blocked.recovery).toBeUndefined();
				expect(qaCalls).toBe(0);
				expect((await readTaskRecordRaw(root, TASK)).revision).toBe(before.revision);
			} finally {
				probe.mockRestore();
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

	test("registered Tool returns prerequisite-changing recovery actions", { timeout: 15000 }, async () => {
		const unstagedRoot = makeEnrolledRoot();
		const resolutionReasons = ["executable_or_cwd_unavailable", "process_launch_failed", "process_cleanup_failed"] as const;
		const resolutionRoots = resolutionReasons.map(() => makeEnrolledRoot());
		try {
			writeFileSync(join(unstagedRoot, "plugins", "immune-brain", ".pi-extension", "task.ts"), "export const task = 'changed';\n");
			// Status stays readable with an unstaged in-scope path; the refusal and
			// its recovery action belong to the operation that freezes a snapshot.
			const status = await loadSurface().tools[0].execute(
				"status",
				{ task_id: TASK, action: { op: "status" } },
				undefined,
				undefined,
				makeCtx(unstagedRoot, makeUI()),
			);
			expect(JSON.parse(status.content[0].text).warnings).toMatchObject([{
				code: "unstaged_scope_paths",
				paths: ["plugins/immune-brain/.pi-extension/task.ts"],
			}]);
			const unstaged = await capturedToolFailure(loadSurface().tools[0].execute(
				"advance",
				{ task_id: TASK, action: { op: "advance_assurance" } },
				undefined,
				undefined,
				makeCtx(unstagedRoot, makeUI()),
			));
			expect(unstaged).toMatchObject({
				code: "assurance_blocked",
				next_action: "stage only the listed task-owned paths, then retry the blocked operation",
			});

			for (const [index, reason] of resolutionReasons.entries()) {
				const resolutionTool = loadSurface({
					runQa: async () => { throw new QaPreparationError("resolution", ["A1"], reason); },
				}).tools[0];
				const resolution = await capturedToolFailure(resolutionTool.execute(
					"advance",
					{ task_id: TASK, action: { op: "advance_assurance" } },
					undefined,
					undefined,
					makeCtx(resolutionRoots[index], makeUI()),
				));
				expect(resolution.next_action).toBe("Repair the identified verification environment, then call advance_assurance; a local check is non-attesting.");
				expect(resolution).toMatchObject({ environment_failure: true, recovery: {
					category: "environment", task_id: TASK, acceptance_ids: ["A1"], finding_ids: [],
				} });
				expect((await readTaskRecordRaw(resolutionRoots[index], TASK)).record?.attestations).toHaveLength(0);
			}
		} finally {
			rmSync(unstagedRoot, { recursive: true, force: true });
			for (const root of resolutionRoots) rmSync(root, { recursive: true, force: true });
		}
	});

	test("a failed prepare stage returns its conditions and stderr tail in the Tool result, never in the record", { timeout: 15000 }, async () => {
		const root = makeEnrolledRoot();
		const secret = "pi-prepare-tail-canary-S1";
		const observation = {
			conditions: { delivery: "isolated_materialization", worktree_node_modules: "absent" },
			declared_timeout_ms: 4321,
			stderr_tail: `resolving\n${secret}\n`,
		} as const;
		try {
			const tool = loadSurface({
				runQa: async () => { throw new QaPreparationError("prepare", ["A1"], "timeout", [], observation); },
			}).tools[0];
			const failure = await capturedToolFailure(tool.execute(
				"advance",
				{ task_id: TASK, action: { op: "advance_assurance" } },
				undefined,
				undefined,
				makeCtx(root, makeUI()),
			));
			expect(failure).toMatchObject({ environment_failure: true, prepare_observation: observation });
			expect(failure.message).toContain("reproduction in the live worktree is not equivalent");
			expect(JSON.stringify(failure.diagnostics ?? [])).not.toContain(secret);
			expect(JSON.stringify(failure.recovery ?? {})).not.toContain(secret);
			expect(JSON.stringify((await readTaskRecordRaw(root, TASK)).record)).not.toContain(secret);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("advance emits bounded foreground updates and returns one CLI Review session", { timeout: 15000 }, async () => {
	const root = makeEnrolledRoot();
	try {
		const updates: unknown[] = [];
		let latestReviewSnapshot!: SnapshotDescriptor;
		const { tools } = loadSurface({
			buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) => {
				const built = minimalAssurance(role, rootPath, current);
				if (role === "review") latestReviewSnapshot = built.snapshot;
				return built;
			},
		runQa: async (snapshot: SnapshotDescriptor, _descriptors: Map<string, unknown>, options: { onProgress?: (value: unknown) => void }) => {
				options.onProgress?.({ index: 1, total: 1, acceptance_id: "A1", phase: "passed", elapsed_ms: 1 });
				return { contract: "assurance_kernel/assurance_verdict/v2", role: "qa", task_id: TASK, snapshot_digest: snapshotDigest(snapshot), decision: "pass", approval: { kind: "qa", authority_role: "qa", summary: "passed" } };
			},
			applyVerdict: async (_ctx: unknown, input: { hooks?: { onCommit?: () => void } }) => input.hooks?.onCommit?.(),
		});
		const tool = tools[0];
		const result = await tool.execute("advance", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, (update: unknown) => updates.push(update), makeCtx(root, makeUI()));
		const parsed = JSON.parse(result.content[0].text);
		expect(parsed.state).toBe("review_ready");
		expect(parsed.next_action).toBe("run review_session.run_command (or create_command then await_command), then submit_review");
		expect(parsed.task_state).toMatchObject({ lifecycle: "active", artifact_state: "frozen", record_revision: expect.any(String) });
		expect(typeof parsed.review_session.create_command).toBe("string");
		expect(parsed).not.toHaveProperty("agent_params");
		const progressUpdate = updates.find((item) =>
			(item as { details?: { acceptance_id?: string } }).details?.acceptance_id === "A1"
		) as { details: Record<string, unknown> } | undefined;
		expect(progressUpdate?.details).toMatchObject({
			stage: "verifying",
			current: 1,
			total: 1,
			acceptance_id: "A1",
			acceptance_phase: "passed",
			elapsed_ms: 1,
		});
		// The reserved reviewer runs first: the receipt is the submitted authority.
		runReservedReview(parsed, { contract: "assurance_kernel/assurance_verdict/v2", role: "review", task_id: TASK,
			snapshot_digest: snapshotDigest(latestReviewSnapshot), decision: "pass",
			approval: { kind: "review", authority_role: "reviewer", summary: "passed", inspected_paths: [...latestReviewSnapshot.dirty_files] } });
		const invalid = await capturedToolFailure(tool.execute("submit-invalid", { task_id: TASK, action: { op: "submit_review", verdict: { decision: "pass" } } }, undefined, undefined, makeCtx(root, makeUI())));
		expect(invalid).toMatchObject({ code: "verdict_invalid", next_action: "fix the verdict payload and resubmit submit_review; the Review reservation remains active; do not re-dispatch the reviewer" });
		const repeatedAdvance = await capturedToolFailure(tool.execute("advance-again", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, makeCtx(root, makeUI())));
		expect(repeatedAdvance).toMatchObject({ code: "verdict_invalid", next_action: "fix the verdict payload and resubmit submit_review; the Review reservation remains active; do not re-dispatch the reviewer" });
	} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("cancellation after invocation commit cannot abandon the Kernel QA mutation", { timeout: 15000 }, async () => {
		const root = makeEnrolledRoot();
		const controller = new AbortController();
		try {
			let latestReviewSnapshot!: SnapshotDescriptor;
		const { tools } = loadSurface({
				buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) =>
					minimalAssurance(role, rootPath, current),
				runQa: async (snapshot: SnapshotDescriptor) => ({
					contract: "assurance_kernel/assurance_verdict/v2",
					role: "qa",
					task_id: TASK,
					snapshot_digest: snapshotDigest(snapshot),
					decision: "pass",
					approval: { kind: "qa", authority_role: "qa", summary: "passed" },
				}),
				qaOnAuthorityCommit: () => controller.abort(),
			});
			const tool = tools[0];
			const result = await capturedToolFailure(tool.execute(
				"advance",
				{ task_id: TASK, action: { op: "advance_assurance" } },
				controller.signal,
				undefined,
				makeCtx(root, makeUI()),
			));
			expect(result.state).toBe("review_preparation_failed");
			const record = JSON.parse(storedRecordBytes(root));
			expect(record.attestations.some((attestation: { kind: string }) => attestation.kind === "qa")).toBe(true);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("host cancellation reaches the foreground QA Tool and performs no QA authority write", { timeout: 15000 }, async () => {
		const root = makeEnrolledRoot();
		try {
			let release!: () => void;
			const gate = new Promise<void>((resolve) => { release = resolve; });
			let applyCount = 0;
			const controller = new AbortController();
			let latestReviewSnapshot!: SnapshotDescriptor;
		const { tools } = loadSurface({
				buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) => minimalAssurance(role, rootPath, current),
				runQa: async () => { await gate; throw new DOMException("aborted", "AbortError"); },
				applyVerdict: async () => { applyCount += 1; },
			});
			const tool = tools[0];
			const pending = tool.execute("cancel", { task_id: TASK, action: { op: "advance_assurance" } }, controller.signal, undefined, makeCtx(root, makeUI()));
			controller.abort();
			release();
			expect(JSON.parse((await pending).content[0].text).state).toBe("cancelled");
			expect(applyCount).toBe(0);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("interaction-layout: pipeline milestones accurately track workflow progression across states", () => {
		const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
		// 1. Planning
		const planMilestones = renderPipelineMilestones("Planning", fakeTheme);
		expect(planMilestones).toContain("[1.Plan ●]");
		expect(planMilestones).toContain("[2.Exec ○]");
		expect(planMilestones).toContain("[3.QA ○]");
		expect(planMilestones).toContain("[4.Review ○]");

		// 2. Working
		const workMilestones = renderPipelineMilestones("Working", fakeTheme);
		expect(workMilestones).toContain("[1.Plan ✔]");
		expect(workMilestones).toContain("[2.Exec ●]");
		expect(workMilestones).toContain("[3.QA ○]");

		// 3. Verifying
		const qaMilestones = renderPipelineMilestones("Verifying", fakeTheme);
		expect(qaMilestones).toContain("[1.Plan ✔]");
		expect(qaMilestones).toContain("[2.Exec ✔]");
		expect(qaMilestones).toContain("[3.QA ●]");
		expect(qaMilestones).toContain("[4.Review ○]");

		// 4. Reviewing
		const reviewMilestones = renderPipelineMilestones("Reviewing", fakeTheme);
		expect(reviewMilestones).toContain("[1.Plan ✔]");
		expect(reviewMilestones).toContain("[2.Exec ✔]");
		expect(reviewMilestones).toContain("[3.QA ✔]");
		expect(reviewMilestones).toContain("[4.Review ●]");

		// 5. Completed
		const doneMilestones = renderPipelineMilestones("Completed", fakeTheme);
		expect(doneMilestones).toContain("[1.Plan ✔]");
		expect(doneMilestones).toContain("[2.Exec ✔]");
		expect(doneMilestones).toContain("[3.QA ✔]");
		expect(doneMilestones).toContain("[4.Review ✔]");

		// 6. Blocked
		const blockedMilestones = renderPipelineMilestones("Blocked", fakeTheme);
		expect(blockedMilestones).toContain("[2.Exec ⚠]");

		// 7. Stopped
		const stoppedMilestones = renderPipelineMilestones("Stopped", fakeTheme);
		expect(stoppedMilestones).toContain("[2.Exec ■]");
	});

	test("interaction-layout: task rail optionally displays pipeline row when requested", () => {
		const fakeTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;
		const ui = makeUI();
		const ctx = makeCtx(process.cwd(), ui);
		presentTaskRail(ctx, {
			task_id: "pipeline-task",
			state: "Working",
			result: "Coding in progress",
			next: "Run QA tests",
			pipeline: true,
		});
		const widget = ui.widgetCalls.at(-1)?.content;
		const lines = (widget as (tui: unknown, theme: unknown) => { render(width: number): string[] })({}, fakeTheme).render(120);
		expect(lines[0]).toContain("Task pipeline-task · ● Working");
		expect(lines[1]).toContain("Pipeline:");
		expect(lines[1]).toContain("[1.Plan ✔]");
		expect(lines[1]).toContain("[2.Exec ●]");
		expect(lines[2]).toBe("Result: Coding in progress");
		expect(lines[3]).toBe("Next: Run QA tests");
	});

	test("interaction-layout: boundedPath intelligently preserves filename and root components", () => {
		// 1. Short path: returns verbatim
		expect(boundedPath("src/index.ts", 30)).toBe("src/index.ts");

		// 2. Long path with directory: preserves filename at end
		const longPath = "plugins/immune-brain/.pi-extension/pi-canary-interaction.ts";
		const truncated = boundedPath(longPath, 35);
		expect(truncated).toContain("pi-canary-interaction.ts");
		expect(truncated.endsWith("pi-canary-interaction.ts")).toBe(true);

		// 3. Path without slash: falls back to regular bounded truncation
		const noSlashTruncated = boundedPath("very_long_file_name_without_slashes.ts", 15);
		expect(noSlashTruncated).toContain("very_long_file");
		expect(noSlashTruncated).toContain("…");
	});

	test("interaction-layout: authority dialog supports single-key decisions (y/n) and formatted summary", async () => {
		let chosenResult: string | undefined;
		const fakePi = { events: { emit: () => true } };
		const fakeCtx = {
			ui: {
				custom: async (factory: any) => {
					let selected: string | undefined;
					const component = factory(
						{ requestRender: () => undefined },
						{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
						{},
						(res: string | undefined) => { selected = res; },
					);
					// Verify summary formatting includes key highlights
					const rendered = component.render(120).join("\n");
					expect(rendered).toContain("Risk: material");
					expect(rendered).toContain("Goal: migrate layout");
					expect(rendered).toContain("y/enter: confirm");
					expect(rendered).toContain("n/esc: cancel");

					// Test single-key 'y' selection
					component.handleInput("y");
					return selected;
				},
				notify: () => undefined,
			},
		};

		const confirmed = await requestAuthorityDialog(
			fakePi as any,
			fakeCtx as any,
			{ attention_id: "test-att", task_id: "test-task", reason: "enrollment" },
			{
				title: "Confirm Enrollment",
				summary: "Task: test-task\nGoal: migrate layout\nRisk: material",
				details: "Digest: sha256:1234",
				actions: [
					{ value: "confirm", label: "Confirm", description: "Proceed" },
					{ value: "cancel", label: "Cancel", description: "Abort" },
				],
			},
		);
		expect(confirmed).toBe("confirm");

		// Test single-key 'n' selection
		const cancelCtx = {
			ui: {
				custom: async (factory: any) => {
					let selected: string | undefined;
					const component = factory(
						{ requestRender: () => undefined },
						{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
						{},
						(res: string | undefined) => { selected = res; },
					);
					component.handleInput("n");
					return selected;
				},
				notify: () => undefined,
			},
		};
		const cancelled = await requestAuthorityDialog(
			fakePi as any,
			cancelCtx as any,
			{ attention_id: "test-att-2", task_id: "test-task", reason: "enrollment" },
			{
				title: "Confirm Enrollment",
				summary: "Task: test-task\nGoal: migrate layout",
				details: "Digest: sha256:1234",
				actions: [
					{ value: "confirm", label: "Confirm", description: "Proceed" },
					{ value: "cancel", label: "Cancel", description: "Abort" },
				],
			},
		);
		expect(cancelled).toBe("cancel");
	});

	test("status omits task_id cleanly, surfaces preflight storage_layout, risk_floor, local_intents, and kernel_cli_path, and fails fast on unreadable layout", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-status-preflight-"));
		try {
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
			writeFileSync(join(root, ".gitignore"), ".imm/\n");
			execFileSync("git", ["add", ".gitignore"], { cwd: root });
			execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
			mkdirSync(join(root, ".imm", "state", "intents"), { recursive: true });
			writeFileSync(
				join(root, ".imm", "state", "intents", "settings-redesign-1651.intent.json"),
				JSON.stringify({ task_id: "settings-redesign-1651" }),
			);
			// Symlinks under .imm/state/intents/ must be skipped, never followed.
			const outside = join(root, "outside.json");
			writeFileSync(outside, JSON.stringify({ task_id: "escaped-task" }));
			symlinkSync(outside, join(root, ".imm", "state", "intents", "escaped.intent.json"));

			const { tools } = loadSurface();
			const kernel = tools.find((tool) => tool.name === "imm_kernel_canary")!;
			expect(Check(kernel.parameters as never, { action: { op: "status" } })).toBe(true);

			const ui = makeUI();
			const ctx = makeCtx(root, ui);
			const idleResult = await kernel.execute("status-idle", { action: { op: "status" } }, undefined, undefined, ctx);
			const idle = JSON.parse(idleResult.content[0].text);
			expect(idle.plugin_version).toBe(PLUGIN_VERSION);
			expect(idle.task_id).toBeNull();
			expect(idle.active_task).toBeNull();
			expect(idle.storage_layout).toEqual({ layout: "ready" });
			expect(idle.risk_floor).toEqual({ present: false, path: RISK_FLOOR_DECLARATION_PATH });
			expect(idle.local_intents).toEqual([
				{ task_id: "settings-redesign-1651", path: ".imm/state/intents/settings-redesign-1651.intent.json" },
			]);
			expect(typeof idle.kernel_cli_path).toBe("string");
			expect(idle.kernel_cli_path.endsWith("/bin/imm-kernel")).toBe(true);
			expect(idle.blocked_by).toBeUndefined();

			// A corrupted/unreadable kernel.sqlite fails fast directly on status
			// (even with an explicit task_id) without attempting projection.
			writeFileSync(join(root, ".imm", "state", "kernel.sqlite"), "not a valid sqlite database");
			const brokenResult = await kernel.execute("status-broken", { task_id: "explicit-task", action: { op: "status" } }, undefined, undefined, ctx);
			const broken = JSON.parse(brokenResult.content[0].text);
			expect(broken.blocked_by).toBe("layout_not_ready");
			expect(broken.projection_error).toBeUndefined();
			expect(broken.storage_layout.layout).toBe("invalid");
			expect(broken.storage_layout.blocking_path).toBe(".imm/state/kernel.sqlite");
			expect(broken.recovery_action).toContain(".imm/state/kernel.sqlite");
			expect(broken.warnings).toContainEqual(expect.objectContaining({ code: "layout_not_ready" }));

			// Slug-only enroll must still enforce tui_required and layout_not_ready
			// ahead of Initiative slug resolution.
			let nonTuiErr = "";
			try {
				await kernel.execute("slug-non-tui", { action: { op: "enroll", initiative_slug: "missing-init" } }, undefined, undefined, makeCtx(root, makeUI(), "rpc"));
			} catch (error) {
				nonTuiErr = error instanceof Error ? error.message : String(error);
			}
			expect(JSON.parse(nonTuiErr).code).toBe("tui_required");

			let brokenSlugErr = "";
			try {
				await kernel.execute("slug-broken-layout", { action: { op: "enroll", initiative_slug: "missing-init" } }, undefined, undefined, ctx);
			} catch (error) {
				brokenSlugErr = error instanceof Error ? error.message : String(error);
			}
			expect(JSON.parse(brokenSlugErr).code).toBe("layout_not_ready");

			// A pending retired transaction marker (recovery_required) projects
			// layout_recovery_required without advising imm-kernel migrate --storage-layout.
			rmSync(join(root, ".imm", "state", "kernel.sqlite"), { force: true });
			mkdirSync(join(root, ".imm", "state", "transactions"), { recursive: true });
			writeFileSync(
				join(root, ".imm", "state", "transactions", "storage-layout-migration.json"),
				JSON.stringify({ contract: "assurance_kernel/storage_layout_migration/v1" }) + "\n",
			);
			const recoveryResult = await kernel.execute("status-recovery", { action: { op: "status" } }, undefined, undefined, ctx);
			const recovery = JSON.parse(recoveryResult.content[0].text);
			expect(recovery.blocked_by).toBe("layout_recovery_required");
			expect(recovery.storage_layout.layout).toBe("recovery_required");
			expect(recovery.warnings).toContainEqual(expect.objectContaining({ code: "layout_recovery_required" }));
			expect(recovery.recovery_action).not.toContain("migrate --storage-layout");
			expect(recovery.recovery_action).toMatch(/settle or recover.*runtime that wrote it/i);

			let recoverySlugErr = "";
			try {
				await kernel.execute("slug-recovery-layout", { action: { op: "enroll", initiative_slug: "missing-init" } }, undefined, undefined, ctx);
			} catch (error) {
				recoverySlugErr = error instanceof Error ? error.message : String(error);
			}
			const parsedRecoveryErr = JSON.parse(recoverySlugErr);
			expect(parsedRecoveryErr.code).toBe("layout_recovery_required");
			expect(parsedRecoveryErr.next_action).not.toContain("commit the migration diff");
			expect(parsedRecoveryErr.next_action).not.toContain("migrate --storage-layout");

			// On an enrolled workspace, status without task_id resolves the active task automatically.
			const enrolledRoot = makeEnrolledRoot();
			try {
				const activeRes = await kernel.execute("status-active", { action: { op: "status" } }, undefined, undefined, makeCtx(enrolledRoot, makeUI()));
				const active = JSON.parse(activeRes.content[0].text);
				expect(active.task_id).toBe(TASK);
				expect(active.active_task).toBe(TASK);
				expect(active.lifecycle).toBe("active");
				expect(active.storage_layout).toEqual({ layout: "ready" });
			} finally {
				rmSync(enrolledRoot, { recursive: true, force: true });
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("stale Pi extension bundle surfaces blocked_by plugin_bundle_stale on status and refuses enroll before touching Kernel state", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-bundle-stale-"));
		try {
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
			writeFileSync(join(root, ".gitignore"), ".imm/\n");
			execFileSync("git", ["add", ".gitignore"], { cwd: root });
			execFileSync("git", ["commit", "-qm", "init"], { cwd: root });

			const bundlePath = join(root, "imm-canary-work.ts");
			const initialBytes = "// build 1\n";
			writeFileSync(bundlePath, initialBytes);
			const expectedPrefix = createHash("sha256").update(initialBytes).digest("hex").slice(0, 12);
			const { tools } = loadSurface({
				bundleIdentity: watchBundleIdentity(bundlePath),
			});
			const kernel = tools.find((tool) => tool.name === "imm_kernel_canary")!;
			const ctx = makeCtx(root, makeUI());

			const freshStatus = JSON.parse((await kernel.execute("s1", { action: { op: "status" } }, undefined, undefined, ctx)).content[0].text);
			expect(freshStatus.blocked_by).toBeUndefined();
			expect(freshStatus.loaded_bundle).toEqual({ path: bundlePath, sha256_prefix: expectedPrefix });

			// Exercise the real file watcher via an actual on-disk update.
			writeFileSync(bundlePath, "// build 2 — updated on disk after extension startup\n");
			const staleStatus = JSON.parse((await kernel.execute("s2", { action: { op: "status" } }, undefined, undefined, ctx)).content[0].text);
			expect(staleStatus.blocked_by).toBe("plugin_bundle_stale");
			expect(staleStatus.recovery_action).toContain("/reload");
			expect(staleStatus.warnings).toContainEqual(expect.objectContaining({ code: "plugin_bundle_stale", paths: [bundlePath] }));

			let enrollError: string | null = null;
			try {
				await kernel.execute("e1", { task_id: "any-task", action: { op: "enroll" } }, undefined, undefined, ctx);
			} catch (error) {
				enrollError = error instanceof Error ? error.message : String(error);
			}
			expect(enrollError).not.toBeNull();
			const parsed = JSON.parse(enrollError!);
			expect(parsed.code).toBe("plugin_bundle_stale");
			expect(parsed.next_action).toContain("/reload");
			expect(existsSync(join(root, ".imm", "state", "kernel.sqlite"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("S1-A3: Pi status supports task_id and initiative_slug zero-write preflight without failing on un-enrolled candidates", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-status-preflight-"));
		try {
			const slug = "pi-preflight";
			const taskId = `${slug}-s1`;
			mkdirSync(join(root, "docs", "plans"), { recursive: true });
			mkdirSync(join(root, "docs", "initiatives"), { recursive: true });
			mkdirSync(join(root, "src"), { recursive: true });
			writeFileSync(join(root, ".gitignore"), ".imm/\n");
			writeFileSync(join(root, "src", "target.ts"), "export const v = 1;\n");
			writeFileSync(join(root, "outside.ts"), "export const o = 1;\n");
			writeFileSync(join(root, "docs", "plans", `${taskId}.intent.json`), `${JSON.stringify({
				contract: "assurance_kernel/task_intent/v1",
				task_id: taskId,
				owner: "user",
				goal: "pi preflight",
				acceptance: [{ id: "A1", assertion: "ok", verification: "bun test" }],
				scope_hint: [`docs/plans/${taskId}.intent.json`, "src/target.ts"],
				risk: "material",
				revision: 1,
			}, null, 2)}\n`);
			writeFileSync(join(root, "docs", "initiatives", `${slug}.md`), `# ${slug}\n\n## S1: First\nTasks:\n- ${taskId}\n`);
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
			execFileSync("git", ["add", "-A"], { cwd: root });
			execFileSync("git", ["commit", "-qm", "init"], { cwd: root });

			const { tools } = loadSurface();
			const kernel = tools.find((tool) => tool.name === "imm_kernel_canary")!;
			expect(Check(kernel.parameters as never, { action: { op: "status", initiative_slug: slug } })).toBe(true);

			const ctx = makeCtx(root, makeUI());
			writeFileSync(join(root, "outside.ts"), "export const o = 2;\n");
			execFileSync("git", ["add", "outside.ts"], { cwd: root });
			const cleanTask = JSON.parse((await kernel.execute("p1", { task_id: taskId, action: { op: "status" } }, undefined, undefined, ctx)).content[0].text);
			const cleanInit = JSON.parse((await kernel.execute("p2", { action: { op: "status", initiative_slug: slug } }, undefined, undefined, ctx)).content[0].text);
			expect(cleanTask.enrollment_blockers).toEqual([]);
			expect(cleanInit.enrollment_blockers).toEqual([]);
			expect(existsSync(join(root, ".imm", "state"))).toBe(false);

			writeFileSync(join(root, "src", "target.ts"), "export const v = 2;\n");
			execFileSync("git", ["add", "src/target.ts"], { cwd: root });
			const dirtyTask = JSON.parse((await kernel.execute("p3", { task_id: taskId, action: { op: "status" } }, undefined, undefined, ctx)).content[0].text);
			const dirtyInit = JSON.parse((await kernel.execute("p4", { action: { op: "status", initiative_slug: slug } }, undefined, undefined, ctx)).content[0].text);
			expect(dirtyTask.enrollment_blockers).toHaveLength(1);
			expect(dirtyTask.enrollment_blockers[0]).toContain("workspace_not_clean: src/target.ts");
			expect(dirtyTask.enrollment_blockers[0]).toContain("staged_in_scope: src/target.ts");
			expect(dirtyInit.enrollment_blockers).toEqual(dirtyTask.enrollment_blockers);
			expect(existsSync(join(root, ".imm", "state"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("advance_assurance schema accepts optional settlement_disclosure and validates invalid values (#601)", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tools } = loadSurface({
				buildAssurance: async (rootPath: string, _task: string, role: "qa" | "review", current: { projection?: Record<string, any> }) => minimalAssurance(role, rootPath, current),
				runQa: async (snapshot: SnapshotDescriptor) => ({
					contract: "assurance_kernel/assurance_verdict/v2",
					role: "qa",
					task_id: TASK,
					snapshot_digest: snapshotDigest(snapshot),
					decision: "pass",
					approval: { kind: "qa", authority_role: "qa", summary: "passed" },
				}),
			});
			const kernel = tools.find((tool) => tool.name === "imm_kernel_canary")!;
			expect(Check(kernel.parameters as never, { task_id: TASK, action: { op: "advance_assurance" } })).toBe(true);
			expect(Check(kernel.parameters as never, { task_id: TASK, action: { op: "advance_assurance", settlement_disclosure: ["default: keep contract"] } })).toBe(true);
			expect(Check(kernel.parameters as never, { task_id: TASK, action: { op: "advance_assurance", settlement_disclosure: [123] } })).toBe(false);

			await expect(
				kernel.execute("bad-disclosure", { task_id: TASK, action: { op: "advance_assurance", settlement_disclosure: [""] } }, undefined, undefined, makeCtx(root, makeUI())),
			).rejects.toThrow(/non-empty string/);

			await kernel.execute(
				"good-disclosure",
				{ task_id: TASK, action: { op: "advance_assurance", settlement_disclosure: ["  default: keep contract  "] } },
				undefined,
				undefined,
				makeCtx(root, makeUI()),
			);
			expect(JSON.parse(storedRecordBytes(root)).settlement_disclosure).toEqual(["default: keep contract"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
