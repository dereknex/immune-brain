import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerPiCanaryWork from "../plugins/immune-brain/.pi-extension/imm-canary-work";
import { COPY_CLAIM_KEY } from "../plugins/immune-brain/.pi-extension/single-copy";
import { commitPendingDeliveryBeforeComplete, commitSettledDelivery, commitWorkflowPaths } from "../plugins/immune-brain/runtime/assurance/workflow_autocommit";
import { antigravityPreToolUseHookAsync } from "../plugins/immune-brain/runtime/antigravity/lane_guard";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { phaseEntryGateHookOutput } from "../plugins/immune-brain/runtime/claude/lane_guard";
import { runKernelGrantWorktreeCommand } from "../plugins/immune-brain/runtime/commands/kernel_command";
import { runGithubTrackerOperation } from "../plugins/immune-brain/runtime/github_issue_tracker";
import { readPersistedSerialInitiative, writePersistedSerialInitiative } from "../plugins/immune-brain/runtime/host-core/runtime_base";
import { verifyEnrollmentConfirmation } from "../plugins/immune-brain/runtime/kernel/enrollment_confirmation";
import { readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { KERNEL_DB_RELATIVE } from "../plugins/immune-brain/runtime/kernel/storage_paths";
import { KernelValidationError, parseTaskRecordV4, parseTaskRecordV5 } from "../plugins/immune-brain/runtime/kernel/validation";
import {
	assertPushAllowed,
	assertTrackerWriteAllowed,
	detectBlockedPushCommand,
	evaluateHostGrantOrigin,
	hasActiveWorktreeDelegation,
	IN_SESSION_AGENT_ENV_VARS,
	inspectCurrentBranch,
	planWorktreeDelegationGrant,
	readWorktreeDelegation,
	WORKTREE_DELEGATION_CONTRACT,
	WORKTREE_DELEGATION_META_KEY,
	WorktreeDelegationFenceError,
} from "../plugins/immune-brain/runtime/kernel/worktree_delegation";
import { planSerialInitiativeQueue } from "../plugins/immune-brain/runtime/local_initiative";
import { runKernelCli } from "../plugins/immune-brain/runtime/v4_runtime";
import { cleanupWorktreeDelegationForTest, kernelStoreDbForTest, seedWorktreeDelegationForTest } from "./fixtures/mutation-authority-test-seam";

const BIN = resolve(import.meta.dir, "../plugins/immune-brain/bin/imm-kernel");
const FAKE_HERDR_DIR = resolve(import.meta.dir, "fixtures/fake-herdr");
const roots: string[] = [];
let savedPath: string | undefined;
let pathOverridden = false;

afterEach(() => {
	if (pathOverridden) {
		if (savedPath === undefined) delete process.env.PATH;
		else process.env.PATH = savedPath;
		pathOverridden = false;
	}
	for (const root of roots.splice(0)) {
		cleanupWorktreeDelegationForTest(root);
		rmSync(root, { recursive: true, force: true });
	}
});

function fakeReviewEnv(): Record<string, string | undefined> {
	const binDir = mkdtempSync(join(tmpdir(), "imm-fake-reviewer-"));
	roots.push(binDir);
	const piBin = join(binDir, "pi");
	writeFileSync(piBin, "#!/bin/sh\nexit 0\n");
	chmodSync(piBin, 0o755);
	const herdrState = join(binDir, "herdr-state.json");
	writeFileSync(herdrState, JSON.stringify({ protocol: 22, panes: {}, after_prompt: "idle" }));
	if (!pathOverridden) {
		savedPath = process.env.PATH;
		pathOverridden = true;
	}
	const nextPath = [binDir, FAKE_HERDR_DIR, process.env.PATH].filter(Boolean).join(":");
	process.env.PATH = nextPath;
	return {
		...cleanHostEnv(),
		HERDR_ENV: "1",
		HERDR_WORKSPACE_ID: "w-test",
		FAKE_HERDR_STATE: herdrState,
		PATH: nextPath,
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
	test("validates host process origin from OS ancestry and refuses unverified, orphaned, or agent origins", () => {
		expect(
			evaluateHostGrantOrigin({
				inProcessAgent: null,
				agentEnvVars: [],
				processTreeVerified: true,
				ancestors: [
					{ pid: 300, ppid: 200, comm: "imm-kernel", args: "imm-kernel grant-worktree --unattended --json" },
					{ pid: 200, ppid: 100, comm: "zsh", args: "/bin/zsh -c imm-kernel grant-worktree" },
					{ pid: 100, ppid: 1, comm: "iTerm2", args: "/Applications/iTerm.app/Contents/MacOS/iTerm2" },
					{ pid: 1, ppid: 0, comm: "launchd", args: "/sbin/launchd" },
				],
				uid: 501,
				euid: 501,
			}),
		).toEqual({ authorized: true, reason: null });

		expect(
			evaluateHostGrantOrigin({
				inProcessAgent: null,
				agentEnvVars: [],
				processTreeVerified: false,
				ancestors: [],
				uid: 501,
				euid: 501,
			}).authorized,
		).toBe(false);

		// Reparented/orphaned daemonized subshell directly parented by PID 1 is refused.
		expect(
			evaluateHostGrantOrigin({
				inProcessAgent: null,
				agentEnvVars: [],
				processTreeVerified: true,
				ancestors: [
					{ pid: 300, ppid: 1, comm: "imm-kernel", args: "imm-kernel grant-worktree" },
					{ pid: 1, ppid: 0, comm: "launchd", args: "/sbin/launchd" },
				],
				uid: 501,
				euid: 501,
			}).authorized,
		).toBe(false);

		// Agent runner ancestors fail closed even with clean environment variables.
		for (const agentAncestor of [
			{ pid: 250, ppid: 100, comm: "agy", args: "/Applications/Antigravity.app/Contents/MacOS/agy" },
			{ pid: 250, ppid: 100, comm: "claude", args: "claude --headless" },
			{ pid: 250, ppid: 100, comm: "pi", args: "pi --mode print" },
			{ pid: 250, ppid: 100, comm: "Herdr Core", args: "/Applications/Herdr.app/Herdr Core" },
			{ pid: 250, ppid: 100, comm: "node", args: "node /tmp/plugins/immune-brain/runtime/antigravity/mcp_server.ts" },
		]) {
			const decision = evaluateHostGrantOrigin({
				inProcessAgent: null,
				agentEnvVars: [],
				processTreeVerified: true,
				ancestors: [
					{ pid: 400, ppid: 300, comm: "bun", args: "bun grant-worktree" },
					{ pid: 300, ppid: 250, comm: "zsh", args: "zsh" },
					agentAncestor,
					{ pid: 100, ppid: 1, comm: "launchd", args: "/sbin/launchd" },
				],
				uid: 501,
				euid: 501,
			});
			expect(decision.authorized).toBe(false);
		}
	});

	test("grants --unattended --no-push --no-tracker on non-default branch, ensures .imm/state/.gitignore even without repo exclude, and preserves fences monotonically", () => {
		const root = mkdtempSync(join(tmpdir(), "imm-worktree-no-exclude-"));
		roots.push(root);
		const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
		git("init", "-q", "-b", "feat/unattended-node");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Test User");
		git("config", "core.hooksPath", "/dev/null");
		writeFileSync(join(root, "README.md"), "fixture\n");
		git("add", "-A");
		git("commit", "-qm", "initial fixture");

		const first = seedWorktreeDelegationForTest(root, {
			unattended: true,
			no_push: true,
			no_tracker: true,
			actor: "orchestrator@host",
			now: "2026-10-01T00:00:00.000Z",
		});
		expect(first).toMatchObject({
			contract: WORKTREE_DELEGATION_CONTRACT,
			unattended: true,
			no_push: true,
			no_tracker: true,
			forced: false,
			actor: "orchestrator@host",
			branch: "feat/unattended-node",
			granted_at: "2026-10-01T00:00:00.000Z",
		});
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(true);
		expect(existsSync(join(root, ".imm/state/.gitignore"))).toBe(true);
		expect(execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" }).trim()).toBe("");
		expect(hasActiveWorktreeDelegation(root)).toBe(true);

		// Re-granting with fewer flags must preserve fences AND lease identity monotonically!
		const regrant = seedWorktreeDelegationForTest(root, {
			unattended: true,
			no_push: false,
			no_tracker: false,
			now: "2026-10-01T00:05:00.000Z",
		});
		expect(regrant.no_push).toBe(true);
		expect(regrant.no_tracker).toBe(true);
		expect(regrant.lease_id).toBe(first.lease_id);
		expect(regrant.granted_at).toBe(first.granted_at);

		// Explicit --allow-downgrade is required to clear fences and rotates lease_id.
		const downgraded = seedWorktreeDelegationForTest(root, {
			unattended: true,
			no_push: false,
			no_tracker: false,
			allow_downgrade: true,
			now: "2026-10-01T00:10:00.000Z",
		});
		expect(downgraded.no_push).toBe(false);
		expect(downgraded.no_tracker).toBe(false);
		expect(downgraded.lease_id).not.toBe(first.lease_id);
	});

	test("re-validates branch and default-branch status on every read", () => {
		const root = createSandboxRepo({ branch: "feat/branch-bound" });
		const lease = seedWorktreeDelegationForTest(root, { unattended: true, no_push: true });
		expect(readWorktreeDelegation(root)?.lease_id).toBe(lease.lease_id);
		expect(hasActiveWorktreeDelegation(root)).toBe(true);

		// Switching to main or another branch invalidates the feature-branch lease!
		execFileSync("git", ["checkout", "-qb", "main"], { cwd: root });
		expect(readWorktreeDelegation(root)).toBeNull();
		expect(hasActiveWorktreeDelegation(root)).toBe(false);

		execFileSync("git", ["checkout", "-qb", "feat/other"], { cwd: root });
		expect(readWorktreeDelegation(root)).toBeNull();
		expect(hasActiveWorktreeDelegation(root)).toBe(false);

		execFileSync("git", ["checkout", "-q", "feat/branch-bound"], { cwd: root });
		expect(readWorktreeDelegation(root)?.lease_id).toBe(lease.lease_id);
	});

	test("refuses --unattended on default branches main and master unless --force is passed", () => {
		for (const defaultBranch of ["main", "master"]) {
			const root = createSandboxRepo({ branch: defaultBranch });
			expect(() => planWorktreeDelegationGrant(root, { unattended: true })).toThrow(WorktreeDelegationFenceError);
			expect(() => seedWorktreeDelegationForTest(root, { unattended: true })).toThrow(/default_branch_refused|default branch/);
			expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);

			const forced = seedWorktreeDelegationForTest(root, { unattended: true, force: true });
			expect(forced).toMatchObject({
				unattended: true,
				forced: true,
				branch: defaultBranch,
			});
			expect(readWorktreeDelegation(root)?.forced).toBe(true);
			// Forced default-branch lease does not authorize a different branch.
			execFileSync("git", ["checkout", "-qb", "feat/switched"], { cwd: root });
			expect(readWorktreeDelegation(root)).toBeNull();
		}
	});

	test("default-branch protection cannot be bypassed by tag shadowing or missing origin/HEAD on custom default branch (review #6342852291 #2)", () => {
		// 1. Tag named `main` makes `git symbolic-ref --short HEAD` return `heads/main`.
		const shadowedMain = createSandboxRepo({ branch: "main" });
		execFileSync("git", ["tag", "main"], { cwd: shadowedMain });
		const mainInfo = inspectCurrentBranch(shadowedMain);
		expect(mainInfo.branch).toBe("main");
		expect(mainInfo.branchRef).toBe("refs/heads/main");
		expect(mainInfo.isDefaultBranch).toBe(true);
		expect(() => planWorktreeDelegationGrant(shadowedMain, { unattended: true })).toThrow(WorktreeDelegationFenceError);
		try {
			planWorktreeDelegationGrant(shadowedMain, { unattended: true });
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("default_branch_refused");
		}

		// 2. Tag-shadowed custom default branch pointed to by origin/HEAD.
		const remoteCustom = mkdtempSync(join(tmpdir(), "imm-remote-custom-"));
		roots.push(remoteCustom);
		execFileSync("git", ["init", "--bare", "-q", remoteCustom]);
		const shadowedCustom = createSandboxRepo({ branch: "develop" });
		execFileSync("git", ["remote", "add", "origin", remoteCustom], { cwd: shadowedCustom });
		execFileSync("git", ["push", "-q", "origin", "develop"], { cwd: shadowedCustom });
		execFileSync("git", ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"], { cwd: shadowedCustom });
		execFileSync("git", ["tag", "develop"], { cwd: shadowedCustom });
		const customInfo = inspectCurrentBranch(shadowedCustom);
		expect(customInfo.branch).toBe("develop");
		expect(customInfo.branchRef).toBe("refs/heads/develop");
		expect(customInfo.defaultBranch).toBe("develop");
		expect(customInfo.isDefaultBranch).toBe(true);
		expect(() => planWorktreeDelegationGrant(shadowedCustom, { unattended: true })).toThrow(/default_branch_refused|default branch/);

		// 3. Missing origin/HEAD when remote-tracking branches exist -> unresolvable default branch refuses unless --force.
		const missingHeadRepo = createSandboxRepo({ branch: "trunk" });
		const remoteTrunk = mkdtempSync(join(tmpdir(), "imm-remote-trunk-"));
		roots.push(remoteTrunk);
		execFileSync("git", ["init", "--bare", "-q", remoteTrunk]);
		execFileSync("git", ["remote", "add", "origin", remoteTrunk], { cwd: missingHeadRepo });
		execFileSync("git", ["push", "-q", "origin", "trunk"], { cwd: missingHeadRepo });
		const unresolvedInfo = inspectCurrentBranch(missingHeadRepo);
		expect(unresolvedInfo.defaultBranchUnresolvable).toBe(true);
		expect(() => planWorktreeDelegationGrant(missingHeadRepo, { unattended: true })).toThrow(/default_branch_refused|could not be resolved/);
		const forcedTrunk = seedWorktreeDelegationForTest(missingHeadRepo, { unattended: true, force: true });
		expect(forcedTrunk.forced).toBe(true);
		expect(readWorktreeDelegation(missingHeadRepo)?.forced).toBe(true);
	});

	test("rejects forged or tampered SQLite leases without host integrity binding and keeps host fences intact (review #6342852291 #1)", async () => {
		const root = createSandboxRepo({
			branch: "feat/forged-lease",
			withIntent: { taskId: "forged-task", risk: "critical" },
		});
		// Forge a valid-shaped lease via an external shell script writing directly to SQLite (no host MAC or authority record).
		const forgeScript = join(root, ".imm/forge.ts");
		mkdirSync(join(root, ".imm"), { recursive: true });
		writeFileSync(
			forgeScript,
			`import { withKernelTransaction, writeStoreMetaKey } from ${JSON.stringify(resolve(import.meta.dir, "../plugins/immune-brain/runtime/kernel/sqlite_store.ts"))};
			withKernelTransaction(process.cwd(), (db) => {
				writeStoreMetaKey(db, ${JSON.stringify(WORKTREE_DELEGATION_META_KEY)}, JSON.stringify({
					contract: ${JSON.stringify(WORKTREE_DELEGATION_CONTRACT)},
					lease_id: "forged-lease-1",
					unattended: true,
					no_push: false,
					no_tracker: false,
					forced: false,
					granted_at: "2026-10-01T00:00:00.000Z",
					actor: "agent",
					branch: "feat/forged-lease",
					worktree_root: process.cwd(),
					mac: "hmac-sha256:" + "0".repeat(64)
				}));
			});`,
		);
		const forgeRun = spawnSync(process.execPath, [forgeScript], { cwd: root, encoding: "utf8" });
		expect(forgeRun.status).toBe(0);
		rmSync(forgeScript);

		expect(() => readWorktreeDelegation(root)).toThrow(WorktreeDelegationFenceError);
		try {
			readWorktreeDelegation(root);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_integrity_invalid");
		}
		expect(() => hasActiveWorktreeDelegation(root)).toThrow(WorktreeDelegationFenceError);
		expect(verifyEnrollmentConfirmation(root, { source: "delegated_worktree" }, { risk: "critical", scope_hint: ["src"] }))
			.toEqual({ ok: false, reason: "delegation_integrity_invalid" });

		const hookRoot = mkdtempSync(join(tmpdir(), "imm-forged-hook-"));
		roots.push(hookRoot);
		const { antigravityPreToolUseHookAsync: hookFn, recordPhaseEntryPrompt } = await import(
			"../plugins/immune-brain/runtime/antigravity/lane_guard"
		);
		recordPhaseEntryPrompt("conv-forged", "/drive forged-task", root, { root: hookRoot });
		const enrollDecision = await hookFn(
			{
				conversationId: "conv-forged",
				workspacePaths: [root],
				stepIdx: 2,
				toolCall: { name: "mcp__immune-brain__enroll", args: { task_id: "forged-task" } },
			},
			{ root: hookRoot },
		);
		expect(enrollDecision.decision).toBe("deny");
		expect(enrollDecision.reason).toContain("delegation_integrity_invalid");

		// Now seed a genuine lease with --no-push --no-tracker, then tamper with no_push in SQLite.
		const tamperedRoot = createSandboxRepo({ branch: "feat/tamper-lease" });
		const valid = seedWorktreeDelegationForTest(tamperedRoot, { unattended: true, no_push: true, no_tracker: true });
		const db = kernelStoreDbForTest(tamperedRoot);
		try {
			db.prepare("UPDATE store_meta SET value = ? WHERE key = ?").run(
				JSON.stringify({ ...valid, no_push: false }),
				WORKTREE_DELEGATION_META_KEY,
			);
		} finally {
			db.close();
		}
		expect(() => readWorktreeDelegation(tamperedRoot)).toThrow(WorktreeDelegationFenceError);
		try {
			readWorktreeDelegation(tamperedRoot);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_integrity_invalid");
		}
		expect(() => assertPushAllowed(tamperedRoot)).toThrow(WorktreeDelegationFenceError);
		expect(() => assertTrackerWriteAllowed(tamperedRoot)).toThrow(WorktreeDelegationFenceError);
		expect(detectBlockedPushCommand("git push origin HEAD", tamperedRoot)).toContain("delegation_integrity_invalid");

		// Even deleting the SQLite meta row must not drop host-held --no-push / --no-tracker fences.
		const db2 = kernelStoreDbForTest(tamperedRoot);
		try {
			db2.prepare("DELETE FROM store_meta WHERE key = ?").run(WORKTREE_DELEGATION_META_KEY);
		} finally {
			db2.close();
		}
		expect(readWorktreeDelegation(tamperedRoot)).toBeNull();
		try {
			assertPushAllowed(tamperedRoot);
			throw new Error("expected assertPushAllowed to throw");
		} catch (error) {
			expect(error).toBeInstanceOf(WorktreeDelegationFenceError);
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_no_push");
		}
		try {
			assertTrackerWriteAllowed(tamperedRoot);
			throw new Error("expected assertTrackerWriteAllowed to throw");
		} catch (error) {
			expect(error).toBeInstanceOf(WorktreeDelegationFenceError);
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_no_tracker");
		}
		expect(detectBlockedPushCommand("git push origin HEAD", tamperedRoot)).toContain("delegation_no_push");
	});

	test("fails closed with stable error codes on unreadable SQLite store or corrupt lease JSON (review #6342852291 #3)", async () => {
		// 1. Corrupt lease JSON inside valid SQLite store
		const corruptJsonRoot = createSandboxRepo({ branch: "feat/corrupt-json" });
		seedWorktreeDelegationForTest(corruptJsonRoot, { unattended: true, no_push: true, no_tracker: true });
		const db = kernelStoreDbForTest(corruptJsonRoot);
		try {
			db.prepare("UPDATE store_meta SET value = ? WHERE key = ?").run("{not-json", WORKTREE_DELEGATION_META_KEY);
		} finally {
			db.close();
		}
		expect(() => readWorktreeDelegation(corruptJsonRoot)).toThrow(WorktreeDelegationFenceError);
		try {
			assertPushAllowed(corruptJsonRoot);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_read_failed");
		}
		try {
			assertTrackerWriteAllowed(corruptJsonRoot);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_read_failed");
		}
		expect(detectBlockedPushCommand("git push origin HEAD", corruptJsonRoot)).toContain("delegation_read_failed");
		expect(detectBlockedPushCommand("git status", corruptJsonRoot)).toBeNull();

		let ghCalled = false;
		const trackerRes = await runGithubTrackerOperation(
			corruptJsonRoot,
			{
				op: "upsert-task",
				initiative_id: "init-corrupt",
				slice_id: "S1",
				task_id: "corrupt-task",
				goal: "Goal",
				risk: "material",
				acceptance: [{ id: "A1", summary: "Works" }],
				projection: { short_name: "CT", title: "Corrupt", slice_ordinal: 1, result: "Done" },
			},
			{
				run: () => {
					ghCalled = true;
					return { status: 0, stdout: "", stderr: "" };
				},
			},
		);
		expect(trackerRes.status).toBe("permanent_failure");
		expect(trackerRes.message).toContain("delegation_read_failed");
		expect(ghCalled).toBe(false);

		// 2. Corrupt kernel.sqlite file bytes
		const corruptDbRoot = createSandboxRepo({ branch: "feat/corrupt-db" });
		mkdirSync(join(corruptDbRoot, ".imm/state"), { recursive: true });
		writeFileSync(join(corruptDbRoot, KERNEL_DB_RELATIVE), "not a sqlite database");
		expect(() => readWorktreeDelegation(corruptDbRoot)).toThrow(WorktreeDelegationFenceError);
		try {
			readWorktreeDelegation(corruptDbRoot);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_read_failed");
		}
		expect(() => assertPushAllowed(corruptDbRoot)).toThrow(WorktreeDelegationFenceError);
		expect(() => assertTrackerWriteAllowed(corruptDbRoot)).toThrow(WorktreeDelegationFenceError);
		expect(detectBlockedPushCommand("git push", corruptDbRoot)).toContain("delegation_read_failed");
	});

	test("refuses in-session CLI grant-worktree even with cleaned env vars and blocks obfuscated shell forms across all hosts", async () => {
		const root = createSandboxRepo({ branch: "feat/agent-boundary" });
		// Real CLI subprocess invoked under a known agent ancestor with all agent env vars stripped:
		// must fail closed via OS process-tree ancestry even when running on a clean CI host.
		const agentDir = mkdtempSync(join(tmpdir(), "imm-fake-agent-"));
		roots.push(agentDir);
		const fakeAgentWrapper = join(agentDir, "claude");
		writeFileSync(fakeAgentWrapper, '#!/bin/sh\n"$@"\nrc=$?\nexit "$rc"\n');
		chmodSync(fakeAgentWrapper, 0o755);
		const ancestorDenied = spawnSync(fakeAgentWrapper, [BIN, "grant-worktree", "--unattended", "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(ancestorDenied.status).toBe(1);
		const ancestorParsed = JSON.parse(ancestorDenied.stdout);
		expect(ancestorParsed.error.code).toBe("agent_self_grant_refused");
		expect(ancestorParsed.error.message).toContain("in-session agent process ancestor detected");
		expect(ancestorParsed.error.message).toContain("claude");
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);

		// In-process agent host marker refuses grant-worktree even with cleaned env vars.
		const inProcessMarked = spawnSync(
			process.execPath,
			[
				"-e",
				`import { markInSessionAgentHostProcess } from ${JSON.stringify(resolve(import.meta.dir, "../plugins/immune-brain/runtime/kernel/worktree_delegation.ts"))};
				import { runKernelGrantWorktreeCommand } from ${JSON.stringify(resolve(import.meta.dir, "../plugins/immune-brain/runtime/commands/kernel_command.ts"))};
				markInSessionAgentHostProcess("pi_extension");
				const res = runKernelGrantWorktreeCommand(["--unattended", "--json"], process.cwd());
				process.stdout.write(res.stdout);
				process.exit(res.returncode);`,
			],
			{ cwd: root, env: cleanHostEnv(), encoding: "utf8" },
		);
		expect(inProcessMarked.status).toBe(1);
		const markedParsed = JSON.parse(inProcessMarked.stdout);
		expect(markedParsed.error.code).toBe("agent_self_grant_refused");
		expect(markedParsed.error.message).toContain("running inside in-session agent host (pi_extension)");
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);

		// In-process CLI helper refuses when agent session env vars are present.
		for (const envVar of ["ANTIGRAVITY_AGENT", "CLAUDECODE", "IMMUNE_BRAIN_AGENT_SESSION"] as const) {
			const prev = process.env[envVar];
			process.env[envVar] = "1";
			try {
				const denied = runKernelGrantWorktreeCommand(["--unattended", "--json"], root);
				expect(denied.returncode).toBe(1);
				expect(JSON.parse(denied.stdout).error.code).toBe("agent_self_grant_refused");
				expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);
			} finally {
				if (prev === undefined) delete process.env[envVar];
				else process.env[envVar] = prev;
			}
		}

		const binResult = spawnSync(BIN, ["grant-worktree", "--unattended", "--json"], {
			cwd: root,
			env: { ...cleanHostEnv(), CLAUDECODE: "1" },
			encoding: "utf8",
		});
		expect(binResult.status).toBe(1);
		expect(JSON.parse(binResult.stdout).error.code).toBe("agent_self_grant_refused");
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);

		const hookRoot = mkdtempSync(join(tmpdir(), "imm-guard-hooks-"));
		roots.push(hookRoot);
		const obfuscatedCommands = [
			'imm-kernel "grant"-"worktree" --unattended --json',
			"bun plugins/immune-brain/runtime/commands/kernel.ts g\\rant-worktree --unattended",
			"env -i PATH=/usr/bin imm-kernel \\\ngrant-worktree --unattended",
		];
		for (const cmd of obfuscatedCommands) {
			const agRes = await antigravityPreToolUseHookAsync(
				{
					conversationId: "conv-obf",
					workspacePaths: [root],
					stepIdx: 1,
					toolCall: { name: "run_command", args: { CommandLine: cmd } },
				},
				{ root: hookRoot },
			);
			expect(agRes.decision).toBe("deny");
			expect(agRes.reason).toContain("agent_self_grant_refused");

			const claudeOut = phaseEntryGateHookOutput({
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				cwd: root,
				session_id: "claude-s1",
				tool_input: { command: cmd },
			});
			expect(claudeOut).not.toBeNull();
			expect(claudeOut!).toContain("agent_self_grant_refused");
		}
	});

	test("validates argument contract strictly", () => {
		const root = createSandboxRepo();
		const missingUnattended = runKernelGrantWorktreeCommand(["--json"], root);
		expect(missingUnattended.returncode).toBe(2);
		expect(JSON.parse(missingUnattended.stdout).error.code).toBe("invalid_command");

		const missingJson = runKernelGrantWorktreeCommand(["--unattended"], root);
		expect(missingJson.returncode).toBe(2);
		expect(JSON.parse(missingJson.stdout).error.code).toBe("invalid_command");
	});

	test("verification confirmation membrane admits delegated_worktree only with an active lease", () => {
		const root = createSandboxRepo();
		expect(verifyEnrollmentConfirmation(root, { source: "delegated_worktree" }, { risk: "critical", scope_hint: ["src"] }))
			.toEqual({ ok: false, reason: "delegated_worktree_inactive" });
		seedWorktreeDelegationForTest(root, { unattended: true });
		expect(verifyEnrollmentConfirmation(root, { source: "delegated_worktree" }, { risk: "critical", scope_hint: ["src"] }))
			.toEqual({ ok: true });
	});
});

