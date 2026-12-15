import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { runKernelCli } from "../plugins/immune-brain/runtime/v4_runtime";
import { KERNEL_DB_RELATIVE, STATE_RELATIVE } from "../plugins/immune-brain/runtime/kernel/storage_paths";
import { IN_SESSION_AGENT_ENV_VARS } from "../plugins/immune-brain/runtime/kernel/worktree_delegation";
import { cleanupWorktreeDelegationForTest, kernelStoreDbForTest, seedKernelRunForTest, seedWorktreeDelegationForTest } from "./fixtures/mutation-authority-test-seam";
import {
	classifyInspectVerdict,
	HUMAN_REQUIRED_INSPECT_REASONS,
	REWORK_INSPECT_REASONS,
} from "../plugins/immune-brain/runtime/kernel/inspect_projection";
import { canonicalIntentHash, parseTaskIntentV1 } from "../plugins/immune-brain/runtime/kernel/intent";
import { InspectV1Schema } from "../scripts/inspect-contract-schema";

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

function createInspectFixtureRepo(options: { riskFloor?: { material?: string[]; critical?: string[] } } = {}): {
	root: string;
	baseSha: string;
} {
	const root = mkdtempSync(join(tmpdir(), "imm-inspect-contract-"));
	roots.push(root);
	const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "feat/inspect-test");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	git("config", "core.hooksPath", "/dev/null");
	mkdirSync(join(root, ".imm"), { recursive: true });
	appendFileSync(join(root, ".git/info/exclude"), ".imm/state/\n");
	writeFileSync(
		join(root, ".imm/config.json"),
		JSON.stringify({ contract: "immune_brain/project_config/v2", agents: { reviewer: "pi" }, review_verifier: "off" }),
	);
	writeFileSync(join(root, "README.md"), "base\n");
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "auth"), { recursive: true });
	mkdirSync(join(root, "security"), { recursive: true });
	writeFileSync(join(root, "src/index.ts"), "export const v = 0;\n");
	writeFileSync(join(root, "auth/session.ts"), "export const auth = 0;\n");
	writeFileSync(join(root, "security/key.ts"), "export const sec = 0;\n");
	if (options.riskFloor) {
		writeFileSync(
			join(root, ".imm/risk-floor.json"),
			`${JSON.stringify({
				contract: "assurance_kernel/risk_floor/v1",
				material: { paths: options.riskFloor.material ?? [] },
				critical: { paths: options.riskFloor.critical ?? [] },
			}, null, 2)}\n`,
		);
	}
	git("add", "-A");
	git("commit", "-qm", "base commit");
	const baseSha = git("rev-parse", "HEAD");
	return { root, baseSha };
}

async function settleDelegatedTask(
	root: string,
	taskId: string,
	goal: string,
	scopeHint: string[],
	risk: "routine" | "material" | "critical",
	editFn: () => string[],
): Promise<void> {
	const runtime = new AntigravityRuntime({
		cwd: root,
		env: fakeReviewEnv(),
		interactive: false,
		probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
	});
	try {
		await runtime.authorize(taskId, "enroll", {
			sessionId: "s1",
			toolCallId: `enroll-${taskId}`,
			taskId,
			interactive: false,
			inlineIntent: {
				goal,
				acceptance: [{ id: "A1", assertion: "passes", verification: "true" }],
				scope_hint: scopeHint,
				risk,
			},
		});
		const changed = editFn();
		execFileSync("git", ["add", ...changed], { cwd: root });
		let step = (await runtime.advance(taskId, undefined, {
			sessionId: "s1",
			toolCallId: `qa-adv-${taskId}`,
			taskId,
		})) as {
			state?: string;
			snapshot_digest?: string;
			review_session?: { output_path: string };
		};
		if (step.state === "review_ready") {
			writeFileSync(
				step.review_session!.output_path,
				JSON.stringify({
					contract: "assurance_kernel/assurance_verdict/v2",
					role: "review",
					task_id: taskId,
					snapshot_digest: step.snapshot_digest,
					decision: "pass",
					approval: {
						kind: "review",
						authority_role: "reviewer",
						summary: "Reviewed",
						inspected_paths: changed,
					},
				}, null, 2),
			);
			step = (await runtime.submitReview(taskId, undefined, {
				sessionId: "s1",
				toolCallId: `rev-${taskId}`,
				taskId,
			})) as typeof step;
		}
		if (step.state !== "completed") {
			step = (await runtime.advance(taskId, undefined, {
				sessionId: "s1",
				toolCallId: `settle-${taskId}`,
				taskId,
			})) as typeof step;
		}
		expect(step).toMatchObject({ state: "completed" });
	} finally {
		await runtime.shutdown();
	}
}

