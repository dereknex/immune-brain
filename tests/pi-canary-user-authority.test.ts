// P2B2 U2: literal-user authority. Covers the TUI-only gate, exact operation
// union, confirmation requirement (cancellation/timeout/abort = zero writes),
// and the confirmed begin-drain path with capability-bound application.

import { describe, expect, mock, test } from "bun:test";
import { reviewIncompleteFixture, exhaustReviewForRetry } from "./fixtures/review-incomplete-fixture";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { enrollCanaryTask } from "../plugins/immune-brain/runtime/kernel/enrollment";
import { preparePiCanary } from "../plugins/immune-brain/runtime/kernel/pi_canary_prepare";
import {
	createEnrollmentAuthorityRegistry,
	type EnrollmentCapabilityBinding,
} from "../plugins/immune-brain/runtime/kernel/enrollment_authority";
import {
	readRunRowByTask,
	updateRunRecord,
	withKernelRead,
	withKernelTransaction,
} from "../plugins/immune-brain/runtime/kernel/sqlite_store";
import { readBackendClaim } from "../plugins/immune-brain/runtime/kernel/backend_claim";
import { canonicalIntentHash, parseTaskIntentV1 } from "../plugins/immune-brain/runtime/kernel/intent";
import { readTaskRecordRaw, readAuditTaskPair, readSettledTaskEvidence } from "../plugins/immune-brain/runtime/kernel/storage";
import { taskDeliveryIdentity } from "../plugins/immune-brain/runtime/workspace_scope";
import { anchorForEvidence } from "../plugins/immune-brain/runtime/kernel/refutation";

// Delivery QA has no node_modules; use host seams only when a real Host
// package is absent. The dialog classes mirror pi-canary-work-extension's seam
// because these tests drive the native confirmation dialogs.
async function hostPackagesAvailable(): Promise<boolean> {
	for (const specifier of ["typebox", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"]) {
		try { await import(specifier); }
		catch { return false; }
	}
	return true;
}

if (!(await hostPackagesAvailable())) {
	class Text {
		constructor(private text: string) {}
		setText(text: string) { this.text = text; }
		render() { return this.text.split("\n"); }
		invalidate() {}
	}
	class Container {
		private children: Array<{ render(width: number): string[] }> = [];
		addChild(child: { render(width: number): string[] }) { this.children.push(child); }
		render(width: number) { return this.children.flatMap((child) => child.render(width)); }
		invalidate() { for (const child of this.children) (child as any).invalidate?.(); }
	}
	class DynamicBorder {
		constructor(private style: (text: string) => string) {}
		render(width: number) { return [this.style("─".repeat(Math.max(0, width)))]; }
	}
	class SelectList {
		onSelect?: (item: any) => void;
		onCancel?: () => void;
		private selected = 0;
		constructor(private items: any[]) {}
		render() { return this.items.map((item, index) => `${index === this.selected ? "> " : "  "}${item.label}`); }
		handleInput(input: string) {
			if (input === "\u001b[B") this.selected = Math.min(this.items.length - 1, this.selected + 1);
			else if (input === "\u001b[A") this.selected = Math.max(0, this.selected - 1);
			else if (input === "\r") this.onSelect?.(this.items[this.selected]);
			else if (input === "\u001b") this.onCancel?.();
		}
	}
	mock.module("typebox", () => ({ Type: new Proxy({}, { get: () => () => ({}) }) }));
	mock.module("@earendil-works/pi-coding-agent", () => ({ DynamicBorder }));
	mock.module("@earendil-works/pi-tui", () => ({
		Container,
		SelectList,
		Text,
		sliceByColumn: (text: string, start: number, width?: number) => text.slice(start, width === undefined ? undefined : start + width),
		truncateToWidth: (text: string, width: number, marker = "") => text.length <= width
			? text
			: `${text.slice(0, Math.max(0, width - marker.length))}${marker}`,
		visibleWidth: (text: string) => text.length,
	}));
}
const { buildUserDecisionOperation, deriveAuthorizationOperation } = await import("../plugins/immune-brain/.pi-extension/imm-canary-work.ts");

const TASK = "canary-user-task";
const INTENT = {
	contract: "assurance_kernel/task_intent/v1",
	task_id: TASK,
	goal: "user authority",
	acceptance: [{ id: "A1", assertion: "a1", verification: "true" }],
	scope_hint: ["plugins/immune-brain/.pi-extension", "docs/specs/stop.spec.md", "docs/specs/archive/stop.spec.md"],
	risk: "routine",
	revision: 1,
	owner: "user",
} as const;
const INTENT_HASH = canonicalIntentHash(parseTaskIntentV1(INTENT));

interface FakeUI {
	notifyCalls: Array<{ text: string; kind: string }>;
	confirmCalls: Array<{ title: string; body: string }>;
	inputCalls: Array<{ title: string; placeholder?: string }>;
}
function makeUI(): FakeUI {
	return { notifyCalls: [], confirmCalls: [], inputCalls: [] };
}

function makeEnrolledRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "p2b2-user-"));
	mkdirSync(join(root, "docs", "plans"), { recursive: true });
	mkdirSync(join(root, "docs", "specs"), { recursive: true });
	writeFileSync(join(root, "docs/specs/stop.spec.md"), "# Stop fixture\n");
	mkdirSync(join(root, ".imm/state"), { recursive: true });
	mkdirSync(join(root, "plugins", "immune-brain", ".pi-extension"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "plugins", "immune-brain", ".pi-extension", "owned.ts"), "baseline\n");
	writeFileSync(
		join(root, "docs", "plans", `${TASK}.intent.json`),
		JSON.stringify(INTENT, null, 2) + "\n",
	);
	execFileSync("git", ["add", "-A"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "intent"], { cwd: root });
	const registry = createEnrollmentAuthorityRegistry();
	const prep = preparePiCanary(root, { task_id: TASK, now: "2026-08-12T10:00:00.000Z" });
	const binding: EnrollmentCapabilityBinding = {
		task_id: TASK,
		intent_path: `docs/plans/${TASK}.intent.json`,
		intent_revision: 1,
		intent_content_hash: INTENT_HASH,
		preparation_digest: prep.digest,
		actor_id: "user",
		confirmation_ref: "c",
		nonce: "n",
	};
	enrollCanaryTask(
		root,
		{
			task_id: TASK,
			intent_path: `docs/plans/${TASK}.intent.json`,
			intent_revision: 1,
			preparation_digest: binding.preparation_digest,
			capability: registry.issue(binding),
			capability_binding: binding,
			now: "2026-08-12T10:00:00.000Z",
		},
		registry,
	);
		writeFileSync(join(root, "plugins", "immune-brain", ".pi-extension", "owned.ts"), "task snapshot\n");
	execFileSync("git", ["add", "--", "plugins/immune-brain/.pi-extension/owned.ts"], { cwd: root });
	return root;
}