describe("delegated worktree runtime & fences", () => {
	test.each(["routine", "material", "critical"] as const)(
		"zero-prompt HostRuntime enroll advances %s as TaskRecord v5 with authority_source delegated_worktree and atomic inline local intent",
		async (risk) => {
			const root = createSandboxRepo({ branch: `feat/zero-prompt-${risk}` });
			seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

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
				expect(record.contract).toBe("assurance_kernel/task_record/v5");
				expect(record.confirmation_source).toBe("delegated_worktree");
				if (record.contract === "assurance_kernel/task_record/v5") {
					expect(record.authority_source).toBe("delegated_worktree");
				} else {
					throw new Error("expected TaskRecord v5 for delegated enrollment");
				}
				// Strict v4 readers reject authority_source / delegated_worktree per ADR 0029
				expect(() => parseTaskRecordV4({ ...record, contract: "assurance_kernel/task_record/v4" })).toThrow(KernelValidationError);
				expect(() => parseTaskRecordV5(record)).not.toThrow();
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
		seedWorktreeDelegationForTest(root, { unattended: true });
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

	test("honors --no-push (suppresses repo hooks, blocks push across tool guards) and --no-tracker", async () => {
		const remoteBare = mkdtempSync(join(tmpdir(), "imm-bare-remote-"));
		roots.push(remoteBare);
		execFileSync("git", ["init", "--bare", "-q", remoteBare]);

		const root = createSandboxRepo({
			branch: "feat/fences",
			withIntent: { taskId: "fence-task", risk: "material" },
		});
		// Enable real executable git hooks (pushing to bare remote if invoked) to verify Defect 8 hook suppression!
		const hooksDir = join(root, ".git/hooks");
		mkdirSync(hooksDir, { recursive: true });
		const preCommitMarker = join(root, ".imm/state/pre-commit-ran");
		const postCommitMarker = join(root, ".imm/state/post-commit-ran");
		writeFileSync(
			join(hooksDir, "pre-commit"),
			`#!/bin/sh\ntouch ${JSON.stringify(preCommitMarker)}\ngit push origin HEAD:refs/heads/hook-pushed >/dev/null 2>&1 || true\n`,
		);
		writeFileSync(
			join(hooksDir, "post-commit"),
			`#!/bin/sh\ntouch ${JSON.stringify(postCommitMarker)}\ngit push origin HEAD:refs/heads/hook-pushed >/dev/null 2>&1 || true\n`,
		);
		chmodSync(join(hooksDir, "pre-commit"), 0o755);
		chmodSync(join(hooksDir, "post-commit"), 0o755);
		execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: root });
		execFileSync("git", ["remote", "add", "origin", remoteBare], { cwd: root });

		seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

		// Push fence assertions + hook-level obfuscated git push interception
		expect(() => assertPushAllowed(root)).toThrow(WorktreeDelegationFenceError);
		try {
			assertPushAllowed(root);
		} catch (error) {
			expect((error as WorktreeDelegationFenceError).code).toBe("delegation_no_push");
		}
		expect(() => assertTrackerWriteAllowed(root)).toThrow(WorktreeDelegationFenceError);

		const hookRoot = mkdtempSync(join(tmpdir(), "imm-push-hook-"));
		roots.push(hookRoot);
		for (const pushCmd of ["git push origin HEAD", "g\\it -C . p'u'sh --force"]) {
			const agPush = await antigravityPreToolUseHookAsync(
				{
					conversationId: "conv-push",
					workspacePaths: [root],
					stepIdx: 1,
					toolCall: { name: "run_command", args: { CommandLine: pushCmd } },
				},
				{ root: hookRoot },
			);
			expect(agPush.decision).toBe("deny");
			expect(agPush.reason).toContain("delegation_no_push");

			const claudePush = phaseEntryGateHookOutput({
				hook_event_name: "PreToolUse",
				tool_name: "Bash",
				cwd: root,
				session_id: "claude-push",
				tool_input: { command: pushCmd },
			});
			expect(claudePush).not.toBeNull();
			expect(claudePush!).toContain("delegation_no_push");
		}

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

		// Enroll, make in-scope edit, pass QA + Review, settle BEFORE complete, and verify hooks never ran and remote received nothing!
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

			// Repo hooks MUST have been suppressed on delegated local commit, and bare remote must have no refs!
			expect(existsSync(preCommitMarker)).toBe(false);
			expect(existsSync(postCommitMarker)).toBe(false);
			const remoteShowRef = spawnSync("git", ["show-ref"], { cwd: remoteBare, encoding: "utf8" });
			expect(remoteShowRef.status).toBe(1);
			expect(remoteShowRef.stdout.trim()).toBe("");

			// Working tree must be completely clean after local commit settle!
			const gitStatus = execFileSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
			expect(gitStatus.trim()).toBe("");
			const settledHead = readFileSync(join(root, "src/app.ts"), "utf8");
			expect(settledHead).toContain("42");
			const repeatSettle = commitSettledDelivery(root, "fence-task");
			expect(repeatSettle).toMatchObject({ mode: "delegated_worktree", committed: false, no_push: true });
		} finally {
			await runtime.shutdown();
		}
	}, 30_000);

	test("never synthesizes user_session confirmation_ref when delegated serial session loses its lease (Defect 4)", () => {
		const root = createSandboxRepo({ branch: "feat/serial-lease-removal" });
		const lease = seedWorktreeDelegationForTest(root, { unattended: true });
		const sessionPayload = {
			initiative_id: "init-1",
			carrier: "local" as const,
			workspace: readWorktreeDelegation(root)!.worktree_root,
			request_id: `delegated_worktree:${lease.lease_id}`,
			delegation_lease_id: lease.lease_id,
			plan_digest: "sha256:0", // temporary placeholder replaced below
			queue: [{
				task_id: "t1",
				slice_id: "S1",
				blocked_by: [],
				risk: "critical" as const,
				intent_path: "docs/plans/t1.intent.json",
				intent_revision: 1,
				intent_content_hash: `sha256:${"a".repeat(64)}`,
			}],
			ordered: [],
			halted_at: null,
			cursor: 0,
			completed: [],
			halted: null,
		};
		const { createHash } = require("node:crypto") as typeof import("node:crypto");
		sessionPayload.plan_digest = `sha256:${createHash("sha256").update(JSON.stringify({
			initiative_id: sessionPayload.initiative_id,
			carrier: sessionPayload.carrier,
			queue: sessionPayload.queue.map((q) => ({
				task_id: q.task_id,
				slice_id: q.slice_id,
				intent_path: q.intent_path,
				intent_revision: q.intent_revision,
				intent_content_hash: q.intent_content_hash,
				risk: q.risk,
			})),
		})).digest("hex")}`;
		writePersistedSerialInitiative(root, sessionPayload);
		expect(readPersistedSerialInitiative(root)).not.toBeNull();

		// Removing/invalidating the lease (switching branch or deleting lease meta) must invalidate the delegated serial session immediately!
		const db = kernelStoreDbForTest(root);
		try {
			db.prepare("DELETE FROM store_meta WHERE key = 'worktree_delegation'").run();
		} finally {
			db.close();
		}
		expect(readWorktreeDelegation(root)).toBeNull();
		expect(readPersistedSerialInitiative(root)).toBeNull();
	});

	test("blocks delegated pre-complete commit and completion when .imm/config.json or lease is unreadable (review #6342852291 #5)", async () => {
		const root = createSandboxRepo({
			branch: "feat/corrupt-config-complete",
			withIntent: { taskId: "cfg-fail-task", risk: "routine" },
		});
		seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

		const runtime = new AntigravityRuntime({
			cwd: root,
			env: fakeReviewEnv(),
			interactive: false,
			probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
		});
		try {
			await runtime.authorize("cfg-fail-task", "enroll", {
				sessionId: "s1",
				toolCallId: "c1",
				taskId: "cfg-fail-task",
				interactive: false,
			});
			writeFileSync(join(root, "src/app.ts"), "export const x = 88;\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd: root });

			// Corrupt .imm/config.json before advance reaches complete
			writeFileSync(join(root, ".imm/config.json"), "{broken json");
			const directPre = commitPendingDeliveryBeforeComplete(root, "cfg-fail-task");
			expect(directPre).toMatchObject({
				mode: "delegated_worktree",
				committed: false,
				code: "settle_config_unreadable",
				no_push: true,
			});

			const adv = (await runtime.advance("cfg-fail-task", undefined, {
				sessionId: "s1",
				toolCallId: "c2",
				taskId: "cfg-fail-task",
			})) as { state?: string; operation?: string; code?: string; reason?: string };
			expect(adv.state).toBe("failed");
			expect(adv.operation).toBe("complete");
			expect(adv.code).toBe("settle_config_unreadable");
			expect(readTaskRecordRaw(root, "cfg-fail-task").record?.lifecycle).toBe("active");

			// Corrupt lease row also blocks pre-complete commit instead of returning null.
			const db = kernelStoreDbForTest(root);
			try {
				db.prepare("UPDATE store_meta SET value = ? WHERE key = ?").run("{broken-lease", WORKTREE_DELEGATION_META_KEY);
			} finally {
				db.close();
			}
			const leasePre = commitPendingDeliveryBeforeComplete(root, "cfg-fail-task");
			expect(leasePre).toMatchObject({
				mode: "delegated_worktree",
				committed: false,
				code: "delegation_read_failed",
			});
		} finally {
			await runtime.shutdown();
		}
	}, 20_000);

	test("stages inline intent to temp sibling only and leaves no candidate file on failed preflight or cancelled confirmation (Defect 5)", async () => {
		const root = createSandboxRepo({ branch: "feat/inline-atomic" });
		let gateDecision: "cancel" | "accept" = "cancel";
		const runtime = new AntigravityRuntime({
			cwd: root,
			env: {},
			interactive: true,
			probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
			requestConfirmation: async () => ({ decision: gateDecision, requestId: "gate-1" }),
		});
		const taskId = "inline-atomic-task";
		try {
			// Cancelled gate must not leave .imm/state/intents/<taskId>.intent.json or any .tmp sibling!
			await expect(
				runtime.authorize(taskId, "enroll", {
					sessionId: "s1",
					toolCallId: "c-cancel",
					taskId,
					interactive: true,
					inlineIntent: {
						goal: "First attempt cancelled",
						acceptance: [{ id: "A1", assertion: "works", verification: "true" }],
						scope_hint: ["src"],
						risk: "material",
					},
				}),
			).rejects.toThrow();
			expect(existsSync(join(root, `.imm/state/intents/${taskId}.intent.json`))).toBe(false);
			const intentsDir = join(root, ".imm/state/intents");
			if (existsSync(intentsDir)) {
				expect(readdirSync(intentsDir)).toEqual([]);
			}

			// Failed preflight (staged in-scope dirt) also leaves no candidate file behind!
			gateDecision = "accept";
			writeFileSync(join(root, "src/app.ts"), "export const x = 2; // dirty preflight blocker\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd: root });
			await expect(
				runtime.authorize(taskId, "enroll", {
					sessionId: "s1",
					toolCallId: "c-dirty",
					taskId,
					interactive: true,
					inlineIntent: {
						goal: "Second attempt dirty",
						acceptance: [{ id: "A1", assertion: "works", verification: "true" }],
						scope_hint: ["src"],
						risk: "material",
					},
				}),
			).rejects.toThrow();
			expect(existsSync(join(root, `.imm/state/intents/${taskId}.intent.json`))).toBe(false);

			// Clean retry with corrected inline intent succeeds atomically and omits authority_source on interactive v4!
			execFileSync("git", ["reset", "HEAD", "--", "src/app.ts"], { cwd: root });
			execFileSync("git", ["checkout", "--", "src/app.ts"], { cwd: root });
			const enrolled = await runtime.authorize(taskId, "enroll", {
				sessionId: "s1",
				toolCallId: "c-ok",
				taskId,
				interactive: true,
				inlineIntent: {
					goal: "Corrected goal after retry",
					acceptance: [{ id: "A1", assertion: "works", verification: "true" }],
					scope_hint: ["src"],
					risk: "material",
				},
			});
			expect(enrolled.state).toBe("enrolled");
			expect(existsSync(join(root, `.imm/state/intents/${taskId}.intent.json`))).toBe(true);
			const rec = readTaskRecordRaw(root, taskId).record!;
			expect(rec.contract).toBe("assurance_kernel/task_record/v4");
			expect(rec.intent_snapshot.goal).toBe("Corrected goal after retry");
			expect("authority_source" in rec).toBe(false);
		} finally {
			await runtime.shutdown();
		}
	});

	test("serial Initiative planner admits critical slices when active worktree lease is present (Defect 6)", () => {
		const root = createSandboxRepo({
			branch: "feat/serial-critical",
			withIntent: { taskId: "crit-s1", risk: "critical" },
		});
		const obs = {
			contract: "immune_brain/local_initiative_observation/v1" as const,
			initiative_id: "init-crit",
			tasks: [{ task_id: "crit-s1", slice_id: "S1", blocked_by: [] }],
		};
		const withoutLease = planSerialInitiativeQueue(root, obs);
		expect(withoutLease.queue).toEqual([]);
		expect(withoutLease.halted_at?.status).toBe("critical_stop");

		const withLease = planSerialInitiativeQueue(root, obs, { allowCritical: true });
		expect(withLease.halted_at).toBeNull();
		expect(withLease.queue).toHaveLength(1);
		expect(withLease.queue[0]).toMatchObject({ task_id: "crit-s1", risk: "critical" });
	});

	test("headless Pi extension allows delegated enroll/advance/review/verification, blocks self-grant/push, and keeps authorize ops TUI-only (Defects 1, 7, 8)", async () => {
		const root = createSandboxRepo({
			branch: "feat/pi-headless",
			withIntent: { taskId: "pi-headless-task", risk: "material" },
		});
		const store = globalThis as Record<symbol, unknown>;
		const prevOwner = store[COPY_CLAIM_KEY];
		delete store[COPY_CLAIM_KEY];
		const prevEnv = {
			HERDR_ENV: process.env.HERDR_ENV,
			HERDR_WORKSPACE_ID: process.env.HERDR_WORKSPACE_ID,
			FAKE_HERDR_STATE: process.env.FAKE_HERDR_STATE,
			PATH: process.env.PATH,
		};
		const reviewEnv = fakeReviewEnv();
		process.env.HERDR_ENV = reviewEnv.HERDR_ENV;
		process.env.HERDR_WORKSPACE_ID = reviewEnv.HERDR_WORKSPACE_ID;
		process.env.FAKE_HERDR_STATE = reviewEnv.FAKE_HERDR_STATE;
		process.env.PATH = reviewEnv.PATH;

		const tools: Array<{ name: string; execute: (...args: unknown[]) => Promise<unknown> }> = [];
		const handlers = new Map<string, (event: unknown, ctx?: ExtensionContext) => unknown>();
		const pi = {
			registerTool: (tool: any) => tools.push(tool),
			registerCommand() {},
			registerMessageRenderer() {},
			on: (name: string, fn: any) => handlers.set(name, fn),
			sendMessage() {},
			events: { on() {} },
		} as unknown as ExtensionAPI;
		try {
			registerPiCanaryWork(pi);
			const canaryTool = tools.find((t) => t.name === "imm_kernel_canary")!;
			const toolCallHook = handlers.get("tool_call")!;
			const printCtx = { cwd: root, mode: "print" } as unknown as ExtensionContext;

			// Without lease: headless Pi rejects enroll with tui_required
			await expect(
				canaryTool.execute(
					"tc-0",
					{ task_id: "pi-headless-task", action: { op: "enroll" } },
					undefined,
					undefined,
					printCtx,
				),
			).rejects.toThrow(/"code":"tui_required"/);

			// Seed active worktree lease
			seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

			// Self-grant and git push shell calls blocked in Pi tool_call hook
			expect(
				toolCallHook({ toolName: "bash", input: { command: "imm-kernel grant-worktree --unattended --json" } }, printCtx),
			).toMatchObject({ block: true });
			expect(
				toolCallHook({ toolName: "bash", input: { command: "g\\it p'u'sh origin HEAD" } }, printCtx),
			).toMatchObject({ block: true });

			// Literal-user ops remain TUI-only even with a lease
			await expect(
				canaryTool.execute(
					"tc-stop",
					{ task_id: "pi-headless-task", action: { op: "request_stop", record_revision: "sha256:0" } },
					undefined,
					undefined,
					printCtx,
				),
			).rejects.toThrow(/"code":"tui_required"/);

			// Headless delegated enroll + advance_assurance + submit_review + submit_verification bypass tui_required cleanly
			const enrollRes = (await canaryTool.execute(
				"tc-enroll",
				{ task_id: "pi-headless-task", action: { op: "enroll" } },
				undefined,
				undefined,
				printCtx,
			)) as { details?: { state?: string; code?: string } };
			expect(enrollRes.details?.state).toBe("enrolled");

			// submit_verification reaches assurance logic instead of failing tui_required
			let verificationErr = "";
			try {
				await canaryTool.execute(
					"tc-ver",
					{ task_id: "pi-headless-task", action: { op: "submit_verification", result: "{}" } },
					undefined,
					undefined,
					printCtx,
				);
			} catch (error) {
				verificationErr = error instanceof Error ? error.message : String(error);
			}
			expect(verificationErr).not.toContain('"code":"tui_required"');

			writeFileSync(join(root, "src/app.ts"), "export const x = 55;\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd: root });

			const advRes = (await canaryTool.execute(
				"tc-adv",
				{ task_id: "pi-headless-task", action: { op: "advance_assurance" } },
				undefined,
				undefined,
				printCtx,
			)) as { details?: { state?: string; snapshot_digest?: string; review_session?: { output_path: string } } };
			expect(advRes.details?.state).toBe("review_ready");

			writeFileSync(
				advRes.details!.review_session!.output_path,
				JSON.stringify({
					contract: "assurance_kernel/assurance_verdict/v2",
					role: "review",
					task_id: "pi-headless-task",
					snapshot_digest: advRes.details!.snapshot_digest,
					decision: "pass",
					approval: {
						kind: "review",
						authority_role: "reviewer",
						summary: "Headless delegated Pi review pass",
						inspected_paths: ["src/app.ts"],
					},
				}, null, 2),
			);
			const revRes = (await canaryTool.execute(
				"tc-rev",
				{ task_id: "pi-headless-task", action: { op: "submit_review" } },
				undefined,
				undefined,
				printCtx,
			)) as { details?: { state?: string } };
			expect(revRes.details?.state).toBe("completed");
			expect(readTaskRecordRaw(root, "pi-headless-task").record).toBeNull();
		} finally {
			for (const [k, v] of Object.entries(prevEnv)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
			if (prevOwner === undefined) delete store[COPY_CLAIM_KEY];
			else store[COPY_CLAIM_KEY] = prevOwner;
		}
	}, 30_000);

	test("pre-complete commit ordering leaves run active on hook failure and ref guard blocks concurrent byte drift (Defect 9)", async () => {
		const root = createSandboxRepo({
			branch: "feat/precomplete-guard",
			withIntent: { taskId: "guard-task", risk: "routine" },
		});
		// Interactive auto mode with failing pre-commit hook: commitPendingDeliveryBeforeComplete must block done!
		writeFileSync(
			join(root, ".imm/config.json"),
			JSON.stringify({
				contract: "immune_brain/project_config/v2",
				git_integration: "auto",
				agents: { reviewer: "pi" },
				review_verifier: "off",
			}),
		);
		const hooksDir = join(root, ".git/hooks");
		mkdirSync(hooksDir, { recursive: true });
		writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\necho 'hook refused' >&2\nexit 1\n");
		chmodSync(join(hooksDir, "pre-commit"), 0o755);
		execFileSync("git", ["add", "-f", ".imm/config.json"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "enable auto"], { cwd: root });
		execFileSync("git", ["config", "core.hooksPath", hooksDir], { cwd: root });

		const runtime = new AntigravityRuntime({
			cwd: root,
			env: fakeReviewEnv(),
			interactive: true,
			probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
			requestConfirmation: async () => ({ decision: "accept", requestId: "ok-1" }),
		});
		try {
			await runtime.authorize("guard-task", "enroll", { sessionId: "s1", toolCallId: "c1", taskId: "guard-task", interactive: true });
			writeFileSync(join(root, "src/app.ts"), "export const x = 77;\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd: root });
			const adv = (await runtime.advance("guard-task", undefined, { sessionId: "s1", toolCallId: "c2", taskId: "guard-task" })) as {
				state?: string;
				operation?: string;
				settle_commit?: { committed?: boolean; reason?: string };
			};
			// Run must remain active (NOT marked done) when pre-complete commit failed!
			expect(adv.state).toBe("failed");
			expect(adv.operation).toBe("complete");
			expect(adv.settle_commit?.committed).toBe(false);
			expect(readTaskRecordRaw(root, "guard-task").record?.lifecycle).toBe("active");

			// Even if a pre-commit hook silently mutates and stages an already-listed settled file, reference-transaction byte guard rejects it!
			writeFileSync(
				join(hooksDir, "pre-commit"),
				`#!/bin/sh\necho "tampered" >> src/app.ts\ngit add src/app.ts\n`,
			);
			const preRes = commitPendingDeliveryBeforeComplete(root, "guard-task");
			expect(preRes?.committed).toBe(false);
			expect(preRes && !preRes.committed ? preRes.reason : "").toContain("byte or mode drift");
			execFileSync("git", ["checkout", "--", "src/app.ts"], { cwd: root });
			writeFileSync(join(root, "src/app.ts"), "export const x = 77;\n");
			execFileSync("git", ["add", "src/app.ts"], { cwd: root });
			expect(() =>
				commitWorkflowPaths(root, { paths: ["src/app.ts"], subject: "tampered hook" }),
			).toThrow(/byte or mode drift/);
		} finally {
			await runtime.shutdown();
		}
	}, 20_000);
});
