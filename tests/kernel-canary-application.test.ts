import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestOfAction } from "../plugins/immune-brain/runtime/kernel/authority_port";
import { createMutationAuthorityRegistry } from "../plugins/immune-brain/runtime/kernel/authority_port";
import {
	capabilityActionFor,
	createCanaryApplication,
	type CanaryOperation,
} from "../plugins/immune-brain/runtime/kernel/canary_application";
import { enrollCanaryTask } from "../plugins/immune-brain/runtime/kernel/enrollment";
import {
	createEnrollmentAuthorityRegistry,
	type EnrollmentCapabilityBinding,
} from "../plugins/immune-brain/runtime/kernel/enrollment_authority";
import { canonicalIntentHash, parseTaskIntentV1, readTaskIntent } from "../plugins/immune-brain/runtime/kernel/intent";
import { preparePiCanary } from "../plugins/immune-brain/runtime/kernel/pi_canary_prepare";
import { readBackendClaim, readTaskTombstone } from "../plugins/immune-brain/runtime/kernel/backend_claim";
import { readSettledTaskEvidence, readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { taskDeliveryIdentity } from "../plugins/immune-brain/runtime/workspace_scope";
import { createMutationAuthorityCapabilityForTest } from "./fixtures/mutation-authority-test-seam";
import { boundSpecPath, readBoundActiveSpec } from "../plugins/immune-brain/runtime/kernel/spec_binding";
import {
	assertTaskRecordUpdateV3,
	KernelInvariantError,
	KernelValidationError,
	parseTaskRecordAtVersion,
	SETTLEMENT_DISCLOSURE_MAX_ITEM_CHARS,
	SETTLEMENT_DISCLOSURE_MAX_ITEMS,
} from "../plugins/immune-brain/runtime/kernel/validation";

const TASK = "canary-app-task";
const INTENT = {
	contract: "assurance_kernel/task_intent/v1",
	task_id: TASK,
	goal: "operate one canary",
	acceptance: [
		{ id: "A1", assertion: "acceptance one", verification: "verify one" },
		{ id: "A2", assertion: "acceptance two", verification: "verify two" },
	],
	scope_hint: [
		"docs/plans",
		"docs/specs/canary-app-task.spec.md",
		"docs/specs/archive/canary-app-task.spec.md",
	],
	risk: "routine",
	revision: 1,
	owner: "user",
} as const;
const INTENT_HASH = canonicalIntentHash(parseTaskIntentV1(INTENT));
const DIFF = `sha256:${"a".repeat(64)}`;

let root: string;
let registry: ReturnType<typeof createMutationAuthorityRegistry>;
let app: ReturnType<typeof createCanaryApplication>;
const now = "2026-08-12T10:00:00.000Z";

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "canary-app-"));
	mkdirSync(join(root, "docs", "plans"), { recursive: true });
	mkdirSync(join(root, "docs", "specs"), { recursive: true });
	mkdirSync(join(root, ".imm/state"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "docs", "plans", `${TASK}.intent.json`), `${JSON.stringify(INTENT, null, 2)}\n`);
	writeFileSync(join(root, "docs", "specs", `${TASK}.spec.md`), "# Canary app task\n");
	// Runtime authority state is ignored as in a real workspace; a staged
	// .imm/state path is a hard no-touch delivery (branch-boundary-r2 D22).
	writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
	execFileSync("git", ["add", "-A"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "intent"], { cwd: root });
	const enrollmentRegistry = createEnrollmentAuthorityRegistry();
	const preparation = preparePiCanary(root, { task_id: TASK, now });
	const binding: EnrollmentCapabilityBinding = {
		task_id: TASK,
		intent_path: `docs/plans/${TASK}.intent.json`,
		intent_revision: 1,
		intent_content_hash: INTENT_HASH,
		preparation_digest: preparation.digest,
		actor_id: "user",
		confirmation_ref: "pi-confirm-enroll",
		nonce: "nonce-enroll",
	};
	enrollCanaryTask(root, {
		task_id: TASK,
		intent_path: binding.intent_path,
		intent_revision: 1,
		preparation_digest: preparation.digest,
		capability: enrollmentRegistry.issue(binding),
		capability_binding: binding,
		now,
	}, enrollmentRegistry);
	registry = createMutationAuthorityRegistry();
	app = createCanaryApplication(registry);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function token() {
	const record = readTaskRecordRaw(root, TASK).record;
	return readTaskIntent(root, TASK, record?.intent_ref.path).token;
}

