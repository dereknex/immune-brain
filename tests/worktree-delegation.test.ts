import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { commitSettledDelivery } from "../plugins/immune-brain/runtime/assurance/workflow_autocommit";
import { antigravityPreToolUseHookAsync } from "../plugins/immune-brain/runtime/antigravity/lane_guard";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { runKernelGrantWorktreeCommand } from "../plugins/immune-brain/runtime/commands/kernel_command";
import { runGithubTrackerOperation } from "../plugins/immune-brain/runtime/github_issue_tracker";
import { verifyEnrollmentConfirmation } from "../plugins/immune-brain/runtime/kernel/enrollment_confirmation";
import { readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { KERNEL_DB_RELATIVE } from "../plugins/immune-brain/runtime/kernel/storage_paths";
import {
	assertPushAllowed,
	assertTrackerWriteAllowed,
	hasActiveWorktreeDelegation,
	IN_SESSION_AGENT_ENV_VARS,
	readWorktreeDelegation,
	WORKTREE_DELEGATION_CONTRACT,
	WorktreeDelegationFenceError,
} from "../plugins/immune-brain/runtime/kernel/worktree_delegation";

const BIN = resolve(import.meta.dir, "../plugins/immune-brain/bin/imm-kernel");
const FAKE_HERDR_DIR = resolve(import.meta.dir, "fixtures/fake-herdr");
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fakeReviewEnv(): Record<string, string | undefined> {
	const binDir = mkdtempSync(join(tmpdir(), "imm-fake-reviewer-"));
	roots.push(binDir);
	const piBin = join(binDir, "pi");
	writeFileSync(piBin, "#!/bin/sh\nexit 0\n");
	chmodSync(piBin, 0o755);
	const herdrState = join(binDir, "herdr-state.json");
	writeFileSync(herdrState, JSON.stringify({ protocol: 22, panes: {}, after_prompt: "idle" }));
	return {
		...cleanHostEnv(),
		HERDR_ENV: "1",
		HERDR_WORKSPACE_ID: "w-test",
		FAKE_HERDR_STATE: herdrState,
		PATH: `${binDir}:${FAKE_HERDR_DIR}:${process.env.PATH ?? ""}`,
	};
}

function cleanHostEnv(): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	for (const key of IN_SESSION_AGENT_ENV_VARS) delete env[key];
	return env;
}

function createSandboxRepo(options: { branch?: string; withIntent?: { taskId: string; risk: string; scopeHint?: string[] } } = {}): string {
	const root = mkdtempSync(join(tmpdir(), "imm-worktree-delegation-"));
	roots.push(root);
	const branch = options.branch ?? "feat/delegated-sandbox";
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
	git("init", "-q", "-b", branch);
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	git("config", "core.hooksPath", "/dev/null");
	mkdirSync(join(root, ".imm"), { recursive: true });
	appendFileSync(join(root, ".git/info/exclude"), ".imm/\n");
	writeFileSync(
		join(root, ".imm/config.json"),
		JSON.stringify({ contract: "immune_brain/project_config/v2", agents: { reviewer: "pi" }, review_verifier: "off" }),
	);
	writeFileSync(join(root, "README.md"), "fixture\n");
	mkdirSync(join(root, "src"), { recursive: true });
	writeFileSync(join(root, "src/app.ts"), "export const x = 1;\n");
	if (options.withIntent) {
		const { taskId, risk, scopeHint } = options.withIntent;
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		writeFileSync(
			join(root, `docs/plans/${taskId}.intent.json`),
			`${JSON.stringify({
				contract: "assurance_kernel/task_intent/v1",
				task_id: taskId,
				owner: "user",
				goal: `Deliver ${taskId}`,
				acceptance: [{
					id: "A1",
					assertion: "verification passes",
					verification: JSON.stringify({
						contract: "assurance_kernel/verification_descriptor/v2",
						command: { executable: "sh", argv: ["-c", "exit 0"], cwd: ".", timeout_ms: 10000, max_output_bytes: 4096 },
						environment: { prepare: null, writable_paths: [] },
					}),
				}],
				scope_hint: scopeHint ?? ["src"],
				risk,
				revision: 1,
			}, null, 2)}\n`,
		);
	}
	git("add", "-A");
	git("commit", "-qm", "initial fixture");
	return root;
}

