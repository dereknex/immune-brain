import { execFileSync, spawnSync } from "node:child_process";
import { readGitHead } from "../kernel/pi_canary_prepare";

export type EnrollmentGitBase = { state: "committed"; head: string } | { state: "unborn"; branch: string };

function git(root: string, args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
}

/** Read-only. A missing branch is reported as unborn; a broken existing ref is an error. */
export function inspectEnrollmentGitBase(root: string): EnrollmentGitBase {
	if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true")
		throw new Error("Enrollment requires a Git working tree");
	try { return { state: "committed", head: readGitHead(root) }; } catch { /* Inspect the unborn case below. */ }
	const branch = git(root, ["symbolic-ref", "--no-recurse", "HEAD"]);
	if (!branch.startsWith("refs/heads/")) throw new Error("Enrollment HEAD must name a local branch");
	const ref = spawnSync("git", ["show-ref", "--verify", "--quiet", branch], { cwd: root });
	const symbolic = spawnSync("git", ["symbolic-ref", "-q", branch], { cwd: root });
	if (ref.status !== 1 || symbolic.status !== 1)
		throw new Error("Enrollment Git HEAD is invalid; only an absent branch is read as unborn");
	return { state: "unborn", branch };
}

export interface UpstreamDivergence {
	upstream_ref: string;
	ahead_commits: number;
	notice: string;
}

/**
 * Read-only upstream divergence probe for Enrollment advisory notices.
 * Resolves `@{u}` first, then `refs/remotes/origin/HEAD`, and returns `null`
 * silently when unborn, detached, absent, or not ahead.
 */
export function inspectUpstreamDivergence(root: string): UpstreamDivergence | null {
	const headCheck = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (headCheck.status !== 0) return null;

	const readRef = (args: string[]): string | null => {
		const res = spawnSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (res.status !== 0) return null;
		const ref = res.stdout.trim();
		return ref || null;
	};

	const upstreamRef =
		readRef(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]) ??
		readRef(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
	if (!upstreamRef) return null;

	const countRes = spawnSync("git", ["rev-list", "--count", `${upstreamRef}..HEAD`], {
		cwd: root,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (countRes.status !== 0) return null;
	const ahead = Number(countRes.stdout.trim());
	if (!Number.isSafeInteger(ahead) || ahead <= 0) return null;

	return {
		upstream_ref: upstreamRef,
		ahead_commits: ahead,
		notice: `Advisory: local HEAD is ${ahead} commit(s) ahead of ${upstreamRef} (unmerged local commits exist on this branch)`,
	};
}
