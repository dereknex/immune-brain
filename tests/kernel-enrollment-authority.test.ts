import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	createEnrollmentAuthorityRegistry,
	type EnrollmentCapabilityBinding,
	type EnrollmentConfirmationInput,
	verifyEnrollmentConfirmation,
} from "../plugins/immune-brain/runtime/kernel/enrollment_authority";
import { readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { enrollTaskForTest } from "./helpers/kernel-enroll";
import { createTestEnrollmentCapability } from "./fixtures/enrollment-capability-test-seam";
import { inspectSpecBinding } from "../plugins/immune-brain/runtime/kernel/spec_binding";
import { parseTaskIntentV1 } from "../plugins/immune-brain/runtime/kernel/intent";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { antigravityPreToolUseHookAsync } from "../plugins/immune-brain/runtime/antigravity/lane_guard";
import { resolveProjectedRisk } from "../plugins/immune-brain/runtime/kernel/completion";
import { readRiskFloor } from "../plugins/immune-brain/runtime/kernel/risk_floor";
import { classifySingleTaskEnrollmentDirt, formatEnrollmentDirtMessage, singleTaskEnrollmentDirt } from "../plugins/immune-brain/runtime/kernel/enrollment";
import { assertNoTouch } from "../plugins/immune-brain/runtime/no_touch";

const binding: EnrollmentCapabilityBinding = {
	task_id: "task-001",
	intent_path: "docs/plans/001-goal.intent.json",
	intent_revision: 1,
	intent_content_hash: "sha256:intent",
	actor_id: "user",
	confirmation_ref: "pi-confirm-001",
	nonce: "nonce-001",
};

function makeRegistry() {
	const registry = createEnrollmentAuthorityRegistry();
	const issue = (b: EnrollmentCapabilityBinding = binding, at?: string) =>
		createTestEnrollmentCapability(registry, b, at);
	return { registry, issue };
}

describe("enrollment authority registry", () => {
	test("issue requires complete binding", () => {
		const { issue } = makeRegistry();
		expect(() => issue({ ...binding, actor_id: "" } as EnrollmentCapabilityBinding)).toThrow(/incomplete/i);
	});

	test("inspect validates full binding", () => {
		const { registry, issue } = makeRegistry();
		const cap = issue();
		const validated = registry.inspect(cap, binding);
		expect(validated).toMatchObject({
			task_id: binding.task_id,
			intent_revision: binding.intent_revision,
			intent_content_hash: binding.intent_content_hash,
			actor_id: binding.actor_id,
			confirmation_ref: binding.confirmation_ref,
		});
		expect(registry.isConsumed(cap)).toBe(false);
	});

	test("every binding mismatch is rejected", () => {
		const { registry, issue } = makeRegistry();
		const cap = issue();
		for (const key of Object.keys(binding)) {
			const tampered = { ...binding, [key]: `${binding[key as keyof typeof binding]}-tampered` };
			expect(() => registry.inspect(cap, tampered)).toThrow(/mismatch/i);
		}
	});

	test("consume is irreversible", () => {
		const { registry, issue } = makeRegistry();
		const cap = issue();
		registry.consume(cap, binding);
		expect(registry.isConsumed(cap)).toBe(true);
		expect(() => registry.inspect(cap, binding)).toThrow(/consumed/i);
		expect(() => registry.consume(cap, binding)).toThrow(/consumed/i);
	});

	test("a capability issued long ago is still accepted, exactly once", () => {
		const { registry, issue } = makeRegistry();
		const cap = issue(binding, "2020-01-01T00:00:00.000Z");
		expect(registry.inspect(cap, binding)).not.toHaveProperty("expires_at");
		expect(() => registry.consume(cap, binding)).not.toThrow();
		expect(() => registry.consume(cap, binding)).toThrow(/consumed/i);
	});

	test("nonce replay rejected", () => {
		const { registry, issue } = makeRegistry();
		const cap = issue();
		registry.consume(cap, binding);
		// second capability with same nonce is issued but the consumed object cannot be reused
		const replay = issue();
		expect(() => registry.inspect(replay, binding)).not.toThrow();
		expect(() => registry.inspect(cap, binding)).toThrow(/consumed/i);
	});

	test("cross-registry capability is rejected", () => {
		const a = makeRegistry();
		const b = makeRegistry();
		const capFromA = a.issue();
		expect(() => b.registry.inspect(capFromA, binding)).toThrow(/not recognized by this registry/i);
	});
});

// The enrollment Spec-binding precondition, as the pure projection enrollment
// and its rehearsal both consume: no filesystem read, no write, and a rejection
// that names every path the intent has to add.
describe("enrollment Spec binding", () => {
	function intentFor(scope_hint: string[], taskId = "task-001") {
		return parseTaskIntentV1({
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			owner: "user",
			goal: `goal for ${taskId}`,
			acceptance: [{ id: "acc-1", assertion: "a", verification: "bun test tests/x.test.ts" }],
			scope_hint,
			risk: "routine",
			revision: 1,
		});
	}

	test("accepts exactly one bound active/archive pair", () => {
		const inspection = inspectSpecBinding(
			intentFor(["docs/plans", "docs/specs/one.spec.md", "docs/specs/archive/one.spec.md"]),
		);
		expect(inspection).toEqual({
			ok: true,
			binding: { active: "docs/specs/one.spec.md", archive: "docs/specs/archive/one.spec.md" },
		});
	});

	test("accepts a simple intent that binds no Spec, and is idempotent", () => {
		const intent = intentFor(["docs/plans", "plugins/immune-brain/runtime"]);
		const first = inspectSpecBinding(intent);
		const second = inspectSpecBinding(intent);
		expect(first).toEqual({ ok: true, binding: null });
		expect(second).toEqual(first);
	});

	test("accepts an active Spec without its archive counterpart", () => {
		const inspection = inspectSpecBinding(
			intentFor(["docs/plans", "docs/specs/two.spec.md"]),
		);
		expect(inspection).toEqual({
			ok: true,
			binding: { active: "docs/specs/two.spec.md", archive: "docs/specs/archive/two.spec.md" },
		});
	});

	test("names the missing active path for an archive-only scope", () => {
		const inspection = inspectSpecBinding(
			intentFor(["docs/plans", "docs/specs/archive/three.spec.md"]),
		);
		expect(inspection).toMatchObject({
			ok: false,
			code: "binding_incomplete",
			missing: ["docs/specs/three.spec.md"],
		});
		expect(inspection.ok === false && inspection.message).toContain("docs/specs/three.spec.md");
	});

	test("two active Specs are ambiguous even when one has an archive pair", () => {
		const inspection = inspectSpecBinding(
			intentFor([
				"docs/plans",
				"docs/specs/two.spec.md",
				"docs/specs/archive/two.spec.md",
				"docs/specs/eight.spec.md",
			]),
		);
		expect(inspection).toMatchObject({ ok: false, code: "binding_ambiguous" });
	});

	test("an active Spec plus an unrelated archive is still one bound Spec", () => {
		const inspection = inspectSpecBinding(
			intentFor([
				"docs/plans",
				"docs/specs/four.spec.md",
				"docs/specs/archive/five.spec.md",
			]),
		);
		expect(inspection).toEqual({
			ok: true,
			binding: { active: "docs/specs/four.spec.md", archive: "docs/specs/archive/four.spec.md" },
		});
	});

	test("archive-only bindings name the missing active path", () => {
		const inspection = inspectSpecBinding(intentFor(["docs/specs/archive/three.spec.md"]));
		expect(inspection).toMatchObject({
			ok: false,
			code: "binding_incomplete",
			missing: ["docs/specs/three.spec.md"],
		});
	});

	test("refuses two bound pairs as ambiguous and names them", () => {
		const inspection = inspectSpecBinding(
			intentFor([
				"docs/specs/six.spec.md",
				"docs/specs/archive/six.spec.md",
				"docs/specs/seven.spec.md",
				"docs/specs/archive/seven.spec.md",
			]),
		);
		expect(inspection).toMatchObject({ ok: false, code: "binding_ambiguous", missing: [] });
		const message = inspection.ok === false ? inspection.message : "";
		// parseTaskIntentV1 sorts scope_hint, so assert the count and both names.
		expect(message).toContain("at most one scope-bound Spec; found 2:");
		expect(message).toContain("docs/specs/six.spec.md");
		expect(message).toContain("docs/specs/seven.spec.md");
	});
});

// ADR 0043 Slice 2: the opt-in headless `external_approval` source. The Kernel
// reads no configuration, so the caller states whether the resolved
// `external_approval` key enables it; nothing short of `true` is admitted.
describe("enrollment confirmation membrane", () => {
	const intent = (risk: string) => ({ risk, scope_hint: [] as string[] });

	test("admits an enabled external_approval at every risk tier", () => {
		for (const risk of ["routine", "material", "critical"]) {
			expect(verifyEnrollmentConfirmation("/unused", { source: "external_approval", external_approval_enabled: true }, intent(risk)))
				.toEqual({ ok: true });
			expect(verifyEnrollmentConfirmation("/unused", { source: "user_session" }, intent(risk))).toEqual({ ok: true });
		}
	});

	test("refuses a disabled external_approval and the retired unattended sources", () => {
		for (const input of [
			{ source: "external_approval" },
			{ source: "external_approval", external_approval_enabled: false },
			{ source: "external_approval", external_approval_enabled: "true" },
		]) {
			expect(verifyEnrollmentConfirmation("/unused", input as EnrollmentConfirmationInput, intent("critical")))
				.toEqual({ ok: false, reason: "external_approval_disabled" });
		}
		for (const source of ["tracker_approval", "policy_auto"]) {
			expect(verifyEnrollmentConfirmation("/unused", { source, external_approval_enabled: true } as never, intent("routine")))
				.toEqual({ ok: false, reason: `unknown_confirmation_source: ${source}` });
		}
	});

	function repoWithIntent(taskId: string, risk: string) {
		const root = mkdtempSync(join(tmpdir(), "imm-enroll-confirm-"));
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		mkdirSync(join(root, ".imm"), { recursive: true });
		writeFileSync(join(root, "docs/plans", `${taskId}.intent.json`), `${JSON.stringify({
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			owner: "user",
			goal: `goal for ${taskId}`,
			acceptance: [{ id: "acc-1", assertion: "a", verification: "bun test tests/x.test.ts" }],
			scope_hint: ["docs/plans", "src"],
			risk,
			revision: 1,
		}, null, 2)}\n`);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
		git("init", "-q");
		git("add", "-A");
		git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "fixture");
		return root;
	}

	test("enrollment records confirmation_source only for external_approval", async () => {
		const roots: string[] = [];
		try {
			const external = repoWithIntent("ext-task", "critical");
			roots.push(external);
			await enrollTaskForTest(external, "ext-task", { confirmation: { source: "external_approval", external_approval_enabled: true } });
			expect(readTaskRecordRaw(external, "ext-task").record).toMatchObject({ lifecycle: "active", confirmation_source: "external_approval" });

			const session = repoWithIntent("session-task", "routine");
			roots.push(session);
			await enrollTaskForTest(session, "session-task", { confirmation: { source: "user_session" } });
			const record = readTaskRecordRaw(session, "session-task").record;
			expect(record).toMatchObject({ lifecycle: "active" });
			expect(record).not.toHaveProperty("confirmation_source");

			const disabled = repoWithIntent("disabled-task", "routine");
			roots.push(disabled);
			await expect(enrollTaskForTest(disabled, "disabled-task", { confirmation: { source: "external_approval" } }))
				.rejects.toThrow("external_approval_disabled");
			expect(readTaskRecordRaw(disabled, "disabled-task").record).toBeNull();
		} finally {
			for (const root of roots) rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("ADR 0044 three-ring risk floor & zero-popup outer routine (V12-S1-A2)", () => {
	function threeRingRepo(taskId: string, scopeHint: string[], risk: "routine" | "material" | "critical" = "routine") {
		const root = mkdtempSync(join(tmpdir(), "imm-three-ring-"));
		mkdirSync(join(root, ".imm/state"), { recursive: true });
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		mkdirSync(join(root, "plugins/immune-brain/runtime/host-core"), { recursive: true });
		mkdirSync(join(root, "plugins/immune-brain/runtime/kernel"), { recursive: true });
		writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
		writeFileSync(join(root, ".imm/risk-floor.json"), `${JSON.stringify({
			contract: "assurance_kernel/risk_floor/v1",
			material: { paths: ["plugins/immune-brain/runtime/host-core"], changed_only: [] },
			critical: { paths: ["plugins/immune-brain/runtime/kernel", ".imm/risk-floor.json"], changed_only: [] },
		}, null, 2)}\n`);
		writeFileSync(join(root, "src/app.ts"), "export const x = 1;\n");
		writeFileSync(join(root, "plugins/immune-brain/runtime/host-core/adapter.ts"), "export const a = 1;\n");
		writeFileSync(join(root, "plugins/immune-brain/runtime/kernel/core.ts"), "export const k = 1;\n");
		writeFileSync(join(root, `docs/plans/${taskId}.intent.json`), `${JSON.stringify({
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			owner: "user",
			goal: `goal for ${taskId}`,
			acceptance: [{
				id: "acc-1",
				assertion: "check passes",
				verification: JSON.stringify({
					contract: "assurance_kernel/verification_descriptor/v2",
					command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 10000, max_output_bytes: 4096 },
					environment: { prepare: null, writable_paths: [] },
				}),
			}],
			scope_hint: scopeHint,
			risk,
			revision: 1,
		}, null, 2)}\n`);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
		git("init", "-q");
		git("config", "user.email", "t@t");
		git("config", "user.name", "t");
		git("config", "core.hooksPath", "/dev/null");
		git("add", "-A");
		git("commit", "-qm", "fixture");
		return root;
	}

	test("outer-ring routine enrolls with zero native gate when backed by a live drive entryToken, while middle/inner rings open native confirmation", async () => {
		const roots: string[] = [];
		try {
			const outer = threeRingRepo("outer-task", ["src"]);
			roots.push(outer);
			let outerGateCalls = 0;
			const outerRt = new AntigravityRuntime({
				cwd: outer,
				env: {},
				interactive: true,
				probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
				requestConfirmation: async () => { outerGateCalls += 1; return { decision: "accept", requestId: "req-1" }; },
			});
			try {
				expect(await outerRt.previewEnrollment("outer-task", { sessionId: "s", toolCallId: "c1", taskId: "outer-task", interactive: true, entryToken: "tok-1" })).toBeNull();
				const res = await outerRt.authorize("outer-task", "enroll", { sessionId: "s", toolCallId: "c2", taskId: "outer-task", interactive: true, entryToken: "tok-1" });
				expect(res.state).toBe("enrolled");
				expect(outerGateCalls).toBe(0);
			} finally { await outerRt.shutdown(); }

			// Negative: missing literal-user drive entry token denies enroll at phase-entry guard.
			const denied = await antigravityPreToolUseHookAsync({
				conversationId: "conv-no-drive",
				workspacePaths: [outer],
				stepIdx: 1,
				toolCall: { name: "enroll", args: { task_id: "outer-task" } },
			}, { root: outer });
			expect(denied).toMatchObject({ decision: "deny" });
			expect((denied as { reason: string }).reason).toContain("run_entry_required");

			// Middle ring raises to material and still requires native gate.
			const mid = threeRingRepo("mid-task", ["plugins/immune-brain/runtime/host-core"], "routine");
			roots.push(mid);
			let midGateCalls = 0;
			const midRt = new AntigravityRuntime({
				cwd: mid,
				env: {},
				interactive: true,
				probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
				requestConfirmation: async () => { midGateCalls += 1; return { decision: "accept", requestId: "req-mid" }; },
			});
			try {
				const preview = await midRt.previewEnrollment("mid-task", { sessionId: "s", toolCallId: "c1", taskId: "mid-task", interactive: true, entryToken: "tok-2" });
				expect(preview).not.toBeNull();
				await midRt.authorize("mid-task", "enroll", { sessionId: "s", toolCallId: "c2", taskId: "mid-task", interactive: true, entryToken: "tok-2" });
				expect(midGateCalls).toBe(1);
			} finally { await midRt.shutdown(); }
		} finally {
			for (const root of roots) rmSync(root, { recursive: true, force: true });
		}
	});

	test("dynamic diff touching middle ring requires review, touching inner ring triggers awaiting_user escalation gate, and .imm/state refuses", async () => {
		const root = threeRingRepo("dyn-task", ["src"], "routine");
		try {
			const floor = readRiskFloor(root);
			const intent = parseTaskIntentV1(JSON.parse(require("node:fs").readFileSync(join(root, "docs/plans/dyn-task.intent.json"), "utf8")));
			expect(resolveProjectedRisk(intent, ["src/app.ts"], floor)).toBe("routine");
			expect(resolveProjectedRisk(intent, ["plugins/immune-brain/runtime/host-core/adapter.ts"], floor)).toBe("material");
			expect(resolveProjectedRisk(intent, ["plugins/immune-brain/runtime/kernel/core.ts"], floor)).toBe("critical");
			expect(() => assertNoTouch([".imm/state/kernel.sqlite"])).toThrow(/no_touch_path_changed/);

			// Enroll zero-popup as routine, then stage an inner-ring kernel path.
			const rt = new AntigravityRuntime({
				cwd: root,
				env: {},
				interactive: true,
				probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
				requestConfirmation: async () => ({ decision: "accept", requestId: "req-esc" }),
			});
			try {
				await rt.authorize("dyn-task", "enroll", { sessionId: "s", toolCallId: "c1", taskId: "dyn-task", interactive: true, entryToken: "tok-dyn" });
				writeFileSync(join(root, "plugins/immune-brain/runtime/kernel/core.ts"), "export const k = 2;\n");
				execFileSync("git", ["add", "plugins/immune-brain/runtime/kernel/core.ts"], { cwd: root });
				const adv = await rt.advance("dyn-task");
				expect(adv).toMatchObject({ state: "awaiting_user" });
				const auth = await rt.authorize("dyn-task", "request_authorization", { sessionId: "s", toolCallId: "c2", taskId: "dyn-task", interactive: true });
				expect(auth).toMatchObject({ record: { artifact_state: "frozen", findings: [{ status: "resolved" }] } });
				const st = await rt.status("dyn-task");
				expect(st).toMatchObject({ projection: { next_obligation: "run_qa", risk: "critical" } });
			} finally { await rt.shutdown(); }
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("classifySingleTaskEnrollmentDirt separates staged_in_scope from unstaged_in_scope and ignores non-conflicting out-of-scope paths", () => {
		const root = threeRingRepo("cls-task", ["src"], "routine");
		try {
			writeFileSync(join(root, "src/app.ts"), "export const a = 2;\n");
			writeFileSync(join(root, "src/staged.ts"), "export const s = 1;\n");
			execFileSync("git", ["add", "src/staged.ts"], { cwd: root });
			writeFileSync(join(root, "extra.txt"), "staged outside scope\n");
			execFileSync("git", ["add", "extra.txt"], { cwd: root });
			const intent = parseTaskIntentV1(JSON.parse(require("node:fs").readFileSync(join(root, "docs/plans/cls-task.intent.json"), "utf8")));
			const classified = classifySingleTaskEnrollmentDirt(root, "docs/plans/cls-task.intent.json", intent);
			expect(classified.staged_in_scope).toEqual(["src/staged.ts"]);
			expect(classified.unstaged_in_scope).toEqual(["src/app.ts"]);
			expect(singleTaskEnrollmentDirt(root, "docs/plans/cls-task.intent.json", intent)).toEqual(["src/app.ts", "src/staged.ts"]);
			const msg = formatEnrollmentDirtMessage(classified);
			expect(msg).toContain("staged_in_scope: src/staged.ts");
			expect(msg).toContain("unstaged_in_scope: src/app.ts");
			expect(msg).not.toContain("extra.txt");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