describe("host-only imm-kernel grant-worktree delegation", () => {
	test("grants --unattended --no-push --no-tracker on non-default branch into git-ignored sqlite only", () => {
		const root = createSandboxRepo({ branch: "feat/unattended-node" });
		const res = runKernelGrantWorktreeCommand(
			["--unattended", "--no-push", "--no-tracker", "--actor", "orchestrator@host", "--json"],
			root,
			cleanHostEnv(),
		);
		expect(res.returncode).toBe(0);
		const parsed = JSON.parse(res.stdout);
		expect(parsed).toMatchObject({
			contract: WORKTREE_DELEGATION_CONTRACT,
			unattended: true,
			no_push: true,
			no_tracker: true,
			forced: false,
			actor: "orchestrator@host",
			branch: "feat/unattended-node",
		});
		expect(typeof parsed.lease_id).toBe("string");
		expect(typeof parsed.granted_at).toBe("string");
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(true);
		expect(hasActiveWorktreeDelegation(root)).toBe(true);
		expect(readWorktreeDelegation(root)).toMatchObject({
			unattended: true,
			no_push: true,
			no_tracker: true,
		});
		// Must not leave any git-tracked or untracked changes in working tree
		const status = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
		expect(status.trim()).toBe("");
	});

	test("refuses --unattended on default branches main and master unless --force is passed", () => {
		for (const defaultBranch of ["main", "master"]) {
			const root = createSandboxRepo({ branch: defaultBranch });
			const refused = runKernelGrantWorktreeCommand(["--unattended", "--json"], root, cleanHostEnv());
			expect(refused.returncode).toBe(1);
			expect(JSON.parse(refused.stdout).error.code).toBe("default_branch_refused");
			expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);

			const forced = runKernelGrantWorktreeCommand(["--unattended", "--force", "--json"], root, cleanHostEnv());
			expect(forced.returncode).toBe(0);
			expect(JSON.parse(forced.stdout)).toMatchObject({
				unattended: true,
				forced: true,
				branch: defaultBranch,
			});
		}
	});

	test("refuses in-session agent environments with agent_self_grant_refused and writes no sqlite state", () => {
		const root = createSandboxRepo({ branch: "feat/agent-boundary" });
		for (const envVar of ["ANTIGRAVITY_AGENT", "CLAUDECODE", "IMMUNE_BRAIN_AGENT_SESSION"]) {
			const agentEnv = { ...cleanHostEnv(), [envVar]: "1" };
			const denied = runKernelGrantWorktreeCommand(["--unattended", "--json"], root, agentEnv);
			expect(denied.returncode).toBe(1);
			expect(JSON.parse(denied.stdout).error.code).toBe("agent_self_grant_refused");
			expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);
		}
		// Verify real CLI entrypoint binary also enforces agent boundary
		const binResult = spawnSync(BIN, ["grant-worktree", "--unattended", "--json"], {
			cwd: root,
			env: { ...cleanHostEnv(), CLAUDECODE: "1" },
			encoding: "utf8",
		});
		expect(binResult.status).toBe(1);
		expect(JSON.parse(binResult.stdout).error.code).toBe("agent_self_grant_refused");
	});

	test("validates argument contract strictly", () => {
		const root = createSandboxRepo();
		const missingUnattended = runKernelGrantWorktreeCommand(["--json"], root, cleanHostEnv());
		expect(missingUnattended.returncode).toBe(2);
		expect(JSON.parse(missingUnattended.stdout).error.code).toBe("invalid_command");

		const missingJson = runKernelGrantWorktreeCommand(["--unattended"], root, cleanHostEnv());
		expect(missingJson.returncode).toBe(2);
		expect(JSON.parse(missingJson.stdout).error.code).toBe("invalid_command");
	});

	test("verification confirmation membrane admits delegated_worktree only with an active lease", () => {
		const root = createSandboxRepo();
		expect(verifyEnrollmentConfirmation(root, { source: "delegated_worktree" }, { risk: "critical", scope_hint: ["src"] }))
			.toEqual({ ok: false, reason: "delegated_worktree_inactive" });
		const granted = runKernelGrantWorktreeCommand(["--unattended", "--json"], root, cleanHostEnv());
		expect(granted.returncode).toBe(0);
		expect(verifyEnrollmentConfirmation(root, { source: "delegated_worktree" }, { risk: "critical", scope_hint: ["src"] }))
			.toEqual({ ok: true });
	});
});

