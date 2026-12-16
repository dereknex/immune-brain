import { execFileSync } from "node:child_process";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { captureReviewFacts } from "../plugins/immune-brain/runtime/assurance/review_evidence";
import { readBackendClaim } from "../plugins/immune-brain/runtime/kernel/backend_claim";
import { enrollCanaryTask, runEnrollmentRehearsal } from "../plugins/immune-brain/runtime/kernel/enrollment";
import {
	createEnrollmentAuthorityRegistry,
	type EnrollmentCapabilityBinding,
} from "../plugins/immune-brain/runtime/kernel/enrollment_authority";
import { preparePiCanary } from "../plugins/immune-brain/runtime/kernel/pi_canary_prepare";
import { readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import {
	captureGitTaskRevisionSnapshot,
	captureGitTaskSnapshot,
	dirtyScopePaths,
	taskRevisionDiffHash,
	usesBranchDelivery,
	writeEnrollmentBaseline,
} from "../plugins/immune-brain/runtime/workspace_scope";

const NOW = "2026-08-12T00:00:00.000Z";
const TASK = "dirty-scope-task";
const SCOPE = ["src"];

function git(root: string, args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A committed repository holding the task's TaskIntent, one in-scope file and one out-of-scope file. */
function repo(): string {
	const root = mkdtempSync(join(tmpdir(), "enrollment-dirty-scope-"));
	mkdirSync(join(root, ".imm/state"), { recursive: true });
	mkdirSync(join(root, "docs", "plans"), { recursive: true });
	mkdirSync(join(root, "src"), { recursive: true });
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "test@example.com"]);
	git(root, ["config", "user.name", "Test"]);
	git(root, ["config", "core.hooksPath", "/dev/null"]);
	writeFileSync(
		join(root, "docs", "plans", `${TASK}.intent.json`),
		`${JSON.stringify({
			contract: "assurance_kernel/task_intent/v1",
			task_id: TASK,
			owner: "user",
			goal: "goal",
			acceptance: [{ id: "acc-1", assertion: "a", verification: "bun test" }],
			scope_hint: SCOPE,
			risk: "routine",
			revision: 1,
		}, null, 2)}\n`,
	);
	writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
	writeFileSync(join(root, "src", "task.ts"), "export const task = 'base';\n");
	writeFileSync(join(root, "outside.ts"), "export const outside = 'base';\n");
	git(root, ["add", "-A"]);
	git(root, ["commit", "-qm", "fixture"]);
	return root;
}

function bindingFor(root: string): EnrollmentCapabilityBinding {
	const prep = preparePiCanary(root, { task_id: TASK, now: NOW });
	return {
		task_id: TASK,
		intent_path: `docs/plans/${TASK}.intent.json`,
		intent_revision: 1,
		intent_content_hash: prep.intent?.content_hash ?? "sha256:any",
		preparation_digest: prep.digest,
		actor_id: "user",
		confirmation_ref: "pi-confirm-001",
		nonce: "nonce-001",
	};
}

function enroll(root: string) {
	const registry = createEnrollmentAuthorityRegistry();
	const binding = bindingFor(root);
	const capability = registry.issue(binding);
	const input = {
		task_id: TASK,
		intent_path: binding.intent_path,
		intent_revision: 1,
		preparation_digest: binding.preparation_digest,
		capability,
		capability_binding: binding,
		now: NOW,
	};
	return { registry, capability, input };
}

function dirtyScope(root: string, kind: "staged" | "modified" | "untracked" | "deleted" | "renamed-out"): string {
	if (kind === "deleted") {
		git(root, ["rm", "-q", "src/task.ts"]);
		return "src/task.ts";
	}
	if (kind === "renamed-out") {
		// A staged rename to an out-of-scope destination: with rename detection
		// only moved/task.ts would be listed and the in-scope deletion hidden.
		mkdirSync(join(root, "moved"), { recursive: true });
		git(root, ["mv", "src/task.ts", "moved/task.ts"]);
		return "src/task.ts";
	}
	if (kind === "untracked") {
		writeFileSync(join(root, "src", "new.ts"), "export const added = true;\n");
		return "src/new.ts";
	}
	writeFileSync(join(root, "src", "task.ts"), "export const task = 'early';\n");
	if (kind === "staged") git(root, ["add", "src/task.ts"]);
	return "src/task.ts";
}

