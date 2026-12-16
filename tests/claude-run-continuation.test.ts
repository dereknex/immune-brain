import { describe, expect, spyOn, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { canonicalIntentHash, parseTaskIntentV1 } from "../plugins/immune-brain/runtime/kernel/intent";
import { createHash } from "node:crypto";
import { writePersistedSerialInitiative } from "../plugins/immune-brain/runtime/host-core/runtime_base";
import * as coordinator from "../plugins/immune-brain/runtime/assurance/coordinator";
import { NO_PHASE_ENTRY } from "../plugins/immune-brain/runtime/assurance/phase_entry";
import { consumePhaseAdmission, phaseEntryGateHookOutput, readPhaseEntryState, recordPhaseEntryPrompt } from "../plugins/immune-brain/runtime/claude/lane_guard";
import { readRunToolSession, runContinuationHookOutput } from "../plugins/immune-brain/runtime/claude/run_continuation";
import { sessionHash } from "../plugins/immune-brain/runtime/host-core/private_file";
import { seedKernelRunForTest } from "./fixtures/mutation-authority-test-seam";

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "gdr-claude-"));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
	mkdirSync(join(root, "docs/plans"), { recursive: true });
	writeFileSync(join(root, ".gitignore"), ".imm/\nimmune-brain-claude/\n"); writeFileSync(join(root, "value.txt"), "before\n");
	const intent = parseTaskIntentV1({ contract: "assurance_kernel/task_intent/v1", task_id: "slice-a", goal: "Change value",
		acceptance: [{ id: "A1", assertion: "Value changes", verification: "bun test tests/value.test.ts" }],
		scope_hint: ["value.txt", "docs/plans/slice-a.intent.json"], risk: "material", revision: 1, owner: "user" });
	writeFileSync(join(root, "docs/plans/slice-a.intent.json"), JSON.stringify(intent, null, 2) + "\n");
	git("add", "."); git("commit", "-qm", "fixture");
	seedKernelRunForTest(root, { task_id: "slice-a", run_id: "run-a", record: {
		contract: "assurance_kernel/task_record/v4", task_id: "slice-a", intent_snapshot: intent,
		intent_ref: { path: "docs/plans/slice-a.intent.json", content_hash: canonicalIntentHash(intent) },
		lifecycle: "active", artifact_state: "active", baseline: `sha256:${"a".repeat(64)}`,
		git_base_head: git("rev-parse", "HEAD"), attestations: [], findings: [], history: [],
	} });
	let sequence = 0;
	const base = { cwd: root, session_id: "hook-session" };
	const hook = (event: Record<string, unknown>) => runContinuationHookOutput({ ...base, ...event }, root);
	const prompt = async (text: string) => {
		const event = { ...base, hook_event_name: "UserPromptSubmit", prompt: text };
		recordPhaseEntryPrompt(event, { root }); await hook(event);
	};
	const tool = (operation = "status") => ({ tool_name: `mcp__plugin_immune-brain_immune-brain__${operation}`,
		tool_use_id: `tool-${++sequence}`, tool_input: { task_id: "slice-a" } });
	const enter = async () => {
		await prompt("/drive slice-a"); const event = tool();
		await hook({ hook_event_name: "PreToolUse", ...event });
		await hook({ hook_event_name: "PostToolUse", ...event, tool_response: {} });
	};
	let boundary = 0;
	const transcript = join(root, ".imm", "transcript.jsonl");
	const stop = (duplicate = false) => {
		if (!duplicate) appendFileSync(transcript, JSON.stringify({ type: "assistant", uuid: `assistant-${++boundary}`, message: { role: "assistant" } }) + "\n");
		return hook({ hook_event_name: "Stop", stop_hook_active: true, transcript_path: transcript });
	};
	return { root, hook, prompt, tool, enter, stop, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

describe("Claude run continuation", () => {
	test("second incomplete suspends the run without spending its entry or Kernel authority", async () => {
		const h = fixture(); try {
			await h.enter();
			const result = async (response: object) => {
				const event = h.tool("submit_review");
				await h.hook({ hook_event_name: "PreToolUse", ...event });
				await h.hook({ hook_event_name: "PostToolUse", ...event, tool_response: response });
			};
			await result({ state: "blocked", reason: "review_incomplete_retry", recovery_action: "advance_assurance" });
			expect(readPhaseEntryState("hook-session", h.root)?.run_live).toBe(true);
			await result({ state: "review_incomplete", reason: "unfinished", recovery_action: "reduce scope and enter drive" });
			expect(readPhaseEntryState("hook-session", h.root)?.run_live).toBe(true);
			expect(JSON.parse((await h.stop())!)).toMatchObject({ systemMessage: expect.stringContaining("review_incomplete") });
		} finally { h.dispose(); }
	});
	test("unbound Stop is silent; exact run entry, Hook and Kernel facts bind", async () => {
		const h = fixture(); try {
			expect(await h.stop()).toBeNull(); await h.enter();
			expect(JSON.parse((await h.stop())!)).toMatchObject({ decision: "block" });
			await h.prompt("What remains?"); writeFileSync(join(h.root, "value.txt"), "edited\n");
			expect(JSON.parse((await h.stop())!)).toMatchObject({ decision: "block" });
		} finally { h.dispose(); }
	});

	test("a wrong session or workspace cannot consume another Hook's result", async () => {
		const h = fixture(); try {
			await h.prompt("/drive slice-a"); const event = h.tool();
			await h.hook({ hook_event_name: "PreToolUse", ...event });
			expect(readRunToolSession(event.tool_use_id, "status", h.root, h.root)).toBe("hook-session");
			expect(readRunToolSession(event.tool_use_id, "enroll", h.root, h.root)).toBeNull();
			expect(readRunToolSession(event.tool_use_id, "status", tmpdir(), h.root)).toBeNull();
			await h.hook({ hook_event_name: "PostToolUse", ...event, session_id: "another-session", tool_response: {} });
			expect(await h.stop()).toBeNull();
			await h.hook({ hook_event_name: "PostToolUse", ...event, tool_response: {} });
			expect(JSON.parse((await h.stop())!)).toMatchObject({ decision: "block" });
			// Correlation is one-use, even across MCP transport reconnections.
			expect(readRunToolSession(event.tool_use_id, "status", h.root, h.root)).toBeNull();
		} finally { h.dispose(); }
	});

	test("an unchanged digest blocks once then yields every later Stop without pausing; progress blocks again (D12)", async () => {
		const h = fixture(); try {
			await h.enter(); expect(JSON.parse((await h.stop())!).decision).toBe("block");
			// Waiting on background work: any number of unchanged Stops end the turn quietly.
			for (let wait = 0; wait < 10; wait++) expect(await h.stop()).toBeNull();
			expect(await h.hook({ hook_event_name: "Stop", stop_hook_active: false, transcript_path: join(h.root, ".imm", "transcript.jsonl") })).toBeNull();
			expect(readPhaseEntryState("hook-session", h.root)?.token).toBeTruthy();
			expect(await h.hook({ hook_event_name: "PreToolUse", ...h.tool("enroll") })).toBeNull();
			writeFileSync(join(h.root, "value.txt"), "after\n");
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
			expect(await h.stop()).toBeNull();
		} finally { h.dispose(); }
	}, 20000);

	test("the block reason says a user-only wait is a valid stop and must not repeat the request", async () => {
		const h = fixture(); try {
			await h.enter();
			const reason = JSON.parse((await h.stop())!).reason as string;
			expect(reason).toContain("only the user can perform");
			expect(reason).toContain("valid stop");
			expect(reason).toContain("without repeating the request");
		} finally { h.dispose(); }
	});

	test.each(["取消任务", "/draw-up"])("%s releases the binding", async prompt => {
		const h = fixture(); try { await h.enter(); await h.prompt(prompt); expect(await h.stop()).toBeNull(); }
		finally { h.dispose(); }
	});

	test("two native-operation failures leave the run live; the third suspends and denies; a plain reply or a new entry resets the count (D9)", async () => {
		const h = fixture(); try {
			await h.enter();
			const fail = async () => {
				const event = h.tool("request_authorization");
				await h.hook({ hook_event_name: "PreToolUse", ...event });
				await h.hook({ hook_event_name: "PostToolUseFailure", ...event, error: "rejected" });
			};
			for (let attempt = 1; attempt <= 2; attempt++) {
				await fail();
				expect(JSON.parse((await h.stop())!).decision).toBe("block");
				writeFileSync(join(h.root, "value.txt"), `retry ${attempt}\n`);
				expect(await h.hook({ hook_event_name: "PreToolUse", ...h.tool("enroll") })).toBeNull();
			}
			await fail();
			expect(JSON.parse((await h.stop())!)).toMatchObject({ systemMessage: expect.stringContaining("failed 3 times under this entry") });
			const retry = await h.hook({ hook_event_name: "PreToolUse", ...h.tool("enroll") });
			expect(retry === null || JSON.parse(retry).hookSpecificOutput?.permissionDecision === "deny").toBe(true);
			expect(readPhaseEntryState("hook-session", h.root)?.run_live).toBe(true);
			await h.prompt("Go on"); await fail(); await fail();
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
			await h.enter(); await fail(); await fail();
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
		} finally { h.dispose(); }
	});

	test("session metadata past the 256 KiB bound is treated as blank (D9)", async () => {
		const h = fixture(); try {
			await h.enter();
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
			const path = join(h.root, "immune-brain-claude", `${sessionHash("hook-session")}.continuation`);
			expect(existsSync(path)).toBe(true);
			// Still valid metadata, only past the bound: the size alone decides the blank read, not a parse fault.
			const metadata = JSON.parse(readFileSync(path, "utf8").trim());
			writeFileSync(path, JSON.stringify({ ...metadata, pad: "x".repeat(256 * 1024) }) + "\n");
			expect(await h.stop()).toBeNull();
		} finally { h.dispose(); }
	});

	test("the actual MCP text-block array reports native rejection and pauses at the third one", async () => {
		const h = fixture(); try {
			await h.enter();
			for (let attempt = 0; attempt < 3; attempt++) {
				const event = h.tool("request_authorization");
				await h.hook({ hook_event_name: "PreToolUse", ...event });
				await h.hook({ hook_event_name: "PostToolUse", ...event,
					tool_response: [{ type: "text", text: JSON.stringify({ state: "rejected" }) }] });
			}
			expect(JSON.parse((await h.stop())!)).toMatchObject({ systemMessage: expect.stringContaining("did not apply 3 times") });
		} finally { h.dispose(); }
	});

	test("duplicate and unidentifiable Stop callbacks yield without spending stall budget", async () => {
		const h = fixture(); try {
			await h.enter();
			expect(await h.hook({ hook_event_name: "Stop", stop_hook_active: true })).toBeNull();
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
			expect(await h.stop(true)).toBeNull(); expect(await h.stop(true)).toBeNull();
			expect(await h.stop()).toBeNull();
		} finally { h.dispose(); }
	});

	test("a changed workspace releases the run before observing old authority", async () => {
		const h = fixture(); try {
			await h.enter();
			expect(JSON.parse((await h.hook({ hook_event_name: "Stop", cwd: tmpdir() }))!).systemMessage).toContain("workspace changed");
			expect(await h.stop()).toBeNull();
		} finally { h.dispose(); }
	});

	test("a suspending pause keeps the entry token and refuses native gates until a plain reply (D10, workflow-friction D1.1)", async () => {
		const h = fixture(); try {
			await h.enter();
			const token = readPhaseEntryState("hook-session", h.root)?.token;
			for (let attempt = 0; attempt < 3; attempt++) {
				const event = h.tool("request_authorization");
				await h.hook({ hook_event_name: "PreToolUse", ...event });
				await h.hook({ hook_event_name: "PostToolUseFailure", ...event, error: "rejected" });
			}
			expect(JSON.parse((await h.stop())!).systemMessage).toContain("failed 3 times");
			expect(readPhaseEntryState("hook-session", h.root)).toMatchObject({ run_live: true, token });
			for (const operation of ["enroll"] as const) {
				const denial = JSON.parse((await h.hook({ hook_event_name: "PreToolUse", ...h.tool(operation) }))!);
				expect(denial).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny",
					permissionDecisionReason: expect.stringContaining("reply in this session to resume") } });
			}
			// Review cannot advance behind a suspension that still holds the entry token.
			for (const operation of ["advance_assurance", "submit_review"] as const)
				expect(JSON.parse((await h.hook({ hook_event_name: "PreToolUse", ...h.tool(operation) }))!))
					.toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
			await h.prompt("Please continue");
			for (const operation of ["advance_assurance", "submit_review"] as const)
				expect(await h.hook({ hook_event_name: "PreToolUse", ...h.tool(operation) })).toBeNull();
			for (const operation of ["enroll"] as const) {
				expect(await h.hook({ hook_event_name: "PreToolUse", ...h.tool(operation) })).toBeNull();
				expect(phaseEntryGateHookOutput({ hook_event_name: "PreToolUse",
					tool_name: `mcp__plugin_immune-brain_immune-brain__${operation}`, tool_input: {}, tool_use_id: `resumed-${operation}`,
					session_id: "hook-session", cwd: h.root }, { root: h.root })).toBeNull();
				expect(consumePhaseAdmission(`resumed-${operation}`, operation, h.root)).toMatchObject({ entry_token: token });
			}
		} finally { h.dispose(); }
	});

	test("an applied native operation restores the failure budget (workflow-friction D1.2)", async () => {
		const h = fixture(); try {
			await h.enter();
			const run = async (response: object | null) => {
				const event = h.tool("request_authorization");
				await h.hook({ hook_event_name: "PreToolUse", ...event });
				await h.hook(response ? { hook_event_name: "PostToolUse", ...event, tool_response: response }
					: { hook_event_name: "PostToolUseFailure", ...event, error: "rejected" });
			};
			await run(null); await run(null); await run({ state: "authorized" }); await run(null); await run(null);
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
		} finally { h.dispose(); }
	});

	test("a lost bound identity still spends the entry token (workflow-friction D1.1)", async () => {
		const h = fixture();
		const projection = spyOn(coordinator, "projectTaskStatus");
		try {
			await h.enter();
			const live = await coordinator.projectTaskStatus(h.root, "slice-a");
			projection.mockResolvedValue({ ...live, claim: null, projection: { ...live.projection, lifecycle: "stopped" } });
			expect(JSON.parse((await h.stop())!).systemMessage).toContain("Kernel task stopped");
			expect(readPhaseEntryState("hook-session", h.root)?.run_live).toBe(false);
		} finally { projection.mockRestore(); h.dispose(); }
	});

	test("the entry token survives a same-session Stop continuation and is spent when the bound run settles", async () => {
		const h = fixture();
		const gate = (tool_use_id: string) => phaseEntryGateHookOutput({ hook_event_name: "PreToolUse",
			tool_name: "mcp__plugin_immune-brain_immune-brain__enroll", tool_input: {}, tool_use_id,
			session_id: "hook-session", cwd: h.root }, { root: h.root });
		const projection = spyOn(coordinator, "projectTaskStatus");
		try {
			await h.enter();
			const token = readPhaseEntryState("hook-session", h.root)?.token;
			expect(token).toBeTruthy();
			expect(JSON.parse((await h.stop())!).decision).toBe("block");
			expect(readPhaseEntryState("hook-session", h.root)).toMatchObject({ run_live: true, token });
			expect(gate("tool-live")).toBeNull();
			expect(consumePhaseAdmission("tool-live", "enroll", h.root)).toMatchObject({ entry_token: token });
			// The Kernel now reports the bound run terminal: the next Stop settles it.
			const live = await coordinator.projectTaskStatus(h.root, "slice-a");
			projection.mockResolvedValue({ ...live, claim: null, projection: { ...live.projection, lifecycle: "done", completion_ready: true } });
			expect(await h.stop()).toBeNull();
			expect(readPhaseEntryState("hook-session", h.root)).toEqual(NO_PHASE_ENTRY);
			expect(JSON.parse(gate("tool-spent")!)).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
			expect(consumePhaseAdmission("tool-spent", "enroll", h.root)).toBe(false);
		} finally { projection.mockRestore(); h.dispose(); }
	});

	test("SessionEnd removes continuation without settling Kernel authority", async () => {
		const h = fixture(); try {
			await h.enter(); await h.hook({ hook_event_name: "SessionEnd" }); expect(await h.stop()).toBeNull();
		} finally { h.dispose(); }
	});

	test("Herdr review_session and verification_session slots yield wait while awaiting and nudge submit once populated", async () => {
		const h = fixture();
		const projection = spyOn(coordinator, "projectTaskStatus");
		try {
			await h.enter();
			const live = await coordinator.projectTaskStatus(h.root, "slice-a");
			projection.mockResolvedValue({
				...live,
				projection: { ...live.projection, artifact_state: "frozen", next_obligation: "run_review" },
			});
			const slotDir = join(h.root, ".imm/state/sessions/review-op-1");
			mkdirSync(slotDir, { recursive: true });
			const outputPath = join(slotDir, "result.json");
			const adv = h.tool("advance_assurance");
			await h.hook({ hook_event_name: "PreToolUse", ...adv });
			await h.hook({ hook_event_name: "PostToolUse", ...adv, tool_response: { state: "review_ready", review_session: { output_path: outputPath } } });
			// Unstarted session (no session-await.json, no result.json) keeps Stop blocking.
			expect(JSON.parse((await h.stop())!).decision).toBe("block");

			// Background `imm-session await | tee session-await.json` creates 0B file -> Stop yields null (wait).
			const awaitPath = join(slotDir, "session-await.json");
			writeFileSync(awaitPath, "");
			expect(await h.stop()).toBeNull();

			// Populated session-await.json -> Stop nudges submit_review, and verification_ready transitions slot cleanly.
			writeFileSync(awaitPath, "{\"ok\":true,\"state\":\"done\"}\n");
			expect(JSON.parse((await h.stop())!).reason).toContain("submit_review");

			const verifyDir = join(h.root, ".imm/state/sessions/verify-op-1");
			mkdirSync(verifyDir, { recursive: true });
			const verifyOut = join(verifyDir, "result.json");
			const sub = h.tool("submit_review");
			await h.hook({ hook_event_name: "PreToolUse", ...sub });
			await h.hook({ hook_event_name: "PostToolUse", ...sub, tool_response: { state: "verification_ready", verification_session: { output_path: verifyOut } } });
			writeFileSync(join(verifyDir, "session-await.json"), "");
			expect(await h.stop()).toBeNull();
			writeFileSync(verifyOut, "{\"contract\":\"v1\"}\n");
			expect(JSON.parse((await h.stop())!).reason).toContain("submit_verification");
		} finally {
			projection.mockRestore();
			h.dispose();
		}
	});

	test("Stop advances across non-critical persisted serial Initiative slices without revoking entry and halts on halt/critical/workspace mismatch (S5-AC2)", async () => {
		const h = fixture();
		const projection = spyOn(coordinator, "projectTaskStatus");
		try {
			await h.enter();
			const live = await coordinator.projectTaskStatus(h.root, "slice-a");
			const queue = [
				{
					task_id: "slice-a",
					slice_id: "S1",
					blocked_by: [],
					risk: "material" as const,
					intent_path: "docs/plans/slice-a.intent.json",
					intent_revision: 1,
					intent_content_hash: live.projection.intent_content_hash,
				},
				{
					task_id: "slice-b",
					slice_id: "S2",
					blocked_by: ["slice-a"],
					risk: "material" as const,
					intent_path: "docs/plans/slice-b.intent.json",
					intent_revision: 1,
					intent_content_hash: "sha256:nextslice",
				},
			];
			const planDigest = `sha256:${createHash("sha256").update(JSON.stringify({
				initiative_id: "cont-init",
				carrier: "local",
				queue: queue.map(({ task_id, slice_id, intent_path, intent_revision, intent_content_hash, risk }) => ({
					task_id, slice_id, intent_path, intent_revision, intent_content_hash, risk,
				})),
			})).digest("hex")}`;
			writePersistedSerialInitiative(h.root, {
				initiative_id: "cont-init",
				carrier: "local",
				workspace: realpathSync(h.root),
				request_id: "req-cont",
				plan_digest: planDigest,
				queue,
				ordered: [],
				halted_at: null,
				cursor: 1,
				completed: [{ task_id: "slice-a", slice_id: "S1", commit: "abc", paths: ["value.txt"] }],
				halted: null,
			});

			projection.mockResolvedValue({ ...live, claim: null, projection: { ...live.projection, lifecycle: "done", completion_ready: true } });
			const tokenBefore = readPhaseEntryState("hook-session", h.root)?.token;
			expect(tokenBefore).toBeTruthy();
			const stopReply = JSON.parse((await h.stop())!);
			expect(stopReply.decision).toBe("block");
			expect(stopReply.reason).toContain("slice-b");
			expect(readPhaseEntryState("hook-session", h.root)).toMatchObject({ run_live: true, token: tokenBefore });

			// Halted serial session revokes the entry token on settled Stop instead of continuing.
			projection.mockResolvedValue(live);
			await h.enter();
			projection.mockResolvedValue({ ...live, claim: null, projection: { ...live.projection, lifecycle: "done", completion_ready: true } });
			writePersistedSerialInitiative(h.root, {
				initiative_id: "cont-init",
				carrier: "local",
				workspace: realpathSync(h.root),
				request_id: "req-cont",
				plan_digest: planDigest,
				queue,
				ordered: [],
				halted_at: null,
				cursor: 1,
				completed: [{ task_id: "slice-a", slice_id: "S1", commit: "abc", paths: ["value.txt"] }],
				halted: { reason: "stopped", task_id: "slice-b", detail: "halted" },
			});
			expect(await h.stop()).toBeNull();
			expect(readPhaseEntryState("hook-session", h.root)).toEqual(NO_PHASE_ENTRY);
		} finally {
			projection.mockRestore();
			h.dispose();
		}
	});

	test("status({}) and enroll({ initiative_slug }) bind and rebind continuation from response.task_id when task_id is omitted from tool_input", async () => {
		const h = fixture();
		const projection = spyOn(coordinator, "projectTaskStatus");
		try {
			await h.prompt("/drive docs/initiatives/cont-init.md");
			const liveA = await coordinator.projectTaskStatus(h.root, "slice-a");
			const liveB = {
				...liveA,
				task_id: "slice-b",
				claim: { ...liveA.claim!, task_id: "slice-b" },
				projection: { ...liveA.projection, task_id: "slice-b", run_id: "run-b" },
			};
			projection.mockImplementation(async (_workspace, taskId) => (taskId === "slice-b" ? liveB : liveA));

			const statusCall = { tool_name: "mcp__plugin_immune-brain_immune-brain__status", tool_use_id: "tool-no-id-status", tool_input: {} };
			await h.hook({ hook_event_name: "PreToolUse", ...statusCall });
			await h.hook({ hook_event_name: "PostToolUse", ...statusCall, tool_response: { task_id: "slice-a", active_task: "slice-a" } });
			const stopA = JSON.parse((await h.stop())!);
			expect(stopA.decision).toBe("block");
			expect(stopA.reason).toContain("slice-a");

			// Settle slice-a in projection, then enroll({ initiative_slug }) without task_id returns task_id: "slice-b".
			const doneA = { ...liveA, claim: null, projection: { ...liveA.projection, lifecycle: "done" as const, completion_ready: true } };
			projection.mockImplementation(async (_workspace, taskId) => (taskId === "slice-b" ? liveB : doneA));

			const enrollCall = { tool_name: "mcp__plugin_immune-brain_immune-brain__enroll", tool_use_id: "tool-no-id-enroll", tool_input: { initiative_slug: "cont-init" } };
			await h.hook({ hook_event_name: "PreToolUse", ...enrollCall });
			await h.hook({ hook_event_name: "PostToolUse", ...enrollCall, tool_response: { state: "enrolled", task_id: "slice-b" } });
			const stopB = JSON.parse((await h.stop())!);
			expect(stopB.decision).toBe("block");
			expect(stopB.reason).toContain("slice-b");
		} finally {
			projection.mockRestore();
			h.dispose();
		}
	});

	test("S3-A1: header/duration-prefixed advance_assurance result binds review_session.output_path and 0B session-await.json waits cleanly", async () => {
		const h = fixture();
		const projection = spyOn(coordinator, "projectTaskStatus");
		try {
			await h.enter();
			const live = await coordinator.projectTaskStatus(h.root, "slice-a");
			projection.mockResolvedValue({
				...live,
				projection: { ...live.projection, artifact_state: "frozen", next_obligation: "run_review" },
			});
			const slotDir = join(h.root, ".imm/state/sessions/review-cl-s3");
			mkdirSync(slotDir, { recursive: true });
			const outputPath = join(slotDir, "result.json");
			const advCall = h.tool("advance_assurance");
			await h.hook({ hook_event_name: "PreToolUse", ...advCall });
			await h.hook({
				hook_event_name: "PostToolUse",
				...advCall,
				tool_response: JSON.stringify({
					content: [{ type: "text", text: `Duration: 12s\n${JSON.stringify({ state: "review_ready", review_session: { output_path: outputPath } })}\n` }],
				}),
			});
			writeFileSync(join(slotDir, "session-await.json"), "");
			expect(await h.stop()).toBeNull();
			await h.hook({ hook_event_name: "PreToolUse", ...advCall });
			await h.hook({
				hook_event_name: "PostToolUse",
				...advCall,
				tool_response: {
					content: [{ type: "text", text: `Duration: 12s\n${JSON.stringify({ state: "review_ready", review_session: { output_path: outputPath } })}\n` }],
				},
			});
			expect(await h.stop()).toBeNull();
			writeFileSync(join(slotDir, "session-await.json"), '{"ok":true,"state":"done"}\n');
			const afterAwait = JSON.parse((await h.stop())!);
			expect(afterAwait.decision).toBe("block");
			expect(afterAwait.reason).toContain("submit_review");

			// Non-JSON garbage never throws on PostToolUse.
			const badCall = h.tool("advance_assurance");
			await h.hook({ hook_event_name: "PreToolUse", ...badCall });
			await h.hook({ hook_event_name: "PostToolUse", ...badCall, tool_response: "garbage non-json" });
		} finally {
			projection.mockRestore();
			h.dispose();
		}
	});
});