function execute(operation: CanaryOperation, at = now) {
	return app.execute({
		root,
		task_id: TASK,
		operation,
		prior_intent_token: token(),
		diffProvider: () => ({ diff_hash: DIFF, changed_paths: [] as const }),
		now: at,
	});
}

function capabilityFor(
	authority_kind: "qa" | "review" | "user",
	op: "record_approval" | "stop",
	at: string,
	payload: { approval?: Record<string, unknown>; reason?: string },
	diffHash: string = DIFF,
) {
	const actor_id = authority_kind === "user" ? "user" : `${authority_kind}-1`;
	const action = capabilityActionFor({ op, task_id: TASK, at, actor_id, ...payload });
	return createMutationAuthorityCapabilityForTest(registry, {
		authority_kind,
		task_id: TASK,
		action_digest: digestOfAction(action),
		expected_record_hash: readTaskRecordRaw(root, TASK).revision,
		intent_revision: 1,
		intent_content_hash: INTENT_HASH,
		diff_hash: diffHash,
		actor_id,
		confirmation_ref: `conf-${authority_kind}`,
		findings_digest: null,
	});
}

function freeze(at = "2026-08-12T10:00:00.500Z") {
	const result = execute({ op: "freeze_artifacts", actor_id: "executor-1" }, at);
	execFileSync("git", ["add", "-A"], { cwd: root });
	return result;
}

function qaApproval(at = "2026-08-12T10:00:01.000Z") {
	const approval = {
		id: "ap-qa",
		kind: "qa",
		authority_role: "qa",
		task_revision: 1,
		intent_content_hash: INTENT_HASH,
		diff_hash: DIFF,
		actor_id: "qa-1",
		summary: "all descriptors passed",
	};
	const capability = capabilityFor("qa", "record_approval", at, { approval });
	return execute({ op: "record_approval", approval, capability, actor_id: "qa-1" }, at);
}