describe("imm-kernel inspect --json machine contract", () => {
	test("emits single JSON object on stdout, stays strictly read-only, and exposes delegation defaults when idle", async () => {
		const { root, baseSha } = createInspectFixtureRepo();
		const binOut = spawnSync(BIN, ["inspect", "--base", baseSha, "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(binOut.status).toBe(0);
		expect(binOut.stderr).toBe("");
		const parsed = InspectV1Schema.parse(JSON.parse(binOut.stdout));
		expect(parsed.contract).toBe("assurance_kernel/inspect/v1");
		expect(parsed.expect).toBe("run");
		expect(parsed.verdict).toBe("rework");
		expect(parsed.delegation).toEqual({ unattended: false, no_push: false, no_tracker: false });
		expect(parsed.run).toBeNull();
		expect(parsed.risk_floor).toMatchObject({
			base_ref: baseSha,
			base_valid: true,
			highest_risk: null,
			changed_paths: [],
			covered_by_settled_proof: false,
		});
		// Read-only invariant: never initializes sqlite or state directory
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);
		expect(existsSync(join(root, STATE_RELATIVE))).toBe(false);
	});

	test("computes --base risk-floor highest tier and proof coverage across routine, material, critical, uncovered commits, and dirty trees", async () => {
		const { root, baseSha } = createInspectFixtureRepo({
			riskFloor: { material: ["auth"], critical: ["security"] },
		});
		seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

		// 1. Settle a routine task on src/index.ts
		await settleDelegatedTask(root, "task-routine", "Edit routine file", ["src"], "routine", () => {
			writeFileSync(join(root, "src/index.ts"), "export const v = 1;\n");
			return ["src/index.ts"];
		});
		const afterRoutine = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(afterRoutine.expect).toBe("run");
		expect(afterRoutine.verdict).toBe("pass");
		expect(afterRoutine.delegation).toMatchObject({ unattended: true, no_push: true, no_tracker: true });
		expect(afterRoutine.run).toMatchObject({
			task_id: "task-routine",
			status: "done",
			settled: true,
			risk_class: "routine",
			authority_source: "delegated_worktree",
		});
		expect(afterRoutine.risk_floor).toMatchObject({
			base_ref: baseSha,
			base_valid: true,
			highest_risk: "routine",
			changed_paths: ["src/index.ts"],
			covered_by_settled_proof: true,
		});
		expect(afterRoutine.unmet_reasons).toEqual([]);
		expect(afterRoutine.feedback).toBeNull();

		// 2. Settle a material task on auth/session.ts (floor raises to material!)
		await settleDelegatedTask(root, "task-material", "Edit auth file", ["auth"], "routine", () => {
			writeFileSync(join(root, "auth/session.ts"), "export const auth = 2;\n");
			return ["auth/session.ts"];
		});
		const afterMaterial = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(afterMaterial.expect).toBe("run");
		expect(afterMaterial.verdict).toBe("pass");
		expect(afterMaterial.risk_floor).toMatchObject({
			highest_risk: "material",
			changed_paths: ["auth/session.ts", "src/index.ts"],
			covered_by_settled_proof: true,
		});

		// 3. Make an un-attested direct commit touching security/key.ts -> critical & NOT covered!
		writeFileSync(join(root, "security/key.ts"), "export const sec = 999;\n");
		execFileSync("git", ["add", "security/key.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "unattested edit"], { cwd: root });
		const afterUncovered = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(afterUncovered.expect).toBe("run");
		expect(afterUncovered.verdict).toBe("human_required");
		expect(afterUncovered.risk_floor).toMatchObject({
			highest_risk: "critical",
			covered_by_settled_proof: false,
			coverage_reason: "uncovered_base_changes",
		});
		expect(afterUncovered.risk_floor.uncovered_paths).toContain("security/key.ts");
		expect(afterUncovered.unmet_reasons).toContain("uncovered_base_changes");
		expect(afterUncovered.feedback).toMatchObject({
			status: "rework_required",
		});
		expect(afterUncovered.feedback.uncovered_paths).toContain("security/key.ts");

		// 4. Invalid --base ref fails cleanly inside structured inspect diagnostics
		const badBase = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", "refs/heads/does-not-exist", "--json"], root)).stdout),
		);
		expect(badBase.expect).toBe("run");
		expect(badBase.verdict).toBe("human_required");
		expect(badBase.risk_floor.base_valid).toBe(false);
		expect(badBase.unmet_reasons).toContain("invalid_base_ref");
	}, 60_000);

	test("reports structured feedback/unmet_reasons for unsettled run, scope drift, QA failure, and reviewer rejection", async () => {
		const { root, baseSha } = createInspectFixtureRepo();
		seedWorktreeDelegationForTest(root, { unattended: true });

		const runtime = new AntigravityRuntime({
			cwd: root,
			env: fakeReviewEnv(),
			interactive: false,
			probeHost: () => ({ ok: true, version: "1.0.0", platform: process.platform }),
		});
		const taskId = "diag-task";
		try {
			await runtime.authorize(taskId, "enroll", {
				sessionId: "s1",
				toolCallId: "c1",
				taskId,
				interactive: false,
				inlineIntent: {
					goal: "Diagnostic coverage",
					acceptance: [{
						id: "A1",
						assertion: "fails QA when signaled",
						verification: {
							contract: "assurance_kernel/verification_descriptor/v2",
							command: {
								executable: "sh",
								argv: ["-c", "test ! -f src/fail-qa.flag"],
								cwd: ".",
								timeout_ms: 10000,
								max_output_bytes: 4096,
							},
							environment: { prepare: null, writable_paths: [] },
						},
					}],
					scope_hint: ["src"],
					risk: "material",
				},
			});

			// A. Active unsettled run + QA failure
			writeFileSync(join(root, "src/index.ts"), "export const v = 2;\n");
			writeFileSync(join(root, "src/fail-qa.flag"), "fail\n");
			execFileSync("git", ["add", "src/index.ts", "src/fail-qa.flag"], { cwd: root });
			let qaFailRes = (await runtime.advance(taskId, undefined, {
				sessionId: "s1",
				toolCallId: "c2a",
				taskId,
			})) as { state?: string };
			if (qaFailRes.state === "verification_ready") {
				qaFailRes = (await runtime.submitVerification(taskId, undefined, {
					sessionId: "s1",
					toolCallId: "c2b",
					taskId,
				})) as { state?: string };
			}
			expect(qaFailRes.state).toBeDefined();
			const afterQaFail = InspectV1Schema.parse(
				JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
			);
			expect(afterQaFail.expect).toBe("run");
			expect(afterQaFail.verdict).toBe("rework");
			expect(afterQaFail.run?.settled).toBe(false);
			expect(afterQaFail.unmet_reasons).toEqual(expect.arrayContaining(["unsettled_run", "qa_failed"]));
			expect(afterQaFail.feedback!.failed_qa.length).toBeGreaterThan(0);

			// B. Scope drift (out-of-scope file staged) must surface in unmet_reasons rather than throwing
			writeFileSync(join(root, "README.md"), "drifted outside scope\n");
			execFileSync("git", ["add", "README.md"], { cwd: root });
			const afterDrift = InspectV1Schema.parse(
				JSON.parse((await runKernelCli(["inspect", "--json"], root)).stdout),
			);
			expect(afterDrift.expect).toBe("run");
			expect(afterDrift.verdict).toBe("rework");
			expect(afterDrift.unmet_reasons).toEqual(expect.arrayContaining(["unsettled_run", "scope_drift"]));
			expect(afterDrift.feedback!.scope_drift_paths).toContain("README.md");

			// Clean drift, resolve open QA finding after fixing flag, advance through QA pass, then record blocking Reviewer rejection
			execFileSync("git", ["reset", "HEAD", "--", "README.md"], { cwd: root });
			execFileSync("git", ["checkout", "--", "README.md"], { cwd: root });
			execFileSync("git", ["rm", "-qf", "src/fail-qa.flag"], { cwd: root });
			const { readTaskRecordRaw } = await import("../plugins/immune-brain/runtime/kernel/storage");
			const openQaFindings = (readTaskRecordRaw(root, taskId).record?.findings ?? []).filter(
				(f) => f.status === "open" && f.source === "execution",
			);
			for (const finding of openQaFindings) {
				await runtime.resolveFinding(taskId, finding.id, {
					sessionId: "s1",
					toolCallId: `resolve-${finding.id}`,
					taskId,
				});
			}
			const qaPassRes = (await runtime.advance(taskId, undefined, {
				sessionId: "s1",
				toolCallId: "c3a",
				taskId,
			})) as {
				state?: string;
				snapshot_digest?: string;
				review_session?: { output_path: string };
			};
			expect(qaPassRes.state).toBe("review_ready");
			writeFileSync(
				qaPassRes.review_session!.output_path,
				JSON.stringify({
					contract: "assurance_kernel/assurance_verdict/v2",
					role: "review",
					task_id: taskId,
					snapshot_digest: qaPassRes.snapshot_digest,
					decision: "rework",
					findings: [{
						id: "F1",
						kind: "blocking",
						acceptance_id: "A1",
						summary: "Missing negative test case",
						evidence: {
							trigger: "src/index.ts returns unvalidated value -> acceptance fails",
							caller_chain: ["src/index.ts"],
							violated: { kind: "acceptance", ref: "A1" },
						},
					}],
				}, null, 2),
			);
			await runtime.submitReview(taskId, undefined, {
				sessionId: "s1",
				toolCallId: "c4",
				taskId,
			});
			const afterReject = InspectV1Schema.parse(
				JSON.parse((await runKernelCli(["inspect", "--json"], root)).stdout),
			);
			expect(afterReject.expect).toBe("run");
			expect(afterReject.verdict).toBe("rework");
			expect(afterReject.unmet_reasons).toEqual(expect.arrayContaining(["unsettled_run", "reviewer_rejected"]));
			expect(afterReject.feedback!.blocking_findings[0]).toMatchObject({
				kind: "blocking",
				acceptance_id: "A1",
			});
			expect(afterReject.feedback!.blocking_findings[0].id).toContain("F1");
		} finally {
			await runtime.shutdown();
		}
	}, 30_000);

	test("rejects historical stale-proof coverage, reports dirty .imm/config.json, preserves git index mtime, and avoids head_sha misattribution (Defects 10-12)", async () => {
		const { root, baseSha } = createInspectFixtureRepo({
			riskFloor: { material: ["auth"], critical: ["security"] },
		});
		seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

		// Settle task-1 on src/index.ts
		await settleDelegatedTask(root, "hist-task-1", "Edit src/index.ts", ["src"], "routine", () => {
			writeFileSync(join(root, "src/index.ts"), "export const v = 1;\n");
			return ["src/index.ts"];
		});
		// Unreviewed commit modifying src/index.ts BEFORE task-2 runs!
		writeFileSync(join(root, "src/index.ts"), "export const v = 999;\n");
		execFileSync("git", ["add", "src/index.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "unreviewed edit between runs"], { cwd: root });

		// Settle task-2 on auth/session.ts
		await settleDelegatedTask(root, "hist-task-2", "Edit auth/session.ts", ["auth"], "material", () => {
			writeFileSync(join(root, "auth/session.ts"), "export const auth = 2;\n");
			return ["auth/session.ts"];
		});

		// Defect 10: src/index.ts had an unreviewed commit after hist-task-1 settled -> MUST be uncovered!
		const baseInspect = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(baseInspect.expect).toBe("run");
		expect(baseInspect.verdict).toBe("rework");
		expect(baseInspect.risk_floor.covered_by_settled_proof).toBe(false);
		expect(baseInspect.risk_floor.uncovered_paths).toContain("src/index.ts");
		expect(baseInspect.risk_floor.uncovered_paths).not.toContain("auth/session.ts");

		// Defect 12 (explicit historical inspect): head_sha must be null for historical hist-task-1
		const histInspect = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--task", "hist-task-1", "--json"], root)).stdout),
		);
		expect(histInspect.expect).toBe("run");
		expect(histInspect.verdict).toBe("pass");
		expect(histInspect.run!.task_id).toBe("hist-task-1");
		expect(histInspect.run!.head_sha).toBeNull();
		expect(histInspect.run!.proof_ref).toContain("sqlite:runs/hist-task-1/");

		// Defect 11: inspect must not modify .git/index mtime/bytes, and dirty .imm/config.json must fail clean checks
		const indexPath = join(root, ".git/index");
		const beforeMtime = statSync(indexPath).mtimeMs;
		const cleanCheck = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(cleanCheck.verdict).toBe("rework");
		expect(statSync(indexPath).mtimeMs).toBe(beforeMtime);

		writeFileSync(join(root, ".imm/config.json"), `${JSON.stringify({ contract: "immune_brain/project_config/v2", review_verifier: "off", dirty: true })}\n`);
		const dirtyConfigInspect = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(dirtyConfigInspect.verdict).toBe("rework");
		expect(dirtyConfigInspect.risk_floor.covered_by_settled_proof).toBe(false);
		expect(dirtyConfigInspect.risk_floor.coverage_reason).toBe("dirty_working_tree");
		expect(dirtyConfigInspect.risk_floor.uncovered_paths).toContain(".imm/config.json");
		execFileSync("git", ["checkout", "--", ".imm/config.json"], { cwd: root });

		// Defect 12 (untargeted inspect): missing terminal_proof_json OR checkout drift must set settled: false & head_sha: null
		writeFileSync(join(root, "auth/session.ts"), "export const auth = 3;\n");
		execFileSync("git", ["add", "auth/session.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "post-settle drift"], { cwd: root });
		const driftedUntargeted = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--json"], root)).stdout),
		);
		expect(driftedUntargeted.verdict).toBe("human_required");
		expect(driftedUntargeted.run!.task_id).toBe("hist-task-2");
		expect(driftedUntargeted.run!.settled).toBe(false);
		expect(driftedUntargeted.run!.head_sha).toBeNull();
		expect(driftedUntargeted.unmet_reasons).toContain("settled_proof_hash_mismatch");

		const db = kernelStoreDbForTest(root);
		try {
			db.prepare("UPDATE runs SET terminal_proof_json = NULL WHERE task_id = 'hist-task-2'").run();
		} finally {
			db.close();
		}
		const missingProofUntargeted = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--json"], root)).stdout),
		);
		expect(missingProofUntargeted.verdict).toBe("human_required");
		expect(missingProofUntargeted.run!.settled).toBe(false);
		expect(missingProofUntargeted.run!.head_sha).toBeNull();
		expect(missingProofUntargeted.unmet_reasons).toContain("terminal_proof_missing");
	}, 60_000);

	test("fails closed with base_not_ancestor when --base points at a diverged sibling branch (review #6342852291 #4)", async () => {
		const { root, baseSha } = createInspectFixtureRepo({
			riskFloor: { material: ["auth"], critical: ["security"] },
		});
		seedWorktreeDelegationForTest(root, { unattended: true, no_push: true, no_tracker: true });

		// Create a diverged sibling branch from common ancestor with x=2 on src/index.ts.
		execFileSync("git", ["checkout", "-qb", "sibling-main", baseSha], { cwd: root });
		writeFileSync(join(root, "src/index.ts"), "export const v = 2;\n");
		execFileSync("git", ["add", "src/index.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "sibling advances src/index.ts to 2"], { cwd: root });
		const siblingSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();

		// Switch back to feature branch and settle a task changing src/index.ts 0 -> 1.
		execFileSync("git", ["checkout", "-q", "feat/inspect-test"], { cwd: root });
		await settleDelegatedTask(root, "diverge-task", "Set src/index.ts to 1", ["src"], "routine", () => {
			writeFileSync(join(root, "src/index.ts"), "export const v = 1;\n");
			return ["src/index.ts"];
		});

		// Against common ancestor, coverage is true; against diverged sibling branch, diff 2 -> 1 was never reviewed!
		const ancestorInspect = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", baseSha, "--json"], root)).stdout),
		);
		expect(ancestorInspect.verdict).toBe("pass");
		expect(ancestorInspect.risk_floor.covered_by_settled_proof).toBe(true);

		const siblingInspect = InspectV1Schema.parse(
			JSON.parse((await runKernelCli(["inspect", "--base", siblingSha, "--json"], root)).stdout),
		);
		expect(siblingInspect.expect).toBe("run");
		expect(siblingInspect.verdict).toBe("human_required");
		expect(siblingInspect.risk_floor).toMatchObject({
			base_ref: siblingSha,
			base_valid: true,
			covered_by_settled_proof: false,
			coverage_reason: "base_not_ancestor",
		});
		expect(siblingInspect.risk_floor.uncovered_paths).toContain("src/index.ts");
		expect(siblingInspect.unmet_reasons).toContain("base_not_ancestor");
		expect(siblingInspect.feedback).toMatchObject({
			status: "rework_required",
		});
	}, 60_000);

	test("verdict classification and --expect commit via real bin/imm-kernel (AC1)", () => {
		const { root, baseSha } = createInspectFixtureRepo({
			riskFloor: { material: ["auth"], critical: ["security"] },
		});

		// 1. Empty diff under --expect commit without a Run -> pass, no .imm/state created
		const emptyCommitRes = spawnSync(BIN, ["inspect", "--base", baseSha, "--expect", "commit", "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(emptyCommitRes.status).toBe(0);
		const emptyCommit = InspectV1Schema.parse(JSON.parse(emptyCommitRes.stdout));
		expect(emptyCommit.expect).toBe("commit");
		expect(emptyCommit.verdict).toBe("pass");
		expect(emptyCommit.unmet_reasons).toEqual([]);
		expect(emptyCommit.feedback).toBeNull();
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);
		expect(existsSync(join(root, STATE_RELATIVE))).toBe(false);

		// 2. Routine-only commit without a Run under --expect commit -> pass, no .imm/state created
		writeFileSync(join(root, "src/index.ts"), "export const v = 10;\n");
		execFileSync("git", ["add", "src/index.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "routine cleanup commit"], { cwd: root });
		const routineCommitRes = spawnSync(BIN, ["inspect", "--base", baseSha, "--expect", "commit", "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(routineCommitRes.status).toBe(0);
		const routineCommit = InspectV1Schema.parse(JSON.parse(routineCommitRes.stdout));
		expect(routineCommit.expect).toBe("commit");
		expect(routineCommit.verdict).toBe("pass");
		expect(routineCommit.unmet_reasons).toEqual([]);
		expect(routineCommit.feedback).toBeNull();
		expect(existsSync(join(root, KERNEL_DB_RELATIVE))).toBe(false);
		expect(existsSync(join(root, STATE_RELATIVE))).toBe(false);

		// 3. Same routine commit under default --expect run still requires a Run (run-mode behavior unchanged)
		const routineRunRes = spawnSync(BIN, ["inspect", "--base", baseSha, "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(routineRunRes.status).toBe(0);
		const routineRun = InspectV1Schema.parse(JSON.parse(routineRunRes.stdout));
		expect(routineRun.expect).toBe("run");
		expect(routineRun.verdict).toBe("rework");
		expect(routineRun.unmet_reasons).toEqual(["no_run", "uncovered_base_changes"]);

		// 4. Dirty tree under --expect commit -> rework
		writeFileSync(join(root, "src/index.ts"), "export const v = 11;\n");
		const dirtyCommitRes = spawnSync(BIN, ["inspect", "--base", baseSha, "--expect", "commit", "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(dirtyCommitRes.status).toBe(0);
		const dirtyCommit = InspectV1Schema.parse(JSON.parse(dirtyCommitRes.stdout));
		expect(dirtyCommit.expect).toBe("commit");
		expect(dirtyCommit.verdict).toBe("rework");
		expect(dirtyCommit.unmet_reasons).toContain("dirty_working_tree");
		expect(dirtyCommit.unmet_reasons).not.toContain("no_run");
		execFileSync("git", ["checkout", "--", "src/index.ts"], { cwd: root });

		// 5. Critical floor commit without settled proof under --expect commit -> human_required with risk_floor_unsettled
		writeFileSync(join(root, "security/key.ts"), "export const sec = 42;\n");
		execFileSync("git", ["add", "security/key.ts"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "critical path commit"], { cwd: root });
		const criticalCommitRes = spawnSync(BIN, ["inspect", "--base", baseSha, "--expect", "commit", "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(criticalCommitRes.status).toBe(0);
		const criticalCommit = InspectV1Schema.parse(JSON.parse(criticalCommitRes.stdout));
		expect(criticalCommit.expect).toBe("commit");
		expect(criticalCommit.verdict).toBe("human_required");
		expect(criticalCommit.unmet_reasons).toEqual(["risk_floor_unsettled"]);
		expect(criticalCommit.unmet_reasons).not.toContain("no_run");
		expect(criticalCommit.unmet_reasons).not.toContain("uncovered_base_changes");
		expect(criticalCommit.feedback?.summary).toContain("critical risk floor");

		// 6. Invalid --expect CLI combinations exit 2 with invalid_command
		const invalidCases: string[][] = [
			["inspect", "--expect", "commit", "--json"],
			["inspect", "--base", baseSha, "--task", "some-task", "--expect", "commit", "--json"],
			["inspect", "--base", baseSha, "--expect", "bogus", "--json"],
			["inspect", "--base", baseSha, "--expect", "run", "--expect", "commit", "--json"],
			["inspect", "--json", "--base", baseSha, "--expect"],
			["inspect", "--base", baseSha, "--expect", "--json"],
		];
		for (const args of invalidCases) {
			const res = spawnSync(BIN, args, { cwd: root, env: cleanHostEnv(), encoding: "utf8" });
			expect(res.status).toBe(2);
			expect(JSON.parse(res.stdout)).toMatchObject({ error: { code: "invalid_command" } });
		}
	});

	test("open unresolved_user_decision projects verdict human_required via bin/imm-kernel", () => {
		const { root } = createInspectFixtureRepo();
		const intent = parseTaskIntentV1({
			contract: "assurance_kernel/task_intent/v1",
			task_id: "user-decision-task",
			goal: "User decision fixture",
			acceptance: [{ id: "A1", assertion: "passes", verification: "true" }],
			scope_hint: ["src"],
			risk: "routine",
			revision: 1,
			owner: "user",
		});
		const intentPath = "docs/plans/user-decision-task.intent.json";
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		writeFileSync(join(root, intentPath), `${JSON.stringify(intent, null, 2)}\n`);
		execFileSync("git", ["add", intentPath], { cwd: root });
		execFileSync("git", ["commit", "-qm", "add intent"], { cwd: root });
		const gitBaseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
		seedKernelRunForTest(root, {
			task_id: "user-decision-task",
			record: {
				contract: "assurance_kernel/task_record/v5",
				task_id: "user-decision-task",
				intent_snapshot: intent,
				intent_ref: { path: intentPath, content_hash: canonicalIntentHash(intent) },
				lifecycle: "active",
				artifact_state: "active",
				baseline: `sha256:${"a".repeat(64)}`,
				git_base_head: gitBaseHead,
				authority_source: "delegated_worktree",
				attestations: [],
				findings: [
					{
						id: "U1",
						kind: "unresolved_user_decision",
						source: "review",
						review_round: 1,
						acceptance_id: "A1",
						summary: "Choose migration path",
						status: "open",
					},
				],
				history: [],
			},
		});

		const res = spawnSync(BIN, ["inspect", "--json"], {
			cwd: root,
			env: cleanHostEnv(),
			encoding: "utf8",
		});
		expect(res.status).toBe(0);
		const parsed = InspectV1Schema.parse(JSON.parse(res.stdout));
		expect(parsed.expect).toBe("run");
		expect(parsed.verdict).toBe("human_required");
		expect(parsed.unmet_reasons).toContain("unresolved_user_decision");
	});

	test("classifyInspectVerdict table covers pass, rework, human_required, obligations, and fail-closed unknown reasons", () => {
		expect(classifyInspectVerdict([], null)).toBe("pass");
		expect(classifyInspectVerdict([], "submit_assurance")).toBe("pass");

		for (const reason of REWORK_INSPECT_REASONS) {
			expect(classifyInspectVerdict([reason], null)).toBe("rework");
		}
		expect(classifyInspectVerdict(["no_run", "dirty_working_tree"], null)).toBe("rework");

		for (const reason of HUMAN_REQUIRED_INSPECT_REASONS) {
			expect(classifyInspectVerdict([reason], null)).toBe("human_required");
			expect(classifyInspectVerdict(["unsettled_run", reason], null)).toBe("human_required");
		}

		expect(classifyInspectVerdict(["brand_new_unmapped_reason"], null)).toBe("human_required");
		expect(classifyInspectVerdict(["unsettled_run", "brand_new_unmapped_reason"], null)).toBe("human_required");
		expect(classifyInspectVerdict([], "revise_intent")).toBe("human_required");
		expect(classifyInspectVerdict([], "resolve_user_decision")).toBe("human_required");
	});
});