describe("delegated worktree runtime & fences", () => {
	test.each(["routine", "material", "critical"] as const)(
		"zero-prompt HostRuntime enroll advances %s with authority_source delegated_worktree and inline local intent",
		async (risk) => {
			const root = createSandboxRepo({ branch: `feat/zero-prompt-${risk}` });
			const granted = runKernelGrantWorktreeCommand(
				["--unattended", "--no-push", "--no-tracker", "--json"],
				root,
				cleanHostEnv(),
			);
			expect(granted.returncode).toBe(0);

			let gateCalls = 0;
			const runtime = new AntigravityRuntime({
				cwd: root,
				env: {},
				interactive: false,
				probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
				requestConfirmation: async () => {
					gateCalls += 1;
					return { decision: "accept", requestId: "should-not-open" };
				},
			});
			const taskId = `inline-${risk}-task`;
			try {
				expect(
					await runtime.previewEnrollment(taskId, { sessionId: "s1", toolCallId: "c0", taskId, interactive: false }),
				).toBeNull();
				const enrolled = await runtime.authorize(taskId, "enroll", {
					sessionId: "s1",
					toolCallId: "c1",
					taskId,
					interactive: false,
					inlineIntent: {
						goal: `Single-round ${risk} change`,
						acceptance: [{ id: "A1", assertion: "works", verification: "true" }],
						scope_hint: ["src"],
						risk,
					},
				});
				expect(enrolled.state).toBe("enrolled");
				expect(gateCalls).toBe(0);

				// Verify local sqlite-backed state without creating git-tracked docs/specs or docs/plans
				expect(existsSync(join(root, `.imm/state/intents/${taskId}.intent.json`))).toBe(true);
				expect(existsSync(join(root, `docs/plans/${taskId}.intent.json`))).toBe(false);
				const record = readTaskRecordRaw(root, taskId).record!;
				expect(record.contract).toBe("assurance_kernel/task_record/v4");
				expect(record.confirmation_source).toBe("delegated_worktree");
				expect(record.authority_source).toBe("delegated_worktree");
			} finally {
				await runtime.shutdown();
			}
		},
	);

	test("Antigravity lane_guard allows enroll without force_ask under active lease and blocks agent grant-worktree commands", async () => {
		const root = createSandboxRepo({
			branch: "feat/ag-guard",
			withIntent: { taskId: "ag-task", risk: "critical" },
		});
		const granted = runKernelGrantWorktreeCommand(["--unattended", "--json"], root, cleanHostEnv());
		expect(granted.returncode).toBe(0);
		const hookRoot = mkdtempSync(join(tmpdir(), "imm-ag-hooks-"));
		roots.push(hookRoot);

		// Self-grant shell call must be denied
		const bashDenied = await antigravityPreToolUseHookAsync(
			{
				conversationId: "conv-1",
				workspacePaths: [root],
				stepIdx: 1,
				toolCall: { name: "run_command", args: { CommandLine: "imm-kernel grant-worktree --unattended --json" } },
			},
			{ root: hookRoot },
		);
		expect(bashDenied.decision).toBe("deny");
		expect(bashDenied.reason).toContain("agent_self_grant_refused");

		// Simulate active /drive entry so phase-entry admits enroll, then confirm no force_ask is emitted
		const { antigravityPreToolUseHookAsync: hookFn, recordPhaseEntryPrompt } = await import(
			"../plugins/immune-brain/runtime/antigravity/lane_guard"
		);
		recordPhaseEntryPrompt("conv-1", "/drive ag-task", root, { root: hookRoot });
		const enrollDecision = await hookFn(
			{
				conversationId: "conv-1",
				workspacePaths: [root],
				stepIdx: 2,
				toolCall: { name: "mcp__immune-brain__enroll", args: { task_id: "ag-task" } },
			},
			{ root: hookRoot },
		);
		expect(enrollDecision.decision).toBe("allow");
	});

	test("honors --no-push (clean local settle commit, blocked push) and --no-tracker (disables remote tracker writes)", async () => {
		const root = createSandboxRepo({
			branch: "feat/fences",
			withIntent: { taskId: "fence-task", risk: "material" },
		});
		const granted = runKernelGrantWorktreeCommand(
			["--unattended", "--no-push", "--no-tracker", "--json"],
			root,
			cleanHostEnv(),
		);
		expect(granted.returncode).toBe(0);

		// Push fence
		expect(() => assertPushAllowed(root)).toThrow(WorktreeDelegationFenceError);
		try {
			assertPushAllowed(root);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_no_push");
		}
		expect(() => assertTrackerWriteAllowed(root)).toThrow(WorktreeDelegationFenceError);

		// Tracker CLI write operation is refused before invoking gh
		let ghInvoked = false;
		const trackerRes = await runGithubTrackerOperation(
			root,
			{
				op: "upsert-task",
				initiative_id: "init-1",
				slice_id: "S1",
				task_id: "fence-task",
				goal: "Goal",
				risk: "material",
				acceptance: [{ id: "A1", summary: "Works" }],
				projection: {
					short_name: "FT",
					title: "Fence task",
					slice_ordinal: 1,
					result: "Done",
				},
			},
			{
				run: () => {
					ghInvoked = true;
					return { status: 0, stdout: "", stderr: "" };
				},
			},
		);
		expect(trackerRes.status).toBe("permanent_failure");
		expect(trackerRes.message).toContain("delegation_no_tracker");
		expect(ghInvoked).toBe(false);

		// Enroll, make in-scope edit, pass QA + Review, settle, and verify clean local commit with mode: delegated_worktree & no_push: true
		const runtime = new AntigravityRuntime({
			cwd: root,
			env: fakeReviewEnv(),
			interactive: false,
			probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
		});
		try {
			await runtime.authorize("fence-task", "enroll", { sessionId: "s1", toolCallId: "c1", taskId: "fence-task", interactive: false });
			writeFileSync(join(root, "src/app.ts"), "export const x = 42;\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd: root });

			const qaRes = (await runtime.advance("fence-task", undefined, {
				sessionId: "s1",
				toolCallId: "c2a",
				taskId: "fence-task",
			})) as {
				state?: string;
				snapshot_digest?: string;
				review_session?: { output_path: string };
			};
			expect(qaRes.state).toBe("review_ready");
			const verdictPayload = {
				contract: "assurance_kernel/assurance_verdict/v2",
				role: "review",
				task_id: "fence-task",
				snapshot_digest: qaRes.snapshot_digest,
				decision: "pass",
				approval: {
					kind: "review",
					authority_role: "reviewer",
					summary: "Looks good",
					inspected_paths: ["src/app.ts"],
				},
			};
			writeFileSync(qaRes.review_session!.output_path, JSON.stringify(verdictPayload, null, 2));
			const reviewRes = await runtime.submitReview("fence-task", undefined, {
				sessionId: "s1",
				toolCallId: "c3",
				taskId: "fence-task",
			});
			const finalRes = ((reviewRes as { state?: string }).state === "completed"
				? reviewRes
				: await runtime.advance("fence-task", undefined, {
					sessionId: "s1",
					toolCallId: "c4",
					taskId: "fence-task",
				})) as {
				state?: string;
				settle_commit?: { mode: string; committed: boolean; no_push?: boolean };
				tracker?: { skipped: boolean; reason: string };
			};

			expect(finalRes.state).toBe("completed");
			expect(finalRes.settle_commit).toMatchObject({
				mode: "delegated_worktree",
				committed: true,
				no_push: true,
			});
			expect(finalRes.tracker).toEqual({
				skipped: true,
				reason: "delegation_no_tracker",
			});

			// Working tree must be completely clean after local commit settle!
			const gitStatus = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
			expect(gitStatus.trim()).toBe("");
			// Settled record preserved authority_source and wrote sqlite proof with local audit_export
			const settledHead = readFileSync(join(root, "src/app.ts"), "utf8");
			expect(settledHead).toContain("42");
			// commitSettledDelivery reports already committed on repeat call
			const repeatSettle = commitSettledDelivery(root, "fence-task");
			expect(repeatSettle).toMatchObject({ mode: "delegated_worktree", committed: false, no_push: true });
		} finally {
			await runtime.shutdown();
		}
	}, 20_000);
});