// Spec branch-boundary-r2 D23: a task starts clean apart from its own planning
// artifacts, so any in-scope dirt refuses Enrollment before authority is spent.
describe("Enrollment refuses in-scope dirt", () => {
	for (const kind of ["staged", "modified", "untracked", "deleted", "renamed-out"] as const) {
		test(`a ${kind} in-scope path blocks Enrollment before any authority is spent`, () => {
			const root = repo();
			try {
				const path = dirtyScope(root, kind);
				expect(dirtyScopePaths(root, SCOPE, TASK)).toEqual([path]);

				const { registry, capability, input } = enroll(root);
				const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
				expect(rehearsal.evidence.outcome).toBe("not_ready");
				expect(rehearsal.evidence.blockers.join("\n")).toContain("workspace_not_clean:");
				expect(rehearsal.evidence.blockers.join("\n")).toContain(path);
				// The Host commits these paths itself; the refusal never hands that to the user.
				expect(rehearsal.evidence.blockers.join("\n")).not.toMatch(/commit, stash or revert|commit (them|these|it) /i);

				expect(() => enrollCanaryTask(root, input, registry)).toThrow(
					new RegExp(`workspace_not_clean: .*${path.replace(".", "\\.")}`),
				);
				expect(registry.isConsumed(capability)).toBe(false);
				expect(readTaskRecordRaw(root, TASK).record).toBeNull();
				expect(readBackendClaim(root)).toBeNull();
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		});
	}

});

// ADR 0044 (V12-S1-A1): out-of-scope unstaged/untracked baseline dirt coexists
// safely across Enrollment, Freeze, QA, and Settlement while staged or touched
// baseline dirt fails closed.
describe("ADR 0044 baseline dirt coexistence (V12-S1-A1)", () => {
	for (const path of ["outside.ts", "scratch.txt", ".imm/audit/other-task/terminal-proof.json"]) {
		test(`allows out-of-scope unstaged/untracked dirt at Enrollment and snapshots: ${path}`, () => {
			const root = repo();
			try {
				const baseHead = git(root, ["rev-parse", "HEAD"]);
				mkdirSync(join(root, path, ".."), { recursive: true });
				writeFileSync(join(root, path), "dirty\n");
				const { registry, capability, input } = enroll(root);
				const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
				expect(rehearsal.evidence.outcome).toBe("ready");

				const enrolled = enrollCanaryTask(root, input, registry);
				expect(enrolled.record.lifecycle).toBe("active");
				expect(registry.isConsumed(capability)).toBe(true);

				writeFileSync(join(root, "src", "task.ts"), "export const task = 'work';\n");
				git(root, ["add", "src/task.ts"]);
				expect(Object.keys(captureGitTaskSnapshot(root, SCOPE, TASK).staged_files)).toEqual(["src/task.ts"]);
				expect(Object.keys(captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK).changed_paths)).toEqual(["src/task.ts"]);
				expect(readFileSync(join(root, path), "utf8")).toBe("dirty\n");
			} finally { rmSync(root, { recursive: true, force: true }); }
		});
	}

	test("allows non-conflicting staged dirt outside scope_hint (including Initiative and sibling drafts) at Enrollment and excludes it from delivery snapshots", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			mkdirSync(join(root, "docs", "initiatives"), { recursive: true });
			writeFileSync(join(root, "outside.ts"), "export const outside = 'staged';\n");
			writeFileSync(join(root, "docs", "initiatives", "demo.md"), "# Demo\n");
			writeFileSync(join(root, "docs", "plans", "other.intent.json"), "{}\n");
			git(root, ["add", "outside.ts", "docs/initiatives/demo.md", "docs/plans/other.intent.json"]);
			const { registry, capability, input } = enroll(root);
			const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
			expect(rehearsal.evidence.outcome).toBe("ready");

			const enrolled = enrollCanaryTask(root, input, registry);
			expect(enrolled.record.lifecycle).toBe("active");
			expect(registry.isConsumed(capability)).toBe(true);
			const baseline = JSON.parse(readFileSync(join(root, ".imm/state/enrollment-baseline.json"), "utf8"));
			expect(Object.keys(baseline.staged_files).sort()).toEqual([
				"docs/initiatives/demo.md",
				"docs/plans/other.intent.json",
				"outside.ts",
			]);

			writeFileSync(join(root, "src", "task.ts"), "export const task = 'work';\n");
			git(root, ["add", "src/task.ts"]);
			expect(Object.keys(captureGitTaskSnapshot(root, SCOPE, TASK).staged_files)).toEqual(["src/task.ts"]);
			expect(Object.keys(captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK).changed_paths)).toEqual(["src/task.ts"]);
			expect(readFileSync(join(root, "outside.ts"), "utf8")).toBe("export const outside = 'staged';\n");
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("fails closed with baseline_dirt_modified when a baseline-staged file is edited, deleted, unstaged, or re-staged mid-task", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			writeFileSync(join(root, "outside.ts"), "export const outside = 'staged-v1';\n");
			git(root, ["add", "outside.ts"]);
			const { registry, input } = enroll(root);
			enrollCanaryTask(root, input, registry);

			// Edit in worktree while index remains unchanged.
			writeFileSync(join(root, "outside.ts"), "export const outside = 'mutated';\n");
			expect(() => captureGitTaskSnapshot(root, SCOPE, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);

			// Re-stage with mutated bytes.
			git(root, ["add", "outside.ts"]);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);

			// Unstage back to HEAD.
			git(root, ["reset", "-q", "HEAD", "--", "outside.ts"]);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);

			// Delete from worktree.
			rmSync(join(root, "outside.ts"));
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("rejects out-of-repo scope paths and detects symlinked baseline target drift", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			const { symlinkSync } = require("node:fs");
			symlinkSync("outside.ts", join(root, "out-link"));
			const { registry, input } = enroll(root);
			enrollCanaryTask(root, input, registry);

			rmSync(join(root, "out-link"));
			symlinkSync("src/task.ts", join(root, "out-link"));
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*out-link/);
			expect(() => captureGitTaskRevisionSnapshot(root, ["../outside"], baseHead, TASK)).toThrow(/not a canonical project-relative path/);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("fails closed on edited/re-staged baseline docs/plans notes, index-only/mode-only baseline staged drift, and rollback before authority publish on unsupported 160000 index entry", () => {
		// 1. Baseline-staged non-intent docs/plans/* (Blocking #1) & index-only/mode-only drift (Advisory)
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			writeFileSync(join(root, "docs", "plans", "notes.md"), "baseline notes\n");
			writeFileSync(join(root, "outside.ts"), "export const outside = 'staged-v1';\n");
			git(root, ["add", "docs/plans/notes.md", "outside.ts"]);
			const { registry, input } = enroll(root);
			enrollCanaryTask(root, input, registry);

			// Unmodified baseline-staged docs/plans/notes.md stays excluded from delivery.
			writeFileSync(join(root, "src", "task.ts"), "export const task = 1;\n");
			git(root, ["add", "src/task.ts"]);
			expect(Object.keys(captureGitTaskSnapshot(root, SCOPE, TASK).staged_files)).toEqual(["src/task.ts"]);

			// Changing only mode of baseline-staged outside.ts (identical worktree bytes) fails closed.
			git(root, ["update-index", "--chmod=+x", "outside.ts"]);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);
			git(root, ["update-index", "--chmod=-x", "outside.ts"]);

			// Changing only index blob OID of baseline-staged outside.ts while keeping worktree bytes equal fails closed.
			const altBlob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
				cwd: root,
				input: "other staged bytes\n",
				encoding: "utf8",
			}).trim();
			git(root, ["update-index", "--cacheinfo", `100644,${altBlob},outside.ts`]);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);

			// Restore outside.ts index to match worktree, then edit and re-stage docs/plans/notes.md -> must fail closed, never enter delivery.
			git(root, ["add", "outside.ts"]);
			writeFileSync(join(root, "docs", "plans", "notes.md"), "modified notes\n");
			git(root, ["add", "docs/plans/notes.md"]);
			expect(() => captureGitTaskSnapshot(root, SCOPE, TASK)).toThrow(/baseline_dirt_modified: .*docs\/plans\/notes\.md/);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*docs\/plans\/notes\.md/);
		} finally { rmSync(root, { recursive: true, force: true }); }

		// 2. Unsupported 160000 submodule/gitlink index entry rejects BEFORE consuming capability or committing enrollment (Blocking #2).
		const subRoot = repo();
		try {
			const baseHead = git(subRoot, ["rev-parse", "HEAD"]);
			git(subRoot, ["update-index", "--add", "--cacheinfo", `160000,${baseHead},submod`]);
			const { registry, capability, input } = enroll(subRoot);
			expect(() => enrollCanaryTask(subRoot, input, registry)).toThrow(/unsupported mode 160000/);
			expect(readBackendClaim(subRoot)).toBeNull();
			expect(readTaskRecordRaw(subRoot, TASK).record).toBeNull();
			expect(registry.isConsumed(capability)).toBe(false);
			expect(existsSync(join(subRoot, ".imm/state/enrollment-baseline.json"))).toBe(false);
		} finally { rmSync(subRoot, { recursive: true, force: true }); }
	});

	test("fails closed with baseline_dirt_modified when baseline dirt is modified, deleted, or staged mid-task", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			writeFileSync(join(root, "outside.ts"), "export const outside = 'before';\n");
			writeFileSync(join(root, "scratch.txt"), "keep\n");
			const { registry, input } = enroll(root);
			enrollCanaryTask(root, input, registry);

			writeFileSync(join(root, "outside.ts"), "export const outside = 'mutated';\n");
			expect(() => captureGitTaskSnapshot(root, SCOPE, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*outside\.ts/);

			writeFileSync(join(root, "outside.ts"), "export const outside = 'before';\n");
			rmSync(join(root, "scratch.txt"));
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*scratch\.txt/);

			writeFileSync(join(root, "scratch.txt"), "keep\n");
			git(root, ["add", "scratch.txt"]);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(/baseline_dirt_modified: .*scratch\.txt/);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});

	test("usesBranchDelivery ignores retired imm-lane/* branch names without a baseline", () => {
		const root = repo();
		try {
			git(root, ["checkout", "-qb", "imm-lane/init/dirty-scope-task"]);
			expect(usesBranchDelivery(root, TASK)).toBe(false);
		} finally { rmSync(root, { recursive: true, force: true }); }
	});
});