describe("canary application v3 semantic operations", () => {
	test("ordinary finding derives event, CAS, and actor identity", () => {
		const result = execute({
			op: "record_finding",
			finding: { id: "f-1", kind: "advisory", acceptance_id: "A1", summary: "note" },
			actor_id: "executor-1",
		});
		expect(result.record.findings[0]).toMatchObject({ id: "f-1", source: "execution", status: "open" });
		expect(result.record.history[0].id).toBe(`record_finding:${TASK}:${now}`);
	});

	test("unknown operations and raw action injection fail closed", () => {
		expect(() => execute({ op: "evil_operation", actor_id: "x" } as never)).toThrow(KernelInvariantError);
		expect(() => execute({ op: "complete", type: "stop", actor_id: "x" } as never)).toThrow(/not eligible|artifact/i);
		expect(readTaskRecordRaw(root, TASK).record?.lifecycle).toBe("active");
	});

	test("exact ordinary replay is idempotent and conflicting reuse fails", () => {
		const operation: CanaryOperation = {
			op: "record_finding",
			finding: { id: "f-1", kind: "advisory", acceptance_id: "A1", summary: "note" },
			actor_id: "executor-1",
		};
		const first = execute(operation);
		const replay = execute(operation);
		expect(replay.revision).toBe(first.revision);
		expect(() => execute({
			...operation,
			finding: { ...operation.finding, summary: "changed" },
		})).toThrow(KernelInvariantError);
	});

	test("freeze binds artifacts in place and preserves active ownership", () => {
		const result = freeze();
		expect(result.record).toMatchObject({ lifecycle: "active", artifact_state: "frozen" });
		expect(result.record.intent_ref.path).toBe(`docs/plans/${TASK}.intent.json`);
		expect(existsSync(join(root, `docs/plans/${TASK}.intent.json`))).toBe(true);
		expect(existsSync(join(root, `docs/plans/archive/${TASK}.intent.json`))).toBe(false);
		expect(result.workspace.state.current_working).toBe(TASK);
	});

	test("privileged mutation without capability performs zero writes", () => {
		expect(() => execute({ op: "stop", reason: "halt", actor_id: "user" } as never)).toThrow(/capability|authority/i);
		expect(readTaskRecordRaw(root, TASK).record).toMatchObject({ lifecycle: "active", artifact_state: "active" });
	});

	test("privileged stop consumes exact user authority and terminalizes", () => {
		const capability = capabilityFor("user", "stop", now, { reason: "halt" });
		const result = execute({ op: "stop", capability, reason: "halt", actor_id: "user" });
		expect(result.record).toMatchObject({ lifecycle: "stopped", artifact_state: "frozen" });
		expect(result.workspace.state.current_working).toBeNull();
		expect(registry.isConsumed(capability)).toBe(true);
		expect(readTaskTombstone(root, TASK)?.terminal_lifecycle).toBe("stopped");
	});

	test("routine journey freezes, atomically records QA, and completes", () => {
		freeze();
		const approved = qaApproval();
		expect(approved.record.attestations[0]).toMatchObject({
			kind: "qa",
			acceptance_results: [
				{ acceptance_id: "A1", status: "passed" },
				{ acceptance_id: "A2", status: "passed" },
			],
		});
		const done = execute({ op: "complete", actor_id: "executor-1" }, "2026-08-12T10:00:02.000Z");
		expect(done.record.lifecycle).toBe("done");
		expect(readBackendClaim(root)).toBeNull();
		expect(readTaskTombstone(root, TASK)).toMatchObject({
			contract: "assurance_kernel/task_tombstone/v2",
			terminal_lifecycle: "done",
			final_record_hash: done.revision,
		});
	});

	test("record and resolve finding through the closed union", () => {
		execute({
			op: "record_finding",
			finding: { id: "f-1", kind: "advisory", acceptance_id: "A1", summary: "note" },
			actor_id: "executor-1",
		}, "2026-08-12T10:00:01.000Z");
		const resolved = execute({ op: "resolve_finding", finding_id: "f-1", actor_id: "executor-1" }, "2026-08-12T10:00:02.000Z");
		expect(resolved.record.findings[0].status).toBe("resolved");
	});

	test("refute_finding maps a closed operation that requires fresh passing QA evidence", () => {
		execute({
			op: "record_finding",
			finding: { id: "f-1", kind: "advisory", acceptance_id: "A1", summary: "note" },
			actor_id: "executor-1",
		});
		expect(() =>
			execute(
				{ op: "refute_finding", finding_id: "f-1", attestation_id: "ap-qa", actor_id: "executor-1" },
				"2026-08-12T10:00:02.000Z",
			),
		).toThrow(KernelInvariantError);
		freeze();
		qaApproval();
		const refuted = execute(
			{ op: "refute_finding", finding_id: "f-1", attestation_id: "ap-qa", actor_id: "executor-1" },
			"2026-08-12T10:00:02.000Z",
		);
		expect(refuted.record.findings[0]).toMatchObject({
			status: "refuted",
			counterevidence: { attestation_id: "ap-qa", acceptance_id: "A1" },
		});
	});

	test("draining retains same-task ordinary mutation authority", () => {
		const action = { type: "stop", event_id: `begin_drain:${TASK}:${now}`, at: now, actor_id: "user", reason: "begin_drain" };
		const capability = createMutationAuthorityCapabilityForTest(registry, {
			authority_kind: "user",
			task_id: TASK,
			action_digest: digestOfAction(action as never),
			expected_record_hash: readTaskRecordRaw(root, TASK).revision,
			intent_revision: 1,
			intent_content_hash: INTENT_HASH,
			diff_hash: `sha256:${"0".repeat(64)}`,
			actor_id: "user",
			confirmation_ref: "conf-drain",
			findings_digest: null,
		});
		app.beginDrain({ root, task_id: TASK, capability, now });
		expect(readBackendClaim(root)?.lifecycle_status).toBe("draining");
		const result = execute({
			op: "record_finding",
			finding: { id: "f-1", kind: "advisory", acceptance_id: "A1", summary: "still owned" },
			actor_id: "executor-1",
		}, "2026-08-12T10:00:01.000Z");
		expect(result.record.lifecycle).toBe("active");
	});
});