function mutateStoredRecord(root: string, mutate: (record: Record<string, unknown>) => void): void {
	withKernelTransaction(root, (db) => {
		const run = readRunRowByTask(db, TASK);
		if (!run) throw new Error("fixture run is missing");
		const record = JSON.parse(run.record_json) as Record<string, unknown>;
		mutate(record);
		updateRunRecord(db, run.run_id, run.revision, `${JSON.stringify(record, null, 2)}\n`, new Date().toISOString());
	});
}

function seedOpenUserDecision(root: string): string {
	const id = "decision-review-limit";
	mutateStoredRecord(root, (record) => {
		(record.findings as unknown[]).push({
			id,
			kind: "unresolved_user_decision",
			status: "open",
			acceptance_id: null,
			source: "kernel",
			review_round: 2,
			summary: "Review returned this boundary twice",
		});
	});
	return id;
}

function seedVerifierDispute(root: string): string {
	const record = readTaskRecordRaw(root, TASK).record!;
	const diffHash = taskDeliveryIdentity(root, record).diff_hash;
	const evidence = { trigger: "input reaches the guarded operation", caller_chain: ["plugins/immune-brain/.pi-extension/owned.ts"], violated: { kind: "acceptance" as const, ref: "A1" } };
	const dispute = { decision_id: "user-decision-verifier-fixture", finding: { id: "review-disputed", acceptance_id: "A1", summary: "claim", anchor: anchorForEvidence(evidence), evidence },
		counter_path: "plugins/immune-brain/.pi-extension/owned.ts rejects the input", verdict_sha256: `sha256:${"a".repeat(64)}`,
		intent_content_hash: record.intent_ref.content_hash, diff_hash: diffHash };
	mutateStoredRecord(root, (next) => {
		next.artifact_state = "frozen";
		(next.findings as unknown[]).push({ id: dispute.decision_id, kind: "unresolved_user_decision", status: "open", acceptance_id: "A1", source: "kernel", review_round: null, summary: "claim and counter-path" });
		(next.history as unknown[]).push({ id: "dispute-fixture", at: "2026-11-04T00:00:00Z", type: "record_review_verifier_dispute", from_state: "active:frozen", to_state: "active:frozen", reason: "dispute",
			authority: { authority_kind: "review", actor_id: "reviewer", confirmation_ref: "review-receipt", issued_at: "2026-11-04T00:00:00Z" }, review_verifier_dispute: dispute });
	});
	return dispute.decision_id;
}