describe("task-path derivation fails closed on pre-Enrollment scope changes", () => {
	test("a staged in-scope path equal to the baseline stops both derivations", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			writeFileSync(join(root, "src", "task.ts"), "export const task = 'early';\n");
			git(root, ["add", "src/task.ts"]);
			// A baseline written over a dirty scope: what an Enrollment that
			// predates the dirty-scope refusal left behind.
			writeEnrollmentBaseline(root);

			const refusal = /staged changes that predate Enrollment and cannot become task work: src\/task\.ts/;
			expect(() => captureGitTaskSnapshot(root, SCOPE, TASK)).toThrow(refusal);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(refusal);
			expect(() => taskRevisionDiffHash(root, SCOPE, baseHead)).toThrow(refusal);

			// Reverting and reapplying yields the same bytes and stays refused.
			git(root, ["checkout", "HEAD", "--", "src/task.ts"]);
			writeFileSync(join(root, "src", "task.ts"), "export const task = 'early';\n");
			git(root, ["add", "src/task.ts"]);
			expect(() => captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK)).toThrow(refusal);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("the task's own staged sidecar inside the scope enrolls and passes both derivations; another task's does not", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			const scope = ["docs/plans"];
			const own = `docs/plans/${TASK}.intent.json`;
			const other = "docs/plans/other-task.intent.json";
			const intent = JSON.parse(readFileSync(join(root, own), "utf8"));
			writeFileSync(join(root, own), `${JSON.stringify({ ...intent, scope_hint: scope }, null, 2)}\n`);
			git(root, ["add", own]);

			// Staged but uncommitted at Enrollment: exempt from the refusal.
			expect(dirtyScopePaths(root, scope, TASK)).toEqual([]);
			const { registry, input } = enroll(root);
			expect(enrollCanaryTask(root, input, registry).record).toMatchObject({ task_id: TASK, lifecycle: "active" });

			// The baseline holds the sidecar, yet neither derivation hard-stops on it.
			expect(Object.keys(captureGitTaskSnapshot(root, scope, TASK).staged_files)).toEqual([own]);
			expect(Object.keys(captureGitTaskRevisionSnapshot(root, scope, baseHead, TASK).changed_paths)).toEqual([own]);
			expect(() => taskRevisionDiffHash(root, scope, baseHead, TASK)).not.toThrow();

			// Legacy dirty baselines still fail closed; new clean-start enrollment
			// excludes its planning files from withheld user dirt.
			writeEnrollmentBaseline(root);
			// The exemption is bound to the task id: a different task, or no
			// task id, still stops on the same baseline-equal path.
			const refusal = new RegExp(`staged changes that predate Enrollment and cannot become task work: ${own.replace(/\./g, "\\.")}`);
			expect(() => captureGitTaskSnapshot(root, scope, "other-task")).toThrow(refusal);
			expect(() => captureGitTaskRevisionSnapshot(root, scope, baseHead, "other-task")).toThrow(refusal);
			expect(() => taskRevisionDiffHash(root, scope, baseHead)).toThrow(refusal);

			// Another task's baseline-equal sidecar still stops this task.
			writeFileSync(join(root, other), "{}\n");
			git(root, ["add", other]);
			writeEnrollmentBaseline(root);
			const otherRefusal = /staged changes that predate Enrollment and cannot become task work: docs\/plans\/other-task\.intent\.json/;
			expect(() => captureGitTaskSnapshot(root, scope, TASK)).toThrow(otherRefusal);
			expect(() => captureGitTaskRevisionSnapshot(root, scope, baseHead, TASK)).toThrow(otherRefusal);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("work staged after a clean-scope baseline is task work; out-of-scope baseline dirt stays ignored", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			writeFileSync(join(root, "outside.ts"), "export const outside = 'dirty';\n");
			writeEnrollmentBaseline(root);
			writeFileSync(join(root, "src", "task.ts"), "export const task = 'work';\n");
			git(root, ["add", "src/task.ts"]);

			expect(Object.keys(captureGitTaskSnapshot(root, SCOPE, TASK).staged_files)).toEqual(["src/task.ts"]);
			expect(Object.keys(captureGitTaskRevisionSnapshot(root, SCOPE, baseHead, TASK).changed_paths)).toEqual(["src/task.ts"]);
			// The user's out-of-scope dirt is untouched.
			expect(git(root, ["status", "--short", "--", "outside.ts"])).toBe("M outside.ts");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Review revision publication", () => {
	function manifestInput(root: string, baseHead: string) {
		return {
			taskId: TASK,
			baseHead,
			scopeHint: SCOPE,
			expectedDiffHash: taskRevisionDiffHash(root, SCOPE, baseHead),
			outcomes: { "acc-1": { status: "passed" as const, summary: "verified" } },
		};
	}

	test("refuses a revision that carries no task change and publishes no ref", () => {
		const root = repo();
		try {
			const baseHead = git(root, ["rev-parse", "HEAD"]);
			expect(() => captureReviewFacts(root, manifestInput(root, baseHead))).toThrow(
				/review revision carries no task change/,
			);
			expect(git(root, ["for-each-ref", "refs/immune-brain"])).toBe("");

			writeFileSync(join(root, "src", "task.ts"), "export const task = 'work';\n");
			git(root, ["add", "src/task.ts"]);
			const facts = captureReviewFacts(root, manifestInput(root, baseHead));
			expect(facts.changed_paths).toEqual(["src/task.ts"]);
			expect(facts.revision.review_tree).not.toBe(git(root, ["rev-parse", `${baseHead}^{tree}`]));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("Enrollment dirt classification (staged_in_scope vs unstaged_in_scope)", () => {
	test("allows out-of-scope staged and unstaged drafts, refuses staged in-scope dirt with git reset hint, and classifies unstaged in-scope dirt", () => {
		const root = repo();
		try {
			// Out-of-scope unstaged and staged planning drafts do not block Enrollment.
			mkdirSync(join(root, "docs", "specs"), { recursive: true });
			writeFileSync(join(root, "docs", "plans", "sibling.intent.json"), "{}\n");
			writeFileSync(join(root, "docs", "specs", "sibling.spec.md"), "# Sibling\n");
			{
				const { registry, capability, input } = enroll(root);
				const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
				expect(rehearsal.evidence.outcome).toBe("ready");
			}

			git(root, ["add", "docs/plans/sibling.intent.json", "docs/specs/sibling.spec.md"]);
			{
				const { registry, capability, input } = enroll(root);
				const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
				expect(rehearsal.evidence.outcome).toBe("ready");
			}

			// Staged in-scope dirt blocks with staged_in_scope and git reset hint.
			writeFileSync(join(root, "src", "task.ts"), "export const task = 'staged-conflict';\n");
			git(root, ["add", "src/task.ts"]);
			{
				const { registry, capability, input } = enroll(root);
				const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
				expect(rehearsal.evidence.outcome).toBe("not_ready");
				const blocker = rehearsal.evidence.blockers.join("\n");
				expect(blocker).toContain("workspace_not_clean: src/task.ts");
				expect(blocker).toContain("staged_in_scope: src/task.ts");
				expect(blocker).toContain("git reset HEAD -- src/task.ts");
				expect(blocker).not.toContain("docs/plans/sibling.intent.json");
				expect(blocker).not.toMatch(/commit, stash or revert|commit (them|these|it) /i);
			}

			// Unstage in-scope file while leaving its working-tree edit: classifies as unstaged_in_scope.
			git(root, ["reset", "HEAD", "--", "src/task.ts"]);
			{
				const { registry, capability, input } = enroll(root);
				const rehearsal = runEnrollmentRehearsal(root, input, capability, registry);
				expect(rehearsal.evidence.outcome).toBe("not_ready");
				const blocker = rehearsal.evidence.blockers.join("\n");
				expect(blocker).toContain("workspace_not_clean: src/task.ts");
				expect(blocker).toContain("unstaged_in_scope: src/task.ts");
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
