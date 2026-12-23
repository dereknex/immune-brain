import { afterAll, afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough, Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import {
	ANTIGRAVITY_CACHE_DIR,
	AntigravityReviewHost,
	antigravityHookEventLog,
	MAX_ASYNC_VERIFIER_FILE_BYTES,
	VERIFIER_AGENT,
	type AntigravityHookEvent,
} from "../plugins/immune-brain/runtime/antigravity/review_host";
import { MemoryHookEventLog } from "../plugins/immune-brain/runtime/host-core/hook_event_log";
import {
	antigravityPostToolUseHook,
	antigravityPreInvocationHook,
	antigravityPreInvocationHookAsync,
	antigravityPreToolUseHook,
	antigravityPreToolUseHookAsync,
	consumeNativeConfirmation,
	consumePhaseAdmission,
	readPhaseEntryState,
	type AntigravityStopPayload,
	type GatedTool,
} from "../plugins/immune-brain/runtime/antigravity/lane_guard";
import { appendPrivate, cacheDir, ensurePrivateDir, sessionHash } from "../plugins/immune-brain/runtime/host-core/private_file";
import { isPrivilegedOperation } from "../plugins/immune-brain/runtime/host-core/interaction";
import * as runContinuationModule from "../plugins/immune-brain/runtime/assurance/run_continuation";
import {
	antigravityContinuationHost,
	antigravityRunContinuationHook,
	antigravityRunContinuationPreToolUse,
	parseImmuneBrainTool,
	parseToolResponse,
	readRunToolSession,
	stopBoundary,
} from "../plugins/immune-brain/runtime/antigravity/run_continuation";
import { applyRunContinuationEvent, readSessionMetadata } from "../plugins/immune-brain/runtime/host-core/run_continuation_session";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { ClaudeRuntime } from "../plugins/immune-brain/runtime/claude/kernel_ports";
import { createAntigravityMcpRuntime, runHook as runAntigravityHook, serveStdio as serveAntigravityStdio } from "../plugins/immune-brain/runtime/antigravity/mcp_server";
import { createMcpRuntime, handleJsonRpc } from "../plugins/immune-brain/runtime/claude/mcp_server";
import * as hostInteraction from "../plugins/immune-brain/runtime/host-core/interaction";
import { ALLOW_RULE_REQUEST_PREFIX, NativeAuthorityError, entryTokenRequestId, hostConfirmationRef } from "../plugins/immune-brain/runtime/host-core/interaction";
import { createCanaryApplication } from "../plugins/immune-brain/runtime/kernel/canary_application";
import { canonicalIntentHash, parseTaskIntentV1, readTaskIntent } from "../plugins/immune-brain/runtime/kernel/intent";
import { readSettledRunEvidence, readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { createTestMutationRegistry, seedKernelRunForTest } from "./fixtures/mutation-authority-test-seam";
import { parseSemver, probeHost } from "../plugins/immune-brain/runtime/antigravity/capability";
import { enrollTaskForTest } from "./helpers/kernel-enroll";
import { writeEnrollmentBaseline } from "../plugins/immune-brain/runtime/workspace_scope";
import type { AssuranceHostPort, HostReviewReservation, VerificationRequest } from "../plugins/immune-brain/runtime/assurance/host_port";
import { writeTestReviewPacket } from "./helpers/review-packet-fixture";
import * as coordinator from "../plugins/immune-brain/runtime/assurance/coordinator";
import type { StatusProjectionResult } from "../plugins/immune-brain/runtime/assurance/coordinator";
import { digestOfReviewerBytes } from "../plugins/immune-brain/runtime/assurance/review_mediation";
import type { AssuranceObligation } from "../plugins/immune-brain/runtime/kernel/types";
import type { AssuranceProjection } from "../plugins/immune-brain/runtime/kernel/assurance_projection";

describe("Antigravity Harness Conformance", () => {
	it("probes host capability and enforces fail-closed version checking", () => {
		// Fails closed when no version is declared
		const unversioned = probeHost({}, "darwin");
		expect(unversioned.ok).toBe(false);
		if (!unversioned.ok) {
			expect(unversioned.reason).toContain("Antigravity version is unavailable");
		}

		// Succeeds when explicit hostVersion is supplied
		const explicit = probeHost({}, "darwin", "1.0.0");
		expect(explicit.ok).toBe(true);
		if (explicit.ok) {
			expect(explicit.host).toBe("antigravity");
			expect(explicit.version).toBe("1.0.0");
		}

		// Succeeds when environment variable is supplied
		const fromEnv = probeHost({ ANTIGRAVITY_VERSION: "0.2.0" }, "linux");
		expect(fromEnv.ok).toBe(true);
		if (fromEnv.ok) {
			expect(fromEnv.host).toBe("antigravity");
			expect(fromEnv.version).toBe("0.2.0");
		}
	});

	describe("AntigravityReviewHost", () => {
		it("prepares a verification reservation with requested verifier model", () => {
			const eventLog = new MemoryHookEventLog<AntigravityHookEvent>();
			const host = new AntigravityReviewHost(eventLog);

			const request: VerificationRequest = {
				taskId: "task-test-02",
				operationId: "op-verify-01",
				prompt: "Verification prompt",
				model: "pro",
				writePacket: writeTestReviewPacket,
			};

			const reservation = host.prepareVerification(request);
			expect(reservation.id).toBe("op-verify-01");

			const dispatch = reservation.dispatch as {
				TypeName: string;
				Role: string;
				Prompt: string;
				Model: string;
			};
			expect(dispatch.TypeName).toBe(VERIFIER_AGENT);
			expect(dispatch.Role).toBe("Review Verifier");
			expect(dispatch.Model).toBe("pro");
		});

		it("settles a verification receipt from the start and the PostToolUse result alone", () => {
			const eventLog = new MemoryHookEventLog<AntigravityHookEvent>();
			const host = new AntigravityReviewHost(eventLog);

			const request: VerificationRequest = {
				taskId: "task-test-03",
				operationId: "op-verify-02",
				prompt: "Verification check",
				model: "pro",
				writePacket: writeTestReviewPacket,
			};

			const reservation = host.prepareVerification(request);
			const dispatchPrompt = (reservation.dispatch as { Prompt: string }).Prompt;

			// Before event observation, no start event has been observed.
			expect(host.inspectVerification(reservation)).toMatchObject({ ok: false, release: true });

			eventLog.append({
				type: "start",
				sessionId: "conv-123",
				agent: VERIFIER_AGENT,
				agentId: "agent-step-456",
				prompt: dispatchPrompt,
			});
			// BR-SCN-1: `PostToolUse` is this Host's terminal event, so the receipt is
			// complete without any `SubagentStop`.
			expect(host.inspectVerification(reservation)).toMatchObject({
				ok: false,
				reason: "foreground Agent terminal event order is incomplete",
				release: false,
			});
			eventLog.append({
				type: "result",
				sessionId: "conv-123",
				agentId: "agent-step-456",
				result: JSON.stringify({ verdict: "approved", findings: [] }),
				prompt: dispatchPrompt,
			});

			const receiptResult = host.inspectVerification(reservation);
			expect(receiptResult.ok).toBe(true);
			if (receiptResult.ok) {
				expect(receiptResult.receipt.actorId).toBe("antigravity:agent-step-456");
				expect(receiptResult.receipt.model).toBe("pro");
			}

			// Clean up reservation
			host.releaseReview(reservation);
			const afterRelease = host.inspectVerification(reservation);
			expect(afterRelease.ok).toBe(false);
		});
	});

	describe("Native Gate", () => {
		it("recognizes privileged operations", () => {
			expect(isPrivilegedOperation("enroll")).toBe(true);
			expect(isPrivilegedOperation("advance_assurance")).toBe(false);
			expect(isPrivilegedOperation("status")).toBe(false);
		});

		it("denies privileged MCP tool calls outright when not admitted", () => {
			const result = antigravityPreToolUseHook({
				conversationId: "conv-gate-1",
				toolCall: {
					name: "mcp__immune-brain__enroll",
					args: { taskId: "task-123" },
				},
			});

			expect(result.decision).toBe("deny");
			expect(result.reason).toContain("run_entry_required");
		});

		it("allows non-privileged MCP tool calls", () => {
			const result = antigravityPreToolUseHook({
				conversationId: "conv-gate-2",
				toolCall: {
					name: "mcp__immune-brain__status",
					args: { taskId: "task-123" },
				},
			});

			expect(result.decision).toBe("allow");
		});

		it("records /drive in PreInvocation hook and gates admission on stepIdx", () => {
			// A private store: the real OS temp directory is the Host's own state.
			const root = mkdtempSync(join(tmpdir(), "drive-entry-store-"));
			try {
				const res = antigravityPreInvocationHook({
					conversationId: "conv-drive-1",
					lastUserInput: "/drive task-999",
				}, { root, home: root });

				expect(res.injectSteps).toBeDefined();

				const state = readPhaseEntryState("conv-drive-1", root);
				expect(state?.run_live).toBe(true);

				// PreToolUse with stepIdx succeeds and records admission
				const admitted = antigravityPreToolUseHook({
					conversationId: "conv-drive-1",
					stepIdx: 42,
					toolCall: {
						name: "mcp__immune-brain__enroll",
						args: { taskId: "task-999" },
					},
				}, { root });
				expect(admitted.decision).toBe("allow");

				// PreToolUse missing stepIdx fails closed
				const missingStep = antigravityPreToolUseHook({
					conversationId: "conv-drive-1",
					toolCall: {
						name: "mcp__immune-brain__enroll",
						args: { taskId: "task-999" },
					},
				}, { root });
				expect(missingStep.decision).toBe("deny");
				expect(missingStep.reason).toContain("Tool invocation identity (stepIdx) is missing");
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});

		it("injects activeTaskNotice on PreInvocation turn start without activating drive state (D10)", async () => {
			const root = mkdtempSync(join(tmpdir(), "p8-notice-store-"));
			const workspace = mkdtempSync(join(tmpdir(), "p8-notice-ws-"));
			try {
				execFileSync("git", ["init", "-q"], { cwd: workspace });
				execFileSync("git", ["config", "user.email", "test@immune-brain.local"], { cwd: workspace });
				execFileSync("git", ["config", "user.name", "Test"], { cwd: workspace });
				writeFileSync(join(workspace, "base.txt"), "seed\n");
				execFileSync("git", ["add", "."], { cwd: workspace });
				execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: workspace });

				// Idle workspace without active task returns empty injectSteps.
				const idleRes = await antigravityPreInvocationHookAsync(
					{ conversationId: "conv-idle", invocationNum: 0, lastUserInput: "hello", workspacePaths: [workspace] },
					{ root, home: root },
				);
				expect(idleRes).toEqual({ injectSteps: [], terminationBehavior: "" });
				expect(readPhaseEntryState("conv-idle", root)?.run_live).toBe(false);

				// Enroll an active task in the workspace.
				mkdirSync(join(workspace, "docs/plans"), { recursive: true });
				writeFileSync(
					join(workspace, "docs/plans/p8-active-task.intent.json"),
					JSON.stringify({
						contract: "assurance_kernel/task_intent/v1",
						task_id: "p8-active-task",
						goal: "test active notice",
						acceptance: [{
							id: "AC1",
							assertion: "pass",
							verification: JSON.stringify({
								contract: "assurance_kernel/verification_descriptor/v2",
								command: { executable: "true", argv: [], cwd: ".", timeout_ms: 5000, max_output_bytes: 1024 },
								environment: { prepare: null, writable_paths: [] },
							}),
						}],
						scope_hint: ["base.txt"],
						risk: "routine",
						revision: 1,
						owner: "user",
					}),
				);
				execFileSync("git", ["add", "docs/plans/p8-active-task.intent.json"], { cwd: workspace });
				await enrollTaskForTest(workspace, "p8-active-task");

				const turnStart = await antigravityPreInvocationHookAsync(
					{ conversationId: "conv-active-ordinary", invocationNum: 0, lastUserInput: "explain base.txt", workspacePaths: [workspace] },
					{ root, home: root },
				);
				expect(turnStart).toMatchObject({
					injectSteps: [{ systemMessage: { systemMessage: expect.stringContaining("p8-active-task") } }],
					terminationBehavior: "",
				});
				expect(readPhaseEntryState("conv-active-ordinary", root)?.run_live).toBe(false);

				// Mid-turn follow-up invocations (invocationNum > 0) do not re-inject
				// and preserve active `.continuation` state written after tool calls.
				const contFile = join(cacheDir(root, ANTIGRAVITY_CACHE_DIR), `${sessionHash("conv-drive-midturn")}.continuation`);
				antigravityPreInvocationHook(
					{ conversationId: "conv-drive-midturn", invocationNum: 0, lastUserInput: "/drive p8-active-task", workspacePaths: [workspace] },
					{ root, home: root },
				);
				appendPrivate(contFile, cacheDir(root, ANTIGRAVITY_CACHE_DIR), JSON.stringify({ sequence: 1 }) + "\n");
				expect(existsSync(contFile)).toBe(true);

				antigravityPreInvocationHook(
					{ conversationId: "conv-drive-midturn", invocationNum: 1, lastUserInput: "/drive p8-active-task", workspacePaths: [workspace] },
					{ root, home: root },
				);
				expect(existsSync(contFile)).toBe(true);

				// A fresh user turn (invocationNum === 0) resets `.continuation`.
				antigravityPreInvocationHook(
					{ conversationId: "conv-drive-midturn", invocationNum: 0, lastUserInput: "/drive p8-active-task", workspacePaths: [workspace] },
					{ root, home: root },
				);
				expect(existsSync(contFile)).toBe(false);

				const midTurn = await antigravityPreInvocationHookAsync(
					{ conversationId: "conv-active-ordinary", invocationNum: 1, lastUserInput: "explain base.txt", workspacePaths: [workspace] },
					{ root, home: root },
				);
				expect(midTurn).toEqual({ injectSteps: [], terminationBehavior: "" });
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(workspace, { recursive: true, force: true });
			}
		});

	});

	describe("Run Continuation Hook", () => {
		function antigravityContinuationFixture(storeDir?: string) {
			const root = realpathSync(mkdtempSync(join(tmpdir(), "imm-agy-cont-")));
			const store = storeDir ?? realpathSync(mkdtempSync(join(tmpdir(), "imm-agy-store-")));
			const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
			git("init", "-q"); git("config", "user.name", "Fixture"); git("config", "user.email", "fixture@example.test");
			mkdirSync(join(root, "docs/plans"), { recursive: true });
			writeFileSync(join(root, ".gitignore"), ".imm/\n");
			writeFileSync(join(root, "value.txt"), "before\n");
			const intent = parseTaskIntentV1({
				contract: "assurance_kernel/task_intent/v1",
				task_id: "slice-a",
				goal: "Change value",
				acceptance: [{ id: "A1", assertion: "Value changes", verification: "bun test tests/value.test.ts" }],
				scope_hint: ["value.txt", "docs/plans/slice-a.intent.json"],
				risk: "material",
				revision: 1,
				owner: "user",
			});
			writeFileSync(join(root, "docs/plans/slice-a.intent.json"), JSON.stringify(intent, null, 2) + "\n");
			git("add", "."); git("commit", "-qm", "fixture");
			seedKernelRunForTest(root, {
				task_id: "slice-a",
				run_id: "run-a",
				record: {
					contract: "assurance_kernel/task_record/v4",
					task_id: "slice-a",
					intent_snapshot: intent,
					intent_ref: { path: "docs/plans/slice-a.intent.json", content_hash: canonicalIntentHash(intent) },
					lifecycle: "active",
					artifact_state: "active",
					baseline: `sha256:${"a".repeat(64)}`,
					git_base_head: git("rev-parse", "HEAD"),
					attestations: [],
					findings: [],
					history: [],
				},
			});
			let step = 0;
			let execNum = 0;
			const conversationId = "conv-agy-cont";
			const prompt = (text = "/drive slice-a") => {
				return antigravityPreInvocationHook(
					{ conversationId, lastUserInput: text, workspacePaths: [root] },
					{ root: store, home: store },
				);
			};
			const preTool = (
				name = "call_mcp_tool",
				args: Record<string, unknown> = { ServerName: "immune-brain", ToolName: "status", Arguments: { task_id: "slice-a" } },
				stepIdx = ++step,
			) => {
				return antigravityPreToolUseHookAsync(
					{ conversationId, stepIdx, toolCall: { name, args }, workspacePaths: [root] },
					{ root: store, home: store },
				);
			};
			const postTool = (
				name = "call_mcp_tool",
				args: Record<string, unknown> = { ServerName: "immune-brain", ToolName: "status", Arguments: { task_id: "slice-a" } },
				resultOrError: { result?: string; error?: string } = { result: "{}" },
				stepIdx = step,
			) => {
				return antigravityPostToolUseHook(
					{ conversationId, stepIdx, toolCall: { name, args }, workspacePaths: [root], ...resultOrError },
					{ root: store, home: store },
				);
			};
			const enter = async () => {
				prompt("/drive slice-a");
				await preTool();
				await postTool();
			};
			const stop = (overrides: Partial<AntigravityStopPayload> = {}) => {
				execNum++;
				return antigravityRunContinuationHook(
					{ conversationId, executionNum: execNum, workspacePaths: [root], ...overrides },
					store,
				);
			};
			return {
				root,
				store,
				conversationId,
				prompt,
				preTool,
				postTool,
				enter,
				stop,
				dispose: () => {
					rmSync(root, { recursive: true, force: true });
					if (!storeDir) rmSync(store, { recursive: true, force: true });
				},
			};
		}

		it("allows stop when workspace has no active task", async () => {
			const emptyDir = mkdtempSync(join(tmpdir(), "imm-empty-ws-"));
			try {
				const result = await antigravityRunContinuationHook({
					conversationId: "conv-stop-1",
					workspacePaths: [emptyDir],
				});
				expect(result.decision).toBeUndefined();
				expect(result).toEqual({});
			} finally {
				rmSync(emptyDir, { recursive: true, force: true });
			}
		});

		it("negative: missing usable boundary identity does not auto-continue", async () => {
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				const result = await antigravityRunContinuationHook(
					{ conversationId: h.conversationId, workspacePaths: [h.root] },
					h.store,
				);
				expect(result.decision).toBeUndefined();
				expect(result).toEqual({});
			} finally {
				h.dispose();
			}
		});

		it("AC1 (D7; BR-REQ-3): real PreToolUse/PostToolUse/Stop payload mapping binds active tasks and renders shared continue/pause outcomes", async () => {
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				const result = await h.stop();
				expect(result.decision).toBe("continue");
				expect(result.reason).toContain("Explicit drive is bound to slice-a");
			} finally {
				h.dispose();
			}
		});

		it("positive (BR-SCN-2): pauses on the seventh consecutive Stop and tells the user to reply in the same session", async () => {
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				for (let attempt = 1; attempt <= 6; attempt++) {
					writeFileSync(join(h.root, "value.txt"), `progress ${attempt}\n`);
					const res = await h.stop();
					expect(res.decision).toBe("continue");
				}
				writeFileSync(join(h.root, "value.txt"), "progress 7\n");
				const seventh = await h.stop();
				expect(seventh.decision).toBeUndefined();
				expect(seventh.reason).toStartWith("Antigravity consecutive Stop boundary reached; reply in this session to resume; ");
				// ADR 0045: a paused run says how the user can leave it.
				expect(seventh.reason).toContain("release slice-a");
				expect(seventh.systemMessage).toContain("Antigravity consecutive Stop boundary reached; reply in this session to resume");
				expect(readPhaseEntryState(h.conversationId, h.store)?.run_live).toBe(true);
			} finally {
				h.dispose();
			}
		});

		it("ADR 0045: a refusal only the user can clear pauses at once and names the exit", async () => {
			const h = antigravityContinuationFixture();
			try {
				writeFileSync(join(h.root, "outside.txt"), "dirty at enrollment\n");
				writeEnrollmentBaseline(h.root, [], true);
				await h.enter();
				writeFileSync(join(h.root, "outside.txt"), "changed since\n");
				const blocked = await h.stop();
				expect(blocked.decision).toBeUndefined();
				expect(blocked.reason).toContain("baseline_dirt_modified");
				expect(blocked.reason).toContain("release slice-a");
				expect(blocked.reason).toContain("reply in this session to resume and request the native stop");
				expect(blocked.reason).not.toContain("ask for the native stop here");
				const second = await h.stop();
				expect(second.decision).toBeUndefined();
				expect(second.reason).toContain("release slice-a");
				expect(readPhaseEntryState(h.conversationId, h.store)?.run_live).toBe(true);
			} finally {
				h.dispose();
			}
		});

		it("AC1 (D7; BR-REQ-3): seventh Stop preserves Kernel pause reason over 7-stop boundary reason", async () => {
			const h = antigravityContinuationFixture();
			const projection = spyOn(coordinator, "projectTaskStatus");
			try {
				await h.enter();
				for (let attempt = 1; attempt <= 6; attempt++) {
					writeFileSync(join(h.root, "value.txt"), `progress ${attempt}\n`);
					const res = await h.stop();
					expect(res.decision).toBe("continue");
				}
				// On 7th stop, mock a Kernel pause decision (e.g. resolve_user_decision)
				const live = await coordinator.projectTaskStatus(h.root, "slice-a");
				projection.mockResolvedValue({
					...live,
					projection: { ...live.projection, next_obligation: "resolve_user_decision" },
				});
				writeFileSync(join(h.root, "value.txt"), "progress 7\n");
				const seventh = await h.stop();
				expect(seventh.decision).toBeUndefined();
				expect(seventh.reason).toContain("Kernel requires a concrete user decision or authorization");
				expect(seventh.reason).not.toContain("consecutive Stop boundary reached");
				expect(seventh.systemMessage).toContain("Kernel requires a concrete user decision or authorization");
				expect(readPhaseEntryState(h.conversationId, h.store)?.run_live).toBe(true);
			} finally {
				projection.mockRestore();
				h.dispose();
			}
		});

		it("negative: user waits and terminal state do not auto-continue", async () => {
			const projection = spyOn(coordinator, "projectTaskStatus");
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				const live = await coordinator.projectTaskStatus(h.root, "slice-a");

				// User wait obligation stops auto-continuation
				projection.mockResolvedValue({
					...live,
					projection: { ...live.projection, next_obligation: "resolve_user_decision" },
				});
				const userWait = await h.stop();
				expect(userWait.decision).toBeUndefined();
				expect(userWait.reason).toContain("Kernel requires a concrete user decision or authorization");

				// Open user decision stops auto-continuation
				const h2 = antigravityContinuationFixture();
				try {
					await h2.enter();
					projection.mockResolvedValue({
						...live,
						projection: { ...live.projection, open_user_decision_count: 1 },
					});
					const openDecision = await h2.stop();
					expect(openDecision.decision).toBeUndefined();
				} finally {
					h2.dispose();
				}

				// Terminal state settles and stops auto-continuation
				const h3 = antigravityContinuationFixture();
				try {
					await h3.enter();
					projection.mockResolvedValue({
						...live,
						claim: null,
						projection: { ...live.projection, lifecycle: "done", completion_ready: true },
					});
					const terminal = await h3.stop();
					expect(terminal.decision).toBeUndefined();
					expect(terminal).toEqual({});
				} finally {
					h3.dispose();
				}
			} finally {
				projection.mockRestore();
				h.dispose();
			}
		});

		it("AC2 (D7; BR-REQ-3): shares native-failure pause and paused native gate refusal with Claude", async () => {
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				const fail = async () => {
					await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "slice-a" } });
					await h.postTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "slice-a" } }, { error: "rejected" });
				};

				// Two failures leave run live for retry
				for (let attempt = 1; attempt <= 2; attempt++) {
					await fail();
					const res = await h.stop();
					expect(res.decision).toBe("continue");
					writeFileSync(join(h.root, "value.txt"), `retry ${attempt}\n`);
				}

				// Third failure pauses
				await fail();
				const pausedRes = await h.stop();
				expect(pausedRes.decision).toBeUndefined();
				expect(pausedRes.reason).toContain("request_authorization failed 3 times under this entry");
				expect(pausedRes.systemMessage).toContain("failed 3 times under this entry");

				// Paused native gate refuses outright
				const denial = await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "slice-a" } });
				expect(denial.decision).toBe("deny");
				expect(denial.reason).toContain("Run paused");

				// The suspended run keeps its entry token for a plain reply (workflow-friction D1.1)
				expect(readPhaseEntryState(h.conversationId, h.store)?.run_live).toBe(true);
				h.prompt("Go on with the authorization");
				const resumed = await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "slice-a" } });
				expect(resumed?.reason ?? "").not.toContain("Run paused");
			} finally {
				h.dispose();
			}
		});

		it("AC2 (D7; BR-REQ-3): keeps conversationId and conversationId:stepIdx correlation; replayed and foreign correlation refuse", async () => {
			const h = antigravityContinuationFixture();
			try {
				h.prompt("/drive slice-a");
				await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "status", Arguments: { task_id: "slice-a" } }, 10);

				// Positive correlation lookup
				expect(readRunToolSession(`${h.conversationId}:10`, "status", h.root, h.store)).toBe(h.conversationId);

				// Foreign workspace refuses
				const foreignDir = realpathSync(mkdtempSync(join(tmpdir(), "imm-foreign-")));
				try {
					expect(readRunToolSession(`${h.conversationId}:10`, "status", foreignDir, h.store)).toBeNull();
				} finally {
					rmSync(foreignDir, { recursive: true, force: true });
				}

				// Wrong operation refuses
				expect(readRunToolSession(`${h.conversationId}:10`, "other_op", h.root, h.store)).toBeNull();

				// Consumed correlation refuses replay
				await h.postTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "status", Arguments: { task_id: "slice-a" } }, { result: "{}" }, 10);
				expect(readRunToolSession(`${h.conversationId}:10`, "status", h.root, h.store)).toBeNull();
			} finally {
				h.dispose();
			}
		});

		it("AC2 (D7; BR-REQ-3): stall yields the turn without pausing or spending stall budget", async () => {
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				// First stop continues (first boundary, initial progress)
				const first = await h.stop();
				expect(first.decision).toBe("continue");

				// Second stop with distinct boundary but unchanged workspace yields without revoking run_live
				const stalled = await h.stop();
				expect(stalled.decision).toBeUndefined();
				expect(stalled).toEqual({});
				expect(readPhaseEntryState(h.conversationId, h.store)?.run_live).toBe(true);

				// Subsequent unchanged stops continue to yield without spending the entry token
				const stalledAgain = await h.stop();
				expect(stalledAgain.decision).toBeUndefined();
				expect(stalledAgain).toEqual({});
				expect(readPhaseEntryState(h.conversationId, h.store)?.run_live).toBe(true);

				// Workspace progress resumes continuation
				writeFileSync(join(h.root, "value.txt"), "progress\n");
				const resumed = await h.stop();
				expect(resumed.decision).toBe("continue");
			} finally {
				h.dispose();
			}
		});

		it("AC2 (D7; BR-REQ-3): review flow binds reviewer and directs submit_review", async () => {
			const h = antigravityContinuationFixture();
			const projection = spyOn(coordinator, "projectTaskStatus");
			try {
				await h.enter();
				const live = await coordinator.projectTaskStatus(h.root, "slice-a");
				projection.mockResolvedValue({
					...live,
					projection: { ...live.projection, next_obligation: "run_review" },
				});

				// Advance assurance reports review_ready with reviewer prompt
				await h.preTool(
					"call_mcp_tool",
					{ ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } },
					2,
				);
				await h.postTool(
					"call_mcp_tool",
					{ ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } },
					{ result: JSON.stringify({ state: "review_ready", agent_params: { prompt: "Please perform review" } }) },
					2,
				);

				// Subagent dispatch sets review running
				await h.preTool("invoke_subagent", { Model: "pro", Prompt: "Please perform review" }, 3);
				// Subagent return sets review returned
				await h.postTool("invoke_subagent", { Model: "pro", Prompt: "Please perform review" }, { result: "verdict passed" }, 3);

				// Next stop directs submit_review
				const res = await h.stop();
				expect(res.decision).toBe("continue");
				expect(res.reason).toContain("Call submit_review immediately with the observed verdict before editing");
			} finally {
				projection.mockRestore();
				h.dispose();
			}
		});

		it("releases binding on prompt cancellation or new run entry", async () => {
			const h = antigravityContinuationFixture();
			try {
				await h.enter();
				const contFile = join(cacheDir(h.store, ANTIGRAVITY_CACHE_DIR), `${sessionHash(h.conversationId)}.continuation`);
				expect(existsSync(contFile)).toBe(true);

				// Cancelling releases continuation
				h.prompt("取消任务");
				expect(existsSync(contFile)).toBe(false);
			} finally {
				h.dispose();
			}
		});

		it("S3-A1: yields immediately when fullyIdle === false while keeping Stop block for true/omitted, and parses header/duration-prefixed review_ready results", async () => {
			expect(parseToolResponse({ state: "review_ready" })).toEqual({ state: "review_ready" });
			expect(parseToolResponse([{ type: "text", text: '{"state":"ok"}' }])).toEqual({ state: "ok" });
			expect(parseToolResponse({ content: [{ type: "text", text: 'Created At: 2026-12-16\nDuration: 42s\n{"state":"review_ready","review_session":{"output_path":"/tmp/x.json"}}\n' }] })).toEqual({
				state: "review_ready",
				review_session: { output_path: "/tmp/x.json" },
			});
			expect(parseToolResponse(JSON.stringify({
				content: [{ type: "text", text: JSON.stringify({ state: "review_ready", review_session: { output_path: "/tmp/wrapped-str.json" } }) }],
			}))).toEqual({
				state: "review_ready",
				review_session: { output_path: "/tmp/wrapped-str.json" },
			});
			expect(parseToolResponse(`Created At: 2026-12-16T08:00:00Z\nDuration: 5s\n${JSON.stringify({
				content: [{ type: "text", text: JSON.stringify({ state: "review_ready", review_session: { output_path: "/tmp/prefixed-wrapped.json" } }) }],
			})}\nLog: /tmp/x.log`)).toEqual({
				state: "review_ready",
				review_session: { output_path: "/tmp/prefixed-wrapped.json" },
			});
			expect(parseToolResponse(JSON.stringify([{ type: "text", text: JSON.stringify({ state: "review_ready", review_session: { output_path: "/tmp/arr-str.json" } }) }]))).toEqual({
				state: "review_ready",
				review_session: { output_path: "/tmp/arr-str.json" },
			});
			expect(parseToolResponse(`[INFO] tool started\n${JSON.stringify({ state: "review_ready", review_session: { output_path: "/tmp/log-prefix.json" } })}`)).toEqual({
				state: "review_ready",
				review_session: { output_path: "/tmp/log-prefix.json" },
			});
			expect(parseToolResponse("not valid json noise")).toBeNull();

			const h = antigravityContinuationFixture();
			const projection = spyOn(coordinator, "projectTaskStatus");
			try {
				await h.enter();
				const live = await coordinator.projectTaskStatus(h.root, "slice-a");
				projection.mockResolvedValue({
					...live,
					projection: { ...live.projection, artifact_state: "frozen", next_obligation: "run_review" },
				});

				// 1. fullyIdle: false yields `{}` without blocking or counting toward Stop ceiling.
				for (let i = 0; i < 8; i++) {
					expect(await h.stop({ fullyIdle: false })).toEqual({});
				}
				// Next stop with fullyIdle omitted or true still blocks immediately.
				expect((await h.stop({ fullyIdle: true })).decision).toBe("continue");

				// 2. Non-JSON / non-review_ready PostToolUse garbage leaves metadata.review unobserved without throwing.
				await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } }, 2);
				await h.postTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } }, { result: "plain text log without json" }, 2);
				expect(readSessionMetadata(antigravityContinuationHost(h.store), h.store, h.conversationId).review).toBe("unobserved");

				// 3. Antigravity header/duration-prefixed advance_assurance result binds review_session.output_path; 0B session-await.json yields `{}` wait.
				const slotDir = join(h.root, ".imm/state/sessions/review-s3-1");
				mkdirSync(slotDir, { recursive: true });
				const outputPath = join(slotDir, "result.json");
				await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } }, 3);
				await h.postTool(
					"call_mcp_tool",
					{ ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } },
					{
						result: [
							"Created At: 2026-12-16T08:00:00Z",
							"Completed At: 2026-12-16T08:00:50Z",
							"Duration: 50s",
							JSON.stringify({ state: "review_ready", review_session: { output_path: outputPath } }),
							"Log: /tmp/task.log",
						].join("\n"),
					},
					3,
				);
				expect(readSessionMetadata(antigravityContinuationHost(h.store), h.store, h.conversationId).review).toBe("ready");
				writeFileSync(join(slotDir, "session-await.json"), "");
				expect(await h.stop({ fullyIdle: true })).toEqual({});

				writeFileSync(join(slotDir, "session-await.json"), '{"ok":true,"state":"done"}\n');
				const doneStop = await h.stop({ fullyIdle: true });
				expect(doneStop.decision).toBe("continue");
				expect(doneStop.reason).toContain("submit_review");

				// 4. Stringified MCP `{ content: [{ type: "text", text }] }` PostToolUse result also binds slot and honors 0B wait.
				const slotDir2 = join(h.root, ".imm/state/sessions/review-s3-2");
				mkdirSync(slotDir2, { recursive: true });
				const outputPath2 = join(slotDir2, "result.json");
				await h.preTool("call_mcp_tool", { ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } }, 4);
				await h.postTool(
					"call_mcp_tool",
					{ ServerName: "immune-brain", ToolName: "advance_assurance", Arguments: { task_id: "slice-a" } },
					{
						result: JSON.stringify({
							content: [{ type: "text", text: JSON.stringify({ state: "review_ready", review_session: { output_path: outputPath2 } }) }],
						}),
					},
					4,
				);
				expect(readSessionMetadata(antigravityContinuationHost(h.store), h.store, h.conversationId).review_session_output).toBe(outputPath2);
				writeFileSync(join(slotDir2, "session-await.json"), "");
				expect(await h.stop({ fullyIdle: true })).toEqual({});
			} finally {
				projection.mockRestore();
				h.dispose();
			}
		});
	});

	describe("AntigravityRuntime", () => {
		it("initializes with antigravity parentHost and host port", () => {
			const tempDir = mkdtempSync(join(tmpdir(), "imm-runtime-"));
			try {
				const runtime = new AntigravityRuntime({
					cwd: tempDir,
					interactive: true,
				});
				expect(runtime.host.host).toBe("antigravity");
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});

		it("throws NativeAuthorityError needs_human when interactive confirmation is refused or absent", async () => {
			const tempDir = mkdtempSync(join(tmpdir(), "imm-runtime-"));
			execFileSync("git", ["init", "-q", "-b", "main"], { cwd: tempDir });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tempDir });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempDir });
			mkdirSync(join(tempDir, "docs", "plans"), { recursive: true });
			writeFileSync(
				join(tempDir, "docs", "plans", "task-01.intent.json"),
				JSON.stringify({
					contract: "assurance_kernel/task_intent/v1",
					task_id: "task-01",
					owner: "user",
					goal: "goal",
					acceptance: [{ id: "acc-1", assertion: "assert", verification: "bun test" }],
					scope_hint: ["docs/plans/task-01.intent.json"],
					risk: "routine",
					revision: 1,
				}),
			);
			execFileSync("git", ["add", "."], { cwd: tempDir });
			execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: tempDir });

			try {
				const runtime = new AntigravityRuntime({
					cwd: tempDir,
					interactive: true,
					requestConfirmation: async () => ({ decision: "deny", reason: "User cancelled" }),
				});

				// Enrollment always opens its own native gate; a refused gate is a NativeAuthorityError.
				await expect(
					runtime.authorize("task-01", "enroll", {
						sessionId: "s1",
						toolCallId: "tc1",
						taskId: "task-01",
						interactive: true,
					}),
				).rejects.toThrow(NativeAuthorityError);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
	});

	/** Runs `body` against one value built in a throwaway directory. */
	async function withTemp<T>(create: (cwd: string) => T, body: (value: T) => Promise<void>): Promise<void> {
		const cwd = mkdtempSync(join(tmpdir(), "imm-host-probe-"));
		try {
			await body(create(cwd));
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	}

	/** The reason code of a refusal, so a case can prove the probe is not what refused. */
	async function refusalCode(promise: Promise<unknown>): Promise<string> {
		try {
			await promise;
			return "resolved";
		} catch (error) {
			return error instanceof NativeAuthorityError ? error.reasonCode : String((error as Error | undefined)?.message ?? error);
		}
	}

	/** One committed, enrollable TaskIntent in `cwd`, so Enrollment reaches its gate. */
	function enrollableWorkspace(cwd: string): void {
		execFileSync("git", ["init", "-q", "-b", "main"], { cwd });
		execFileSync("git", ["config", "user.name", "Test"], { cwd });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd });
		mkdirSync(join(cwd, "docs", "plans"), { recursive: true });
		writeFileSync(join(cwd, "docs", "plans", "probe-task.intent.json"), JSON.stringify({
			contract: "assurance_kernel/task_intent/v1",
			task_id: "probe-task",
			owner: "user",
			goal: "goal",
			acceptance: [{ id: "acc-1", assertion: "assert", verification: "bun test" }],
			scope_hint: ["docs/plans/probe-task.intent.json"],
			risk: "routine",
			revision: 1,
		}));
		execFileSync("git", ["add", "."], { cwd });
		execFileSync("git", ["commit", "-q", "-m", "init"], { cwd });
	}

	/** No confirmation port and no entry token: a passing probe surfaces the interaction gate. */
	function enrollProbe(runtime: ClaudeRuntime | AntigravityRuntime) {
		return runtime.authorize("probe-task", "enroll", {
			sessionId: "probe-session",
			toolCallId: "probe-call",
			taskId: "probe-task",
		});
	}

	describe("runtime host probe", () => {
		it("judges an Antigravity runtime with the Antigravity probe", async () => {
			await withTemp(
				(cwd) => (enrollableWorkspace(cwd), new AntigravityRuntime({ cwd, env: { ANTIGRAVITY_VERSION: "0.2.0" }, interactive: true })),
				async (runtime) => {
					await expect(enrollProbe(runtime)).rejects.toThrow("interaction_not_opened");
				},
			);
		});

		it("judges a Claude runtime with the Claude probe", async () => {
			await withTemp(
				(cwd) => (enrollableWorkspace(cwd), new ClaudeRuntime({ cwd, env: { CLAUDE_CODE_VERSION: "2.1.236" }, interactive: true })),
				async (runtime) => {
					await expect(enrollProbe(runtime)).rejects.toThrow("interaction_not_opened");
				},
			);
		});

		it("refuses an Antigravity runtime below the Antigravity minimum", async () => {
			await withTemp(
				(cwd) => (enrollableWorkspace(cwd), new AntigravityRuntime({ cwd, env: { ANTIGRAVITY_VERSION: "0.0.9" }, interactive: true })),
				async (runtime) => {
					await expect(enrollProbe(runtime)).rejects.toThrow("unsupported_host: Antigravity version 0.0.9 is older than minimum supported 0.1.0");
				},
			);
		});

		it("refuses an Antigravity runtime that announces only a Claude Code version", async () => {
			await withTemp(
				(cwd) => (enrollableWorkspace(cwd), new AntigravityRuntime({ cwd, env: { CLAUDE_CODE_VERSION: "2.1.236" }, interactive: true })),
				async (runtime) => {
					await expect(enrollProbe(runtime)).rejects.toThrow("unsupported_host: Antigravity version is unavailable");
				},
			);
		});

		it("does not pick a probe from parentHost alone", async () => {
			await withTemp(
				(cwd) => (enrollableWorkspace(cwd), new ClaudeRuntime({ cwd, parentHost: "antigravity", env: { ANTIGRAVITY_VERSION: "0.2.0" }, interactive: true })),
				async (runtime) => {
					await expect(enrollProbe(runtime)).rejects.toThrow("unsupported_host: Claude Code version is unavailable");
				},
			);
		});
	});

	describe("MCP host probe gates", () => {
		const handshake = (version: string, interactive = true) => ({ version, interactive, protocolVersion: "2025-06-18" });

		it("admits an Antigravity session at the Antigravity minimum", async () => {
			await withTemp(
				(cwd) => {
					const mcp = createAntigravityMcpRuntime({ cwd, env: {}, interactive: true, consumePhaseAdmission: () => false });
					mcp.bindClientHandshake(handshake("1.0.0"));
					return mcp;
				},
				async (mcp) => {
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("run_entry_required");
					expect(await refusalCode(mcp.callTool("advance_assurance", { task_id: "probe-task" }))).not.toBe("unsupported_host");
				},
			);
		});

		it("refuses every authority gate below the Antigravity minimum", async () => {
			await withTemp(
				(cwd) => {
					const mcp = createAntigravityMcpRuntime({ cwd, env: {}, interactive: true, consumePhaseAdmission: () => false });
					mcp.bindClientHandshake(handshake("0.0.9"));
					return mcp;
				},
				async (mcp) => {
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Antigravity version 0.0.9 is older than minimum supported 0.1.0");
					await expect(mcp.callTool("advance_assurance", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Antigravity version 0.0.9 is older than minimum supported 0.1.0");
				},
			);
		});

		it("names Antigravity for a client whose initialize binds no trusted version", async () => {
			await withTemp(
				(cwd) => createAntigravityMcpRuntime({ cwd, env: { ANTIGRAVITY_VERSION: "1.0.0" }, interactive: true, consumePhaseAdmission: () => false }),
				async (mcp) => {
					await handleJsonRpc({
						jsonrpc: "2.0",
						id: "probe-initialize",
						method: "initialize",
						params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity", version: "" }, capabilities: { elicitation: {} } },
					}, mcp);
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Antigravity version is unavailable");
				},
			);
		});

		it("keeps the Claude minimum for a Claude session", async () => {
			await withTemp(
				(cwd) => {
					const mcp = createMcpRuntime({ cwd, env: {}, interactive: true, consumePhaseAdmission: () => false });
					mcp.bindClientHandshake(handshake("2.1.100"));
					return mcp;
				},
				async (mcp) => {
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Claude Code 2.1.100 is below the minimum supported 2.1.236");
				},
			);
		});

		it("never falls back to the environment version for an unversioned Claude session", async () => {
			await withTemp(
				(cwd) => {
					const mcp = createMcpRuntime({ cwd, env: { CLAUDE_CODE_VERSION: "2.1.236" }, interactive: true, consumePhaseAdmission: () => false });
					mcp.bindClientHandshake({ version: "", interactive: true, protocolVersion: "2025-06-18" });
					return mcp;
				},
				async (mcp) => {
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Claude Code version is unavailable");
				},
			);
		});

		it("normalizes one optional v in Antigravity semver", () => {
			expect(parseSemver("v1.0.0")).toEqual([1, 0, 0]);
			expect(parseSemver("vv1.0.0")).toBeNull();
			expect(parseSemver("v1.0")).toBeNull();
			expect(parseSemver("1.0.0-beta")).toBeNull();
			expect(probeHost({}, "darwin", "v1.0.0").ok).toBe(true);
		});

		it("admits the Antigravity client identity with a v-prefixed version", async () => {
			for (const clientInfo of [{ name: "antigravity-client", version: "v1.0.0" }, { name: "antigravity", version: "1.0.0" }]) {
				await withTemp(
					(cwd) => createAntigravityMcpRuntime({ cwd, env: {}, interactive: true, consumePhaseAdmission: () => false }),
					async (mcp) => {
						const reply = await handleJsonRpc({
							jsonrpc: "2.0",
							id: "probe-initialize",
							method: "initialize",
							params: { protocolVersion: "2025-06-18", clientInfo, capabilities: { elicitation: {} } },
						}, mcp);
						expect((reply?.result as { serverInfo: unknown }).serverInfo).toMatchObject({ name: "antigravity", minimumHostVersion: "0.1.0" });
						expect(await refusalCode(mcp.callTool("advance_assurance", { task_id: "probe-task" }))).not.toBe("unsupported_host");
						await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("run_entry_required");
					},
				);
			}
		});

		it("refuses an untrusted Antigravity client name and an empty version", async () => {
			for (const clientInfo of [{ name: "untrusted-client", version: "v1.0.0" }, { name: "antigravity-client", version: "" }]) {
				await withTemp(
					(cwd) => createAntigravityMcpRuntime({ cwd, env: { ANTIGRAVITY_VERSION: "1.0.0" }, interactive: true, consumePhaseAdmission: () => false }),
					async (mcp) => {
						await handleJsonRpc({
							jsonrpc: "2.0",
							id: "probe-initialize",
							method: "initialize",
							params: { protocolVersion: "2025-06-18", clientInfo, capabilities: { elicitation: {} } },
						}, mcp);
						await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Antigravity version is unavailable");
						await expect(mcp.callTool("advance_assurance", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Antigravity version is unavailable");
					},
				);
			}
		});

		it("refuses a v-prefixed Antigravity version below the minimum", async () => {
			await withTemp(
				(cwd) => createAntigravityMcpRuntime({ cwd, env: {}, interactive: true, consumePhaseAdmission: () => false }),
				async (mcp) => {
					await handleJsonRpc({
						jsonrpc: "2.0",
						id: "probe-initialize",
						method: "initialize",
						params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v0.0.9" }, capabilities: { elicitation: {} } },
					}, mcp);
					const below = "unsupported_host: Antigravity version v0.0.9 is older than minimum supported 0.1.0";
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow(below);
					await expect(mcp.callTool("advance_assurance", { task_id: "probe-task" })).rejects.toThrow(below);
				},
			);
		});

		it("keeps the Claude identity for the default runtime", async () => {
			await withTemp(
				(cwd) => createMcpRuntime({ cwd, env: {}, interactive: true, consumePhaseAdmission: () => false }),
				async (mcp) => {
					await handleJsonRpc({
						jsonrpc: "2.0",
						id: "probe-initialize",
						method: "initialize",
						params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v1.0.0" }, capabilities: { elicitation: {} } },
					}, mcp);
					await expect(mcp.callTool("enroll", { task_id: "probe-task" })).rejects.toThrow("unsupported_host: Claude Code version is unavailable");
				},
			);
		});
	});

	// Spec antigravity-mcp-workspace-resolution AC1: the packaged server starts in
	// the plugin root, so the workspace of a call — never its own `cwd` — decides
	// which Kernel record it reads and mutates.
	describe("MCP workspace resolution", () => {
		const TASK = "workspace-resolution";
		const scratch: string[] = [];
		afterAll(() => {
			for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
		});

		function workspace(label: string): string {
			const dir = mkdtempSync(join(tmpdir(), `imm-agy-${label}-`));
			scratch.push(dir);
			return dir;
		}

		/** One Lane worktree with an enrolled task; `pluginDir` stays unowned. */
		async function enrolledLane(): Promise<string> {
			const laneDir = workspace("lane");
			mkdirSync(join(laneDir, ".imm", "state"), { recursive: true });
			mkdirSync(join(laneDir, "docs", "plans"), { recursive: true });
			mkdirSync(join(laneDir, "src"), { recursive: true });
			writeFileSync(join(laneDir, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(laneDir, "src", "worked.ts"), "export const value = 0;\n");
			const intent = {
				contract: "assurance_kernel/task_intent/v1",
				task_id: TASK,
				owner: "user",
				goal: "resolve the active session workspace per MCP tool call",
				acceptance: [{
					id: "AC1",
					assertion: "the workspace binds per call",
					verification: JSON.stringify({
						contract: "assurance_kernel/verification_descriptor/v2",
						command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 60_000, max_output_bytes: 4_096 },
						environment: { prepare: null, writable_paths: [] },
					}),
				}],
				scope_hint: [`docs/plans/${TASK}.intent.json`, "src/worked.ts"],
				risk: "routine",
				revision: 1,
			};
			writeFileSync(join(laneDir, "docs", "plans", `${TASK}.intent.json`), `${JSON.stringify(intent, null, 2)}\n`);
			execFileSync("git", ["init", "-q"], { cwd: laneDir });
			execFileSync("git", ["add", "-A"], { cwd: laneDir });
			execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "fixture"], { cwd: laneDir });
			await enrollTaskForTest(laneDir, TASK);
			return laneDir;
		}

		type Reply = { result?: unknown; error?: { message: string } } | null;
		const resultOf = (reply: Reply): Record<string, any> => {
			if (!reply) throw new Error("MCP call returned no reply");
			if (reply.error) throw new Error(reply.error.message);
			const content = (reply.result as { content: Array<{ text: string }> }).content;
			return JSON.parse(content[0].text);
		};
		const toolCall = (
			mcp: ReturnType<typeof createAntigravityMcpRuntime>,
			name: string,
			args: Record<string, unknown>,
			workspacePaths?: readonly string[],
			id = `${name}-${Math.random().toString(16).slice(2)}`,
		): Promise<Reply> => handleJsonRpc({
			jsonrpc: "2.0",
			id,
			method: "tools/call",
			params: { name, arguments: args, ...(workspacePaths ? { _meta: { "antigravity.google/workspace_paths": workspacePaths } } : {}) },
		}, mcp);

		it("projects and advances the workspace named in tools/call _meta", async () => {
			const pluginDir = workspace("plugin");
			const laneDir = await enrolledLane();
			const mcp = createAntigravityMcpRuntime({ cwd: pluginDir, env: {}, interactive: true, consumePhaseAdmission: () => false });

			const status = resultOf(await toolCall(mcp, "status", { task_id: TASK }, [laneDir]));
			expect(status.claim).toMatchObject({ task_id: TASK, lifecycle_status: "active" });
			expect(status.projection.run_id).toMatch(/^run-/);
			expect(status.config.contract).toBe("immune_brain/effective_config/v2");
			// The plugin root owns no claim: projecting it is the observable difference.
			const outside = resultOf(await toolCall(mcp, "status", { task_id: TASK }));
			expect(outside.claim).toBeNull();

			await handleJsonRpc({
				jsonrpc: "2.0",
				id: "init",
				method: "initialize",
				params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v1.0.0" }, capabilities: { elicitation: {} } },
			}, mcp);
			writeFileSync(join(laneDir, "src", "worked.ts"), "export const value = 1;\n");
			execFileSync("git", ["add", "--", "src/worked.ts"], { cwd: laneDir });
			const advanced = resultOf(await toolCall(mcp, "advance_assurance", { task_id: TASK }, [laneDir]));
			// The advance settled the Lane record: its QA descriptor ran there and passed.
			expect(advanced.state).toBe("completed");
			expect(advanced.diagnostics[0]).toMatchObject({ acceptance_id: "AC1", stage: "check", outcome: "passed" });
			// Delivery is read from the settled record in the bound workspace, not the plugin root.
			expect(advanced.delivery.content_hash).toMatch(/^sha256:/);
		}, 60_000);

		it("reads no startup workspace inside the tool dispatch path", () => {
			// The shared guard for AC1: every workspace-scoped read in `callTool`
			// after the reported call sites uses the workspace resolved for that
			// call, never the server's startup directory.
			const source = readFileSync(join(import.meta.dir, "../plugins/immune-brain/runtime/host-core/mcp_runtime.ts"), "utf8");
			const from = source.indexOf("\t\tasync callTool(");
			const body = source.slice(from, source.indexOf("\n\t\tobserve:", from));
			expect(body.length).toBeGreaterThan(0);
			expect(body).not.toContain("options.cwd");
			expect(body).not.toContain("process.cwd()");
		});

		it("rejects an empty, relative or non-file workspace and falls back to its own", async () => {
			const pluginDir = workspace("plugin");
			await enrolledLane();
			const mcp = createAntigravityMcpRuntime({ cwd: pluginDir, env: {}, interactive: true });
			for (const paths of [[], [""], ["relative/path"]])
				expect(resultOf(await toolCall(mcp, "status", { task_id: TASK }, paths)).claim).toBeNull();

			const withRoots = createAntigravityMcpRuntime({ cwd: pluginDir, env: {}, interactive: true, rootsProvider: async () => [{ uri: "https://example.com/repo" }] });
			expect(resultOf(await toolCall(withRoots, "status", { task_id: TASK })).claim).toBeNull();
		});

		it("prefers the _meta workspace over a roots/list answer and never reuses it", async () => {
			const pluginDir = workspace("plugin");
			const otherDir = workspace("other");
			const laneDir = await enrolledLane();
			const mcp = createAntigravityMcpRuntime({ cwd: pluginDir, env: {}, interactive: true, rootsProvider: async () => [{ uri: pathToFileURL(otherDir).href }] });

			expect(resultOf(await toolCall(mcp, "status", { task_id: TASK }, [laneDir])).claim).toMatchObject({ task_id: TASK });
			// The roots answer alone binds the other directory, which owns no claim.
			expect(resultOf(await toolCall(mcp, "status", { task_id: TASK })).claim).toBeNull();

			const unrooted = createAntigravityMcpRuntime({ cwd: pluginDir, env: {}, interactive: true });
			expect(resultOf(await toolCall(unrooted, "status", { task_id: TASK }, [laneDir])).claim).toMatchObject({ task_id: TASK });
			expect(resultOf(await toolCall(unrooted, "status", { task_id: TASK })).claim).toBeNull();
		});

		/** One Antigravity stdio connection started in `pluginDir`, with a line reader. */
		function stdioServer(pluginDir: string) {
			const input = new PassThrough();
			const output = new PassThrough();
			const replies: Record<string, any>[] = [];
			const waiters: Array<(value: Record<string, any>) => void> = [];
			let buffer = "";
			output.on("data", (chunk: Buffer) => {
				buffer += chunk.toString();
				for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
					const line = buffer.slice(0, index);
					buffer = buffer.slice(index + 1);
					if (!line.trim()) continue;
					const value = JSON.parse(line) as Record<string, any>;
					const waiter = waiters.shift();
					if (waiter) waiter(value);
					else replies.push(value);
				}
			});
			const next = () => replies.length ? Promise.resolve(replies.shift()!) : new Promise<Record<string, any>>((resolve) => waiters.push(resolve));
			const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
			void serveAntigravityStdio({ input, output, cwd: pluginDir, env: {}, interactive: true, consumePhaseAdmission: () => false, exit: () => undefined });
			return { input, send, next };
		}

		it("binds the roots/list workspace over stdio and re-queries after roots/list_changed", async () => {
			const pluginDir = workspace("plugin");
			const otherDir = workspace("other");
			const laneDir = await enrolledLane();
			const { input, send, next } = stdioServer(pluginDir);

			send({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v1.0.0" }, capabilities: { elicitation: {}, roots: { listChanged: true } } } });
			expect((await next()).result.serverInfo).toMatchObject({ name: "antigravity", minimumHostVersion: "0.1.0" });

			send({ jsonrpc: "2.0", id: "status-1", method: "tools/call", params: { name: "status", arguments: { task_id: TASK } } });
			const rootsRequest = await next();
			expect(rootsRequest).toMatchObject({ method: "roots/list" });
			send({ jsonrpc: "2.0", id: rootsRequest.id, result: { roots: [{ uri: pathToFileURL(laneDir).href }] } });
			expect(resultOf((await next()) as Reply).claim).toMatchObject({ task_id: TASK });

			send({ jsonrpc: "2.0", method: "notifications/roots/list_changed" });
			send({ jsonrpc: "2.0", id: "status-2", method: "tools/call", params: { name: "status", arguments: { task_id: TASK } } });
			const second = await next();
			expect(second).toMatchObject({ method: "roots/list" });
			send({ jsonrpc: "2.0", id: second.id, result: { roots: [{ uri: pathToFileURL(otherDir).href }] } });
			// The cache was invalidated: the answer that moved projects the other directory.
			expect(resultOf((await next()) as Reply).claim).toBeNull();
			input.end();
		}, 30_000);

		it("runs one tools/call at a time so a bound workspace cannot move mid-call", async () => {
			const pluginDir = workspace("plugin");
			const laneDir = await enrolledLane();
			const { input, send, next } = stdioServer(pluginDir);
			send({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v1.0.0" }, capabilities: { elicitation: {} } } });
			await next();

			writeFileSync(join(laneDir, "src", "worked.ts"), "export const value = 1;\n");
			execFileSync("git", ["add", "--", "src/worked.ts"], { cwd: laneDir });
			send({ jsonrpc: "2.0", id: "advance", method: "tools/call", params: { name: "advance_assurance", arguments: { task_id: TASK }, _meta: { "antigravity.google/workspace_paths": [laneDir] } } });
			send({ jsonrpc: "2.0", id: "status", method: "tools/call", params: { name: "status", arguments: { task_id: TASK } } });
			// The slower first call owns the shared binding until it settles.
			expect(resultOf((await next()) as Reply)).toMatchObject({ state: "completed" });
			expect(resultOf((await next()) as Reply).claim).toBeNull();
			input.end();
		}, 60_000);

		it("falls back to its own workspace when roots/list answers with an error", async () => {
			const pluginDir = workspace("plugin");
			await enrolledLane();
			const { input, send, next } = stdioServer(pluginDir);
			send({ jsonrpc: "2.0", id: "init", method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v1.0.0" }, capabilities: { elicitation: {}, roots: {} } } });
			await next();
			send({ jsonrpc: "2.0", id: "status", method: "tools/call", params: { name: "status", arguments: { task_id: TASK } } });
			const rootsRequest = await next();
			expect(rootsRequest).toMatchObject({ method: "roots/list" });
			send({ jsonrpc: "2.0", id: rootsRequest.id, error: { code: -32601, message: "Method not found" } });
			expect(resultOf((await next()) as Reply).claim).toBeNull();
			input.end();
		}, 30_000);
	});

	// Spec antigravity-tool-hook-and-mcp-correlation AC2 (D3, D5): one admitted
	// Antigravity batch call reaches its existing authority path through the Host
	// conversation and the progressToken step, never through Claude metadata.
	describe("Antigravity privileged MCP correlation", () => {
		const TASK = "correlation-task";
		const scratch: string[] = [];
		afterAll(() => {
			for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
		});

		function temp(label: string): string {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), `imm-agy-${label}-`)));
			scratch.push(dir);
			return dir;
		}
		function git(dir: string, ...args: string[]): string {
			return execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		}
		const verification = () => JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 60_000, max_output_bytes: 4_096 },
			environment: { prepare: null, writable_paths: [] },
		});

		/** One workspace: a committed single-task intent. */
		function workspace(): string {
			const root = temp("corr");
			mkdirSync(join(root, "docs/plans"), { recursive: true });
			writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(root, "base.txt"), "base\n");
			writeFileSync(join(root, "docs/plans", `${TASK}.intent.json`), `${JSON.stringify({
				contract: "assurance_kernel/task_intent/v1",
				task_id: TASK,
				owner: "user",
				goal: "one correlated enroll call",
				acceptance: [{ id: "AC1", assertion: "the enroll call is correlated", verification: verification() }],
				scope_hint: ["docs/plans"],
				// Material: an outer-ring routine enroll under a live drive entry skips the
				// native gate (ADR 0044 D3), so only a material task reaches user_denied.
				risk: "material",
				revision: 1,
			})}\n`);
			git(root, "init", "-q", "-b", "main");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "fixture");
			return root;
		}

		/** A literal-user drive entry in `store`, the private root both the Hook and the server use. */
		function enter(store: string, conversationId: string, root: string): void {
			expect(antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK}`, workspacePaths: [root] }, { root: store, home: store }).injectSteps).toEqual([]);
		}
		/** The Hook's admission for one lazy gated operation at `stepIdx`. */
		function admit(store: string, conversationId: string, stepIdx: number, toolName: GatedTool, root: string): void {
			expect(antigravityPreToolUseHook({ conversationId, stepIdx, workspacePaths: [root],
				toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: toolName, Arguments: {} } } }, { root: store }))
				.toEqual({ decision: "allow" });
		}

		type Reply = { result?: unknown; error?: { data?: { reason_code?: string }; message: string } } | null;
		function resultOf(reply: Reply): Record<string, any> {
			if (!reply?.result) throw new Error(`the call did not resolve: ${reply?.error?.message ?? "no reply"}`);
			return JSON.parse((reply.result as { content: Array<{ text: string }> }).content[0].text);
		}
		function reasonCode(reply: Reply): string {
			if (!reply?.error) throw new Error("the call resolved instead of refusing");
			return reply.error.data?.reason_code ?? reply.error.message;
		}

		it("admits one enroll call per Hook step and refuses every uncorrelated or replayed call", async () => {
			const root = workspace();
			const store = temp("store");
			const other = temp("elsewhere");
			const conversationId = "conv-enroll-1";
			const gates: string[] = [];
			const mcp = createAntigravityMcpRuntime({
				cwd: root,
				env: {},
				interactive: true,
				consumePhaseAdmission: (toolCallId: string, operation: GatedTool) => consumePhaseAdmission(toolCallId, operation, store),
				requestConfirmation: async (input) => {
					gates.push(input.operation);
					return { decision: "decline", requestId: `gate-${gates.length}` };
				},
			});
			mcp.bindClientHandshake({ version: "1.0.0", interactive: true, protocolVersion: "2025-06-18" });
			const call = (id: string, name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) =>
				handleJsonRpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...(meta ? { _meta: meta } : {}) } }, mcp);
			const meta = (conversation: string, step: number | null, workspacePaths: readonly string[] = [root]) => ({
				"antigravity.google/conversation_id": conversation,
				"antigravity.google/workspace_paths": workspacePaths,
				...(step === null ? {} : { progressToken: `antigravity-hook:${step}` }),
			});

			// Sequential steps receive distinct admissions, and each reaches the native gate.
			enter(store, conversationId, root);
			admit(store, conversationId, 4, "enroll", root);
			expect(reasonCode(await call("rpc-81", "enroll", { task_id: TASK }, meta(conversationId, 4)))).toBe("user_denied");
			admit(store, conversationId, 6, "enroll", root);
			expect(reasonCode(await call("rpc-85", "enroll", { task_id: TASK }, meta(conversationId, 6)))).toBe("user_denied");
			expect(gates).toEqual(["enroll", "enroll"]);

			// Missing and empty Host conversation metadata refuse before any admission.
			admit(store, conversationId, 8, "enroll", root);
			expect(reasonCode(await call("rpc-88", "enroll", { task_id: TASK },
				{ "antigravity.google/workspace_paths": [root], progressToken: "antigravity-hook:8" }))).toBe("correlation_missing");
			expect(reasonCode(await call("rpc-89", "enroll", { task_id: TASK }, meta("", 8)))).toBe("correlation_missing");
			// A different conversation cannot consume this conversation's admission.
			enter(store, "conv-enroll-2", root);
			expect(reasonCode(await call("rpc-90", "enroll", { task_id: TASK }, meta("conv-enroll-2", 8)))).toBe("run_entry_required");
			// The step comes from the progressToken: absent, malformed and wrong steps refuse.
			expect(reasonCode(await call("rpc-91", "enroll", { task_id: TASK }, meta(conversationId, null)))).toBe("run_entry_required");
			expect(reasonCode(await call("rpc-92", "enroll", { task_id: TASK },
				{ ...meta(conversationId, null), progressToken: "antigravity-hook" }))).toBe("run_entry_required");
			expect(reasonCode(await call("rpc-93", "enroll", { task_id: TASK }, meta(conversationId, 9)))).toBe("run_entry_required");
			// A call in another workspace is not this admission's workspace.
			admit(store, conversationId, 10, "enroll", root);
			expect(reasonCode(await call("rpc-94", "enroll", { task_id: TASK }, meta(conversationId, 10, [other])))).toBe("run_entry_required");
			// An unrelated lazy server receives the ordinary allow and admits nothing.
			expect(antigravityPreToolUseHook({ conversationId, stepIdx: 12, workspacePaths: [root],
				toolCall: { name: "call_mcp_tool", args: { ServerName: "someone-else", ToolName: "enroll", Arguments: {} } } }, { root: store }))
				.toEqual({ decision: "allow" });
			expect(reasonCode(await call("rpc-95", "enroll", { task_id: TASK }, meta(conversationId, 12)))).toBe("run_entry_required");
			// A refusal consumes no admission: step 8 still admits exactly once afterwards.
			expect(reasonCode(await call("rpc-96", "enroll", { task_id: TASK }, meta(conversationId, 8)))).toBe("user_denied");
			expect(reasonCode(await call("rpc-97", "enroll", { task_id: TASK }, meta(conversationId, 8)))).toBe("run_entry_required");
		}, 60_000);

		// The production server injects no admission port: the Hook and the server
		// meet only in the default private store under the OS temp directory, and
		// Antigravity records no `.continuation-call` correlation.
		it("admits a Hook-recorded enroll call through the default admission store", async () => {
			const root = workspace();
			const tmp = temp("tmpdir");
			const home = temp("home");
			const conversationId = "conv-default-store";
			const previous = process.env.TMPDIR;
			process.env.TMPDIR = tmp;
			try {
				const gates: string[] = [];
				const mcp = createAntigravityMcpRuntime({
					cwd: root,
					env: {},
					interactive: true,
					requestConfirmation: async (input) => {
						gates.push(input.operation);
						return { decision: "decline", requestId: `gate-${gates.length}` };
					},
				});
				mcp.bindClientHandshake({ version: "1.0.0", interactive: true, protocolVersion: "2025-06-18" });
				const meta = (step: number) => ({
					"antigravity.google/conversation_id": conversationId,
					"antigravity.google/workspace_paths": [root],
					progressToken: `antigravity-hook:${step}`,
				});
				const call = (id: string, step: number) =>
					handleJsonRpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "enroll", arguments: { task_id: TASK }, _meta: meta(step) } }, mcp);

				antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK}`, workspacePaths: [root] }, { home });
				expect(antigravityPreToolUseHook({ conversationId, stepIdx: 3, workspacePaths: [root],
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: {} } } }))
					.toEqual({ decision: "allow" });
				expect(existsSync(join(tmp, "immune-brain-antigravity"))).toBe(true);

				expect(reasonCode(await call("rpc-default-1", 3))).toBe("user_denied");
				expect(gates).toEqual(["enroll"]);
				expect(reasonCode(await call("rpc-default-2", 3))).toBe("run_entry_required");
			} finally {
				if (previous === undefined) delete process.env.TMPDIR;
				else process.env.TMPDIR = previous;
			}
		}, 60_000);
	});

	// Spec antigravity-tool-hook-and-mcp-correlation AC3 (D6) + ADR 0004: privileged
	// operations open Antigravity's native `PreToolUse` `force_ask` confirmation gate
	// rather than MCP `elicitation/create`, consume a step-correlated single-use grant,
	// fail closed on replay or post-confirmation drift, and never manufacture batch admission.
	describe("Antigravity privileged native gates", () => {
		const TASK = "native-gate-task";
		const scratch: string[] = [];
		afterAll(() => {
			for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
		});

		function temp(label: string): string {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), `imm-agy-${label}-`)));
			scratch.push(dir);
			return dir;
		}
		function git(dir: string, ...args: string[]): string {
			return execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
		}
		const verification = () => JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 60_000, max_output_bytes: 4_096 },
			environment: { prepare: null, writable_paths: [] },
		});
		const intentPath = (root: string, taskId = TASK) => join(root, "docs/plans", `${taskId}.intent.json`);
		function writeIntent(root: string, goal: string, revision: number, taskId = TASK, risk: "routine" | "material" = "routine"): void {
			mkdirSync(join(root, "docs/plans"), { recursive: true });
			writeFileSync(intentPath(root, taskId), `${JSON.stringify({
				contract: "assurance_kernel/task_intent/v1",
				task_id: taskId,
				owner: "user",
				goal,
				acceptance: [{ id: "AC1", assertion: "the native gate is reached", verification: verification() }],
				scope_hint: ["docs/plans", "base.txt"],
				risk,
				revision,
			})}\n`);
		}

		/** One enrolled task: each privileged operation projects its Kernel record. */
		async function enrolledRoot(): Promise<string> {
			const root = temp("gates");
			writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(root, "base.txt"), "base\n");
			writeIntent(root, "reach the native gate", 1);
			git(root, "init", "-q", "-b", "main");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "fixture");
			await enrollTaskForTest(root, TASK);
			return root;
		}

		/** One open user decision, so `request_authorization` has a derived operation. */
		function recordUserDecision(root: string, id = "user-decision-1"): void {
			const record = readTaskRecordRaw(root, TASK).record;
			if (!record) throw new Error("the fixture task is not enrolled");
			createCanaryApplication(createTestMutationRegistry()).execute({
				root,
				task_id: TASK,
				prior_intent_token: readTaskIntent(root, TASK, record.intent_ref.path, record.intent_snapshot).token,
				operation: { op: "record_finding", actor_id: "literal-user",
					finding: { id, kind: "unresolved_user_decision", acceptance_id: null, summary: "the user must choose" } },
			});
		}

		/** One Antigravity stdio connection backed by an isolated confirmation store. */
		function wire(root: string, store: string, extraOptions: Parameters<typeof serveAntigravityStdio>[0] = {}) {
			const input = new PassThrough();
			const output = new PassThrough();
			const replies: Record<string, any>[] = [];
			const waiters: Array<(value: Record<string, any>) => void> = [];
			let buffer = "";
			output.on("data", (chunk: Buffer) => {
				buffer += chunk.toString();
				for (let index = buffer.indexOf("\n"); index >= 0; index = buffer.indexOf("\n")) {
					const line = buffer.slice(0, index);
					buffer = buffer.slice(index + 1);
					if (!line.trim()) continue;
					const value = JSON.parse(line) as Record<string, any>;
					const waiter = waiters.shift();
					if (waiter) waiter(value);
					else replies.push(value);
				}
			});
			const next = () => replies.length ? Promise.resolve(replies.shift()!) : new Promise<Record<string, any>>((resolve) => waiters.push(resolve));
			const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
			void serveAntigravityStdio({
				input,
				output,
				cwd: root,
				interactive: true,
				confirmationStoreRoot: store,
				exit: () => undefined,
				...extraOptions,
			});
			return { input, send, next };
		}

		const conversationId = "conv-gate-1";
		const meta = (root: string, step?: number) => ({
			"antigravity.google/conversation_id": conversationId,
			"antigravity.google/workspace_paths": [root],
			...(step === undefined ? {} : { progressToken: `antigravity-hook:${step}` }),
		});
		async function initialize(server: ReturnType<typeof wire>, capabilities: Record<string, unknown> = { elicitation: {} }): Promise<void> {
			server.send({ jsonrpc: "2.0", id: "init", method: "initialize",
				params: { protocolVersion: "2025-06-18", clientInfo: { name: "antigravity-client", version: "v1.5.5" }, capabilities } });
			expect((await server.next()).result.serverInfo).toMatchObject({ name: "antigravity" });
		}

		it("request_authorization opens PreToolUse force_ask without MCP elicitation, refuses unconfirmed/replayed calls, and resolves once", async () => {
			const root = await enrolledRoot();
			const store = temp("store");
			const server = wire(root, store);
			await initialize(server);
			recordUserDecision(root);
			const before = readTaskRecordRaw(root, TASK).revision;

			// Without PreToolUse confirmation, tools/call never sends elicitation/create and fails closed.
			server.send({ jsonrpc: "2.0", id: "auth-unconfirmed", method: "tools/call",
				params: { name: "request_authorization", arguments: { task_id: TASK }, _meta: meta(root, 4) } });
			const unconfirmed = await server.next();
			expect(unconfirmed.method).toBeUndefined();
			expect(unconfirmed).toMatchObject({ id: "auth-unconfirmed", error: { data: { reason_code: "interaction_not_opened" } } });
			expect(readTaskRecordRaw(root, TASK).revision).toBe(before);

			// PreToolUse returns force_ask with prepared task and digest details.
			const hookRes = await antigravityPreToolUseHookAsync({
				conversationId,
				stepIdx: 5,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: TASK } },
				},
			}, { root: store, home: temp() });
			expect(hookRes.decision).toBe("force_ask");
			expect(hookRes.reason).toContain(`Task: ${TASK}`);
			expect(hookRes.reason).toContain("Binding digest:");

			// Approving force_ask executes that exact step once and resolves the finding.
			server.send({ jsonrpc: "2.0", id: "auth-1", method: "tools/call",
				params: { name: "request_authorization", arguments: { task_id: TASK }, _meta: meta(root, 5) } });
			const accepted = await server.next();
			expect(accepted.error).toBeUndefined();
			const finding = readTaskRecordRaw(root, TASK).record?.findings.find((item) => item.id === "user-decision-1");
			expect(finding?.status).toBe("resolved");

			// Replaying the same step fails closed because the confirmation grant is single-use.
			recordUserDecision(root, "user-decision-2");
			const afterFirst = readTaskRecordRaw(root, TASK).revision;
			server.send({ jsonrpc: "2.0", id: "auth-replay", method: "tools/call",
				params: { name: "request_authorization", arguments: { task_id: TASK }, _meta: meta(root, 5) } });
			expect(await server.next()).toMatchObject({ id: "auth-replay", error: { data: { reason_code: "interaction_not_opened" } } });
			expect(readTaskRecordRaw(root, TASK).revision).toBe(afterFirst);
			server.input.end();
		}, 30_000);

		it("approve_breaking_intent_revision keeps staged sidecar intact during PreToolUse, refuses post-confirmation drift, and commits once confirmed", async () => {
			const root = await enrolledRoot();
			const store = temp("store");
			const server = wire(root, store);
			await initialize(server);
			const before = readTaskRecordRaw(root, TASK).revision;
			const originalBytes = readFileSync(intentPath(root), "utf8");
			const originalStage = git(root, "ls-files", "--stage", "--", `docs/plans/${TASK}.intent.json`);
			const next = { contract: "assurance_kernel/task_intent/v1", task_id: TASK, owner: "user", goal: "reach the native gate",
				acceptance: [{ id: "AC1", assertion: "a revised breaking acceptance assertion", verification: verification() }],
				scope_hint: ["docs/plans", "base.txt"], risk: "routine", revision: 2 };

			// PreToolUse prepares the breaking revision digest and restores both file bytes and index entry.
			const home = temp("breaking-home");
			const hookRes = await antigravityPreToolUseHookAsync({
				conversationId,
				stepIdx: 7,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain_immune-brain", ToolName: "approve_breaking_intent_revision", Arguments: { task_id: TASK, next_intent: next } },
				},
			}, { root: store, home });
			expect(hookRes.decision).toBe("force_ask");
			expect(hookRes.reason).toContain("Operation: approve_breaking_intent_revision");
			expect(hookRes.reason).toContain("Intent revision: 2");
			expect(readFileSync(intentPath(root), "utf8")).toBe(originalBytes);
			expect(git(root, "ls-files", "--stage", "--", `docs/plans/${TASK}.intent.json`)).toBe(originalStage);
			expect(readTaskRecordRaw(root, TASK).revision).toBe(before);

			// Modifying an in-scope file after PreToolUse invalidates the confirmed binding digest.
			writeFileSync(join(root, "base.txt"), "drifted after force_ask\n");
			git(root, "add", "--", "base.txt");
			server.send({ jsonrpc: "2.0", id: "breaking-drift", method: "tools/call",
				params: { name: "approve_breaking_intent_revision", arguments: { task_id: TASK, next_intent: next }, _meta: meta(root, 7) } });
			expect(await server.next()).toMatchObject({ id: "breaking-drift", error: { data: { reason_code: "workspace_changed" } } });
			expect(readTaskRecordRaw(root, TASK).revision).toBe(before);
			expect(readFileSync(intentPath(root), "utf8")).toBe(originalBytes);

			// Restore clean state, confirm a fresh step, and commit the breaking revision.
			writeFileSync(join(root, "base.txt"), "base\n");
			git(root, "add", "--", "base.txt");
			const freshHook = await antigravityPreToolUseHookAsync({
				conversationId,
				stepIdx: 8,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "approve_breaking_intent_revision", Arguments: { task_id: TASK, next_intent: next } },
				},
			}, { root: store, home });
			expect(freshHook.decision).toBe("force_ask");
			server.send({ jsonrpc: "2.0", id: "breaking-ok", method: "tools/call",
				params: { name: "approve_breaking_intent_revision", arguments: { task_id: TASK, next_intent: next }, _meta: meta(root, 8) } });
			expect((await server.next()).error).toBeUndefined();
			expect(readTaskRecordRaw(root, TASK).record?.intent_snapshot.acceptance[0]?.assertion).toBe("a revised breaking acceptance assertion");
			server.input.end();
		}, 30_000);

		it("stop opens force_ask without elicitation capability, refuses uncorrelated calls, and never manufactures enroll admission", async () => {
			const root = await enrolledRoot();
			const store = temp("store");
			const server = wire(root, store);
			// Even when a client omits capabilities.elicitation, Antigravity's Hook gate remains authoritative.
			await initialize(server, {});
			// No Host conversation: refused before any gate opens.
			server.send({ jsonrpc: "2.0", id: "uncorrelated", method: "tools/call",
				params: { name: "stop", arguments: { task_id: TASK }, _meta: { "antigravity.google/workspace_paths": [root] } } });
			expect(await server.next()).toMatchObject({ error: { data: { reason_code: "correlation_missing" } } });

			// Neither empty nor confirmed other privileged hooks manufacture an enroll admission.
			expect(antigravityPreToolUseHook({ conversationId, stepIdx: 3, workspacePaths: [root],
				toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: {} } } }, { root: store }))
				.toEqual({ decision: "allow" });
			const stopHook = await antigravityPreToolUseHookAsync({
				conversationId,
				stepIdx: 4,
				workspacePaths: [root],
				toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "stop", Arguments: { task_id: TASK } } },
			}, { root: store, home: temp("stop-home") });
			expect(stopHook.decision).toBe("force_ask");
			expect(stopHook.reason).toContain("Operation: stop");

			server.send({ jsonrpc: "2.0", id: "enroll-1", method: "tools/call",
				params: { name: "enroll", arguments: { task_id: TASK }, _meta: meta(root, 4) } });
			expect(await server.next()).toMatchObject({ error: { data: { reason_code: "run_entry_required" } } });

			// Step 4's stop grant was untouched by the rejected enroll call and stops the task once.
			server.send({ jsonrpc: "2.0", id: "stop-1", method: "tools/call",
				params: { name: "stop", arguments: { task_id: TASK }, _meta: meta(root, 4) } });
			expect(JSON.stringify(await server.next())).not.toContain("error");
			expect(readTaskRecordRaw(root, TASK).record).toBeNull();
			server.input.end();
		}, 30_000);

		it("enroll commits in place only through one force_ask grant bound to the live preparation, and a dirty workspace opens none", async () => {
			const root = temp("enroll-gate");
			const store = temp("enroll-store");
			const home = temp("enroll-home");
			writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(root, "base.txt"), "base\n");
			// Material: a routine enroll under a live drive entry opens no gate (ADR 0044 D3).
			writeIntent(root, "enroll in place", 1, TASK, "material");
			git(root, "init", "-q", "-b", "main");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "fixture");
			const server = wire(root, store);
			await initialize(server);
			antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK}`, workspacePaths: [root] }, { root: store, home: store });
			// Both call shapes reach the same gate: the lazy call_mcp_tool form and the direct name.
			const preToolUse = (stepIdx: number, direct = false) => antigravityPreToolUseHookAsync({
				conversationId, stepIdx, workspacePaths: [root],
				toolCall: direct
					? { name: "mcp__immune-brain__enroll", args: { task_id: TASK } }
					: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK } } },
			}, { root: store, home });
			const enroll = async (id: string, step: number) => {
				server.send({ jsonrpc: "2.0", id, method: "tools/call",
					params: { name: "enroll", arguments: { task_id: TASK }, _meta: meta(root, step) } });
				return server.next();
			};

			// In-scope dirt (ADR 0044 D2): no confirmation is prepared and nothing is written.
			writeFileSync(join(root, "base.txt"), "edited\n");
			expect((await preToolUse(30)).decision).toBe("allow");
			const dirty = await enroll("enroll-dirty", 30);
			expect(dirty.error.message).toContain("workspace_not_clean: base.txt");
			expect(readTaskRecordRaw(root, TASK).record).toBeNull();
			writeFileSync(join(root, "base.txt"), "base\n");
			// Unrelated untracked dirt outside scope_hint is baselined, not refused.
			writeFileSync(join(root, "stray.txt"), "unrelated\n");

			// A grant confirmed for other TaskIntent bytes fails closed.
			expect((await preToolUse(31)).decision).toBe("force_ask");
			writeIntent(root, "edited after the confirmation", 1, TASK, "material");
			expect(await enroll("enroll-stale", 31)).toMatchObject({ error: { data: { reason_code: "workspace_changed" } } });
			expect(readTaskRecordRaw(root, TASK).record).toBeNull();

			const asked = await preToolUse(32, true);
			expect(asked.decision).toBe("force_ask");
			expect(asked.reason).toContain(`Task: ${TASK}`);
			expect(asked.reason).toContain("Binding digest: sha256:");
			// A call whose step has no confirmed grant never commits.
			expect((await enroll("enroll-uncorrelated", 33)).error).toBeDefined();
			expect(readTaskRecordRaw(root, TASK).record).toBeNull();

			expect((await preToolUse(34)).decision).toBe("force_ask");
			const accepted = await enroll("enroll-ok", 34);
			expect(accepted.error).toBeUndefined();
			expect(JSON.parse(accepted.result.content[0].text)).toMatchObject({ state: "enrolled", task_id: TASK });
			expect(readTaskRecordRaw(root, TASK).record?.lifecycle).toBe("active");
			expect(git(root, "worktree", "list").split("\n")).toHaveLength(1);
			expect(readFileSync(join(root, "stray.txt"), "utf8")).toBe("unrelated\n");
			server.input.end();
		}, 60_000);

		it("an outer-ring routine enroll under a live drive entry opens no force_ask and enrolls once (ADR 0044 D3)", async () => {
			const root = temp("routine-enroll");
			const store = temp("routine-store");
			const home = temp("routine-home");
			writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(root, "base.txt"), "base\n");
			writeIntent(root, "enroll a routine task", 1);
			git(root, "init", "-q", "-b", "main");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "fixture");
			const server = wire(root, store);
			await initialize(server);
			const enroll = async (id: string, step: number) => {
				server.send({ jsonrpc: "2.0", id, method: "tools/call",
					params: { name: "enroll", arguments: { task_id: TASK }, _meta: meta(root, step) } });
				return server.next();
			};
			const preToolUse = (stepIdx: number) => antigravityPreToolUseHookAsync({
				conversationId, stepIdx, workspacePaths: [root],
				toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK } } },
			}, { root: store, home });

			// Without a drive entry the routine task still refuses (RUN_ENTRY_REQUIRED).
			expect((await preToolUse(40)).decision).toBe("deny");
			expect(await enroll("routine-no-entry", 40)).toMatchObject({ error: { data: { reason_code: "run_entry_required" } } });
			expect(readTaskRecordRaw(root, TASK).record).toBeNull();

			antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK}`, workspacePaths: [root] }, { root: store, home: store });
			expect((await preToolUse(41)).decision).toBe("allow");
			const accepted = await enroll("routine-ok", 41);
			expect(accepted.error).toBeUndefined();
			expect(JSON.parse(accepted.result.content[0].text)).toMatchObject({ state: "enrolled", task_id: TASK });
			expect(readTaskRecordRaw(root, TASK).record?.lifecycle).toBe("active");
			server.input.end();
		}, 60_000);

		it("AC2 (D3; BR-REQ-2): real seams preserve live drive entry, one admitted call and one consumed native grant; replay, truncated grant and tampered files refuse", async () => {
			const root = temp("ac2-gate");
			const store = temp("store-ac2");
			const TASK_AC2 = "ac2-single-task";
			writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(root, "base.txt"), "base\n");
			writeIntent(root, "deliver one task", 1, TASK_AC2, "material");
			git(root, "init", "-q", "-b", "main");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "fixture");

			const conversationId = "conv-ac2-1";
			const stepIdx = 50;
			const admissionId = `${conversationId}:${stepIdx}:enroll`;
			const cache = join(store, "immune-brain-antigravity");
			const entryFile = join(cache, `${sessionHash(conversationId)}.entry`);
			const admitFile = join(cache, `${sessionHash(admissionId)}.admit`);
			const confirmFile = join(cache, `${sessionHash(conversationId)}.${sessionHash(admissionId)}.confirm`);

			// 1. Bound: missing step identity denies PreToolUse
			antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK_AC2}`, workspacePaths: [root] }, { root: store, home: store });
			const missingStep = antigravityPreToolUseHook({
				conversationId,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store });
			expect(missingStep.decision).toBe("deny");
			expect(missingStep.reason).toContain("stepIdx");

			// 2. Tampered entry log (wrong mode) refuses PreToolUse
			expect(existsSync(entryFile)).toBe(true);
			chmodSync(entryFile, 0o644);
			const deniedWrongModeEntry = antigravityPreToolUseHook({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store });
			expect(deniedWrongModeEntry.decision).toBe("deny");
			expect(deniedWrongModeEntry.reason).toContain("run_entry_required");

			// 3. Planted symlink entry log refuses PreToolUse
			const outsideEntry = join(store, "outside-entry.txt");
			writeFileSync(outsideEntry, readFileSync(entryFile, "utf8"), { mode: 0o600 });
			rmSync(entryFile, { force: true });
			symlinkSync(outsideEntry, entryFile);
			const deniedSymlinkEntry = antigravityPreToolUseHook({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store });
			expect(deniedSymlinkEntry.decision).toBe("deny");
			expect(deniedSymlinkEntry.reason).toContain("run_entry_required");

			// 4. Restore valid drive entry; PreToolUse Hook records admission with 0600 mode
			rmSync(entryFile, { force: true });
			antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK_AC2}`, workspacePaths: [root] }, { root: store, home: store });
			expect(readPhaseEntryState(conversationId, store)?.run_live).toBe(true);

			const admitted = antigravityPreToolUseHook({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store });
			expect(admitted.decision).toBe("allow");
			expect(existsSync(admitFile)).toBe(true);
			expect((lstatSync(admitFile).mode & 0o777)).toBe(0o600);

			// 5. Tampered admission file (wrong mode 0644) refuses MCP consumption
			chmodSync(admitFile, 0o644);
			expect(consumePhaseAdmission(admissionId, "enroll", store)).toBeNull();

			// 6. Truncated admission file refuses MCP consumption
			chmodSync(admitFile, 0o600);
			writeFileSync(admitFile, "{ \"broken_json\": ", { mode: 0o600 });
			expect(consumePhaseAdmission(admissionId, "enroll", store)).toBeNull();

			// 7. Planted symlink admission file refuses MCP consumption
			rmSync(admitFile, { force: true });
			const outsideAdmit = join(store, "outside-admit.txt");
			writeFileSync(outsideAdmit, JSON.stringify({ operation: "enroll", conversation: conversationId }), { mode: 0o600 });
			symlinkSync(outsideAdmit, admitFile);
			expect(consumePhaseAdmission(admissionId, "enroll", store)).toBeNull();
			rmSync(admitFile, { force: true });

			// 8. Re-record admission and prepare native confirmation grant via PreToolUseHookAsync
			antigravityPreToolUseHook({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store });

			const ac2Home = temp("ac2-home");
			const hookRes = await antigravityPreToolUseHookAsync({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store, home: ac2Home });
			expect(hookRes.decision).toBe("force_ask");
			expect(existsSync(confirmFile)).toBe(true);
			expect((lstatSync(confirmFile).mode & 0o777)).toBe(0o600);

			// 9. Tampered confirmation grant (wrong mode 0644) refuses
			const validConfirmBytes = readFileSync(confirmFile, "utf8");
			chmodSync(confirmFile, 0o644);
			await expect(consumeNativeConfirmation({
				operation: "enroll",
				admissionId,
				workspace: root,
				taskId: TASK_AC2,
			}, store)).rejects.toThrow("Antigravity PreToolUse native confirmation grant is missing or already consumed");

			// 10. Truncated confirmation grant refuses
			writeFileSync(confirmFile, "{\"incomplete\":", { mode: 0o600 });
			await expect(consumeNativeConfirmation({
				operation: "enroll",
				admissionId,
				workspace: root,
				taskId: TASK_AC2,
			}, store)).rejects.toThrow("Antigravity PreToolUse native confirmation grant is missing or already consumed");

			// 11. Planted symlink confirmation grant refuses
			rmSync(confirmFile, { force: true });
			const outsideConfirm = join(store, "outside-confirm.txt");
			writeFileSync(outsideConfirm, validConfirmBytes, { mode: 0o600 });
			symlinkSync(outsideConfirm, confirmFile);
			await expect(consumeNativeConfirmation({
				operation: "enroll",
				admissionId,
				workspace: root,
				taskId: TASK_AC2,
			}, store)).rejects.toThrow("Antigravity PreToolUse native confirmation grant is missing or already consumed");
			rmSync(confirmFile, { force: true });

			// 12. Foreign-owned confirmation grant refuses
			writeFileSync(confirmFile, validConfirmBytes, { mode: 0o600 });
			const spy = spyOn(process, "getuid").mockReturnValue((process.getuid?.() ?? 0) + 9999);
			try {
				await expect(consumeNativeConfirmation({
					operation: "enroll",
					admissionId,
					workspace: root,
					taskId: TASK_AC2,
				}, store)).rejects.toThrow("Antigravity PreToolUse native confirmation grant is missing or already consumed");
			} finally {
				spy.mockRestore();
			}

			// 13. Positive: valid confirmation resolves once through the real MCP server
			antigravityPreToolUseHook({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store });
			await antigravityPreToolUseHookAsync({
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: TASK_AC2 } },
				},
			}, { root: store, home: ac2Home });

			const server = wire(root, store);
			await initialize(server);
			server.send({ jsonrpc: "2.0", id: "ac2-positive-1", method: "tools/call",
				params: { name: "enroll", arguments: { task_id: TASK_AC2 }, _meta: {
					"antigravity.google/conversation_id": conversationId,
					"antigravity.google/workspace_paths": [root],
					progressToken: `antigravity-hook:${stepIdx}`,
				} } });
			const reply = await server.next();
			expect(reply.error).toBeUndefined();
			const text = reply.result.content[0].text as string;
			expect(JSON.parse(text).state).toBe("enrolled");

			// 14. Negative: replay of the same step refuses because grants are single-use
			server.send({ jsonrpc: "2.0", id: "ac2-replay-2", method: "tools/call",
				params: { name: "enroll", arguments: { task_id: TASK_AC2 }, _meta: {
					"antigravity.google/conversation_id": conversationId,
					"antigravity.google/workspace_paths": [root],
					progressToken: `antigravity-hook:${stepIdx}`,
				} } });
			const replayReply = await server.next();
			expect(replayReply.error).toBeDefined();
			expect(replayReply.error.data?.reason_code).toBe("run_entry_required");
			server.input.end();
		}, 60_000);
	});