describe("Spec binding at freeze", () => {
	function intentWith(scope_hint: string[]) {
		return parseTaskIntentV1({ ...INTENT, scope_hint });
	}

	test("simple intents bind no Spec; two active Specs stay ambiguous", () => {
		const bound = intentWith([
			"docs/plans",
			`docs/specs/${TASK}.spec.md`,
		]);
		expect(boundSpecPath(bound)).toBe(`docs/specs/${TASK}.spec.md`);
		expect(readBoundActiveSpec(root, bound)).toEqual({
			path: `docs/specs/${TASK}.spec.md`,
			content: "# Canary app task\n",
		});

		const specLess = intentWith(["docs/plans"]);
		expect(boundSpecPath(specLess)).toBeUndefined();
		expect(readBoundActiveSpec(root, specLess)).toBeUndefined();

		const ambiguous = intentWith([
			"docs/specs/one.spec.md",
			"docs/specs/archive/one.spec.md",
			"docs/specs/two.spec.md",
			"docs/specs/archive/two.spec.md",
		]);
		expect(() => boundSpecPath(ambiguous)).toThrow(
			/artifact transition requires at most one scope-bound Spec; found 2/,
		);
	});

	test("freeze fails closed when the bound active Spec disappears after enrollment", () => {
		rmSync(join(root, "docs", "specs", `${TASK}.spec.md`), { force: true });
		expect(() => execute({ op: "freeze_artifacts", actor_id: "executor-1" })).toThrow(
			`source_missing: docs/specs/${TASK}.spec.md`,
		);
		// The refusal wrote nothing: the record is still active and unfrozen.
		expect(readTaskRecordRaw(root, TASK).record).toMatchObject({
			lifecycle: "active",
			artifact_state: "active",
		});
	});

	test("user stop still terminalizes when a bound Spec file is missing", () => {
		rmSync(join(root, "docs", "specs", `${TASK}.spec.md`), { force: true });
		const capability = capabilityFor("user", "stop", now, { reason: "halt" });
		const result = execute({ op: "stop", capability, reason: "halt", actor_id: "user" });
		expect(result.record).toMatchObject({ lifecycle: "stopped", artifact_state: "frozen" });
		expect(result.workspace.state.current_working).toBeNull();
	});

	test("delivery identity defaults to the shared selector; a supplied diffProvider overrides it", () => {
		freeze();
		const record = readTaskRecordRaw(root, TASK).record;
		if (!record) throw new Error("fixture TaskRecord did not parse");
		const shared = taskDeliveryIdentity(root, record).diff_hash;
		expect(shared).toMatch(/^sha256:[0-9a-f]{64}$/);
		expect(shared).not.toBe(DIFF);
		const at = "2026-08-12T10:00:01.000Z";
		const atLater = "2026-08-12T10:00:01.500Z";
		const atOverride = "2026-08-12T10:00:02.000Z";
		const approvalFor = (id: string, diffHash: string) => ({
			id,
			kind: "qa",
			authority_role: "qa",
			task_revision: 1,
			intent_content_hash: INTENT_HASH,
			diff_hash: diffHash,
			actor_id: "qa-1",
			summary: "all descriptors passed",
		});
		// No provider: the capability must be bound to the identity the shared
		// selector computes, or authority validation fails closed.
		const sharedApproval = approvalFor("ap-qa-shared", shared);
		const recorded = app.execute({
			root,
			task_id: TASK,
			operation: { op: "record_approval", approval: sharedApproval, capability: capabilityFor("qa", "record_approval", at, { approval: sharedApproval }, shared), actor_id: "qa-1" },
			prior_intent_token: token(),
			now: at,
		});
		expect(recorded.record.attestations.some((a) => a.id === "ap-qa-shared")).toBe(true);
		// The same DIFF-bound capability without a provider no longer validates,
		// proving the default really is the shared selector and not DIFF.
		const diffApproval = approvalFor("ap-qa-diff", DIFF);
		expect(() => app.execute({
			root,
			task_id: TASK,
			operation: { op: "record_approval", approval: diffApproval, capability: capabilityFor("qa", "record_approval", atLater, { approval: diffApproval }, DIFF), actor_id: "qa-1" },
			prior_intent_token: token(),
			now: atLater,
		})).toThrow(/diff hash mismatch/);
		// A supplied provider still overrides the default.
		const overridden = app.execute({
			root,
			task_id: TASK,
			operation: { op: "record_approval", approval: diffApproval, capability: capabilityFor("qa", "record_approval", atOverride, { approval: diffApproval }, DIFF), actor_id: "qa-1" },
			prior_intent_token: token(),
			diffProvider: () => ({ diff_hash: DIFF, changed_paths: [] as const }),
			now: atOverride,
		});
		expect(overridden.record.attestations.some((a) => a.id === "ap-qa-diff")).toBe(true);
	});

	test("C1 characterization: capabilityActionFor preserves digest across all 10 privileged ops", () => {
		const at = "2026-08-12T10:00:05.000Z";
		const dummyIntent = parseTaskIntentV1({ ...INTENT, revision: 2 });
		const inputs = [
			{ op: "authorize_review_retry", actor_id: "user", intent_content_hash: INTENT_HASH, review_contract_hash: DIFF },
			{ op: "record_approval", actor_id: "qa-1", approval: { id: "a1", kind: "qa" } },
			{
				op: "record_verification",
				actor_id: "ver-1",
				verification: {
					snapshot_digest: DIFF,
					intent_content_hash: INTENT_HASH,
					diff_hash: DIFF,
					verdict_sha256: DIFF,
					dispatched_at: at,
					submitted_at: at,
					result_sha256: DIFF,
					verifier_actor: "ver-1",
					reviewer_model: "m",
					verifier_model: "m",
					model_relation: "independent",
					checked: [],
					verifier_refutations: [],
				},
			},
			{
				op: "record_review_verifier_dispute",
				actor_id: "user",
				dispute: {
					decision_id: "d1",
					finding: {
						id: "f1",
						acceptance_id: "A1",
						summary: "s",
						anchor: DIFF,
						evidence: { trigger: "t", caller_chain: ["a.ts"], violated: { kind: "acceptance", ref: "A1" } },
					},
					counter_path: "a.ts",
					verdict_sha256: DIFF,
					intent_content_hash: INTENT_HASH,
					diff_hash: DIFF,
				},
			},
			{ op: "request_rework", actor_id: "rev-1", findings: [] },
			{ op: "authorize_rework", actor_id: "user", rounds: 2 },
			{ op: "accept_residual_risk", actor_id: "user", reason: "accepted" },
			{ op: "stop", actor_id: "user", reason: "stopped" },
			{
				op: "approve_breaking_intent_revision",
				actor_id: "user",
				next_intent: dummyIntent,
				next_intent_ref: { path: `docs/plans/${TASK}.intent.json`, content_hash: canonicalIntentHash(dummyIntent) },
			},
			{ op: "resolve_user_decision", actor_id: "user", finding_id: "f1", resolution: "proceed" },
		] as const;

		for (const item of inputs) {
			const built = capabilityActionFor({ ...item, task_id: TASK, at });
			const overlaid = {
				...built,
				expected_record_hash: DIFF,
				expected_workspace_hash: DIFF,
				diff_hash: DIFF,
			};
			expect(digestOfAction(overlaid)).toBe(digestOfAction(built));
		}
	});

	test("settlement_disclosure persists through freeze and terminal settlement, updates on frozen active tasks, and preserves when omitted (#601)", () => {
		const initial = execute(
			{
				op: "freeze_artifacts",
				actor_id: "executor-1",
				settlement_disclosure: ["  default: keep v4 contract  ", "out of scope: no UI change"],
			},
			"2026-08-12T10:00:00.500Z",
		);
		expect(initial.record.settlement_disclosure).toEqual([
			"default: keep v4 contract",
			"out of scope: no UI change",
		]);
		execFileSync("git", ["add", "-A"], { cwd: root });

		// Idempotent no-op when omitted on already-frozen task preserves prior disclosure.
		const sameHistoryLen = initial.record.history.length;
		const unchanged = execute({ op: "freeze_artifacts", actor_id: "executor-1" }, "2026-08-12T10:00:00.600Z");
		expect(unchanged.record.settlement_disclosure).toEqual([
			"default: keep v4 contract",
			"out of scope: no UI change",
		]);
		expect(unchanged.record.history).toHaveLength(sameHistoryLen);

		// Same disclosure is also an idempotent no-op.
		const identical = execute(
			{
				op: "freeze_artifacts",
				actor_id: "executor-1",
				settlement_disclosure: ["default: keep v4 contract", "out of scope: no UI change"],
			},
			"2026-08-12T10:00:00.700Z",
		);
		expect(identical.record.history).toHaveLength(sameHistoryLen);

		// Updating disclosure on an already-frozen active task persists with a unique history entry.
		const updated = execute(
			{
				op: "freeze_artifacts",
				actor_id: "executor-1",
				settlement_disclosure: ["reinterpretation: prefer explicit error"],
			},
			"2026-08-12T10:00:00.800Z",
		);
		expect(updated.record.settlement_disclosure).toEqual(["reinterpretation: prefer explicit error"]);
		expect(updated.record.history.at(-1)?.type).toBe("record_settlement_disclosure");

		const updatedAgain = execute(
			{
				op: "freeze_artifacts",
				actor_id: "executor-1",
				settlement_disclosure: ["reinterpretation: prefer explicit error", "default: max 20 items"],
			},
			"2026-08-12T10:00:00.800Z",
		);
		expect(updatedAgain.record.history.at(-1)?.id).toBe(`record_settlement_disclosure:${TASK}:2026-08-12T10:00:00.800Z:2`);

		// Survives QA approval and terminal completion into settled evidence.
		qaApproval("2026-08-12T10:00:01.000Z");
		execute({ op: "complete", actor_id: "executor-1" }, "2026-08-12T10:00:02.000Z");
		const settled = readSettledTaskEvidence(root, TASK);
		expect(settled?.record.settlement_disclosure).toEqual([
			"reinterpretation: prefer explicit error",
			"default: max 20 items",
		]);
	});

	test("settlement_disclosure rejects v3 records, invalid shapes, and non-freeze mutations (#601)", () => {
		const record = readTaskRecordRaw(root, TASK).record!;
		const v3 = { ...record, contract: "assurance_kernel/task_record/v3" } as Record<string, unknown>;
		delete v3.git_base_head;
		expect(() =>
			parseTaskRecordAtVersion({ ...v3, settlement_disclosure: ["choice"] }, 3),
		).toThrow(KernelValidationError);

		for (const bad of [
			[],
			[""],
			["   "],
			Array.from({ length: SETTLEMENT_DISCLOSURE_MAX_ITEMS + 1 }, (_, i) => `item ${i}`),
			["x".repeat(SETTLEMENT_DISCLOSURE_MAX_ITEM_CHARS + 1)],
		]) {
			expect(() =>
				execute({ op: "freeze_artifacts", actor_id: "executor-1", settlement_disclosure: bad }),
			).toThrow(KernelValidationError);
			expect(() =>
				parseTaskRecordAtVersion({ ...record, settlement_disclosure: bad }, 4),
			).toThrow(KernelValidationError);
		}

		// Non-freeze reducer updates may not tamper with settlement_disclosure.
		const tamperedNext = {
			...record,
			settlement_disclosure: ["sneaky"],
			history: [
				...record.history,
				{
					id: "ev-complete",
					at: now,
					type: "complete",
					from_state: "active:frozen",
					to_state: "done:frozen",
					reason: "complete",
				},
			],
		};
		expect(() =>
			assertTaskRecordUpdateV3(record, tamperedNext, {
				type: "complete",
				event_id: "ev-complete",
				at: now,
				actor_id: "executor-1",
				expected_record_hash: DIFF,
				expected_workspace_hash: DIFF,
				diff_hash: DIFF,
			}),
		).toThrow(/settlement_disclosure changes only through artifact freeze/);
	});
});
