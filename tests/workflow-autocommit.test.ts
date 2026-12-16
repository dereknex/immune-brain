import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commitSettledDelivery, commitWorkflowPaths, settleCommitSubject, stageSettledAuditPaths, withSettleCommit } from "../plugins/immune-brain/runtime/assurance/workflow_autocommit";
import { withCompletionDelivery } from "../plugins/immune-brain/runtime/claude/mcp_server";
import { singleTaskEnrollmentDirt } from "../plugins/immune-brain/runtime/kernel/enrollment";
import { canonicalIntentHash, parseTaskIntentV1 } from "../plugins/immune-brain/runtime/kernel/intent";
import { recoverKernelStoreFollowUps } from "../plugins/immune-brain/runtime/kernel/storage";
import { auditRunRecordPath, auditRunTerminalProofPath } from "../plugins/immune-brain/runtime/kernel/storage_paths";
import { taskStatusIdentity, writeEnrollmentBaseline } from "../plugins/immune-brain/runtime/workspace_scope";
import { seedKernelRunForTest } from "./fixtures/mutation-authority-test-seam";

const SUBJECT = "chore(imm): commit Enrollment preconditions for demo-task";
const roots: string[] = [];
const git = (root: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();

/** A committed repository with tracked files inside and outside the listed set. */
function repo(): string {
	const root = mkdtempSync(join(tmpdir(), "imm-autocommit-"));
	roots.push(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Project Author");
	git(root, "config", "user.email", "author@example.test");
	// A machine-wide core.hooksPath would hide the hooks these tests install.
	git(root, "config", "core.hooksPath", ".git/hooks");
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, "docs"), { recursive: true });
	for (const [path, text] of [["src/a.ts", "a0\n"], ["src/b.ts", "b0\n"], ["src/gone.ts", "gone\n"], ["other/staged.ts", "s0\n"], ["other/loose.ts", "l0\n"]]) {
		mkdirSync(join(root, path, ".."), { recursive: true });
		writeFileSync(join(root, path), text);
	}
	git(root, "add", "-A");
	git(root, "commit", "-qm", "fixture");
	return root;
}

/** Index entry and worktree bytes of one path, the observable state the commit must not disturb. */
const observed = (root: string, path: string) => ({
	index: git(root, "ls-files", "--stage", "--", path),
	worktree: readFileSync(join(root, path), "utf8"),
});
/** Status lines with their leading column intact; `git()` trims it away. */
const statusLines = (root: string) =>
	execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean).sort();
const committedPaths = (root: string, rev = "HEAD") => git(root, "show", "--name-only", "--format=", rev).split("\n").filter(Boolean).sort();
const state = (root: string) => ({
	head: git(root, "rev-parse", "HEAD"),
	branch: git(root, "symbolic-ref", "HEAD"),
	status: git(root, "status", "--porcelain=v1", "--untracked-files=all"),
	config: readFileSync(join(root, ".git/config"), "utf8"),
});

afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("commitWorkflowPaths", () => {
	test("untracked, modified, staged and deleted listed paths land in exactly one commit", () => {
		const root = repo();
		const base = git(root, "rev-parse", "HEAD");
		const config = readFileSync(join(root, ".git/config"), "utf8");
		writeFileSync(join(root, "docs/new.md"), "new\n");
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		writeFileSync(join(root, "src/b.ts"), "b1\n");
		git(root, "add", "--", "src/b.ts");
		rmSync(join(root, "src/gone.ts"));

		const result = commitWorkflowPaths(root, { paths: ["src/b.ts", "docs/new.md", "src/a.ts", "src/gone.ts", "src/a.ts"], subject: SUBJECT });

		expect(result).toEqual({ committed: true, commit: git(root, "rev-parse", "HEAD"), paths: ["docs/new.md", "src/a.ts", "src/b.ts", "src/gone.ts"] });
		expect(git(root, "rev-parse", "HEAD~1")).toBe(base);
		expect(git(root, "log", "-1", "--format=%s%n%an <%ae>")).toBe(`${SUBJECT}\nProject Author <author@example.test>`);
		expect(committedPaths(root)).toEqual(["docs/new.md", "src/a.ts", "src/b.ts", "src/gone.ts"]);
		expect(git(root, "show", "HEAD:src/a.ts")).toBe("a1");
		expect(git(root, "show", "HEAD:docs/new.md")).toBe("new");
		expect(git(root, "status", "--porcelain=v1")).toBe("");
		expect(git(root, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
		expect(readFileSync(join(root, ".git/config"), "utf8")).toBe(config);
	});

	test("unrelated staged, unstaged and untracked paths stay byte-identical in the index and the worktree", () => {
		const root = repo();
		writeFileSync(join(root, "other/staged.ts"), "s1\n");
		git(root, "add", "--", "other/staged.ts");
		writeFileSync(join(root, "other/staged.ts"), "s2\n");
		writeFileSync(join(root, "other/loose.ts"), "l1\n");
		writeFileSync(join(root, "other/scratch.txt"), "notes\n");
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const before = { staged: observed(root, "other/staged.ts"), loose: observed(root, "other/loose.ts") };

		const result = commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT });

		expect(result).toMatchObject({ committed: true, paths: ["src/a.ts"] });
		expect(committedPaths(root)).toEqual(["src/a.ts"]);
		expect(observed(root, "other/staged.ts")).toEqual(before.staged);
		expect(observed(root, "other/loose.ts")).toEqual(before.loose);
		expect(readFileSync(join(root, "other/scratch.txt"), "utf8")).toBe("notes\n");
		expect(statusLines(root)).toEqual(["?? other/scratch.txt", " M other/loose.ts", "MM other/staged.ts"].sort());
		expect(git(root, "diff", "--cached", "--name-only")).toBe("other/staged.ts");
	});

	test("a listed staged change restored to HEAD in the worktree stays staged", () => {
		const root = repo();
		writeFileSync(join(root, "src/a.ts"), "staged user content\n");
		git(root, "add", "--", "src/a.ts");
		writeFileSync(join(root, "src/a.ts"), "a0\n");
		const staged = observed(root, "src/a.ts");
		const before = state(root);
		expect(commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toEqual({ committed: false });
		expect(state(root)).toEqual(before);
		writeFileSync(join(root, "src/b.ts"), "b1\n");
		expect(commitWorkflowPaths(root, { paths: ["src/a.ts", "src/b.ts"], subject: SUBJECT })).toMatchObject({ committed: true, paths: ["src/b.ts"] });
		expect(committedPaths(root)).toEqual(["src/b.ts"]);
		expect(observed(root, "src/a.ts")).toEqual(staged);
	});

	test("an empty or all-clean list creates no commit", () => {
		const root = repo();
		writeFileSync(join(root, "other/loose.ts"), "l1\n");
		const before = state(root);
		expect(commitWorkflowPaths(root, { paths: [], subject: SUBJECT })).toEqual({ committed: false });
		expect(commitWorkflowPaths(root, { paths: ["src/a.ts", "src/b.ts", "docs/absent.md"], subject: SUBJECT })).toEqual({ committed: false });
		expect(state(root)).toEqual(before);
	});

	test("a failing pre-commit hook throws with Git's message, commits nothing and leaves no staged trace", () => {
		const root = repo();
		const hook = join(root, ".git/hooks/pre-commit");
		writeFileSync(hook, "#!/bin/sh\necho 'policy says no' >&2\nexit 1\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		writeFileSync(join(root, "docs/new.md"), "new\n");
		const before = state(root);

		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts", "docs/new.md"], subject: SUBJECT })).toThrow(/git commit failed: [\s\S]*policy says no/);

		// Nothing was retried around the hook, and the untracked path is untracked again.
		expect(state(root)).toEqual(before);
		expect(git(root, "diff", "--cached", "--name-only")).toBe("");
	});

	test("hooks run on a successful commit", () => {
		const root = repo();
		const hook = join(root, ".git/hooks/pre-commit");
		writeFileSync(hook, "#!/bin/sh\ntouch \"$(git rev-parse --git-dir)/hook-ran\"\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		expect(commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT }).committed).toBe(true);
		expect(readFileSync(join(root, ".git/hook-ran"), "utf8")).toBe("");
	});

	for (const name of ["pre-commit", "prepare-commit-msg", "commit-msg"]) test(`${name} cannot add an unrelated path to the final commit`, () => {
		const root = repo();
		writeFileSync(join(root, "other/staged.ts"), "s1\n");
		git(root, "add", "--", "other/staged.ts");
		writeFileSync(join(root, "other/staged.ts"), "s2\n");
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		writeFileSync(join(root, "docs/new.md"), "new\n");
		const before = state(root);
		const unrelated = observed(root, "other/staged.ts");
		const hook = join(root, `.git/hooks/${name}`);
		writeFileSync(hook, "#!/bin/sh\ngit add -- other/staged.ts\n");
		chmodSync(hook, 0o755);
		if (name === "pre-commit") {
			expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts", "docs/new.md"], subject: SUBJECT })).toThrow(/automatic commit refuses hook changes/);
			expect(state(root)).toEqual(before);
		} else {
			expect(commitWorkflowPaths(root, { paths: ["src/a.ts", "docs/new.md"], subject: SUBJECT }).committed).toBe(true);
			expect(committedPaths(root)).toEqual(["docs/new.md", "src/a.ts"]);
		}
		expect(observed(root, "other/staged.ts")).toEqual(unrelated);
	});
	for (const alteration of ["remove path", "change subject"]) test(`hooks cannot ${alteration} in the final commit`, () => {
		const root = repo();
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const before = state(root);
		const hook = join(root, `.git/hooks/${alteration === "remove path" ? "pre-commit" : "commit-msg"}`);
		writeFileSync(hook, alteration === "remove path"
			? "#!/bin/sh\ngit reset -q HEAD -- src/a.ts\n"
			: "#!/bin/sh\necho 'changed subject' > \"$1\"\n");
		chmodSync(hook, 0o755);
		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toThrow();
		expect(state(root)).toEqual(before);
	});
	test("a configured reference-transaction hook keeps its input and phases", () => {
		const root = repo();
		mkdirSync(join(root, "custom-hooks"));
		git(root, "config", "core.hooksPath", "custom-hooks");
		const hook = join(root, "custom-hooks/reference-transaction");
		writeFileSync(hook, "#!/bin/sh\necho \"$1\" >> .git/ref-phases\ncat >> .git/ref-input\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const config = readFileSync(join(root, ".git/config"), "utf8");
		expect(commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT }).committed).toBe(true);
		const phases = readFileSync(join(root, ".git/ref-phases"), "utf8").trim().split("\n");
		expect(phases).toContain("prepared");
		expect(phases.at(-1)).toBe("committed");
		expect(readFileSync(join(root, ".git/ref-input"), "utf8")).toContain(" refs/heads/main");
		expect(readFileSync(join(root, ".git/config"), "utf8")).toBe(config);
	});
	for (const refusal of [false, true]) test(`a user guard.cjs stays byte-identical when hooks ${refusal ? "refuse" : "accept"}`, () => {
		const root = repo();
		mkdirSync(join(root, "custom-hooks"));
		git(root, "config", "core.hooksPath", "custom-hooks");
		writeFileSync(join(root, "custom-hooks/guard.cjs"), "// user-owned hook helper\n");
		git(root, "add", "--", "custom-hooks/guard.cjs");
		git(root, "commit", "-qm", "existing hook helper");
		const helper = observed(root, "custom-hooks/guard.cjs");
		const hook = join(root, "custom-hooks/pre-commit");
		writeFileSync(hook, `#!/bin/sh\ncat custom-hooks/guard.cjs > .git/helper-used\nexit ${refusal ? 1 : 0}\n`);
		chmodSync(hook, 0o755);
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const before = state(root);
		if (refusal) {
			expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toThrow();
			expect(state(root)).toEqual(before);
		} else {
			expect(commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT }).committed).toBe(true);
			expect(committedPaths(root)).toEqual(["src/a.ts"]);
		}
		expect(observed(root, "custom-hooks/guard.cjs")).toEqual(helper);
		expect(readFileSync(join(root, ".git/helper-used"), "utf8")).toBe(helper.worktree);
	});

	test("hooks retain their invocation location when loading a parent-directory policy", () => {
		const root = repo();
		mkdirSync(join(root, ".githooks/_"), { recursive: true });
		git(root, "config", "core.hooksPath", ".githooks/_");
		writeFileSync(join(root, ".githooks/pre-commit"), "#!/bin/sh\necho 'parent-directory policy says no' >&2\nexit 1\n");
		const hook = join(root, ".githooks/_/pre-commit");
		writeFileSync(hook, '#!/bin/sh\nhelper="$(dirname "$0")/../pre-commit"\n[ "$(git config core.hooksPath)" = ".githooks/_" ] || exit 0\n[ -f "$helper" ] || exit 0\nexec sh "$helper" "$@"\n');
		chmodSync(hook, 0o755);
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const before = state(root);
		expect(() => git(root, "commit", "--only", "-m", SUBJECT, "--", "src/a.ts")).toThrow(/parent-directory policy says no/);
		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toThrow(/parent-directory policy says no/);
		expect(state(root)).toEqual(before);
	});

	for (const name of ["pre-commit", "reference-transaction"]) {
		for (const glob of [undefined, "1"]) {
			test(`${name} keeps the caller's wildcard pathspec policy (GIT_GLOB_PATHSPECS=${glob})`, () => {
				const keys = ["GIT_LITERAL_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_NOGLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"];
				const saved = keys.map((key) => process.env[key]);
				try {
					for (const key of keys) delete process.env[key];
					if (glob !== undefined) process.env.GIT_GLOB_PATHSPECS = glob;
					const root = repo();
					const hook = join(root, ".git/hooks", name);
					const check = name === "pre-commit"
						? "selected=$(git diff --cached --name-only -- '**/*.ts')\n"
						: '[ "$1" = "prepared" ] || exit 0\nread old next ref\nselected=$(git diff --name-only "$old" "$next" -- \'**/*.ts\')\n';
					writeFileSync(hook, `#!/bin/sh\n${check}[ -z "$selected" ] && exit 0\necho 'wildcard policy says no' >&2\nexit 1\n`);
					chmodSync(hook, 0o755);
					writeFileSync(join(root, "src/a.ts"), "a1\n");
					const before = state(root);
					expect(() => git(root, "commit", "--only", "-m", SUBJECT, "--", "src/a.ts")).toThrow(/wildcard policy says no/);
					expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toThrow(/wildcard policy says no/);
					expect(state(root)).toEqual(before);
				} finally {
					keys.forEach((key, index) => { if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index]; });
				}
			});
		}
	}

	test("disabled hooks via /dev/null permit a guarded commit without changing configuration", () => {
		const root = repo();
		git(root, "config", "core.hooksPath", "/dev/null");
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		expect(commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toMatchObject({ committed: true, paths: ["src/a.ts"] });
		expect(committedPaths(root)).toEqual(["src/a.ts"]);
		expect(git(root, "config", "core.hooksPath")).toBe("/dev/null");
	});

	test("a refusing reference-transaction hook still vetoes the commit", () => {
		const root = repo();
		const hook = join(root, ".git/hooks/reference-transaction");
		writeFileSync(hook, "#!/bin/sh\nif [ \"$1\" = prepared ]; then echo 'ref policy says no' >&2; exit 1; fi\n");
		chmodSync(hook, 0o755);
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const before = state(root);
		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toThrow(/ref policy says no/);
		expect(state(root)).toEqual(before);
	});

	test("an unmerged index is refused", () => {
		const root = repo();
		git(root, "checkout", "-q", "-b", "side");
		writeFileSync(join(root, "src/b.ts"), "side\n");
		git(root, "commit", "-qam", "side");
		git(root, "checkout", "-q", "main");
		writeFileSync(join(root, "src/b.ts"), "main\n");
		git(root, "commit", "-qam", "main");
		expect(() => git(root, "merge", "side")).toThrow();
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const head = git(root, "rev-parse", "HEAD");
		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT })).toThrow(/unmerged index/);
		expect(git(root, "rev-parse", "HEAD")).toBe(head);
	});

	test("an assume-unchanged or skip-worktree flag on a listed path is refused; the same flag elsewhere is not", () => {
		for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
			const root = repo();
			git(root, "update-index", flag, "src/a.ts");
			writeFileSync(join(root, "src/a.ts"), "hidden\n");
			writeFileSync(join(root, "src/b.ts"), "b1\n");
			const head = git(root, "rev-parse", "HEAD");
			expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts", "src/b.ts"], subject: SUBJECT })).toThrow(/assume-unchanged or skip-worktree paths: src\/a\.ts/);
			expect(git(root, "rev-parse", "HEAD")).toBe(head);
			expect(commitWorkflowPaths(root, { paths: ["src/b.ts"], subject: SUBJECT })).toMatchObject({ committed: true, paths: ["src/b.ts"] });
		}
	});

	test("a path escaping the repository, pathspec magic and a directory are refused", () => {
		const root = repo();
		const outside = mkdtempSync(join(tmpdir(), "imm-autocommit-outside-"));
		roots.push(outside);
		writeFileSync(join(outside, "secret.txt"), "secret\n");
		symlinkSync(outside, join(root, "link"));
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		writeFileSync(join(root, "src/b.ts"), "b1\n");
		const head = git(root, "rev-parse", "HEAD");
		for (const path of ["../escape.txt", "/etc/hosts", join(outside, "secret.txt"), "src/../../x", ".git/config", "", "src//a.ts"])
			expect(() => commitWorkflowPaths(root, { paths: [path], subject: SUBJECT })).toThrow(/outside the repository/);
		expect(() => commitWorkflowPaths(root, { paths: ["link/secret.txt"], subject: SUBJECT })).toThrow(/symbolic link/);
		expect(() => commitWorkflowPaths(root, { paths: ["src"], subject: SUBJECT })).toThrow(/file paths, not a directory/);
		// A glob is a literal file name, never a pattern over src/.
		expect(commitWorkflowPaths(root, { paths: ["src/*.ts", ":(glob)src/**"], subject: SUBJECT })).toEqual({ committed: false });
		expect(git(root, "rev-parse", "HEAD")).toBe(head);
		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: "two\nlines" })).toThrow(/one-line subject/);
	});

	test("an aborted signal and a project root below the repository root make no commit", () => {
		const root = repo();
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		const head = git(root, "rev-parse", "HEAD");
		expect(() => commitWorkflowPaths(root, { paths: ["src/a.ts"], subject: SUBJECT, signal: AbortSignal.abort() })).toThrow();
		expect(() => commitWorkflowPaths(join(root, "src"), { paths: ["a.ts"], subject: SUBJECT })).toThrow(/repository root/);
		expect(git(root, "rev-parse", "HEAD")).toBe(head);
	});
});