function seedOpenReplanRequired(root: string): void {
	mutateStoredRecord(root, (record) => {
		record.artifact_state = "active";
		(record.findings as unknown[]).push({
			id: "rework:review-limit:replan-required",
			kind: "replan_required",
			status: "open",
			acceptance_id: null,
			source: "kernel",
			review_round: 3,
			summary: "Review rework limit reached",
		});
	});
}

/** A boundary parked by budget exhaustion, with the Review finding it would accept. */
function seedBudgetExhaustedBoundary(root: string): void {
	mutateStoredRecord(root, (record) => {
		record.artifact_state = "active";
		(record.findings as unknown[]).push(
			{
				id: "review-open-1",
				kind: "blocking",
				status: "open",
				acceptance_id: null,
				source: "review",
				review_round: 6,
				summary: "remaining review finding",
			},
			{
				id: "rework:review-limit:replan-required",
				kind: "replan_required",
				status: "open",
				acceptance_id: null,
				source: "kernel",
				review_round: 6,
				replan_cause: "budget_exhausted",
				summary: "Review exhausted its 5-round rework budget; a durable replan is required.",
			},
		);
	});
}

function loadSurface(dependencies: Record<string, unknown> = {}): {
	shutdown: () => Promise<void>;
	tool: {
		execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }>;
	};
} {
	const mod = require("../plugins/immune-brain/.pi-extension/imm-canary-work.ts");
	const factory = mod.default as (pi: ExtensionAPI) => void;
	let tool: { execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }>; details?: Record<string, unknown> }> } | undefined;
	const handlers = new Map<string, () => Promise<void>>();
	const pi = {
		on: (event: string, handler: () => Promise<void>) => { handlers.set(event, handler); },
		registerMessageRenderer: () => {},
		registerCommand: () => undefined,
		registerTool: (registered: { name: string; execute: typeof tool extends infer T ? T : never }) => {
			if (registered.name === "imm_kernel_canary") tool = registered as never;
		},
	} as unknown as ExtensionAPI;
	factory(pi, dependencies);
	if (!tool) throw new Error("foreground Tool not registered");
	return { tool, shutdown: async () => { await handlers.get("session_shutdown")?.(); } };
}

