import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { inspectEnrollmentGitBase, inspectUpstreamDivergence } from "../plugins/immune-brain/runtime/assurance/enrollment_git_base";
import { readQaBaseline } from "../plugins/immune-brain/runtime/assurance/verification";

// ADR 0036: an unborn HEAD refuses drive, so this Git-base read only reports
// which base exists. Nothing here creates a commit or a ref.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const git = (root: string, ...args: string[]) =>
	execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
function fixture() {
	const root = mkdtempSync(join(tmpdir(), "imm-git-base-"));
	roots.push(root);
	git(root, "init", "-q", "-b", "main");
	git(root, "config", "user.name", "Project Author");
	git(root, "config", "user.email", "author@example.test");
	return root;
}
const refExists = (root: string, ref: string) => spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd: root }).status === 0;
const headReads = (root: string) => spawnSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: root }).status === 0;

describe("inspectEnrollmentGitBase", () => {
	test("a committed HEAD reports that commit", () => {
		const root = fixture();
		writeFileSync(join(root, "base.txt"), "base\n");
		git(root, "add", "-A");
		git(root, "commit", "-qm", "base");
		expect(inspectEnrollmentGitBase(root)).toEqual({ state: "committed", head: git(root, "rev-parse", "HEAD") });
	});

	test("an absent branch is reported unborn without writing a ref or a commit", () => {
		const root = fixture();
		writeFileSync(join(root, "staged.txt"), "staged\n");
		git(root, "add", "--", "staged.txt");
		expect(inspectEnrollmentGitBase(root)).toEqual({ state: "unborn", branch: "refs/heads/main" });
		expect(refExists(root, "refs/heads/main")).toBe(false);
		expect(headReads(root)).toBe(false);
		expect(git(root, "ls-files", "--cached")).toBe("staged.txt");
	});

	test("a corrupt branch ref is an error and its bytes are left alone", () => {
		const root = fixture();
		const bytes = `${"a".repeat(40)}\n`;
		writeFileSync(join(root, ".git/refs/heads/main"), bytes);
		expect(() => inspectEnrollmentGitBase(root)).toThrow("Enrollment Git HEAD is invalid");
		expect(readFileSync(join(root, ".git/refs/heads/main"), "utf8")).toBe(bytes);
	});

	test("a directory outside any Git repository has no base", () => {
		const root = mkdtempSync(join(tmpdir(), "imm-not-git-"));
		roots.push(root);
		expect(() => inspectEnrollmentGitBase(root)).toThrow();
	});

	test("a detached HEAD that names no commit is not a base", () => {
		const root = mkdtempSync(join(tmpdir(), "imm-detached-"));
		roots.push(root);
		git(root, "init", "-q");
		writeFileSync(join(root, ".git/HEAD"), `${"a".repeat(40)}\n`);
		expect(() => inspectEnrollmentGitBase(root)).toThrow();
	});
});

describe("inspectUpstreamDivergence and repository qa-baseline", () => {
	test("reports ahead commits against @{u} or origin/HEAD (even non-main) and returns null without error when no remote or clean", () => {
		// Unborn or remote-less repo returns null cleanly.
		const localOnly = fixture();
		expect(inspectUpstreamDivergence(localOnly)).toBeNull();
		writeFileSync(join(localOnly, "a.txt"), "1\n");
		git(localOnly, "add", "a.txt");
		git(localOnly, "commit", "-qm", "init");
		expect(inspectUpstreamDivergence(localOnly)).toBeNull();

		// Local bare remote with default branch named "trunk" (not main).
		const remote = mkdtempSync(join(tmpdir(), "imm-bare-remote-"));
		roots.push(remote);
		git(remote, "init", "--bare", "-q", "-b", "trunk");

		const clone = mkdtempSync(join(tmpdir(), "imm-clone-"));
		roots.push(clone);
		git(clone, "init", "-q", "-b", "trunk");
		git(clone, "config", "user.name", "Project Author");
		git(clone, "config", "user.email", "author@example.test");
		writeFileSync(join(clone, "base.txt"), "base\n");
		git(clone, "add", "base.txt");
		git(clone, "commit", "-qm", "base");
		git(clone, "remote", "add", "origin", remote);
		git(clone, "push", "-u", "-q", "origin", "trunk");
		git(clone, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");

		expect(inspectUpstreamDivergence(clone)).toBeNull();

		writeFileSync(join(clone, "c1.txt"), "1\n");
		git(clone, "add", "c1.txt");
		git(clone, "commit", "-qm", "ahead 1");
		writeFileSync(join(clone, "c2.txt"), "2\n");
		git(clone, "add", "c2.txt");
		git(clone, "commit", "-qm", "ahead 2");

		expect(inspectUpstreamDivergence(clone)).toEqual({
			upstream_ref: "origin/trunk",
			ahead_commits: 2,
			notice: "Advisory: local HEAD is 2 commit(s) ahead of origin/trunk (unmerged local commits exist on this branch)",
		});
	});

	test("repository docs/agents/qa-baseline.json validates and declares typecheck and sync-dist-docs", () => {
		const repoRoot = resolve(import.meta.dir, "..");
		const head = git(repoRoot, "rev-parse", "HEAD");
		// Read directly from JSON to inspect the working-tree baseline edits as well as readQaBaseline contract.
		const workingBaseline = JSON.parse(readFileSync(join(repoRoot, "docs/agents/qa-baseline.json"), "utf8")) as {
			contract: string;
			checks: Array<{ id: string; verification: { command: { executable: string; argv: string[] } } }>;
		};
		expect(workingBaseline.contract).toBe("assurance_kernel/qa_baseline/v1");
		expect(workingBaseline.checks.map((c) => c.id)).toEqual(["typecheck", "sync-dist-docs"]);
		expect(workingBaseline.checks[1]!.verification.command.argv).toEqual(["scripts/sync-dist-docs.ts", "--check"]);
		expect(readQaBaseline(repoRoot, head).checks.length).toBeGreaterThanOrEqual(1);
	});
});