describe("settle commit under the Git integration preference (ADR 0024, SCN-4)", () => {
	const taskId = "settle-demo";
	const intentPath = `docs/plans/${taskId}.intent.json`;
	/**
	 * A task settled `done` over a staged in-scope edit, beside staged and
	 * unstaged out-of-scope dirt. The final attestation binds the real scoped
	 * identity, as a settlement in the user's working tree does.
	 */
	function settled(mode: "auto" | "manual" | null, gitignore = ".imm/state/\n.imm/config.json\n", auditExport: "git" | "local" | null = "git") {
		const root = repo();
		const intent = parseTaskIntentV1({ contract: "assurance_kernel/task_intent/v1", task_id: taskId, owner: "user", goal: "settle",
			risk: "routine", revision: 1, scope_hint: ["src/a.ts", intentPath],
			acceptance: [{ id: "AC1", assertion: "settle", verification: "true" }] });
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		writeFileSync(join(root, intentPath), `${JSON.stringify(intent, null, 2)}\n`);
		writeFileSync(join(root, ".gitignore"), gitignore);
		if (mode || auditExport) {
			mkdirSync(join(root, ".imm"), { recursive: true });
			writeFileSync(join(root, ".imm/config.json"), JSON.stringify({
				contract: "immune_brain/project_config/v2",
				...(mode ? { git_integration: mode } : {}),
				...(auditExport ? { audit_export: auditExport } : {}),
			}));
		}
		git(root, "add", "-A");
		git(root, "commit", "-qm", "plan");
		const base = git(root, "rev-parse", "HEAD");
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		git(root, "add", "--", "src/a.ts");
		writeFileSync(join(root, "other/staged.ts"), "s1\n");
		git(root, "add", "--", "other/staged.ts");
		writeFileSync(join(root, "other/loose.ts"), "l1\n");
		const draft = { contract: "assurance_kernel/task_record/v4", task_id: taskId, intent_snapshot: intent,
			intent_ref: { path: intentPath, content_hash: canonicalIntentHash(intent) }, git_base_head: base };
		const diffHash = taskStatusIdentity(root, draft).diff_hash;
		const seeded = seedKernelRunForTest(root, { task_id: taskId, terminal: { lifecycle: "done" }, record: { ...draft,
			lifecycle: "done", artifact_state: "frozen", baseline: `sha256:${"a".repeat(64)}`, findings: [], history: [],
			attestations: [{ id: "qa-1", kind: "qa", authority_role: "qa", actor_id: "qa", task_revision: 1,
				intent_content_hash: canonicalIntentHash(intent), diff_hash: diffHash, summary: "passed",
				acceptance_results: [{ acceptance_id: "AC1", status: "passed", summary: "passed" }] }] } });
		recoverKernelStoreFollowUps(root, taskId);
		const auditPaths = [auditRunRecordPath(taskId, seeded.run_id), auditRunTerminalProofPath(taskId, seeded.run_id)].sort();
		return { root, base, runId: seeded.run_id, auditPaths, intent };
	}

	test("auto commits settled scoped paths together with the exported audit pair and leaves every other path untouched", () => {
		const { root, base, auditPaths } = settled("auto");
		const outside = [observed(root, "other/staged.ts"), observed(root, "other/loose.ts")];
		const expectedPaths = [...auditPaths, "src/a.ts"].sort();
		const result = withCompletionDelivery(taskId, withSettleCommit(root, taskId, { state: "completed" }), root);
		expect(result).toMatchObject({ settle_commit: { mode: "auto", committed: true, paths: expectedPaths },
			delivery: { note: expect.stringContaining(git(root, "rev-parse", "HEAD")) } });
		expect(JSON.stringify(result)).not.toContain("commit however you prefer");
		expect(git(root, "rev-parse", "HEAD^")).toBe(base);
		expect(git(root, "log", "-1", "--format=%s")).toBe(settleCommitSubject(taskId));
		expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean)).toEqual(expectedPaths);
		expect(git(root, "status", "--short", "--", `.imm/audit/${taskId}`)).toBe("");
		expect([observed(root, "other/staged.ts"), observed(root, "other/loose.ts")]).toEqual(outside);
		// The seam a Host's completion result passes through carries the outcome once.
		const completion = withSettleCommit(root, taskId, { state: "completed" });
		expect(completion).toMatchObject({ state: "completed", settle_commit: { committed: false } });
		expect(git(root, "rev-parse", "HEAD^")).toBe(base);
	});

	for (const mode of ["manual", null] as const) test(`${mode ? "manual" : "no directive"} commits nothing and stages the exported audit pair`, () => {
		const { root, base, auditPaths, intent } = settled(mode);
		const outside = [observed(root, "other/staged.ts"), observed(root, "other/loose.ts")];
		expect(commitSettledDelivery(root, taskId)).toBeNull();
		const completed = withSettleCommit(root, taskId, { state: "completed" });
		expect(completed).toEqual({ state: "completed" });
		expect(withCompletionDelivery(taskId, completed, root)).toMatchObject({
			delivery: { note: expect.stringContaining("commit however you prefer") },
		});
		expect(git(root, "rev-parse", "HEAD")).toBe(base);
		const auditStatus = git(root, "status", "--short", "--", `.imm/audit/${taskId}`).split("\n").filter(Boolean);
		expect(auditStatus).toEqual(auditPaths.map((path) => `A  ${path}`));
		expect([observed(root, "other/staged.ts"), observed(root, "other/loose.ts")]).toEqual(outside);
		// Committing the staged task delivery + audit pair leaves subsequent single-task enrollment ignoring non-conflicting staged dirt outside scope_hint and refusing only in-scope dirt.
		git(root, "commit", "-qm", "user commit", "--", "src/a.ts", ...auditPaths);
		expect(singleTaskEnrollmentDirt(root, intentPath, intent)).toEqual([]);
		writeFileSync(join(root, "src/a.ts"), "a2\n");
		git(root, "add", "--", "src/a.ts");
		expect(singleTaskEnrollmentDirt(root, intentPath, intent)).toEqual(["src/a.ts"]);
		git(root, "reset", "--quiet", "HEAD", "--", "src/a.ts");
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		expect(singleTaskEnrollmentDirt(root, intentPath, intent)).toEqual([]);
	});

	// BR-REQ-3: the workspace root is a required argument, so no caller can silently
	// read settled evidence from the server process's own cwd. tsconfig.json includes
	// this file so the @ts-expect-error below is a real compile-time check: an optional
	// or defaulted root turns it into an unused-directive error.
	test("withCompletionDelivery requires the workspace root instead of defaulting to cwd", () => {
		// @ts-expect-error root: string is required
		const omitRoot = () => withCompletionDelivery(taskId, { state: "completed" });
		expect(omitRoot).toBeFunction();
		const { root } = settled("auto");
		expect(withCompletionDelivery(taskId, { state: "completed" }, root)).toHaveProperty("delivery");
	});

	test("auto and manual never sweep or stage an in-scope edit made after settlement", () => {
		const { root, base, auditPaths } = settled("auto");
		writeFileSync(join(root, "src/a.ts"), "a2\n");
		git(root, "add", "--", "src/a.ts");
		expect(commitSettledDelivery(root, taskId)).toMatchObject({ committed: false, reason: expect.stringContaining("changed after settlement") });
		expect(git(root, "rev-parse", "HEAD")).toBe(base);

		const manual = settled("manual");
		writeFileSync(join(manual.root, "src/a.ts"), "a2\n");
		git(manual.root, "add", "--", "src/a.ts");
		expect(stageSettledAuditPaths(manual.root, taskId)).toEqual([]);
		expect(git(manual.root, "status", "--short", "--", `.imm/audit/${taskId}`)).toBe(`?? .imm/audit/${taskId}/`);
		expect(auditPaths).toHaveLength(2);
	});

	test("auto commits the exported audit pair alone when the user already committed scoped changes", () => {
		const { root, auditPaths } = settled("auto");
		git(root, "commit", "-qm", "user commit", "--", "src/a.ts");
		const before = git(root, "rev-parse", "HEAD");
		const first = commitSettledDelivery(root, taskId);
		expect(first).toMatchObject({ mode: "auto", committed: true, paths: auditPaths });
		expect(git(root, "rev-parse", "HEAD^")).toBe(before);
		expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean)).toEqual(auditPaths);
		// Once both scoped changes and audit files are committed, a second call yields no commit.
		const after = git(root, "rev-parse", "HEAD");
		expect(commitSettledDelivery(root, taskId)).toMatchObject({ committed: false });
		expect(git(root, "rev-parse", "HEAD")).toBe(after);
	});

	test("auto and manual safely skip .gitignore-excluded .imm/audit/ paths without force-adding", () => {
		const autoIgnored = settled("auto", ".imm/\n");
		expect(commitSettledDelivery(autoIgnored.root, taskId)).toMatchObject({ mode: "auto", committed: true, paths: ["src/a.ts"] });
		expect(git(autoIgnored.root, "ls-files", "--", `.imm/audit/${taskId}`)).toBe("");

		const manualIgnored = settled("manual", ".imm/\n");
		expect(stageSettledAuditPaths(manualIgnored.root, taskId)).toEqual([]);
		expect(git(manualIgnored.root, "ls-files", "--", `.imm/audit/${taskId}`)).toBe("");
	});

	test("legacy flat audit layout (runId === null) settles cleanly under auto and manual", () => {
		for (const mode of ["auto", "manual"] as const) {
			const { root, base, runId, auditPaths } = settled(mode);
			const flatPaths = [`.imm/audit/${taskId}/task-record.json`, `.imm/audit/${taskId}/terminal-proof.json`];
			writeFileSync(join(root, flatPaths[0]), readFileSync(join(root, auditPaths.find((p) => p.endsWith("task-record.json"))!)));
			writeFileSync(join(root, flatPaths[1]), readFileSync(join(root, auditPaths.find((p) => p.endsWith("terminal-proof.json"))!)));
			rmSync(join(root, ".imm/state"), { recursive: true, force: true });
			rmSync(join(root, `.imm/audit/${taskId}/${runId}`), { recursive: true, force: true });
			withSettleCommit(root, taskId, { state: "completed" });
			if (mode === "auto") {
				expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean)).toEqual([...flatPaths, "src/a.ts"].sort());
			} else {
				expect(git(root, "rev-parse", "HEAD")).toBe(base);
				expect(git(root, "status", "--short", "--", `.imm/audit/${taskId}`).split("\n").filter(Boolean))
					.toEqual(flatPaths.map((path) => `A  ${path}`));
			}
		}
	});

	test("default audit_export: local stores proof in SQLite without creating .imm/audit/ files", () => {
		const autoLocal = settled("auto", ".imm/state/\n.imm/config.json\n", null);
		const result = withSettleCommit(autoLocal.root, taskId, { state: "completed" });
		expect(result).toMatchObject({ settle_commit: { mode: "auto", committed: true, paths: ["src/a.ts"] } });
		expect(existsSync(join(autoLocal.root, ".imm/audit"))).toBe(false);
		expect(git(autoLocal.root, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean)).toEqual(["src/a.ts"]);

		const manualLocal = settled("manual", ".imm/state/\n.imm/config.json\n", null);
		expect(withSettleCommit(manualLocal.root, taskId, { state: "completed" })).toEqual({ state: "completed" });
		expect(existsSync(join(manualLocal.root, ".imm/audit"))).toBe(false);
	});

	test("a result that did not settle done passes through untouched", () => {
		const { root, base } = settled("auto");
		const review = { state: "review_ready" };
		expect(withSettleCommit(root, taskId, review)).toBe(review);
		expect(git(root, "rev-parse", "HEAD")).toBe(base);
	});

	test("upfront serial Initiative authorization commits exact scoped paths per settled Slice even under manual while standalone manual stays uncommitted (V12-S3-A2)", () => {
		const { root, base } = settled("manual", ".imm/state/\n.imm/config.json\n", null);
		const outside = [observed(root, "other/staged.ts"), observed(root, "other/loose.ts")];
		writeFileSync(join(root, "scratch.md"), "keep me unstaged\n");
		// Standalone manual without sequentialInitiativeAuthorized commits nothing.
		expect(commitSettledDelivery(root, taskId)).toBeNull();
		expect(git(root, "rev-parse", "HEAD")).toBe(base);

		// With sequentialInitiativeAuthorized, withSettleCommit commits only the slice's scoped paths.
		const committed = withSettleCommit(root, taskId, { state: "completed" }, { sequentialInitiativeAuthorized: true });
		expect(committed).toMatchObject({
			settle_commit: {
				mode: "serial_initiative",
				committed: true,
				paths: ["src/a.ts"],
			},
		});
		expect(git(root, "rev-parse", "HEAD^")).toBe(base);
		expect(git(root, "log", "-1", "--format=%s")).toBe(settleCommitSubject(taskId));
		expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean)).toEqual(["src/a.ts"]);
		expect([observed(root, "other/staged.ts"), observed(root, "other/loose.ts")]).toEqual(outside);
		expect(readFileSync(join(root, "scratch.md"), "utf8")).toBe("keep me unstaged\n");

		// Failing pre-commit hook under sequentialInitiativeAuthorized returns committed: false without moving HEAD.
		const hookRepo = settled("manual", ".imm/state/\n.imm/config.json\n", null);
		const hookPath = join(hookRepo.root, ".git/hooks/pre-commit");
		writeFileSync(hookPath, "#!/bin/sh\necho 'hook blocked' >&2\nexit 1\n");
		chmodSync(hookPath, 0o755);
		const failed = withSettleCommit(hookRepo.root, taskId, { state: "completed" }, { sequentialInitiativeAuthorized: true });
		expect(failed).toMatchObject({
			settle_commit: {
				mode: "serial_initiative",
				committed: false,
				reason: expect.stringContaining("hook blocked"),
			},
		});
		expect(git(hookRepo.root, "rev-parse", "HEAD")).toBe(hookRepo.base);
	});

	test("commitSettledDelivery preserves pre-existing non-conflicting staged modified and added baseline entries outside the commit tree", () => {
		const root = repo();
		const s1TaskId = "slice-one";
		const s1IntentPath = `docs/plans/${s1TaskId}.intent.json`;
		const intent = parseTaskIntentV1({
			contract: "assurance_kernel/task_intent/v1",
			task_id: s1TaskId,
			owner: "user",
			goal: "deliver src/a.ts beside staged baseline",
			risk: "routine",
			revision: 1,
			scope_hint: ["src/a.ts", s1IntentPath],
			acceptance: [{ id: "AC1", assertion: "settle", verification: "true" }],
		});
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		writeFileSync(join(root, s1IntentPath), `${JSON.stringify(intent, null, 2)}\n`);
		writeFileSync(join(root, ".gitignore"), ".imm/state/\n.imm/config.json\n");
		mkdirSync(join(root, ".imm"), { recursive: true });
		writeFileSync(join(root, ".imm/config.json"), JSON.stringify({
			contract: "immune_brain/project_config/v2",
			git_integration: "auto",
			audit_export: "local",
		}));
		git(root, "add", s1IntentPath, ".gitignore");
		git(root, "commit", "-qm", "plan s1");
		const base = git(root, "rev-parse", "HEAD");

		// Pre-existing non-conflicting staged modified + staged added sibling draft before Enrollment baseline.
		writeFileSync(join(root, "other/staged.ts"), "s1-baseline\n");
		writeFileSync(join(root, "docs/plans/sibling.intent.json"), "{\"sibling\":true}\n");
		git(root, "add", "--", "other/staged.ts", "docs/plans/sibling.intent.json");
		writeEnrollmentBaseline(root, [s1IntentPath], true);

		const beforeModified = observed(root, "other/staged.ts");
		const beforeSibling = observed(root, "docs/plans/sibling.intent.json");

		// Stage S1 delivery.
		writeFileSync(join(root, "src/a.ts"), "a1\n");
		git(root, "add", "--", "src/a.ts");
		const draft = {
			contract: "assurance_kernel/task_record/v4",
			task_id: s1TaskId,
			intent_snapshot: intent,
			intent_ref: { path: s1IntentPath, content_hash: canonicalIntentHash(intent) },
			git_base_head: base,
		};
		const diffHash = taskStatusIdentity(root, draft).diff_hash;
		seedKernelRunForTest(root, {
			task_id: s1TaskId,
			terminal: { lifecycle: "done" },
			record: {
				...draft,
				lifecycle: "done",
				artifact_state: "frozen",
				baseline: `sha256:${"a".repeat(64)}`,
				findings: [],
				history: [],
				attestations: [{
					id: "qa-1",
					kind: "qa",
					authority_role: "qa",
					actor_id: "qa",
					task_revision: 1,
					intent_content_hash: canonicalIntentHash(intent),
					diff_hash: diffHash,
					summary: "passed",
					acceptance_results: [{ acceptance_id: "AC1", status: "passed", summary: "passed" }],
				}],
			},
		});
		recoverKernelStoreFollowUps(root, s1TaskId);

		const settle = commitSettledDelivery(root, s1TaskId);
		expect(settle).toMatchObject({ mode: "auto", committed: true, paths: ["src/a.ts"] });
		expect(git(root, "show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean)).toEqual(["src/a.ts"]);
		const headTree = git(root, "ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
		expect(headTree).not.toContain("docs/plans/sibling.intent.json");
		expect(git(root, "show", "HEAD:other/staged.ts")).toBe("s0");
		expect(observed(root, "other/staged.ts")).toEqual(beforeModified);
		expect(observed(root, "docs/plans/sibling.intent.json")).toEqual(beforeSibling);
		expect(git(root, "diff", "--cached", "--name-only").split("\n").filter(Boolean).sort()).toEqual([
			"docs/plans/sibling.intent.json",
			"other/staged.ts",
		]);
	});
});