function parseToolState(result: { content: Array<{ text: string }>; details?: Record<string, unknown> }): Record<string, unknown> {
	if (result.details && typeof result.details.state === "string") return result.details;
	return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

async function captureToolFailure(promise: Promise<unknown>): Promise<Record<string, unknown>> {
	return promise.then(
		() => { throw new Error("expected Tool failure"); },
		(error: unknown) => JSON.parse(error instanceof Error ? error.message : String(error)),
	);
}

/** Durable authority facts for one task, read from the store. */
function authorityBytes(root: string): { record: string; claim: string } {
	return {
		record: withKernelRead(root, (db) => readRunRowByTask(db, TASK))?.record_json ?? "",
		claim: JSON.stringify(readBackendClaim(root)),
	};
}

/**
 * `confirmResult` true takes the first action, false takes the negative one,
 * `{ downs }` moves down that many items first. `inputs` answers `ui.input`
 * in order; an exhausted queue behaves as the user dismissing the input.
 */
function ctxFor(
	root: string,
	ui: FakeUI,
	confirmResult: boolean | (() => Promise<boolean>) | { downs: number },
	mode = "tui",
	inputs: Array<string | undefined> = [],
) {
	return {
		mode,
		cwd: root,
		signal: new AbortController().signal,
		ui: {
			notify: (text: string, kind: string) => ui.notifyCalls.push({ text, kind }),
			input: async (title: string, placeholder?: string) => {
				ui.inputCalls.push({ title, placeholder });
				return inputs.shift();
			},
			custom: async (factory: any) => {
				let selected: string | undefined;
				const component = factory(
					{ requestRender: () => undefined },
					{ fg: (_color: string, text: string) => text, bold: (text: string) => text },
					{},
					(result: string | undefined) => { selected = result; },
				);
				component.handleInput?.("d");
				const body = component.render(120).join("\n");
				ui.confirmCalls.push({ title: body, body });
				if (typeof confirmResult === "object") {
					for (let step = 0; step < confirmResult.downs; step += 1) component.handleInput?.("\u001b[B");
					component.handleInput?.("\r");
					return selected;
				}
				const approved = typeof confirmResult === "function" ? await confirmResult() : confirmResult;
				if (!approved) {
					// The dialog's own negative shortcut, so the harness never depends on
					// how many options precede "cancel".
					component.handleInput?.("n");
					if (selected === undefined) component.handleInput?.("\u001b[B");
				}
				if (selected === undefined) component.handleInput?.("\r");
				return selected;
			},
		},
	};
}

describe("pi canary user authority", () => {
	test("request_stop confirms and settles the exact active task", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute("stop-active", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, ui, true));
			expect(parseToolState(result)).toMatchObject({ state: "applied", operation: "stop", lifecycle: "stopped" });
			expect(ui.confirmCalls).toHaveLength(1);
			expect(ui.confirmCalls[0].body).toContain("stop");
			expect(readBackendClaim(root)).toBeNull();
			expect(readSettledTaskEvidence(root, TASK)?.record.lifecycle).toBe("stopped");
			// Default audit_export: "local" keeps the terminal proof in SQLite only.
			expect(readAuditTaskPair(root, TASK)).toBeNull();
			expect(readFileSync(join(root, "plugins/immune-brain/.pi-extension/owned.ts"), "utf8")).toBe("task snapshot\n");
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	for (const frozen of [false, true]) {
		test(`request_stop cancellation and confirmation preserve work (frozen=${frozen})`, async () => {
			const root = makeEnrolledRoot();
			try {
				const { tool } = loadSurface();
				if (frozen) await tool.execute("freeze", { task_id: TASK, action: { op: "freeze_artifacts" } }, undefined, undefined, ctxFor(root, makeUI(), true));
				const before = authorityBytes(root);
				const cancelled = await tool.execute("cancel-stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, makeUI(), false));
				expect(parseToolState(cancelled).state).toBe("cancelled");
				expect(authorityBytes(root)).toEqual(before);
				await tool.execute("confirm-stop", { task_id: TASK, action: { op: "request_stop", reason: "forged", actor_id: "forged", capability: {} } }, undefined, undefined, ctxFor(root, makeUI(), true));
				const terminal = readSettledTaskEvidence(root, TASK);
				expect(terminal?.record.lifecycle).toBe("stopped");
				expect(readAuditTaskPair(root, TASK)).toBeNull();
				expect(JSON.stringify(terminal)).not.toContain("forged");
				expect(readBackendClaim(root)).toBeNull();
				const ui = makeUI();
				await captureToolFailure(tool.execute("repeat-stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, ui, true)));
				expect(ui.confirmCalls).toHaveLength(0);
				expect(readSettledTaskEvidence(root, TASK)).toEqual(terminal);
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}

	test("request_stop discards a Tool abort during confirmation", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tool } = loadSurface();
			const before = authorityBytes(root);
			const controller = new AbortController();
			const result = await tool.execute("abort-stop", { task_id: TASK, action: { op: "request_stop" } }, controller.signal, undefined, ctxFor(root, makeUI(), async () => { controller.abort(); return true; }));
			expect(parseToolState(result).state).toBe("cancelled");
			expect(authorityBytes(root)).toEqual(before);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	for (const kind of ["timeout", "session_shutdown"] as const) {
		test(`request_stop ignores a ${kind} confirmation`, async () => {
			const root = makeEnrolledRoot();
			try {
				const { tool, shutdown } = loadSurface();
				const before = authorityBytes(root);
				const context = ctxFor(root, makeUI(), async () => { await shutdown(); return true; });
				if (kind === "timeout") context.ui.custom = async () => undefined;
				const call = tool.execute("interrupted-stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, context);
				if (kind === "timeout") expect(parseToolState(await call).state).toBe("cancelled");
				else await captureToolFailure(call);
				expect(authorityBytes(root)).toEqual(before);
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}

	for (const kind of ["non-tui", "foreign-task", "provider-error", "concurrent"] as const) {
		test(`request_stop fails closed for ${kind}`, async () => {
			const root = makeEnrolledRoot();
			try {
				const { tool } = loadSurface();
				const before = authorityBytes(root);
				const ui = makeUI();
				const context = ctxFor(root, ui, async () => {
					if (kind === "provider-error") throw new Error("dialog unavailable");
					if (kind === "concurrent") {
						const otherUi = makeUI();
						await captureToolFailure(tool.execute("second-stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, otherUi, true)));
						expect(otherUi.confirmCalls).toHaveLength(0);
						return false;
					}
					return true;
				}, kind === "non-tui" ? "rpc" : "tui");
				const call = tool.execute("negative-stop", { task_id: kind === "foreign-task" ? "another-task" : TASK, action: { op: "request_stop" } }, undefined, undefined, context);
				if (kind === "concurrent") expect(parseToolState(await call).state).toBe("cancelled");
				else await captureToolFailure(call);
				expect(authorityBytes(root)).toEqual(before);
				if (kind === "non-tui" || kind === "foreign-task") expect(ui.confirmCalls).toHaveLength(0);
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}

	// ADR 0045: the workspace never vetoes a stop, not even when it moves under the dialog.
	test("request_stop settles when the workspace changes during confirmation", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tool } = loadSurface();
			const result = await tool.execute("drift-stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, makeUI(), async () => {
				writeFileSync(join(root, "plugins/immune-brain/.pi-extension/owned.ts"), "concurrent change\n");
				execFileSync("git", ["add", "."], { cwd: root });
				return true;
			}));
			expect(parseToolState(result)).toMatchObject({ state: "applied", lifecycle: "stopped" });
			expect(readBackendClaim(root)).toBeNull();
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("request_stop rejects running assurance before opening confirmation", async () => {
		const root = makeEnrolledRoot();
		let release!: () => void;
		let entered!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const ready = new Promise<void>((resolve) => { entered = resolve; });
		const { tool } = loadSurface({ advanceBeforeProjection: async () => { entered(); await gate; } });
		const controller = new AbortController();
		const running = tool.execute("qa", { task_id: TASK, action: { op: "advance_assurance" } }, controller.signal, undefined, ctxFor(root, makeUI(), true)).catch(() => undefined);
		try {
			await ready;
			const before = authorityBytes(root);
			const ui = makeUI();
			const failure = await captureToolFailure(tool.execute("stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, ui, true)));
			expect(failure.message).toMatch(/already running/i);
			expect(ui.confirmCalls).toHaveLength(0);
			expect(authorityBytes(root)).toEqual(before);
		} finally {
			controller.abort();
			release();
			await running;
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("stop confirmation rejects concurrent assurance before preparation", async () => {
		const root = makeEnrolledRoot();
		let preparations = 0;
		const { tool } = loadSurface({ advanceBeforeProjection: async () => { preparations++; } });
		try {
			const before = authorityBytes(root);
			const result = await tool.execute("stop", { task_id: TASK, action: { op: "request_stop" } }, undefined, undefined, ctxFor(root, makeUI(), async () => {
				await captureToolFailure(tool.execute("qa", { task_id: TASK, action: { op: "advance_assurance" } }, undefined, undefined, ctxFor(root, makeUI(), true)));
				expect(preparations).toBe(0);
				return false;
			}));
			expect(parseToolState(result).state).toBe("cancelled");
			expect(authorityBytes(root)).toEqual(before);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("user-decision operation is host-built from exactly one open decision", () => {
		const open = {
			id: "decision-1",
			kind: "unresolved_user_decision",
			status: "open",
			summary: "review limit reached",
		};
		expect(buildUserDecisionOperation({ findings: [open] })).toEqual({
			op: "resolve_user_decision",
			finding_id: "decision-1",
			resolution: "resume after literal-user decision: review limit reached",
		});
		expect(() => buildUserDecisionOperation({ findings: [] })).toThrow(/exactly one open user decision/i);
		expect(() => buildUserDecisionOperation({ findings: [open, { ...open, id: "decision-2" }] })).toThrow(
			/exactly one open user decision/i,
		);
	});

	test("deriveAuthorizationOperation follows Kernel readiness", () => {
		expect(deriveAuthorizationOperation({
			readiness: { state: "resolve_user_decision", blocked: null },
		})).toEqual({ operation: "resolve-user-decision" });
		expect(deriveAuthorizationOperation({
			readiness: { state: "authorize_rework", blocked: null },
		})).toEqual({ operation: "authorize-rework" });
		expect(deriveAuthorizationOperation({
			readiness: { state: "none", blocked: "resolve-user-decision requires exactly one open user decision; found 2" },
		}).blocked).toMatch(/exactly one open user decision/);
		expect(deriveAuthorizationOperation({
			readiness: { state: "none", blocked: null },
		}).blocked).toMatch(/no unique host-derived authorization operation/);
	});

	for (const accepted of [false, true]) test(`Review retry native confirmation (${accepted}) preserves history and QA`, async () => {
		const f = reviewIncompleteFixture();
		const surface = loadSurface();
		try {
			await exhaustReviewForRetry(f);
			const before = f.record().record!, revision = f.record().revision;
			const ui = makeUI();
			const result = await surface.tool.execute("retry", { task_id: f.taskId, action: { op: "request_authorization" } }, undefined, undefined, ctxFor(f.root, ui, accepted ? true : { downs: 1 }));
			const state = parseToolState(result);
			expect(ui.confirmCalls).toHaveLength(1);
			expect(ui.confirmCalls[0]!.body).toContain("exactly one additional Review");
			const after = f.record().record!;
			expect(after.attestations).toEqual(before.attestations);
			expect(after.artifact_state).toBe("frozen");
			if (accepted) {
				expect(state).toMatchObject({ state: "applied", operation: "authorize-review-retry" });
				expect(after.history.slice(0, -1)).toEqual(before.history);
				expect(after.history.at(-1)!.type).toBe("authorize_review_retry");
				const c = f.create();
				expect((await c.advance(f.taskId, f.ctx)).state).toBe("review_ready");
				expect(f.counts().qaRuns).toBe(1);
				const s = await f.snapshot(c);
				const { snapshotDigest } = await import("../plugins/immune-brain/runtime/assurance/coordinator");
				expect(await c.submitReview(f.taskId, f.ctx, { contract: "assurance_kernel/assurance_verdict/v2", role: "review", task_id: f.taskId, snapshot_digest: snapshotDigest(s), decision: "pass", approval: { kind: "review", authority_role: "reviewer", summary: "complete coverage passed", inspected_paths: s.dirty_files } })).toEqual({ state: "completed" });
				expect(f.counts().qaRuns).toBe(1);
				await c.onSessionShutdown();
			} else {
				expect(state).toMatchObject({ state: "cancelled" });
				expect(after).toEqual(before);
				expect(f.record().revision).toBe(revision);
			}
		} finally { await surface.shutdown(); f.cleanup(); }
	}, 60_000);

	test("submit_verification without a reservation makes no authority write", async () => {
		const root = makeEnrolledRoot();
		const surface = loadSurface();
		try {
			const before = authorityBytes(root);
			const failure = await captureToolFailure(surface.tool.execute("no-verifier", { task_id: TASK, action: { op: "submit_verification" } }, undefined, undefined, ctxFor(root, makeUI(), true)));
			expect(failure).toMatchObject({ state: "blocked", message: "no active verification operation" });
			expect(authorityBytes(root)).toEqual(before);
		} finally { await surface.shutdown(); rmSync(root, { recursive: true, force: true }); }
	});

	test("request_authorization derives resolve-user-decision and applies through the shared confirm path", async () => {
		const root = makeEnrolledRoot();
		try {
			const findingId = seedOpenUserDecision(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute(
				"req-1",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, true),
			);
			const state = parseToolState(result);
			expect(state).toMatchObject({ state: "applied", operation: "resolve-user-decision" });
			expect(ui.confirmCalls).toHaveLength(1);
			expect(ui.confirmCalls[0].title).toContain("resolve-user-decision");
			expect(ui.confirmCalls[0].body).toContain(`Finding: ${findingId}`);
			const record = JSON.parse(
				withKernelRead(root, (db) => readRunRowByTask(db, TASK))!.record_json,
			) as { findings: Array<{ id: string; status: string }> };
			expect(record.findings.find((finding: { id: string }) => finding.id === findingId)?.status).toBe("resolved");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test.each(["accept", "dismiss"] as const)("request_authorization presents a verifier dispute and applies %s", async (choice) => {
		const root = makeEnrolledRoot();
		const surface = loadSurface();
		try {
			const decisionId = seedVerifierDispute(root);
			const ui = makeUI();
			const result = await surface.tool.execute("verifier-choice", { task_id: TASK, action: { op: "request_authorization" } }, undefined, undefined,
				ctxFor(root, ui, choice === "accept" ? true : { downs: 1 }));
			expect(parseToolState(result)).toMatchObject({ state: "applied", operation: "resolve-user-decision" });
			expect(ui.confirmCalls[0].body).toContain("Counter-path:");
			const record = readTaskRecordRaw(root, TASK).record!;
			expect(record.findings.find(f => f.id === decisionId)?.status).toBe("resolved");
			expect(record.artifact_state).toBe(choice === "accept" ? "active" : "frozen");
			expect(record.findings.some(f => f.id === "review-disputed" && f.status === "open")).toBe(choice === "accept");
		} finally { await surface.shutdown(); rmSync(root, { recursive: true, force: true }); }
	});

	test("request_authorization cancel, abort, timeout, non-TUI, and missing unique operation write nothing", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tool } = loadSurface();
			const initial = authorityBytes(root);
			const missing = makeUI();
			const missingResult = await captureToolFailure(tool.execute(
				"req-missing",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, missing, true),
			));
			expect(missingResult).toMatchObject({
				contract: "immune_brain/tool_failure/v1",
				state: "blocked",
				message: expect.stringMatching(/no unique host-derived authorization operation/i),
			});
			expect(missing.confirmCalls).toHaveLength(0);
			expect(authorityBytes(root)).toEqual(initial);

			const nonTui = makeUI();
			const nonTuiResult = await captureToolFailure(tool.execute(
				"req-print",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, nonTui, true, "print"),
			));
			expect(nonTuiResult).toMatchObject({
				contract: "immune_brain/tool_failure/v1",
				state: "blocked",
				message: expect.stringMatching(/TUI-only/i),
			});
			expect(nonTui.confirmCalls).toHaveLength(0);
			expect(authorityBytes(root)).toEqual(initial);

			seedOpenUserDecision(root);
			const pending = authorityBytes(root);
			const cancelled = makeUI();
			const cancelledResult = await tool.execute(
				"req-cancel",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, cancelled, false),
			);
			expect(parseToolState(cancelledResult).state).toBe("cancelled");
			expect(cancelled.confirmCalls).toHaveLength(1);
			expect(authorityBytes(root)).toEqual(pending);

			const aborted = makeUI();
			const abortedResult = await tool.execute(
				"req-abort",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, aborted, async () => {
					throw new Error("aborted");
				}),
			);
			expect(parseToolState(abortedResult).state).toBe("cancelled");
			expect(aborted.confirmCalls).toHaveLength(1);
			expect(authorityBytes(root)).toEqual(pending);

			const timedOut = makeUI();
			const timedOutResult = await tool.execute(
				"req-timeout",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, timedOut, async () => {
					throw new Error("confirmation timed out");
				}),
			);
			expect(parseToolState(timedOutResult).state).toBe("cancelled");
			expect(timedOut.confirmCalls).toHaveLength(1);
			expect(authorityBytes(root)).toEqual(pending);
			expect(readBackendClaim(root)?.lifecycle_status).toBe("active");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
		// Drives five full authorization paths end to end; the 5s default tips over
		// under whole-suite load even though the flow itself is unchanged.
	}, 30_000);

	test("request_authorization rejects a TaskRecord revision race before confirmation", async () => {
		const root = makeEnrolledRoot();
		try {
			let raced: { record: string; claim: string } | undefined;
			const { tool } = loadSurface({
				authorizationBeforeRecordRead: async () => {
					seedOpenUserDecision(root);
					raced = authorityBytes(root);
				},
			});
			const ui = makeUI();
			const result = await captureToolFailure(tool.execute(
				"req-race",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, true),
			));
			expect(result).toMatchObject({
				contract: "immune_brain/tool_failure/v1",
				state: "blocked",
				message: "TaskRecord changed while deriving authorization operation",
			});
			expect(ui.confirmCalls).toHaveLength(0);
			expect(authorityBytes(root)).toEqual(raced!);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("in-flight request_authorization does not open a second dialog", async () => {
		const root = makeEnrolledRoot();
		let release!: (value: boolean) => void;
		const gate = new Promise<boolean>((resolve) => {
			release = resolve;
		});
		try {
			seedOpenUserDecision(root);
			const baseline = authorityBytes(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const first = tool.execute(
				"req-open",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, () => gate),
			);
			await new Promise((resolve) => setTimeout(resolve, 0));
			const secondUi = makeUI();
			const second = await captureToolFailure(tool.execute(
				"req-dup",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, secondUi, true),
			));
			expect(second).toMatchObject({
				contract: "immune_brain/tool_failure/v1",
				state: "blocked",
				message: expect.stringMatching(/already has an open invocation/i),
			});
			expect(secondUi.confirmCalls).toHaveLength(0);
			expect(authorityBytes(root)).toEqual(baseline);
			release(false);
			expect(parseToolState(await first).state).toBe("cancelled");
			expect(ui.confirmCalls).toHaveLength(1);
			expect(authorityBytes(root)).toEqual(baseline);
		} finally {
			release?.(false);
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("request_authorization lets the user continue a task parked for replan", async () => {
		const root = makeEnrolledRoot();
		try {
			seedOpenReplanRequired(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute(
				"req-rework",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, true, "tui", ["2"]),
			);
			expect(parseToolState(result)).toMatchObject({ state: "applied", operation: "authorize-rework", lifecycle: "active" });
			expect(ui.confirmCalls).toHaveLength(1);
			expect(ui.confirmCalls[0].title).toContain("authorize-rework");
			expect(ui.inputCalls).toHaveLength(1);
			const record = readTaskRecordRaw(root, TASK).record;
			expect(record?.review_round_budget_extension).toBe(2);
			expect(record?.findings.find((finding) => finding.kind === "replan_required")?.status).toBe("resolved");
			expect(readAuditTaskPair(root, TASK)).toBeNull();
			expect(readBackendClaim(root)?.lifecycle_status).toBe("active");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("cancelling parked replan authorization writes nothing", async () => {
		const root = makeEnrolledRoot();
		try {
			seedOpenReplanRequired(root);
			const initial = authorityBytes(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute(
				"req-stop-cancel",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, false),
			);
			expect(parseToolState(result)).toMatchObject({ state: "cancelled", operation: "authorize-rework" });
			expect(ui.confirmCalls).toHaveLength(1);
			expect(authorityBytes(root)).toEqual(initial);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("an out-of-range grant applies nothing", async () => {
		const root = makeEnrolledRoot();
		try {
			seedOpenReplanRequired(root);
			const initial = authorityBytes(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute(
				"req-rework-range",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, true, "tui", ["9"]),
			);
			expect(parseToolState(result)).toMatchObject({ state: "cancelled", operation: "authorize-rework" });
			expect(ui.notifyCalls.some((call) => call.kind === "warning" && /not valid/.test(call.text))).toBe(true);
			expect(authorityBytes(root)).toEqual(initial);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("dismissing the rounds input applies nothing", async () => {
		const root = makeEnrolledRoot();
		try {
			seedOpenReplanRequired(root);
			const initial = authorityBytes(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute(
				"req-rework-dismiss",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, true, "tui", [undefined]),
			);
			expect(parseToolState(result)).toMatchObject({ state: "cancelled", operation: "authorize-rework" });
			expect(authorityBytes(root)).toEqual(initial);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("choosing replan writes nothing and points at the revision gate", async () => {
		const root = makeEnrolledRoot();
		try {
			seedOpenReplanRequired(root);
			const initial = authorityBytes(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			// A legacy boundary offers [grant_rounds, replan, cancel]: replan is second.
			const result = await tool.execute(
				"req-rework-replan",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, { downs: 1 }),
			);
			expect(parseToolState(result)).toMatchObject({ state: "replan_selected", operation: "authorize-rework" });
			expect(ui.inputCalls).toHaveLength(0);
			expect(authorityBytes(root)).toEqual(initial);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a boundary without a recorded cause offers no residual-risk exit", async () => {
		const root = makeEnrolledRoot();
		try {
			seedOpenReplanRequired(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			await tool.execute(
				"req-rework-legacy",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, false),
			);
			expect(ui.confirmCalls[0].body).toContain("grant_rounds");
			expect(ui.confirmCalls[0].body).not.toContain("accept_residual_risk");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("accepting residual risk records the reason and moves the findings to accepted_risk", async () => {
		const root = makeEnrolledRoot();
		try {
			seedBudgetExhaustedBoundary(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			// A budget boundary offers [grant_rounds, accept_residual_risk, replan, cancel].
			const result = await tool.execute(
				"req-rework-accept",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, { downs: 1 }, "tui", ["owner accepts the remaining finding"]),
			);
			expect(parseToolState(result)).toMatchObject({ state: "applied", operation: "authorize-rework", lifecycle: "active" });
			expect(ui.confirmCalls[0].body).toContain("accept_residual_risk");
			expect(ui.confirmCalls[0].body).toContain("review-open-1");
			const record = readTaskRecordRaw(root, TASK).record;
			expect(record?.findings.find((finding) => finding.id === "review-open-1")?.status).toBe("accepted_risk");
			expect(record?.findings.find((finding) => finding.kind === "replan_required")?.status).toBe("resolved");
			expect(record?.residual_risk_acceptance).toMatchObject({
				reason: "owner accepts the remaining finding",
				finding_ids: ["review-open-1"],
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("accepting residual risk with a blank reason applies nothing", async () => {
		const root = makeEnrolledRoot();
		try {
			seedBudgetExhaustedBoundary(root);
			const initial = authorityBytes(root);
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await tool.execute(
				"req-rework-accept-blank",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, { downs: 1 }, "tui", ["   "]),
			);
			expect(parseToolState(result)).toMatchObject({ state: "cancelled", operation: "authorize-rework" });
			expect(authorityBytes(root)).toEqual(initial);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("request_authorization with no unique operation stays blocked", async () => {
		const root = makeEnrolledRoot();
		try {
			const { tool } = loadSurface();
			const ui = makeUI();
			const result = await captureToolFailure(tool.execute(
				"req-stop",
				{ task_id: TASK, action: { op: "request_authorization" } },
				undefined,
				undefined,
				ctxFor(root, ui, true),
			));
			expect(result).toMatchObject({
				contract: "immune_brain/tool_failure/v1",
				state: "blocked",
				message: expect.stringMatching(/no unique host-derived authorization operation/i),
			});
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