describe("hook dispatch writes subagent events", () => {
	const HOOK = join(process.cwd(), "plugins/immune-brain/runtime/antigravity/mcp_server.ts");
	const SUBAGENT_ARGS = { TypeName: "immune-brain-review-verifier", Role: "Review Verifier", Prompt: "p", Model: "m" };

	/** Run the real `--hook` entry over an isolated cache root and read its file log. */
	function dispatch(root: string, payload: unknown) {
		const stdout = execFileSync("bun", [HOOK, "--hook"], {
			env: { ...process.env, TMPDIR: root },
			input: JSON.stringify(payload),
			encoding: "utf8",
		});
		return { stdout: stdout.trim(), events: antigravityHookEventLog(root).list("c") };
	}

	function preToolUse(toolCall: { name: string; args: Record<string, unknown> }, extra: Record<string, unknown> = {}) {
		return { toolCall, stepIdx: 7, conversationId: "c", ...extra };
	}

	it("records an allowed invoke_subagent start and its terminal result in order", () => {
		const root = mkdtempSync(join(tmpdir(), "antigravity-hook-events-"));
		try {
			const pre = dispatch(root, preToolUse({ name: "invoke_subagent", args: SUBAGENT_ARGS }));
			expect(pre.stdout).toBe('{"decision":"allow"}');
			const post = dispatch(root, { ...preToolUse({ name: "invoke_subagent", args: SUBAGENT_ARGS }), result: "r" });
			expect(post.stdout).toBe("{}");
			expect(post.events.map((event) => event.type)).toEqual(["start", "result"]);
			expect(post.events[0]).toMatchObject({ sessionId: "c", agent: "immune-brain-review-verifier", agentId: "7", prompt: "p" });
			expect(post.events[1]).toMatchObject({ sessionId: "c", agentId: "7", result: "r" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("maps the Subagent tool name the same way", () => {
		const root = mkdtempSync(join(tmpdir(), "antigravity-hook-subagent-"));
		try {
			const pre = dispatch(root, preToolUse({ name: "Subagent", args: SUBAGENT_ARGS }));
			expect(pre.stdout).toBe('{"decision":"allow"}');
			const post = dispatch(root, { ...preToolUse({ name: "Subagent", args: SUBAGENT_ARGS }), result: "r" });
			expect(post.events.map((event) => event.type)).toEqual(["start", "result"]);
			expect(post.events[1]).toMatchObject({ agentId: "7", result: "r" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("appends nothing for another tool or for a subagent call without stepIdx", () => {
		const root = mkdtempSync(join(tmpdir(), "antigravity-hook-no-events-"));
		try {
			expect(dispatch(root, preToolUse({ name: "edit_file", args: { Path: "x" } })).events).toEqual([]);
			const withoutStep = { toolCall: { name: "invoke_subagent", args: SUBAGENT_ARGS }, conversationId: "c" };
			expect(dispatch(root, withoutStep).events).toEqual([]);
			expect(antigravityHookEventLog(root).sessions()).toEqual([]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("keeps a PostToolUse result that has no earlier start event", () => {
		const root = mkdtempSync(join(tmpdir(), "antigravity-hook-orphan-"));
		try {
			const post = dispatch(root, { ...preToolUse({ name: "invoke_subagent", args: SUBAGENT_ARGS }), result: "r" });
			expect(post.events.map((event) => event.type)).toEqual(["result"]);
			expect(post.events[0]).toMatchObject({ agentId: "7", result: "r" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("AAVR-A2: PostToolUse with no result field or empty result never appends a result event", () => {
		const root = mkdtempSync(join(tmpdir(), "antigravity-hook-empty-result-"));
		try {
			dispatch(root, preToolUse({ name: "invoke_subagent", args: SUBAGENT_ARGS }));
			dispatch(root, { ...preToolUse({ name: "invoke_subagent", args: SUBAGENT_ARGS }), error: "" });
			dispatch(root, { ...preToolUse({ name: "invoke_subagent", args: SUBAGENT_ARGS }), error: "", result: "" });
			dispatch(root, { ...preToolUse({ name: "Subagent", args: SUBAGENT_ARGS }), error: "", result: "   " });
			expect(antigravityHookEventLog(root).list("c").map((event) => event.type)).toEqual(["start"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
});

// Spec docs/specs/host-neutral-adapter-core.spec.md S2 AC3 (BR-SCN-1, BR-REQ-8,
// BR-DEC-3; D4, D5). BR-SCN-1: an Antigravity developer's `submit_verification`
// accepts the receipt its own `--hook` entry wrote, because `PostToolUse` is
// this Host's terminal event.
describe("verifier via real hook dispatch", () => {
	const HOOK_ENTRY = join(process.cwd(), "plugins/immune-brain/runtime/antigravity/mcp_server.ts");
	const SCRATCH: string[] = [];
	const TMPDIR_BEFORE = process.env.TMPDIR;
	const BASE_TMP = tmpdir();
	const PATH_BEFORE = process.env.PATH;
	const TASK = "antigravity-verifier-task";
	const STEP_IDX = 7;
	const CONVERSATION = "conversation-1";
	const CLAIM = "the delivery violates its acceptance";

	function restoreHookEnv(): void {
		if (TMPDIR_BEFORE === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = TMPDIR_BEFORE;
		process.env.PATH = PATH_BEFORE;
	}

	afterEach(() => {
		restoreHookEnv();
	});

	afterAll(() => {
		restoreHookEnv();
		for (const dir of SCRATCH) rmSync(dir, { recursive: true, force: true });
	});

	function scratchDir(label: string): string {
		const dir = mkdtempSync(join(BASE_TMP, `imm-antigravity-verifier-${label}-`));
		SCRATCH.push(dir);
		return dir;
	}

	/** One real Git repository: the CLI reviewer's tree guard needs HEAD and tracked bytes. */
	/** A Review and its verification are prepared only inside Herdr (Spec retire-process-review-transport D2). */
	const HERDR_ENV = { ...process.env, HERDR_ENV: "1", HERDR_WORKSPACE_ID: "w-parent" };

	function repo(): string {
		const root = scratchDir("repo");
		execFileSync("git", ["init", "-q"], { cwd: root });
		execFileSync("git", ["config", "user.name", "test"], { cwd: root });
		execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
		mkdirSync(join(root, ".imm"), { recursive: true });
		writeFileSync(join(root, ".imm/config.json"), `${JSON.stringify({
			contract: "immune_brain/project_config/v2", agents: { reviewer: "pi" }, review_verifier: "on",
		})}\n`);
		writeFileSync(join(root, "src.ts"), "export const value = 1;\n");
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "fixture"], { cwd: root });
		return root;
	}

	/** A reviewer stand-in under the Host binary name, first on PATH (no model call). */
	function fakeReviewer(bytes: string): void {
		const dir = scratchDir("bin");
		const file = join(dir, "pi");
		writeFileSync(file, `#!/bin/sh\ncat <<'IMM_VERDICT'\n${bytes}IMM_VERDICT\n`, { mode: 0o755 });
		execFileSync("chmod", ["755", file]);
		process.env.PATH = [dir, PATH_BEFORE].filter(Boolean).join(":");
	}

	function snapshotOf(root: string, role: "qa" | "review"): coordinator.SnapshotDescriptor {
		return {
			contract: "assurance_kernel/assurance_snapshot/v2", task_id: TASK, run_id: null, role,
			record_revision: "record-1", workspace_revision: "workspace-1", intent_revision: 1,
			intent_content_hash: "sha256:intent", diff_hash: "sha256:diff", lifecycle: "active", artifact_state: "frozen",
			risk: "material", fresh_acceptance_ids: ["A1"], missing_acceptance_ids: [], stale_attestation_ids: [],
			acceptance: [{ id: "A1", assertion: "the change satisfies the acceptance", verification: "{}" }],
			dirty_files: ["src.ts"],
			review_revision: { contract: "assurance_kernel/review_revision_identity/v2", base_head: "a".repeat(40),
				review_commit: "b".repeat(40) },
			root,
		} as coordinator.SnapshotDescriptor;
	}

	function reviewFacts() {
		return {
			revision: { contract: "assurance_kernel/review_revision/v1", base_head: "a".repeat(40), review_tree: "c".repeat(40),
				review_commit: "b".repeat(40), review_ref: `refs/imm/review/${TASK}`, diff_hash: "sha256:diff" },
			changed_paths: ["src.ts"],
			beyond_estimate: [],
			outside_routine_allowlist: [],
			outcomes: { A1: { status: "passed", summary: "fresh" } },
		};
	}

	function reworkVerdict(snapshot: coordinator.SnapshotDescriptor): coordinator.AssuranceVerdict {
		return {
			contract: "assurance_kernel/assurance_verdict/v2", role: "review", task_id: TASK,
			snapshot_digest: coordinator.snapshotDigest(snapshot), decision: "rework",
			findings: [{ id: "review-1", kind: "blocking", acceptance_id: "A1", summary: CLAIM,
				evidence: { trigger: "src.ts returns a stale value → the acceptance assertion fails", caller_chain: ["src.ts"],
					violated: { kind: "acceptance", ref: "A1" } } }],
		} as coordinator.AssuranceVerdict;
	}

	interface Applied {
		role: string;
		decision: string;
		kept?: string[];
		actor?: string | null;
		failure?: string;
	}

	/** Fixture ports: the Review dispatch is real, everything behind it is not. */
	function fixturePorts(root: string, applied: Applied[]): {
		ports: Partial<coordinator.AssuranceCoordinatorPorts>;
		authority: Partial<coordinator.VerdictAuthority>;
	} {
		let obligation: "run_qa" | "run_review" | "complete" = "run_qa";
		const ports = {
			confirmationReference: ({ actorId }) => `fixture:${actorId}`,
			projectTask: async () => ({
				error: null,
				claim: { task_id: TASK, lifecycle_status: "active" },
				projection: { lifecycle: "active", artifact_state: "frozen", risk: "material", next_obligation: obligation,
					record_revision: "record-1", workspace_revision: "workspace-1", intent_revision: 1,
					intent_content_hash: "sha256:intent", diff_hash: "sha256:diff", fresh_acceptance_ids: ["A1"],
					missing_acceptance_ids: [], stale_attestation_ids: [], blocking_finding_ids: [], unresolved_user_decision_ids: [],
					replan_required_ids: [], completion_ready: false, authorization: { state: "none" } },
			}) as never,
			readTaskRecord: async () => ({ revision: "record-1", record: { findings: [], history: [] } }),
			readTaskIntent: async () => ({ token: "intent-token" }),
			buildAssurance: async (_root: string, _task: string, role: "qa" | "review") => ({
				snapshot: snapshotOf(root, role),
				descriptors: new Map([["A1", {
					contract: "assurance_kernel/verification_descriptor/v2",
					command: { executable: "bun", argv: ["test"], cwd: ".", timeout_ms: 1000, max_output_bytes: 1024 },
					environment: { prepare: null, writable_paths: [] },
				}]] as never),
				reviewFacts: role === "review" ? reviewFacts() : null,
			}),
			runQa: async (s: coordinator.SnapshotDescriptor) => ({
				contract: "assurance_kernel/assurance_verdict/v2", role: s.role, task_id: TASK,
				snapshot_digest: coordinator.snapshotDigest(s), decision: "pass",
				approval: { kind: "qa", authority_role: "qa", summary: "passed" },
			} as coordinator.AssuranceVerdict),
			applyOrdinaryOperation: async () => undefined,
		} as unknown as Partial<coordinator.AssuranceCoordinatorPorts>;
		const authority = {
			buildAssurance: ports.buildAssurance,
			applyVerdict: async (_ctx, input) => {
				applied.push({ role: input.snapshot.role, decision: input.verdict.decision,
					...(input.verification ? { kept: input.verification.kept_finding_ids,
						actor: input.verification.facts.verifier_actor, ...(input.verification.facts.failure ? { failure: input.verification.facts.failure } : {}) } : {}) });
				obligation = input.snapshot.role === "qa" ? "run_review" : input.verdict.decision === "rework" ? "run_qa" : "complete";
			},
			ensureReviewRevision: async () => reviewFacts().revision,
		} as unknown as Partial<coordinator.VerdictAuthority>;
		return { ports, authority };
	}

	/** The runtime's own Host, wrapped so a refused inspection reason stays observable. */
	function recordingHost(): { host: AssuranceHostPort & { observe(event: AntigravityHookEvent): void }; reasons: string[] } {
		const inner = new AntigravityReviewHost(antigravityHookEventLog());
		const reasons: string[] = [];
		return {
			reasons,
			host: {
				host: "antigravity",
				prepareVerification: (request: VerificationRequest) => inner.prepareVerification(request),
				inspectVerification: (reservation: HostReviewReservation) => {
					const result = inner.inspectVerification(reservation);
					if (!result.ok) reasons.push(result.reason);
					return result;
				},
				observe: (event: AntigravityHookEvent) => inner.observe(event),
				releaseReview: (reservation: HostReviewReservation) => inner.releaseReview(reservation),
			},
		};
	}

	/** Dispatch the real `--hook` entry against this case's isolated cache root. */
	function hook(cache: string, payload: unknown): string {
		return execFileSync("bun", [HOOK_ENTRY, "--hook"], {
			env: { ...process.env, TMPDIR: cache }, input: JSON.stringify(payload), encoding: "utf8",
		}).trim();
	}

	function dispatchEvent(dispatch: { TypeName: string; Prompt: string; Model: string }, result?: string) {
		return {
			toolCall: { name: "invoke_subagent", args: dispatch },
			stepIdx: STEP_IDX, conversationId: CONVERSATION,
			...(result === undefined ? {} : { result }),
		};
	}

	interface Setup {
		root: string;
		cache: string;
		host: { host: AssuranceHostPort & { observe(event: AntigravityHookEvent): void }; reasons: string[] };
		runtime: AntigravityRuntime;
		applied: Applied[];
		bytes: string;
	}

	/** A repository with the verifier mode on, its own cache root, a finished CLI Review and its verification step. */
	async function setup(): Promise<Setup & { verification: Record<string, unknown> }> {
		const root = repo();
		const cache = scratchDir("cache");
		process.env.TMPDIR = cache;
		const host = recordingHost();
		const applied: Applied[] = [];
		const reviewerVerdict = reworkVerdict(snapshotOf(root, "review"));
		const bytes = `${JSON.stringify(reviewerVerdict)}\n`;
		fakeReviewer(bytes);
		const fixture = fixturePorts(root, applied);
		const runtime = new AntigravityRuntime({ cwd: root, interactive: false, host: host.host, ports: fixture.ports,
			authorityOverrides: fixture.authority, env: HERDR_ENV });
		const ready = await runtime.coordinator.advance(TASK, { cwd: root });
		const session = (ready as { review_session?: { output_path: string } }).review_session;
		if (ready.state !== "review_ready" || !session) throw new Error(`expected review_ready, got ${JSON.stringify(ready)}`);
		writeFileSync(session.output_path, bytes);
		const verification = await runtime.submitReview(TASK, undefined);
		if (verification.state !== "verification_ready") throw new Error(`expected verification_ready, got ${JSON.stringify(verification)}`);
		return { root, cache, host, runtime, applied, bytes, verification: verification as unknown as Record<string, unknown> };
	}

	// ADR 0039 D1: a verification that follows a CLI Review is one more explicit
	// session, so the Antigravity Parent creates a tab instead of dispatching.
	it("hands an Antigravity Parent a verification session after a CLI Review", async () => {
		const current = await setup();
		const session = current.verification.verification_session as { create_command: string; output_path: string } | undefined;
		expect(session?.create_command).toContain("'--provider' 'herdr'");
		expect(current.verification).not.toHaveProperty("verification_command");
		expect(current.verification.agent_params).not.toHaveProperty("TypeName");
	});

	/**
	 * ADR 0039 D6: a verification that follows no CLI Review keeps the Host subagent.
	 * The Host reserves it directly here, and the real `--hook` entry writes its events.
	 */
	function reserveSubagent(): { host: ReturnType<typeof recordingHost>; reservation: HostReviewReservation;
		dispatch: { TypeName: string; Prompt: string; Model: string }; cache: string } {
		const cache = scratchDir("cache");
		process.env.TMPDIR = cache;
		const host = recordingHost();
		const reservation = host.host.prepareVerification!({ taskId: TASK, operationId: "op-hook-verify",
			prompt: "Verification packet", model: "pro", writePacket: writeTestReviewPacket });
		return { host, reservation, dispatch: reservation.dispatch as { TypeName: string; Prompt: string; Model: string }, cache };
	}

	const VERIFIER_OUTPUT = '{"contract":"assurance_kernel/review_verification/v1"}';

	it("accepts the receipt the real hook entry wrote for the handed-out dispatch", () => {
		const current = reserveSubagent();
		expect(current.dispatch.TypeName).toBe(VERIFIER_AGENT);
		expect(current.dispatch.Prompt).toContain("immune-brain-verifier:operation_id=");

		expect(hook(current.cache, dispatchEvent(current.dispatch))).toBe('{"decision":"allow"}');
		hook(current.cache, dispatchEvent(current.dispatch, VERIFIER_OUTPUT));

		expect(current.host.host.inspectVerification!(current.reservation)).toEqual({ ok: true,
			receipt: { actorId: `antigravity:${STEP_IDX}`, result: VERIFIER_OUTPUT, model: "pro" } });
	});

	it("refuses a receipt whose start event never arrived", () => {
		const current = reserveSubagent();
		hook(current.cache, dispatchEvent(current.dispatch, VERIFIER_OUTPUT));

		expect(current.host.host.inspectVerification!(current.reservation)).toMatchObject({ ok: false, release: true });
		expect(current.host.reasons).toContain("reserved foreground Agent was not observed");
	});

	it("refuses a start event that names another agent", () => {
		const current = reserveSubagent();
		const foreign = { ...current.dispatch, TypeName: "immune-brain-reviewer" };
		expect(hook(current.cache, dispatchEvent(foreign))).toBe('{"decision":"allow"}');
		hook(current.cache, dispatchEvent(foreign, VERIFIER_OUTPUT));

		expect(current.host.host.inspectVerification!(current.reservation)).toMatchObject({ ok: false, release: true });
		expect(current.host.reasons).toContain("reserved foreground Agent was not observed");
	});

	it("keeps the reservation after the start event and accepts the result that follows", () => {
		const current = reserveSubagent();
		hook(current.cache, dispatchEvent(current.dispatch));

		expect(current.host.host.inspectVerification!(current.reservation)).toMatchObject({ ok: false, release: false });
		expect(current.host.reasons).toContain("foreground Agent terminal event order is incomplete");

		hook(current.cache, dispatchEvent(current.dispatch, VERIFIER_OUTPUT));
		expect(current.host.host.inspectVerification!(current.reservation)).toMatchObject({ ok: true,
			receipt: { actorId: `antigravity:${STEP_IDX}` } });
	});

	function asyncBrainDir(conversation = CONVERSATION): string {
		const brain = scratchDir("brain");
		const artifactDir = join(brain, conversation);
		mkdirSync(join(artifactDir, ".system_generated", "subagents"), { recursive: true });
		mkdirSync(join(artifactDir, ".system_generated", "messages", "undelivered"), { recursive: true });
		return artifactDir;
	}

	function writeSpawnRecord(
		artifactDir: string,
		childId: string,
		overrides: { spawnStepIndex?: number; typeName?: string; conversationId?: string } = {},
	): void {
		writeFileSync(
			join(artifactDir, ".system_generated", "subagents", `${childId}.json`),
			JSON.stringify({
				conversationId: overrides.conversationId ?? childId,
				subagentDescriptor: { typeName: overrides.typeName ?? VERIFIER_AGENT, role: "Review Verifier" },
				state: "SUBAGENT_STATE_ALIVE",
				spawnStepIndex: overrides.spawnStepIndex ?? STEP_IDX,
			}),
		);
	}

	function writeChildMessage(
		artifactDir: string,
		messageId: string,
		message: { sender: string; recipient: string; content: string },
	): void {
		writeFileSync(
			join(artifactDir, ".system_generated", "messages", `${messageId}.json`),
			JSON.stringify({ id: messageId, ...message }),
		);
	}

	function asyncPreAndPost(
		cache: string,
		dispatch: { TypeName: string; Prompt: string; Model: string },
		artifactDir: string,
	): void {
		expect(hook(cache, { ...dispatchEvent(dispatch), artifactDirectoryPath: artifactDir })).toBe('{"decision":"allow"}');
		expect(hook(cache, { ...dispatchEvent(dispatch), error: "", artifactDirectoryPath: artifactDir })).toBe("{}");
	}

	async function setupSubagentVerification(): Promise<Setup & { dispatch: { TypeName: string; Prompt: string; Model: string } }> {
		const root = repo();
		const cache = scratchDir("cache");
		process.env.TMPDIR = cache;
		const host = recordingHost();
		const applied: Applied[] = [];
		const reviewerVerdict = reworkVerdict(snapshotOf(root, "review"));
		const bytes = `${JSON.stringify(reviewerVerdict)}\n`;
		fakeReviewer(bytes);
		const fixture = fixturePorts(root, applied);
		const runtime = new AntigravityRuntime({ cwd: root, interactive: false, host: host.host, ports: fixture.ports,
			authorityOverrides: fixture.authority, env: HERDR_ENV });
		// Exercise the wrapped subagent verification path (ADR 0039 D6) through the full runtime.
		const reviewHost = (runtime.runtime as unknown as { reviewHost: { prepareVerification: typeof host.host.prepareVerification } }).reviewHost;
		reviewHost.prepareVerification = (req) => host.host.prepareVerification!(req);
		const ready = await runtime.coordinator.advance(TASK, { cwd: root });
		const session = (ready as { review_session?: { output_path: string } }).review_session;
		if (ready.state !== "review_ready" || !session) throw new Error(`expected review_ready, got ${JSON.stringify(ready)}`);
		writeFileSync(session.output_path, bytes);
		const verification = await runtime.submitReview(TASK, undefined);
		if (verification.state !== "verification_ready") throw new Error(`expected verification_ready, got ${JSON.stringify(verification)}`);
		return { root, cache, host, runtime, applied, bytes, dispatch: verification.agent_params as { TypeName: string; Prompt: string; Model: string } };
	}

	function verifierResult(caseSetup: Setup): string {
		const snapshot = snapshotOf(caseSetup.root, "review");
		const parsed = coordinator.parseAssuranceVerdict(reworkVerdict(snapshot), snapshot);
		const packet = coordinator.buildReviewVerificationPacket(snapshot, parsed, digestOfReviewerBytes(caseSetup.bytes));
		const finding = packet.findings[0]!;
		return JSON.stringify({ contract: "assurance_kernel/review_verification/v1", task_id: TASK,
			snapshot_digest: packet.snapshot_digest, verdict_sha256: packet.verdict_sha256,
			results: [{ finding_id: finding.id, anchor: finding.anchor, verdict: "kept" }] });
	}

	it("AAVR-A1: resolves asynchronous verifier result from spawn record and child message across hooks without duplicate refusal", async () => {
		const current = await setupSubagentVerification();
		const artifactDir = asyncBrainDir();
		const childId = "child-verifier-1";
		const verdict = verifierResult(current);

		asyncPreAndPost(current.cache, current.dispatch, artifactDir);
		expect(antigravityHookEventLog(current.cache).list(CONVERSATION).map((e) => e.type)).toEqual(["start"]);

		const pending = await current.runtime.submitVerification(TASK, undefined);
		expect(pending).toMatchObject({ state: "blocked", reason: "verification result pending" });

		// Live agy 1.5.7 layout also contains read.json and background self-sent noise.
		writeFileSync(join(artifactDir, ".system_generated", "messages", "read.json"), JSON.stringify({ "msg-1": true }));
		writeSpawnRecord(artifactDir, childId);
		writeChildMessage(artifactDir, "msg-1", { sender: childId, recipient: CONVERSATION, content: verdict });

		// Further hook payloads run (e.g. PreInvocation / PreToolUse before submit_verification).
		hook(current.cache, { conversationId: CONVERSATION, invocationNum: 2, lastUserInput: "", artifactDirectoryPath: artifactDir });
		// Bound: additional hook payloads after resolution append no second result event.
		hook(current.cache, { conversationId: CONVERSATION, executionNum: 2, fullyIdle: true, artifactDirectoryPath: artifactDir });
		hook(current.cache, {
			toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "submit_verification", Arguments: { task_id: TASK } } },
			stepIdx: STEP_IDX + 1,
			conversationId: CONVERSATION,
			artifactDirectoryPath: artifactDir,
		});

		const logged = antigravityHookEventLog(current.cache).list(CONVERSATION);
		const resultEvents = logged.filter((e) => e.type === "result");
		expect(resultEvents).toHaveLength(1);
		expect(resultEvents[0]?.result).toBe(verdict);

		const settled = await current.runtime.submitVerification(TASK, undefined);
		expect(settled).toMatchObject({ state: "rework", summary: CLAIM });
		expect(current.applied.at(-1)).toMatchObject({
			role: "review",
			decision: "rework",
			kept: [expect.stringContaining("review-1")],
			actor: `antigravity:${STEP_IDX}`,
		});
		expect(current.applied.at(-1)?.failure).toBeUndefined();
	});

	it("AAVR-A2: fails closed and stays pending when async correlation or safety checks fail", async () => {
		const cases: Array<{ name: string; prepare: (caseDir: string, verdict: string) => string }> = [
			{
				name: "only self-sent message exists",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1");
					writeChildMessage(dir, "self-1", { sender: CONVERSATION, recipient: CONVERSATION, content: verdict });
					return dir;
				},
			},
			{
				name: "message recipient differs from conversationId",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1");
					writeChildMessage(dir, "msg-1", { sender: "child-1", recipient: "other-conversation", content: verdict });
					return dir;
				},
			},
			{
				name: "spawnStepIndex differs from dispatch stepIdx",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1", { spawnStepIndex: STEP_IDX + 1 });
					writeChildMessage(dir, "msg-1", { sender: "child-1", recipient: CONVERSATION, content: verdict });
					return dir;
				},
			},
			{
				name: "spawn typeName is not immune-brain-review-verifier",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1", { typeName: "immune-brain-reviewer" });
					writeChildMessage(dir, "msg-1", { sender: "child-1", recipient: CONVERSATION, content: verdict });
					return dir;
				},
			},
			{
				name: "artifactDirectoryPath basename differs from conversationId",
				prepare: (_dir, verdict) => {
					const wrongDir = asyncBrainDir("different-conversation");
					writeSpawnRecord(wrongDir, "child-1");
					writeChildMessage(wrongDir, "msg-1", { sender: "child-1", recipient: CONVERSATION, content: verdict });
					return wrongDir;
				},
			},
			{
				name: "artifactDirectoryPath itself is a symlink",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1");
					writeChildMessage(dir, "msg-1", { sender: "child-1", recipient: CONVERSATION, content: verdict });
					const symlinkParent = scratchDir("sym-brain");
					const symlinkPath = join(symlinkParent, CONVERSATION);
					symlinkSync(dir, symlinkPath);
					return symlinkPath;
				},
			},
			{
				name: ".system_generated component is a symlink",
				prepare: (dir, verdict) => {
					const target = scratchDir("sym-sys");
					mkdirSync(join(target, "subagents"), { recursive: true });
					mkdirSync(join(target, "messages"), { recursive: true });
					writeFileSync(join(target, "subagents", "child-1.json"), JSON.stringify({
						conversationId: "child-1",
						subagentDescriptor: { typeName: VERIFIER_AGENT },
						spawnStepIndex: STEP_IDX,
					}));
					writeFileSync(join(target, "messages", "msg-1.json"), JSON.stringify({
						id: "msg-1", sender: "child-1", recipient: CONVERSATION, content: verdict,
					}));
					rmSync(join(dir, ".system_generated"), { recursive: true, force: true });
					symlinkSync(target, join(dir, ".system_generated"));
					return dir;
				},
			},
			{
				name: "spawn file is unparsable JSON",
				prepare: (dir, verdict) => {
					writeFileSync(join(dir, ".system_generated", "subagents", "child-1.json"), "{not valid json");
					writeChildMessage(dir, "msg-1", { sender: "child-1", recipient: CONVERSATION, content: verdict });
					return dir;
				},
			},
			{
				name: "message file is unparsable JSON",
				prepare: (dir) => {
					writeSpawnRecord(dir, "child-1");
					writeFileSync(join(dir, ".system_generated", "messages", "msg-1.json"), "{not valid json");
					return dir;
				},
			},
			{
				name: "spawn file exceeds adapter byte bound",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1");
					writeFileSync(
						join(dir, ".system_generated", "subagents", "child-1.json"),
						" ".repeat(MAX_ASYNC_VERIFIER_FILE_BYTES + 1),
					);
					writeChildMessage(dir, "msg-1", { sender: "child-1", recipient: CONVERSATION, content: verdict });
					return dir;
				},
			},
			{
				name: "message file exceeds adapter byte bound",
				prepare: (dir, verdict) => {
					writeSpawnRecord(dir, "child-1");
					writeChildMessage(dir, "msg-1", {
						sender: "child-1",
						recipient: CONVERSATION,
						content: verdict + " ".repeat(MAX_ASYNC_VERIFIER_FILE_BYTES + 1),
					});
					return dir;
				},
			},
		];

		for (const testCase of cases) {
			const current = await setupSubagentVerification();
			const baseDir = asyncBrainDir();
			const verdict = verifierResult(current);
			const artifactDir = testCase.prepare(baseDir, verdict);

			asyncPreAndPost(current.cache, current.dispatch, artifactDir);
			hook(current.cache, { conversationId: CONVERSATION, invocationNum: 2, lastUserInput: "", artifactDirectoryPath: artifactDir });

			const events = antigravityHookEventLog(current.cache).list(CONVERSATION);
			expect(events.filter((e) => e.type === "result"), testCase.name).toHaveLength(0);

			const pending = await current.runtime.submitVerification(TASK, undefined);
			expect(pending, testCase.name).toMatchObject({ state: "blocked", reason: "verification result pending" });
			expect(current.applied, testCase.name).toHaveLength(1);
		}
	}, 30_000);

	it("AAVR-A2: refuses submission when the spawned verifier sent two messages to the conversation", async () => {
		const current = await setupSubagentVerification();
		const artifactDir = asyncBrainDir();
		const childId = "child-verifier-two";
		const verdict = verifierResult(current);

		asyncPreAndPost(current.cache, current.dispatch, artifactDir);
		writeSpawnRecord(artifactDir, childId);
		writeChildMessage(artifactDir, "msg-1", { sender: childId, recipient: CONVERSATION, content: verdict });
		writeChildMessage(artifactDir, "msg-2", { sender: childId, recipient: CONVERSATION, content: verdict });

		hook(current.cache, { conversationId: CONVERSATION, invocationNum: 2, lastUserInput: "", artifactDirectoryPath: artifactDir });

		const res = await current.runtime.submitVerification(TASK, undefined);
		expect(res).toMatchObject({ state: "rework" });
		expect(current.applied.at(-1)).toMatchObject({ actor: null, failure: "dispatch_failed" });
		expect(current.host.reasons).toContain("multiple verifier messages observed for spawned verifier");
		// Reservation was released so neither message can settle on a retry.
		const retry = await current.runtime.submitVerification(TASK, undefined);
		expect(retry).toMatchObject({ state: "blocked", reason: "no active verification operation" });
	});

	it("AAVR-A2: refuses submission when a second verifier message arrives before submitVerification", async () => {
		const current = await setupSubagentVerification();
		const artifactDir = asyncBrainDir();
		const childId = "child-verifier-seq";
		const verdict = verifierResult(current);

		asyncPreAndPost(current.cache, current.dispatch, artifactDir);
		writeSpawnRecord(artifactDir, childId);
		writeChildMessage(artifactDir, "msg-1", { sender: childId, recipient: CONVERSATION, content: verdict });
		hook(current.cache, { conversationId: CONVERSATION, invocationNum: 2, lastUserInput: "", artifactDirectoryPath: artifactDir });

		writeChildMessage(artifactDir, "msg-2", { sender: childId, recipient: CONVERSATION, content: verdict });
		hook(current.cache, { conversationId: CONVERSATION, invocationNum: 3, lastUserInput: "", artifactDirectoryPath: artifactDir });

		await current.runtime.submitVerification(TASK, undefined);
		expect(current.applied.at(-1)).toMatchObject({ actor: null, failure: "dispatch_failed" });
	});
});

	describe("stopBoundary", () => {
		it("extracts step_index from transcriptPath", () => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "imm-stop-boundary-")));
			try {
				const transcript = join(dir, "transcript.jsonl");
				writeFileSync(transcript, JSON.stringify({ role: "user", content: "hi" }) + "\n" + JSON.stringify({ step_index: 42 }) + "\n");
				const boundary = stopBoundary({ transcriptPath: transcript });
				expect(boundary).toBe(digestOfReviewerBytes(`${transcript}\n42`));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("extracts uuid from transcriptPath when step_index is absent", () => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "imm-stop-boundary-")));
			try {
				const transcript = join(dir, "transcript.jsonl");
				writeFileSync(transcript, JSON.stringify({ uuid: "turn-uuid-xyz" }) + "\n");
				const boundary = stopBoundary({ transcriptPath: transcript });
				expect(boundary).toBe(digestOfReviewerBytes(`${transcript}\nturn-uuid-xyz`));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("fails closed to null on empty, missing, or malformed transcript when executionNum is absent", () => {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "imm-stop-boundary-")));
			try {
				const empty = join(dir, "empty.jsonl");
				writeFileSync(empty, "");
				expect(stopBoundary({ transcriptPath: empty })).toBeNull();

				expect(stopBoundary({ transcriptPath: join(dir, "nonexistent.jsonl") })).toBeNull();

				const malformed = join(dir, "malformed.jsonl");
				writeFileSync(malformed, "not-valid-json\nalso-not-valid\n");
				expect(stopBoundary({ transcriptPath: malformed })).toBeNull();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		});

		it("derives boundary from executionNum as fallback", () => {
			expect(stopBoundary({ conversationId: "conv-1", executionNum: 10 })).toBe(
				digestOfReviewerBytes("conv-1\nexecutionNum:10"),
			);
			expect(stopBoundary({})).toBeNull();
		});

		it("runHook recognizes fullyIdle Stop payload", () => {
			const proc = execFileSync(
				"bun",
				["-e", 'import { runHook } from "./plugins/immune-brain/runtime/antigravity/mcp_server.ts"; runHook();'],
				{
					input: JSON.stringify({ conversationId: "conv-idle", fullyIdle: true, executionNum: 1 }),
					encoding: "utf8",
				},
			);
			expect(() => JSON.parse(proc.trim())).not.toThrow();
		});
	});

	describe("PreToolUse ServerName and correlation bounds", () => {
		it("rejects non-Immune-Brain server names and creates no correlation file", async () => {
			expect(parseImmuneBrainTool("call_mcp_tool", { ServerName: "third-party", ToolName: "status" })).toBeNull();
			const store = realpathSync(mkdtempSync(join(tmpdir(), "imm-server-test-")));
			try {
				const res = await antigravityPreToolUseHookAsync({
					conversationId: "conv-third-party",
					stepIdx: 1,
					toolCall: {
						name: "call_mcp_tool",
						args: { ServerName: "third-party-server", ToolName: "advance_assurance", Arguments: { task_id: "t1" } },
					},
					workspacePaths: [store],
				}, { root: store });
				expect(res.decision).toBe("allow");
				const cache = cacheDir(store, ANTIGRAVITY_CACHE_DIR);
				expect(existsSync(join(cache, `${sessionHash("conv-third-party:1")}.continuation-call`))).toBe(false);
			} finally {
				rmSync(store, { recursive: true, force: true });
			}
		});

		it("creates no correlation file when PreToolUse is denied", async () => {
			const store = realpathSync(mkdtempSync(join(tmpdir(), "imm-deny-test-")));
			try {
				const res = await antigravityPreToolUseHookAsync({
					conversationId: "conv-no-drive",
					stepIdx: 2,
					toolCall: {
						name: "call_mcp_tool",
						args: { ServerName: "immune-brain", ToolName: "enroll", Arguments: { task_id: "t1" } },
					},
					workspacePaths: [store],
				}, { root: store });
				expect(res.decision).toBe("deny");
				const cache = cacheDir(store, ANTIGRAVITY_CACHE_DIR);
				expect(existsSync(join(cache, `${sessionHash("conv-no-drive:2")}.continuation-call`))).toBe(false);
			} finally {
				rmSync(store, { recursive: true, force: true });
			}
		});
	});

	describe("createAntigravityMcpRuntime tools/call correlation", () => {
		const TASK = "mcp-corr-task";
		function temp(label: string): string {
			return realpathSync(mkdtempSync(join(tmpdir(), `imm-mcp-corr-${label}-`)));
		}
		function git(dir: string, ...args: string[]): string {
			return execFileSync("git", ["-C", dir, "-c", "user.name=T", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
		}
		const verification = () => JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 60_000, max_output_bytes: 4_096 },
			environment: { prepare: null, writable_paths: [] },
		});
		async function setupWorkspace(): Promise<{ root: string; store: string }> {
			const root = temp("ws");
			const store = temp("store");
			mkdirSync(join(root, "docs/plans"), { recursive: true });
			writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
			writeFileSync(join(root, "base.txt"), "base\n");
			writeFileSync(join(root, "docs/plans", `${TASK}.intent.json`), JSON.stringify({
				contract: "assurance_kernel/task_intent/v1",
				task_id: TASK,
				owner: "user",
				goal: "correlated tool call",
				acceptance: [{ id: "AC1", assertion: "the tool call is correlated", verification: verification() }],
				scope_hint: ["docs/plans"],
				risk: "routine",
				revision: 1,
			}) + "\n");
			git(root, "init", "-q", "-b", "main");
			git(root, "add", "-A");
			git(root, "commit", "-qm", "init");
			await enrollTaskForTest(root, TASK);
			return { root, store };
		}

		it("status call correlates Hook session via PreToolUse and progressToken", async () => {
			const { root, store } = await setupWorkspace();
			const conversationId = "conv-mcp-status";
			try {
				const mcp = createAntigravityMcpRuntime({
					cwd: root,
					env: {},
					interactive: true,
					confirmationStoreRoot: store,
				});
				mcp.bindClientHandshake({ version: "1.0.0", interactive: true, protocolVersion: "2025-06-18" });

				antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK}`, workspacePaths: [root] }, { root: store, home: store });

				await antigravityPreToolUseHookAsync({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "status", Arguments: { task_id: TASK } } },
					workspacePaths: [root],
				}, { root: store });

				const reply = await handleJsonRpc({
					jsonrpc: "2.0",
					id: "rpc-status-1",
					method: "tools/call",
					params: {
						name: "status",
						arguments: { task_id: TASK },
						_meta: {
							"antigravity.google/conversation_id": conversationId,
							"antigravity.google/workspace_paths": [root],
							progressToken: "antigravity-hook:1",
						},
					},
				}, mcp);

				expect(reply?.error).toBeUndefined();
				const content = JSON.parse((reply?.result as any).content[0].text);
				expect(content.task_id).toBe(TASK);
				expect(content.projection.lifecycle).toBe("active");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
			}
		});

		it("request_authorization consumes force_ask grant and executes with step correlation", async () => {
			const { root, store } = await setupWorkspace();
			const conversationId = "conv-mcp-auth";
			try {
				const mcp = createAntigravityMcpRuntime({
					cwd: root,
					env: {},
					interactive: true,
					confirmationStoreRoot: store,
				});
				mcp.bindClientHandshake({ version: "1.0.0", interactive: true, protocolVersion: "2025-06-18" });

				antigravityPreInvocationHook({ conversationId, lastUserInput: `/drive ${TASK}`, workspacePaths: [root] }, { root: store, home: store });

				const record = readTaskRecordRaw(root, TASK).record!;
				createCanaryApplication(createTestMutationRegistry()).execute({
					root,
					task_id: TASK,
					prior_intent_token: readTaskIntent(root, TASK, record.intent_ref.path, record.intent_snapshot).token,
					operation: { op: "record_finding", actor_id: "literal-user", finding: { id: "user-decision-1", kind: "unresolved_user_decision", acceptance_id: null, summary: "User must authorize" } },
				});

				const hookRes = await antigravityPreToolUseHookAsync({
					conversationId,
					stepIdx: 2,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: TASK } } },
					workspacePaths: [root],
				}, { root: store, home: store });
				expect(hookRes.decision).toBe("force_ask");

				const reply = await handleJsonRpc({
					jsonrpc: "2.0",
					id: "rpc-auth-1",
					method: "tools/call",
					params: {
						name: "request_authorization",
						arguments: { task_id: TASK },
						_meta: {
							"antigravity.google/conversation_id": conversationId,
							"antigravity.google/workspace_paths": [root],
							progressToken: "antigravity-hook:2",
						},
					},
				}, mcp);

				expect(reply?.error).toBeUndefined();
				const finding = readTaskRecordRaw(root, TASK).record?.findings.find((f) => f.id === "user-decision-1");
				expect(finding?.status).toBe("resolved");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
			}
		});
	});

	describe("AC2 (D7): paused-run enforcement and cache tamper failure", () => {
		it("applyRunContinuationEvent denies paused native gates even when run_live is revoked", async () => {
			const store = realpathSync(mkdtempSync(join(tmpdir(), "imm-paused-run-")));
			const root = realpathSync(mkdtempSync(join(tmpdir(), "imm-paused-ws-")));
			const conversationId = "conv-paused-gates";
			try {
				const host = antigravityContinuationHost(store);
				// Simulate paused session in metadata
				const metaPath = join(cacheDir(store, ANTIGRAVITY_CACHE_DIR), `${sessionHash(conversationId)}.continuation`);
				ensurePrivateDir(cacheDir(store, ANTIGRAVITY_CACHE_DIR));
				appendPrivate(metaPath, cacheDir(store, ANTIGRAVITY_CACHE_DIR), JSON.stringify({
					sequence: 1,
					stop_blocks: 0,
					native_failures: 3,
					review: "unobserved",
					reviewer_prompt: null,
					reviewer_call_id: null,
					reviewer_agent_id: null,
					recovery_action: null,
					paused: "request_authorization failed 3 times under this entry; no further automatic retry",
					state: null,
				}) + "\n");

				// Native gates must be denied by shared state machine
				for (const op of ["request_authorization", "approve_breaking_intent_revision", "stop"] as const) {
					const outcome = await applyRunContinuationEvent(host, store, { session_id: conversationId, workspace: root }, {
						kind: "tool_call",
						operation: op,
						tool_id: `${conversationId}:5`,
						task_id: "t1",
					});
					expect(outcome).toEqual({
						kind: "deny",
						reason: "request_authorization failed 3 times under this entry; no further automatic retry",
					});

					const hookOutcome = await antigravityRunContinuationPreToolUse({
						conversationId,
						stepIdx: 5,
						toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: op, Arguments: { task_id: "t1" } } },
						workspacePaths: [root],
					}, store);
					expect(hookOutcome).toEqual({
						decision: "deny",
						reason: "Run paused: request_authorization failed 3 times under this entry; no further automatic retry; reply in this session to resume before another native gate",
					});
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
			}
		});

		it("fails closed on tampered continuation files in sync and async hooks", async () => {
			const store = realpathSync(mkdtempSync(join(tmpdir(), "imm-tamper-store-")));
			const root = realpathSync(mkdtempSync(join(tmpdir(), "imm-tamper-ws-")));
			const conversationId = "conv-tamper";
			const cache = cacheDir(store, ANTIGRAVITY_CACHE_DIR);
			ensurePrivateDir(cache);
			const metaPath = join(cache, `${sessionHash(conversationId)}.continuation`);

			try {
				// 1. Symlink
				const target = join(store, "dummy.txt");
				writeFileSync(target, "dummy\n");
				symlinkSync(target, metaPath);

				const syncSymlink = antigravityPreToolUseHook({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "t1" } } },
					workspacePaths: [root],
				}, { root: store });
				expect(syncSymlink.decision).toBe("deny");
				expect(syncSymlink.reason).toContain("continuation facts could not be verified");

				const asyncSymlink = await antigravityPreToolUseHookAsync({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "t1" } } },
					workspacePaths: [root],
				}, { root: store });
				expect(asyncSymlink.decision).toBe("deny");
				expect(asyncSymlink.reason).toContain("continuation facts could not be verified");

				// Post tool use does not throw unhandled rejection
				await expect(antigravityPostToolUseHook({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "t1" } } },
					workspacePaths: [root],
					result: "ok",
				}, { root: store })).resolves.toBeUndefined();

				unlinkSync(metaPath);

				// 2. Corrupt JSON
				appendPrivate(metaPath, cache, "not-valid-json{{{");
				const syncCorrupt = antigravityPreToolUseHook({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "t1" } } },
					workspacePaths: [root],
				}, { root: store });
				expect(syncCorrupt.decision).toBe("deny");
				expect(syncCorrupt.reason).toContain("continuation facts could not be verified");

				const asyncCorrupt = await antigravityPreToolUseHookAsync({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "t1" } } },
					workspacePaths: [root],
				}, { root: store });
				expect(asyncCorrupt.decision).toBe("deny");
				expect(asyncCorrupt.reason).toContain("continuation facts could not be verified");

				unlinkSync(metaPath);

				// 3. 0644 mode file
				writeFileSync(metaPath, JSON.stringify({ paused: null }) + "\n", { mode: 0o644 });
				chmodSync(metaPath, 0o644);
				const syncMode = antigravityPreToolUseHook({
					conversationId,
					stepIdx: 1,
					toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain", ToolName: "request_authorization", Arguments: { task_id: "t1" } } },
					workspacePaths: [root],
				}, { root: store });
				expect(syncMode.decision).toBe("deny");
				expect(syncMode.reason).toContain("continuation facts could not be verified");
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
			}
		});
		it("yields wait during Herdr review_session 0B session-await.json and handles legacy metadata cleanly", async () => {
			const store = realpathSync(mkdtempSync(join(tmpdir(), "ag-herdr-slot-store-")));
			const root = realpathSync(mkdtempSync(join(tmpdir(), "ag-herdr-slot-ws-")));
			const conversationId = "conv-herdr-slot";
			const taskId = "task-herdr-slot";
			const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
			try {
				git("init", "-q");
				git("config", "user.name", "Test");
				git("config", "user.email", "test@example.com");
				mkdirSync(join(root, "docs/plans"), { recursive: true });
				writeFileSync(join(root, ".gitignore"), ".imm/\n");
				writeFileSync(join(root, "value.txt"), "v1\n");
				const verification = JSON.stringify({
					contract: "assurance_kernel/verification_descriptor/v2",
					command: { executable: "bun", argv: ["test"], cwd: ".", timeout_ms: 10000, max_output_bytes: 65536 },
					environment: { prepare: null, writable_paths: [] },
				});
				const intent = parseTaskIntentV1({
					contract: "assurance_kernel/task_intent/v1",
					task_id: taskId,
					goal: "Test Herdr slot continuation",
					acceptance: [{ id: "A1", assertion: "Pass", verification }],
					scope_hint: ["value.txt", `docs/plans/${taskId}.intent.json`],
					risk: "material",
					revision: 1,
					owner: "user",
				});
				writeFileSync(join(root, `docs/plans/${taskId}.intent.json`), JSON.stringify(intent, null, 2) + "\n");
				git("add", ".");
				git("commit", "-qm", "init");
				await enrollTaskForTest(root, taskId);

				const host = antigravityContinuationHost(store);
				const session = { session_id: conversationId, workspace: root };
				// Legacy continuation metadata without review_session_output / review_operation parses cleanly.
				const cache = cacheDir(store, ANTIGRAVITY_CACHE_DIR);
				ensurePrivateDir(cache);
				const metaPath = join(cache, `${sessionHash(conversationId)}.continuation`);
				appendPrivate(metaPath, cache, JSON.stringify({
					state: null, sequence: 0, review: "unobserved", reviewer_prompt: null,
					reviewer_call_id: null, reviewer_agent_id: null, recovery_action: null,
					paused: null, stop_blocks: 0, native_failures: 0,
				}) + "\n");

				await antigravityPreInvocationHookAsync({ invocationNum: 0, conversationId, lastUserInput: `/immune-brain:drive ${taskId}`, workspacePaths: [root] }, { root: store });
				const statusCall = `${conversationId}:1`;
				await applyRunContinuationEvent(host, store, session, { kind: "tool_call", operation: "status", tool_id: statusCall, task_id: taskId });
				await applyRunContinuationEvent(host, store, session, { kind: "tool_result", operation: "status", tool_id: statusCall, response: { state: "active" }, failed: false });

				const slotDir = join(root, ".imm/state/sessions/review-ag-1");
				mkdirSync(slotDir, { recursive: true });
				const outputPath = join(slotDir, "result.json");
				const advCall = `${conversationId}:2`;
				await applyRunContinuationEvent(host, store, session, { kind: "tool_call", operation: "advance_assurance", tool_id: advCall, task_id: taskId });
				await applyRunContinuationEvent(host, store, session, {
					kind: "tool_result",
					operation: "advance_assurance",
					tool_id: advCall,
					response: { state: "review_ready", review_session: { output_path: outputPath } },
					failed: false,
				});

				const statusResult = await coordinator.projectTaskStatus(root, taskId);
				const statusSpy = spyOn(coordinator, "projectTaskStatus").mockResolvedValue({
					...statusResult,
					projection: { ...statusResult.projection, artifact_state: "frozen", next_obligation: "run_review" },
				});
				try {
					const stopAt = (executionNum: number) => antigravityRunContinuationHook({
						conversationId,
						executionNum,
						workspacePaths: [root],
					}, store);

					// 1. Unstarted slot blocks premature stop.
					expect(await stopAt(10)).toMatchObject({ decision: "continue" });

					// 2. 0B session-await.json yields cleanly with no Stop block.
					const awaitPath = join(slotDir, "session-await.json");
					writeFileSync(awaitPath, "");
					expect(await stopAt(11)).toEqual({});

					// 3. Populated session-await.json nudges submit_review.
					writeFileSync(awaitPath, "{\"ok\":true,\"state\":\"done\"}\n");
					expect(await stopAt(12)).toMatchObject({ decision: "continue", reason: expect.stringContaining("submit_review") });

					// 4. review_incomplete_retry resets tracked slot, and deleted slot falls back to unobserved.
					const subCall = `${conversationId}:3`;
					await applyRunContinuationEvent(host, store, session, { kind: "tool_call", operation: "submit_review", tool_id: subCall, task_id: taskId });
					await applyRunContinuationEvent(host, store, session, {
						kind: "tool_result",
						operation: "submit_review",
						tool_id: subCall,
						response: { state: "blocked", reason: "review_incomplete_retry", recovery_action: "advance_assurance" },
						failed: false,
					});
					expect(await stopAt(13)).toMatchObject({ decision: "continue", reason: expect.stringContaining("advance_assurance") });
				} finally {
					statusSpy.mockRestore();
				}
			} finally {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
			}
		});
	});

describe("Antigravity native gate delegation (ANGS-A1)", () => {
	type GateKind = "stop" | "enroll" | "request_authorization";

	function createTempDir(label: string): string {
		const raw = mkdtempSync(join(tmpdir(), `ag-angs-${label}-`));
		try {
			return realpathSync(raw);
		} catch {
			return raw;
		}
	}

	function runGit(dir: string, ...args: string[]): string {
		return execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
	}

	function writeSettingsHome(home: string, rawContent: string | null): void {
		if (rawContent === null) return;
		const settingsDir = join(home, ".gemini", "antigravity-cli");
		mkdirSync(settingsDir, { recursive: true });
		writeFileSync(join(settingsDir, "settings.json"), rawContent, "utf8");
	}

	async function dispatchRealHook(
		payload: unknown,
		locations: { root: string; home: string },
	): Promise<{ decision?: string; reason?: string }> {
		const chunks: Buffer[] = [];
		const input = Readable.from([`${JSON.stringify(payload)}\n`]);
		const output = new Writable({
			write(chunk, _encoding, callback) {
				chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
				callback();
			},
		});
		await runAntigravityHook({ input, output, locations });
		const text = Buffer.concat(chunks).toString("utf8").trim();
		return JSON.parse(text) as { decision?: string; reason?: string };
	}

	async function setupGateScenario(gate: GateKind, suffix: string) {
		const root = createTempDir(`${gate}-repo-${suffix}`);
		const store = createTempDir(`${gate}-store-${suffix}`);
		const home = createTempDir(`${gate}-home-${suffix}`);
		const taskId = `angs-${gate}-${suffix}`.replace(/_/g, "-");
		const initiativeSlug = `init-${taskId}`;
		const conversationId = `conv-${taskId}`;
		const stepIdx = 7;

		runGit(root, "init");
		runGit(root, "config", "user.email", "test@example.com");
		runGit(root, "config", "user.name", "Test User");
		writeFileSync(join(root, "README.md"), "# Gate surfacing test\n", "utf8");

		const validVerification = JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: {
				executable: "bun",
				argv: ["test"],
				cwd: ".",
				timeout_ms: 10000,
				max_output_bytes: 65536,
			},
			environment: {
				prepare: null,
				writable_paths: [],
			},
		});
		const intent = {
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			goal: "Verify native gates leave dialog surfacing to agy",
			acceptance: [{ id: "A1", assertion: "Verify native gate", verification: validVerification }],
			scope_hint: ["README.md"],
			risk: "material" as const,
			revision: 1,
			owner: "user" as const,
		};
		mkdirSync(join(root, "docs", "plans"), { recursive: true });
		writeFileSync(join(root, "docs", "plans", `${taskId}.intent.json`), JSON.stringify(intent, null, 2) + "\n", "utf8");
		runGit(root, "add", ".");
		runGit(root, "commit", "-m", "initial commit");

		if (gate === "stop" || gate === "request_authorization") {
			await enrollTaskForTest(root, taskId);
		}
		if (gate === "request_authorization") {
			const intentRead = readTaskIntent(root, taskId);
			const app = createCanaryApplication(createTestMutationRegistry());
			await app.execute({
				root,
				task_id: taskId,
				prior_intent_token: intentRead.token,
				operation: {
					op: "record_finding",
					actor_id: "verifier",
					finding: {
						id: "user-decision-1",
						kind: "unresolved_user_decision",
						acceptance_id: "A1",
						summary: "Verifier raised a user decision",
					},
				},
			});
		}

		// Record phase entry in the Antigravity hook cache.
		await dispatchRealHook(
			{
				invocationNum: 0,
				conversationId,
				lastUserInput: `/drive ${taskId}`,
				workspacePaths: [root],
			},
			{ root: store, home },
		);

		const toolArgs: Record<string, unknown> =
			gate === "stop"
				? { task_id: taskId, reason: "operator requested stop" }
				: gate === "enroll"
					? { task_id: taskId }
					: {
								task_id: taskId,
								choice: "accept_verifier_dispute",
								exit: "replan",
								reason: "user chose replan",
							};

		const admissionId = `${conversationId}:${stepIdx}:${gate}`;
		const confirmFilePath = join(
			cacheDir(store, ANTIGRAVITY_CACHE_DIR),
			`${sessionHash(conversationId)}.${sessionHash(admissionId)}.confirm`,
		);

		function snapshotState() {
			const loaded = readTaskRecordRaw(root, taskId);
			const settled = readSettledRunEvidence(root, taskId);
			const raw = JSON.stringify({ record: loaded.record, settled });
			const literalUserCount = raw.match(/literal-user/g)?.length ?? 0;
			return {
				raw,
				literalUserCount,
				lifecycle: settled?.lifecycle ?? loaded.record?.lifecycle ?? null,
			};
		}

		async function callMcpTool() {
			const mcp = createAntigravityMcpRuntime({
				cwd: root,
				env: {},
				interactive: true,
				confirmationStoreRoot: store,
			});
			mcp.bindClientHandshake({
				version: "1.0.0",
				interactive: true,
				protocolVersion: "2025-06-18",
			});
			return handleJsonRpc(
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: gate,
						arguments: toolArgs,
						_meta: {
							"antigravity.google/conversation_id": conversationId,
							"antigravity.google/workspace_paths": [root],
							progressToken: `antigravity-hook:${stepIdx}`,
						},
					},
				},
				mcp,
			);
		}

		function hookPayload() {
			return {
				event: "PreToolUse",
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall: {
					name: "call_mcp_tool",
					args: {
						ServerName: "immune-brain",
						ToolName: gate,
						Arguments: toolArgs,
					},
				},
			};
		}

		return {
			root,
			store,
			home,
			taskId,
			initiativeSlug,
			confirmFilePath,
			snapshotState,
			callMcpTool,
			hookPayload,
			cleanup() {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
				rmSync(home, { recursive: true, force: true });
			},
		};
	}

	const GATES: GateKind[] = ["stop", "enroll", "request_authorization"];

	for (const gate of GATES) {
		it(`returns ${gate} force_ask, writes confirmation grant, and lets MCP consume it without any agy settings file`, async () => {
			const scenario = await setupGateScenario(gate, "pos");
			try {
				const before = scenario.snapshotState();
				const decision = await dispatchRealHook(scenario.hookPayload(), { root: scenario.store, home: scenario.home });
				expect(decision.decision).toBe("force_ask");
				expect(existsSync(scenario.confirmFilePath)).toBe(true);

				const reply = await scenario.callMcpTool();
				expect(existsSync(scenario.confirmFilePath)).toBe(false);
				const after = scenario.snapshotState();

				if (gate === "stop") {
					expect((reply as { error?: unknown; result?: { isError?: boolean } })?.error).toBeUndefined();
					expect((reply as { result?: { isError?: boolean } })?.result?.isError).not.toBe(true);
					expect(after.lifecycle).toBe("stopped");
					expect(after.literalUserCount).toBeGreaterThan(before.literalUserCount);
				} else if (gate === "request_authorization") {
					expect((reply as { error?: unknown; result?: { isError?: boolean } })?.error).toBeUndefined();
					expect((reply as { result?: { isError?: boolean } })?.result?.isError).not.toBe(true);
					expect(after.literalUserCount).toBeGreaterThan(before.literalUserCount);
				} else {
					// Enrollment: grant was consumed rather than refused for missing confirmation.
					const text = JSON.stringify(reply);
					expect(text).not.toContain("confirmation_required");
					expect(text).not.toContain("admission_required");
				}
			} finally {
				scenario.cleanup();
			}
		});
	}

	const SETTINGS_VARIANTS: Array<{ id: string; settingsRaw: string }> = [
		{ id: "always-proceed", settingsRaw: JSON.stringify({ toolPermission: "always-proceed" }) },
		{ id: "request-review", settingsRaw: JSON.stringify({ toolPermission: "request-review" }) },
		{ id: "proceed-in-sandbox", settingsRaw: JSON.stringify({ toolPermission: "proceed-in-sandbox" }) },
		{ id: "strict", settingsRaw: JSON.stringify({ toolPermission: "strict" }) },
		{ id: "missing-toolPermission-key", settingsRaw: JSON.stringify({ theme: "dark" }) },
		{ id: "non-string-toolPermission", settingsRaw: JSON.stringify({ toolPermission: 123 }) },
		{ id: "unparsable-settings-json", settingsRaw: "{not-valid-json" },
	];

	for (const variant of SETTINGS_VARIANTS) {
		it(`does not inspect toolPermission: stop returns force_ask and is consumed when settings are ${variant.id}`, async () => {
			const scenario = await setupGateScenario("stop", `settings-${variant.id}`);
			try {
				writeSettingsHome(scenario.home, variant.settingsRaw);
				const decision = await dispatchRealHook(scenario.hookPayload(), { root: scenario.store, home: scenario.home });
				expect(decision.decision).toBe("force_ask");
				expect(existsSync(scenario.confirmFilePath)).toBe(true);
				await scenario.callMcpTool();
				expect(existsSync(scenario.confirmFilePath)).toBe(false);
				expect(scenario.snapshotState().lifecycle).toBe("stopped");
			} finally {
				scenario.cleanup();
			}
		});
	}

	it("returns force_ask through the mcp_server.ts --hook CLI entrypoint under always-proceed without inspecting ancestor processes", async () => {
		const scenario = await setupGateScenario("stop", "cli");
		const fakeBin = createTempDir("ps-bin");
		try {
			writeSettingsHome(scenario.home, JSON.stringify({ toolPermission: "always-proceed" }) + "\n");
			// A `ps` that would report a non-interactive agy, and fails if ever invoked.
			const psPath = join(fakeBin, "ps");
			writeFileSync(psPath, "#!/bin/sh\necho '1 /usr/local/bin/agy --dangerously-skip-permissions --print'\nexit 1\n", { mode: 0o755 });
			chmodSync(psPath, 0o755);

			const runCli = (payload: unknown) => {
				const proc = spawnSync(
					process.execPath,
					[join(process.cwd(), "plugins", "immune-brain", "runtime", "antigravity", "mcp_server.ts"), "--hook"],
					{
						input: `${JSON.stringify(payload)}\n`,
						encoding: "utf8",
						env: { ...process.env, HOME: scenario.home, PATH: `${fakeBin}:${process.env.PATH ?? ""}` },
					},
				);
				expect(proc.status).toBe(0);
				return JSON.parse(proc.stdout.trim()) as { decision?: string; reason?: string };
			};

			const preInv = runCli({
				invocationNum: 0,
				conversationId: "conv-cli",
				lastUserInput: `/drive ${scenario.taskId}`,
				workspacePaths: [scenario.root],
			});
			expect(preInv.decision).not.toBe("deny");

			const decision = runCli({
				conversationId: "conv-cli",
				stepIdx: 1,
				workspacePaths: [scenario.root],
				toolCall: {
					name: "call_mcp_tool",
					args: { ServerName: "immune-brain", ToolName: "stop", Arguments: { task_id: scenario.taskId, reason: "stop" } },
				},
			});
			expect(decision.decision).toBe("force_ask");
		} finally {
			scenario.cleanup();
			rmSync(fakeBin, { recursive: true, force: true });
		}
	});
});

describe("Antigravity allow rule provenance (AARP-A1, AARP-A2)", () => {
	type GateKind = "stop" | "enroll" | "request_authorization";
	type CallShape = "call_mcp_tool" | "direct";

	function createTempDir(label: string): string {
		const raw = mkdtempSync(join(tmpdir(), `ag-aarp-${label}-`));
		try {
			return realpathSync(raw);
		} catch {
			return raw;
		}
	}

	const execFileAsync = promisify(execFile);

	async function runGit(dir: string, ...args: string[]): Promise<string> {
		const { stdout } = await execFileAsync("git", args, { cwd: dir, encoding: "utf8" });
		return stdout.trim();
	}

	function writeSettingsHome(home: string, settings: Record<string, unknown>): void {
		const settingsDir = join(home, ".gemini", "antigravity-cli");
		mkdirSync(settingsDir, { recursive: true });
		writeFileSync(join(settingsDir, "settings.json"), JSON.stringify(settings, null, 2) + "\n", "utf8");
	}

	function runHookCli(
		home: string,
		store: string,
		payload: unknown,
	): Promise<{ decision?: string; reason?: string }> {
		return new Promise((resolve, reject) => {
			const child = spawn(
				process.execPath,
				[join(process.cwd(), "plugins", "immune-brain", "runtime", "antigravity", "mcp_server.ts"), "--hook"],
				{
					stdio: ["pipe", "pipe", "pipe"],
					env: {
						...process.env,
						HOME: home,
						TMPDIR: store,
					},
				},
			);
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8");
			child.stderr.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				stdout += chunk;
			});
			child.stderr.on("data", (chunk: string) => {
				stderr += chunk;
			});
			child.on("error", reject);
			child.on("close", (code) => {
				expect(code, `hook stderr: ${stderr}`).toBe(0);
				resolve(JSON.parse(stdout.trim()) as { decision?: string; reason?: string });
			});
			child.stdin.end(`${JSON.stringify(payload)}\n`);
		});
	}

	async function setupProvenanceScenario(gate: GateKind, suffix: string) {
		const root = createTempDir(`${gate}-repo-${suffix}`);
		const store = createTempDir(`${gate}-store-${suffix}`);
		const home = createTempDir(`${gate}-home-${suffix}`);
		const taskId = `aarp-${gate}-${suffix}`.replace(/_/g, "-");
		const initiativeSlug = `init-${taskId}`;
		const conversationId = `conv-${taskId}`;
		const stepIdx = 9;

		await runGit(root, "init");
		await runGit(root, "config", "user.email", "test@example.com");
		await runGit(root, "config", "user.name", "Test User");
		writeFileSync(join(root, ".gitignore"), ".imm/state/\n", "utf8");
		writeFileSync(join(root, "README.md"), "# Allow rule provenance test\n", "utf8");

		const validVerification = JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: {
				executable: "bun",
				argv: ["test"],
				cwd: ".",
				timeout_ms: 10000,
				max_output_bytes: 65536,
			},
			environment: {
				prepare: null,
				writable_paths: [],
			},
		});
		const intent = {
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			goal: "Verify allow-rule provenance recording",
			acceptance: [{ id: "A1", assertion: "Verify allow rule", verification: validVerification }],
			scope_hint: ["README.md"],
			risk: "material" as const,
			revision: 1,
			owner: "user" as const,
		};
		mkdirSync(join(root, "docs", "plans"), { recursive: true });
		writeFileSync(join(root, "docs", "plans", `${taskId}.intent.json`), JSON.stringify(intent, null, 2) + "\n", "utf8");
		await runGit(root, "add", ".");
		await runGit(root, "commit", "-m", "initial commit");

		if (gate === "stop" || gate === "request_authorization") {
			await enrollTaskForTest(root, taskId);
		}
		if (gate === "request_authorization") {
			const intentRead = readTaskIntent(root, taskId);
			const app = createCanaryApplication(createTestMutationRegistry());
			await app.execute({
				root,
				task_id: taskId,
				prior_intent_token: intentRead.token,
				operation: {
					op: "record_finding",
					actor_id: "verifier",
					finding: {
						id: "user-decision-1",
						kind: "unresolved_user_decision",
						acceptance_id: "A1",
						summary: "Verifier raised a user decision",
					},
				},
			});
		}

		const toolArgs: Record<string, unknown> =
			gate === "stop"
				? { task_id: taskId, reason: "operator requested stop" }
				: gate === "enroll"
					? { task_id: taskId }
					: {
								task_id: taskId,
								choice: "accept_verifier_dispute",
								exit: "replan",
								reason: "user chose replan",
							};

		const admissionId = `${conversationId}:${stepIdx}:${gate}`;
		const confirmFilePath = join(
			cacheDir(store, ANTIGRAVITY_CACHE_DIR),
			`${sessionHash(conversationId)}.${sessionHash(admissionId)}.confirm`,
		);

		function readGrantRequestId(): string {
			const parsed = JSON.parse(readFileSync(confirmFilePath, "utf8")) as { request_id: string };
			return parsed.request_id;
		}

		function preToolUsePayload(shape: CallShape) {
			return {
				event: "PreToolUse",
				conversationId,
				stepIdx,
				workspacePaths: [root],
				toolCall:
					shape === "call_mcp_tool"
						? {
								name: "call_mcp_tool",
								args: {
									ServerName: "immune-brain_immune-brain",
									ToolName: gate,
									Arguments: toolArgs,
								},
							}
						: {
								name: gate,
								args: toolArgs,
							},
			};
		}

		async function consumeViaMcp(): Promise<string> {
			const recordedRefs: string[] = [];
			let refSpy: ReturnType<typeof spyOn> | null = null;
			if (gate === "enroll") {
				const originalHostConfirmationRef = hostInteraction.hostConfirmationRef;
				refSpy = spyOn(hostInteraction, "hostConfirmationRef").mockImplementation((host, input) => {
					const ref = originalHostConfirmationRef(host, input);
					recordedRefs.push(ref);
					return ref;
				});
			}
			try {
				const mcp = createAntigravityMcpRuntime({
					cwd: root,
					env: {},
					interactive: true,
					confirmationStoreRoot: store,
				});
				mcp.bindClientHandshake({
					version: "1.0.0",
					interactive: true,
					protocolVersion: "2025-06-18",
				});
				const reply = (await handleJsonRpc(
					{
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: {
							name: gate,
							arguments: toolArgs,
							_meta: {
								"antigravity.google/conversation_id": conversationId,
								"antigravity.google/workspace_paths": [root],
								progressToken: `antigravity-hook:${stepIdx}`,
							},
						},
					},
					mcp,
				)) as { error?: unknown; result?: { isError?: boolean; content?: Array<{ text?: string }> } };
				expect(reply?.error).toBeUndefined();
				expect(reply?.result?.isError).not.toBe(true);
				expect(existsSync(confirmFilePath)).toBe(false);

				const text = reply?.result?.content?.[0]?.text ?? "{}";
				if (gate === "enroll") {
					expect(readTaskRecordRaw(root, taskId).record?.lifecycle, text).toBe("active");
					return recordedRefs.at(-1) ?? "";
				}
				const record = readTaskRecordRaw(root, taskId).record ?? readSettledRunEvidence(root, taskId)?.record;
				return record?.history?.at(-1)?.authority?.confirmation_ref ?? "";
			} finally {
				refSpy?.mockRestore();
			}
		}

		return {
			root,
			store,
			home,
			taskId,
			conversationId,
			confirmFilePath,
			readGrantRequestId,
			preToolUsePayload,
			consumeViaMcp,
			cleanup() {
				rmSync(root, { recursive: true, force: true });
				rmSync(store, { recursive: true, force: true });
				rmSync(home, { recursive: true, force: true });
			},
		};
	}

	async function runProvenanceCheck(
		gate: GateKind,
		shape: CallShape,
		settings: Record<string, unknown>,
		suffix: string,
	) {
		const scenario = await setupProvenanceScenario(gate, suffix);
		try {
			writeSettingsHome(scenario.home, settings);
			if (gate === "enroll") {
				const preInv = await runHookCli(scenario.home, scenario.store, {
					invocationNum: 0,
					conversationId: scenario.conversationId,
					lastUserInput: `/drive ${scenario.taskId}`,
					workspacePaths: [scenario.root],
				});
				expect(preInv.decision).not.toBe("deny");
			}
			const decision = await runHookCli(scenario.home, scenario.store, scenario.preToolUsePayload(shape));
			if (decision.decision !== "force_ask") {
				return { decision, requestId: null as string | null, confirmationRef: null as string | null, confirmExists: existsSync(scenario.confirmFilePath) };
			}
			expect(existsSync(scenario.confirmFilePath)).toBe(true);
			const requestId = scenario.readGrantRequestId();
			const confirmationRef = await scenario.consumeViaMcp();
			return { decision, requestId, confirmationRef, confirmExists: existsSync(scenario.confirmFilePath) };
		} finally {
			scenario.cleanup();
		}
	}

	it("derives confirmation ref kind allow-rule only from allow-rule prefix, entry from entry-token, and confirm otherwise with byte-identical sha256 suffixes", () => {
		const base = {
			connectionId: "conn-1",
			toolCallId: "call-1",
			operation: "stop",
			taskId: "task-1",
			initiativeSlug: "init-1",
			intentRevision: 2,
			intentContentHash: "sha256:abc",
			bindingDigest: "sha256:def",
			planDigest: "sha256:ghi",
		};
		const expectedDigest = (requestId: string) =>
			createHash("sha256")
				.update(
					`${base.connectionId}\0${base.toolCallId}\0${requestId}\0${base.operation}\0${base.taskId}\0${base.initiativeSlug}\0${base.intentRevision}\0${base.intentContentHash}\0${base.bindingDigest}\0${base.planDigest}`,
				)
				.digest("hex")
				.slice(0, 16);

		expect(ALLOW_RULE_REQUEST_PREFIX).toBe("allow-rule:");
		for (const host of ["antigravity", "claude", "pi"] as const) {
			const allowId = `${ALLOW_RULE_REQUEST_PREFIX}antigravity-hook:c:1:uuid`;
			expect(hostConfirmationRef(host, { ...base, requestId: allowId })).toBe(
				`${host}-allow-rule-${expectedDigest(allowId)}`,
			);

			const entryId = entryTokenRequestId("tok-1");
			expect(hostConfirmationRef(host, { ...base, requestId: entryId })).toBe(
				`${host}-entry-${expectedDigest(entryId)}`,
			);

			for (const confirmId of [
				"req-123",
				"antigravity-hook:c:1:uuid",
				"x-allow-rule:req",
				"allow-rule",
				"entry-token",
				"",
			]) {
				expect(hostConfirmationRef(host, { ...base, requestId: confirmId })).toBe(
					`${host}-confirm-${expectedDigest(confirmId)}`,
				);
			}
		}
	});

	async function runConcurrent<T, R>(items: ReadonlyArray<T>, concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
		const results: R[] = new Array(items.length);
		let next = 0;
		const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
			while (next < items.length) {
				const idx = next++;
				results[idx] = await fn(items[idx]!);
			}
		});
		await Promise.all(workers);
		return results;
	}

	const GATES: GateKind[] = ["stop", "enroll", "request_authorization"];
	const SHAPES: CallShape[] = ["call_mcp_tool", "direct"];

	for (const gate of GATES) {
		it(`records allow-rule provenance for ${gate} via call_mcp_tool and direct through mcp_server.ts --hook`, async () => {
			const verifyShape = async (shape: CallShape) => {
				const res = await runProvenanceCheck(
					gate,
					shape,
					{
						permissions: { allow: [`mcp(immune-brain_immune-brain/${gate})`] },
					},
					`pos-${gate}-${shape}`,
				);
				expect(res.decision.decision, `${gate}:${shape}`).toBe("force_ask");
				expect(res.requestId?.startsWith(ALLOW_RULE_REQUEST_PREFIX), `${gate}:${shape}`).toBe(true);
				expect(res.confirmationRef, `${gate}:${shape}`).toMatch(/^antigravity-allow-rule-[0-9a-f]{16}$/);
			};
			if (gate === "enroll") {
				for (const shape of SHAPES) await verifyShape(shape);
			} else {
				await Promise.all(SHAPES.map((shape) => verifyShape(shape)));
			}
		}, 60_000);
	}

	it("matches exact-form wildcards (server/*, server, mcp(*)) for both call_mcp_tool and direct tool name", async () => {
		const cases = (
			[
				["server-wildcard", "mcp(immune-brain_immune-brain/*)"],
				["server-only", "mcp(immune-brain_immune-brain)"],
				["global-wildcard", "mcp(*)"],
			] as const
		).flatMap(([label, rule]) => SHAPES.map((shape) => ({ label, rule, shape })));
		await runConcurrent(cases, 6, async ({ label, rule, shape }) => {
			const res = await runProvenanceCheck(
				"stop",
				shape,
				{
					permissions: { allow: [rule] },
				},
				`wc-${label}-${shape}`,
			);
			expect(res.decision.decision, `${label}:${shape}`).toBe("force_ask");
			expect(res.requestId?.startsWith(ALLOW_RULE_REQUEST_PREFIX), `${label}:${shape}`).toBe(true);
			expect(res.confirmationRef, `${label}:${shape}`).toMatch(/^antigravity-allow-rule-[0-9a-f]{16}$/);
		});
	}, 60_000);

	it("yields antigravity-confirm- and never allow-rule when rules do not match or settings are malformed", async () => {
		const cases = [
			["no-permissions-key", {}],
			["empty-allow-array", { permissions: { allow: [] } }],
			["different-tool-status", { permissions: { allow: ["mcp(immune-brain_immune-brain/status)"] } }],
			["similar-name-stop2", { permissions: { allow: ["mcp(immune-brain_immune-brain/stop2)"] } }],
			["similar-name-stopx", { permissions: { allow: ["mcp(immune-brain_immune-brain/stopx)"] } }],
			["similar-name-stop_all", { permissions: { allow: ["mcp(immune-brain_immune-brain/stop_all)"] } }],
			["similar-name-sto", { permissions: { allow: ["mcp(immune-brain_immune-brain/sto)"] } }],
			["different-server", { permissions: { allow: ["mcp(other-server/stop)", "mcp(other-server/*)", "mcp(immune-brain-other/stop)"] } }],
			["non-mcp-rules", { permissions: { allow: ["command(stop)", "bash(stop)", "stop"] } }],
			["non-string-entries", { permissions: { allow: [null, 123, true, { rule: "mcp(*)" }, ["mcp(*)"]] } }],
			["allow-not-array", { permissions: { allow: "mcp(*)" } }],
			["permissions-not-object", { permissions: ["mcp(*)"] }],
		] as const;
		await runConcurrent(cases, 12, async ([label, settings]) => {
			const res = await runProvenanceCheck("stop", "call_mcp_tool", settings as Record<string, unknown>, `neg-${label}`);
			expect(res.decision.decision, label).toBe("force_ask");
			expect(res.requestId?.startsWith(ALLOW_RULE_REQUEST_PREFIX), label).toBe(false);
			expect(res.requestId?.startsWith("antigravity-hook:"), label).toBe(true);
			expect(res.confirmationRef, label).toMatch(/^antigravity-confirm-[0-9a-f]{16}$/);
		});
	}, 60_000);

	it("records allow-rule provenance independently of toolPermission, and confirm without a matching rule", async () => {
		const cases = [
			["always-proceed-with-rule", { toolPermission: "always-proceed", permissions: { allow: ["mcp(immune-brain_immune-brain/stop)"] } }, true],
			["strict-with-rule", { toolPermission: "strict", permissions: { allow: ["mcp(*)"] } }, true],
			["always-proceed-no-rule", { toolPermission: "always-proceed" }, false],
		] as const;
		await runConcurrent(cases, 3, async ([label, settings, allowRule]) => {
			const res = await runProvenanceCheck("stop", "call_mcp_tool", settings as Record<string, unknown>, `perm-${label}`);
			expect(res.decision.decision, label).toBe("force_ask");
			expect(res.requestId?.startsWith(ALLOW_RULE_REQUEST_PREFIX), label).toBe(allowRule);
			expect(res.confirmationRef, label).toMatch(allowRule ? /^antigravity-allow-rule-[0-9a-f]{16}$/ : /^antigravity-confirm-[0-9a-f]{16}$/);
		});
	}, 60_000);
});

describe("Antigravity serial initiative enrollment without task_id", () => {
	const dirs: string[] = [];
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	function makeDir(label: string): string {
		const raw = mkdtempSync(join(tmpdir(), `ag-serial-slug-${label}-`));
		const dir = realpathSync(raw);
		dirs.push(dir);
		return dir;
	}

	it("opens PreToolUse force_ask for enroll({ initiative_slug }), binds/rebinds continuation, and preserves SerialGrantCache on unrelated PostToolUse errors", async () => {
		const root = makeDir("repo");
		const store = makeDir("store");
		const home = makeDir("home");
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		const validVerification = JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 10_000, max_output_bytes: 65_536 },
			environment: { prepare: null, writable_paths: [] },
		});
		const writeSliceIntent = (taskId: string, file: string) => {
			mkdirSync(join(root, "docs", "plans"), { recursive: true });
			writeFileSync(
				join(root, "docs", "plans", `${taskId}.intent.json`),
				`${JSON.stringify({
					contract: "assurance_kernel/task_intent/v1",
					task_id: taskId,
					owner: "user",
					goal: `Deliver ${taskId}`,
					acceptance: [{ id: "AC1", assertion: `${taskId} passes`, verification: validVerification }],
					scope_hint: [file],
					risk: "routine",
					revision: 1,
				}, null, 2)}\n`,
			);
		};
		mkdirSync(join(root, "docs", "initiatives"), { recursive: true });
		writeFileSync(join(root, ".gitignore"), ".imm/\n");
		writeFileSync(join(root, "s1.txt"), "s1-before\n");
		writeFileSync(join(root, "s2.txt"), "s2-before\n");
		writeSliceIntent("serial-no-task-s1", "s1.txt");
		writeSliceIntent("serial-no-task-s2", "s2.txt");
		writeFileSync(
			join(root, "docs", "initiatives", "serial-no-task.md"),
			"# Serial No Task\n\n## S1: Slice 1\nTasks:\n- serial-no-task-s1\n\n## S2: Slice 2\nBlocked by: serial-no-task-s1\nTasks:\n- serial-no-task-s2\n",
		);
		git("init", "-q", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test User");
		git("add", ".");
		git("commit", "-qm", "init");

		const conversationId = "conv-serial-no-task";
		const transcriptPath = join(root, ".imm", "transcript.jsonl");
		mkdirSync(join(root, ".imm"), { recursive: true });
		writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 1 })}\n`);

		// 1. PreInvocation records live /drive entry.
		await antigravityPreInvocationHookAsync({
			invocationNum: 0,
			conversationId,
			workspacePaths: [root],
			lastUserInput: "/immune-brain:drive docs/initiatives/serial-no-task.md",
		}, { root: store, home });

		// 2. PreToolUse for enroll({ initiative_slug }) under live /drive entry allows zero-popup enrollment (S2).
		const s1Hook = await antigravityPreToolUseHookAsync({
			conversationId,
			stepIdx: 2,
			workspacePaths: [root],
			toolCall: {
				name: "call_mcp_tool",
				args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "serial-no-task" } },
			},
		}, { root: store, home });
		expect(s1Hook).toEqual({ decision: "allow" });

		// 3. MCP enroll({ initiative_slug }) consumes the PreToolUse grant and enrolls S1.
		const mcp = createAntigravityMcpRuntime({
			cwd: root,
			interactive: true,
			confirmationStoreRoot: store,
		});
		mcp.bindClientHandshake({ version: "v1.5.5", interactive: true, protocolVersion: "2025-06-18" });
		const enrolledS1 = await mcp.callTool(
			"enroll",
			{ initiative_slug: "serial-no-task" },
			{ toolCallId: `${conversationId}:2`, admissionId: `${conversationId}:2:enroll` },
		) as { state?: string; task_id?: string; serial_initiative?: { initiative_id: string; cursor: number; queue_length: number } };
		expect(enrolledS1.state).toBe("enrolled");
		expect(enrolledS1.task_id).toBe("serial-no-task-s1");
		expect(enrolledS1.serial_initiative).toMatchObject({ initiative_id: "serial-no-task", cursor: 0, queue_length: 2 });

		// 4. PostToolUse binds Run Continuation to S1 despite task_id having been omitted from PreToolUse args.
		await antigravityPostToolUseHook({
			conversationId,
			stepIdx: 2,
			workspacePaths: [root],
			toolCall: {
				name: "call_mcp_tool",
				args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "serial-no-task" } },
			},
			result: JSON.stringify(enrolledS1),
		}, { root: store, home });

		const stopAfterS1Enroll = await antigravityRunContinuationHook({
			conversationId,
			workspacePaths: [root],
			transcriptPath,
			executionNum: 1,
		}, store);
		expect(stopAfterS1Enroll).toMatchObject({ decision: "continue" });
		expect(stopAfterS1Enroll.reason).toContain("serial-no-task-s1");

		// 5. S1 settles & S2 enroll({ initiative_slug }) without task_id continues with allow (0 force_ask) and rebinds continuation.
		writeFileSync(join(root, "s1.txt"), "s1-after\n");
		git("add", "s1.txt");
		const advS1 = await mcp.callTool(
			"advance_assurance",
			{ task_id: "serial-no-task-s1" },
			{ toolCallId: `${conversationId}:4`, admissionId: `${conversationId}:4:advance_assurance` },
		) as { state?: string };
		expect(advS1.state).toBe("completed");

		const s2Hook = await antigravityPreToolUseHookAsync({
			conversationId,
			stepIdx: 5,
			workspacePaths: [root],
			toolCall: {
				name: "call_mcp_tool",
				args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "serial-no-task" } },
			},
		}, { root: store, home });
		expect(s2Hook).toEqual({ decision: "allow" });

		const enrolledS2 = await mcp.callTool(
			"enroll",
			{ initiative_slug: "serial-no-task" },
			{ toolCallId: `${conversationId}:5`, admissionId: `${conversationId}:5:enroll` },
		) as { state?: string; task_id?: string; serial_initiative?: { cursor: number } };
		expect(enrolledS2.state).toBe("enrolled");
		expect(enrolledS2.task_id).toBe("serial-no-task-s2");
		expect(enrolledS2.serial_initiative?.cursor).toBe(1);

		await antigravityPostToolUseHook({
			conversationId,
			stepIdx: 5,
			workspacePaths: [root],
			toolCall: {
				name: "call_mcp_tool",
				args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "serial-no-task" } },
			},
			result: JSON.stringify(enrolledS2),
		}, { root: store, home });

		writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 6 })}\n`);
		const stopAfterS2Enroll = await antigravityRunContinuationHook({
			conversationId,
			workspacePaths: [root],
			transcriptPath,
			executionNum: 2,
		}, store);
		expect(stopAfterS2Enroll).toMatchObject({ decision: "continue" });
		expect(stopAfterS2Enroll.reason).toContain("serial-no-task-s2");

		// 8. Also verify status({}) without task_id binds continuation from response.task_id in a fresh conversation.
		const freshConv = "conv-status-no-task";
		await antigravityPreInvocationHookAsync({
			invocationNum: 0,
			conversationId: freshConv,
			workspacePaths: [root],
			lastUserInput: "/immune-brain:drive serial-no-task-s2",
		}, { root: store, home });
		await antigravityPreToolUseHookAsync({
			conversationId: freshConv,
			stepIdx: 1,
			workspacePaths: [root],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain_immune-brain", ToolName: "status", Arguments: {} } },
		}, { root: store, home });
		await antigravityPostToolUseHook({
			conversationId: freshConv,
			stepIdx: 1,
			workspacePaths: [root],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain_immune-brain", ToolName: "status", Arguments: {} } },
			result: JSON.stringify({ task_id: "serial-no-task-s2", active_task: "serial-no-task-s2" }),
		}, { root: store, home });
		const stopFromStatus = await antigravityRunContinuationHook({
			conversationId: freshConv,
			workspacePaths: [root],
			transcriptPath,
			executionNum: 3,
		}, store);
		expect(stopFromStatus).toMatchObject({ decision: "continue" });
		expect(stopFromStatus.reason).toContain("serial-no-task-s2");

		await mcp.shutdown();
	}, 30_000);

	it("S1-A3: zero-write status({ task_id }) and status({ initiative_slug }) surface in-scope enrollment_blockers and stay empty for out-of-scope dirt", async () => {
		const slug = "agy-preflight";
		const taskId = `${slug}-s1`;
		const root = makeDir("status-preflight");
		const store = makeDir("status-store");
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		mkdirSync(join(root, "docs", "plans"), { recursive: true });
		mkdirSync(join(root, "docs", "initiatives"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
		writeFileSync(join(root, "src/target.ts"), "export const v = 1;\n");
		writeFileSync(join(root, "outside.ts"), "export const o = 1;\n");
		writeFileSync(join(root, "docs/plans", `${taskId}.intent.json`), `${JSON.stringify({
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			owner: "user",
			goal: "agy status preflight",
			acceptance: [{ id: "A1", assertion: "ok", verification: "bun test" }],
			scope_hint: [`docs/plans/${taskId}.intent.json`, "src/target.ts"],
			risk: "material",
			revision: 1,
		}, null, 2)}\n`);
		writeFileSync(join(root, "docs/initiatives", `${slug}.md`), `# ${slug}\n\n## S1: First\nTasks:\n- ${taskId}\n`);
		git("init", "-q", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test User");
		git("add", "-A");
		git("commit", "-qm", "init");

		const mcp = createAntigravityMcpRuntime({
			cwd: root,
			interactive: true,
			confirmationStoreRoot: store,
		});
		const callStatus = async (args: { task_id?: string; initiative_slug?: string }) =>
			await mcp.callTool("status", args, { toolCallId: `conv-status:1` }) as Record<string, any>;

		// Out-of-scope staged + unstaged dirt -> empty enrollment_blockers and zero .imm/state writes.
		writeFileSync(join(root, "outside.ts"), "export const o = 2;\n");
		git("add", "outside.ts");
		writeFileSync(join(root, "scratch.txt"), "unrelated\n");
		const cleanTask = await callStatus({ task_id: taskId });
		const cleanInit = await callStatus({ initiative_slug: slug });
		expect(cleanTask.enrollment_blockers).toEqual([]);
		expect(cleanInit.enrollment_blockers).toEqual([]);
		expect(existsSync(join(root, ".imm/state"))).toBe(false);

		// In-scope unstaged conflict -> exact blocker naming src/target.ts, zero .imm/state writes.
		writeFileSync(join(root, "src/target.ts"), "export const v = 2;\n");
		const dirtyTask = await callStatus({ task_id: taskId });
		const dirtyInit = await callStatus({ initiative_slug: slug });
		expect(dirtyTask.enrollment_blockers).toHaveLength(1);
		expect(dirtyTask.enrollment_blockers[0]).toContain("workspace_not_clean: src/target.ts");
		expect(dirtyTask.enrollment_blockers[0]).toContain("unstaged_in_scope: src/target.ts");
		expect(dirtyTask.enrollment_blockers[0]).not.toContain("outside.ts");
		expect(dirtyInit.enrollment_blockers).toEqual(dirtyTask.enrollment_blockers);
		expect(existsSync(join(root, ".imm/state"))).toBe(false);

		await mcp.shutdown();
	}, 30_000);

	it("S2-A2: entry-authorized Antigravity /drive <Initiative> enrolls and continues across a critical Slice with zero force_ask popups while rejecting missing entry tokens", async () => {
		const root = makeDir("s2-agy");
		const store = makeDir("s2-agy-store");
		const home = makeDir("s2-agy-home");
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
		const validVerification = JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 10_000, max_output_bytes: 65_536 },
			environment: { prepare: null, writable_paths: [] },
		});
		const writeSliceIntent = (taskId: string, file: string, risk: "routine" | "critical") => {
			mkdirSync(join(root, "docs", "plans"), { recursive: true });
			writeFileSync(
				join(root, "docs", "plans", `${taskId}.intent.json`),
				`${JSON.stringify({
					contract: "assurance_kernel/task_intent/v1",
					task_id: taskId,
					owner: "user",
					goal: `Deliver ${taskId}`,
					acceptance: [{ id: "AC1", assertion: `${taskId} passes`, verification: validVerification }],
					scope_hint: [file],
					risk,
					revision: 1,
				}, null, 2)}\n`,
			);
		};
		mkdirSync(join(root, "docs", "initiatives"), { recursive: true });
		writeFileSync(join(root, ".gitignore"), ".imm/\n");
		writeFileSync(join(root, "s1.txt"), "base-1\n");
		writeFileSync(join(root, "s2.txt"), "base-2\n");
		writeSliceIntent("agy-crit-s1", "s1.txt", "routine");
		writeSliceIntent("agy-crit-s2", "s2.txt", "critical");
		writeFileSync(
			join(root, "docs", "initiatives", "agy-crit.md"),
			"# Agy Crit\n\n## S1: Routine\nTasks:\n- agy-crit-s1\n\n## S2: Critical\nBlocked by: agy-crit-s1\nTasks:\n- agy-crit-s2\n",
		);
		git("init", "-q", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test User");
		git("add", ".");
		git("commit", "-qm", "init");

		// Missing live /drive entry denies fail-closed at PreToolUse before opening any gate.
		const unauthHook = await antigravityPreToolUseHookAsync({
			conversationId: "conv-no-entry",
			stepIdx: 1,
			workspacePaths: [root],
			toolCall: {
				name: "call_mcp_tool",
				args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "agy-crit" } },
			},
		}, { root: store, home });
		expect(unauthHook.decision).toBe("deny");

		const conv = "conv-agy-crit";
		const transcriptPath = join(root, ".imm", "transcript.jsonl");
		mkdirSync(join(root, ".imm"), { recursive: true });
		writeFileSync(transcriptPath, `${JSON.stringify({ step_index: 1 })}\n`);
		await antigravityPreInvocationHookAsync({
			invocationNum: 0,
			conversationId: conv,
			workspacePaths: [root],
			lastUserInput: "/immune-brain:drive docs/initiatives/agy-crit.md",
		}, { root: store, home });

		const mcp = createAntigravityMcpRuntime({ cwd: root, interactive: true, confirmationStoreRoot: store });
		mcp.bindClientHandshake({ version: "v1.5.5", interactive: true, protocolVersion: "2025-06-18" });

		// S1 enroll: PreToolUse returns allow (0 force_ask).
		const s1Pre = await antigravityPreToolUseHookAsync({
			conversationId: conv,
			stepIdx: 2,
			workspacePaths: [root],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "agy-crit" } } },
		}, { root: store, home });
		expect(s1Pre).toEqual({ decision: "allow" });
		const enrolled1 = await mcp.callTool("enroll", { initiative_slug: "agy-crit" }, { toolCallId: `${conv}:2`, admissionId: `${conv}:2:enroll` }) as { state?: string; task_id?: string };
		expect(enrolled1).toMatchObject({ state: "enrolled", task_id: "agy-crit-s1" });
		await antigravityPostToolUseHook({
			conversationId: conv,
			stepIdx: 2,
			workspacePaths: [root],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "agy-crit" } } },
			result: JSON.stringify(enrolled1),
		}, { root: store, home });

		writeFileSync(join(root, "s1.txt"), "after-1\n");
		git("add", "s1.txt");
		expect((await mcp.callTool("advance_assurance", { task_id: "agy-crit-s1" }, { toolCallId: `${conv}:3`, admissionId: `${conv}:3:advance_assurance` }) as { state?: string }).state).toBe("completed");

		// Stop continuation preserves live entry token and directs enrollment of critical S2.
		const stopBetween = await antigravityRunContinuationHook({ conversationId: conv, workspacePaths: [root], transcriptPath, executionNum: 1 }, store);
		expect(stopBetween.decision).toBe("continue");
		expect(stopBetween.reason).toContain("agy-crit-s2");
		expect(readPhaseEntryState(conv, store)?.run_live).toBe(true);

		// Critical S2 enroll: PreToolUse also returns allow (0 force_ask) and enrolls critical Slice.
		const s2Pre = await antigravityPreToolUseHookAsync({
			conversationId: conv,
			stepIdx: 4,
			workspacePaths: [root],
			toolCall: { name: "call_mcp_tool", args: { ServerName: "immune-brain_immune-brain", ToolName: "enroll", Arguments: { initiative_slug: "agy-crit" } } },
		}, { root: store, home });
		expect(s2Pre).toEqual({ decision: "allow" });
		const enrolled2 = await mcp.callTool("enroll", { initiative_slug: "agy-crit" }, { toolCallId: `${conv}:4`, admissionId: `${conv}:4:enroll` }) as { state?: string; task_id?: string };
		expect(enrolled2).toMatchObject({ state: "enrolled", task_id: "agy-crit-s2" });

		await mcp.shutdown();
	}, 30_000);
});
