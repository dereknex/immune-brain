import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { canonicalActorId, LITERAL_USER_ACTOR_ID } from "./actor_identity";
import { readStoreMetaKey, withKernelRead, withKernelTransaction, writeStoreMetaKey } from "./sqlite_store";

export const WORKTREE_DELEGATION_CONTRACT = "assurance_kernel/worktree_delegation/v1" as const;
export const WORKTREE_DELEGATION_META_KEY = "worktree_delegation" as const;

export const IN_SESSION_AGENT_ENV_VARS = [
	"ANTIGRAVITY_AGENT",
	"ANTIGRAVITY_CLI_ALIAS",
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"PI_CODING_AGENT_DIR",
	"PI_EXTENSION_SANDBOX",
	"IMMUNE_BRAIN_AGENT_SESSION",
	"IMMUNE_BRAIN_SESSION_TOKEN",
	"IMMUNE_BRAIN_AGENT_TOOL",
	"IMMUNE_BRAIN_HOST_SESSION",
] as const;

export interface WorktreeDelegationLeaseV1 {
	contract: typeof WORKTREE_DELEGATION_CONTRACT;
	lease_id: string;
	unattended: boolean;
	no_push: boolean;
	no_tracker: boolean;
	forced: boolean;
	granted_at: string;
	actor: string;
	branch: string | null;
	worktree_root: string;
}

export interface WorktreeDelegationSummary {
	unattended: boolean;
	no_push: boolean;
	no_tracker: boolean;
	granted_at?: string;
	actor?: string;
	branch?: string | null;
	lease_id?: string;
}

export type WorktreeDelegationErrorCode =
	| "agent_self_grant_refused"
	| "default_branch_refused"
	| "delegation_no_push"
	| "delegation_no_tracker"
	| "invalid_worktree";

export class WorktreeDelegationFenceError extends Error {
	readonly code: WorktreeDelegationErrorCode;
	constructor(code: WorktreeDelegationErrorCode, message: string) {
		super(message);
		this.name = "WorktreeDelegationFenceError";
		this.code = code;
	}
}

function canonicalRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		return resolve(root);
	}
}

export function detectInSessionAgentEnv(
	env: Record<string, string | undefined> = process.env,
): string[] {
	const detected: string[] = [];
	for (const key of IN_SESSION_AGENT_ENV_VARS) {
		const value = env[key];
		if (typeof value === "string" && value.trim().length > 0) detected.push(key);
	}
	return detected;
}

function gitStdout(root: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}
}

export function inspectCurrentBranch(root: string): {
	isGitRepo: boolean;
	branch: string | null;
	defaultBranch: string | null;
	isDefaultBranch: boolean;
	detached: boolean;
} {
	const resolved = canonicalRoot(root);
	const inside = gitStdout(resolved, ["rev-parse", "--is-inside-work-tree"]);
	if (inside !== "true") {
		return {
			isGitRepo: false,
			branch: null,
			defaultBranch: null,
			isDefaultBranch: false,
			detached: false,
		};
	}
	const symbolic = gitStdout(resolved, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const detached = symbolic === null;
	const branch = symbolic && symbolic.length > 0 ? symbolic : null;
	const remoteHead = gitStdout(resolved, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
	const defaultBranch = remoteHead
		? remoteHead.replace(/^origin\//, "")
		: null;
	const isDefaultBranch =
		branch !== null &&
		(branch === "main" ||
			branch === "master" ||
			(defaultBranch !== null && branch === defaultBranch));
	return {
		isGitRepo: true,
		branch,
		defaultBranch,
		isDefaultBranch,
		detached,
	};
}

export function parseWorktreeDelegation(raw: unknown): WorktreeDelegationLeaseV1 | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	if (record.contract !== WORKTREE_DELEGATION_CONTRACT) return null;
	if (typeof record.lease_id !== "string" || record.lease_id.length === 0) return null;
	if (typeof record.unattended !== "boolean") return null;
	if (typeof record.no_push !== "boolean") return null;
	if (typeof record.no_tracker !== "boolean") return null;
	if (typeof record.forced !== "boolean") return null;
	if (typeof record.granted_at !== "string" || record.granted_at.length === 0) return null;
	if (typeof record.actor !== "string" || record.actor.length === 0) return null;
	if (record.branch !== null && typeof record.branch !== "string") return null;
	if (typeof record.worktree_root !== "string" || record.worktree_root.length === 0) return null;
	return {
		contract: WORKTREE_DELEGATION_CONTRACT,
		lease_id: record.lease_id,
		unattended: record.unattended,
		no_push: record.no_push,
		no_tracker: record.no_tracker,
		forced: record.forced,
		granted_at: record.granted_at,
		actor: record.actor,
		branch: record.branch,
		worktree_root: record.worktree_root,
	};
}

/** Strictly read-only: returns null when `.imm/state/kernel.sqlite` or the lease is absent. */
export function readWorktreeDelegation(root: string): WorktreeDelegationLeaseV1 | null {
	const canonical = canonicalRoot(root);
	try {
		const raw = withKernelRead(canonical, (db) => readStoreMetaKey(db, WORKTREE_DELEGATION_META_KEY));
		if (!raw) return null;
		const parsed = parseWorktreeDelegation(JSON.parse(raw));
		if (!parsed) return null;
		if (canonicalRoot(parsed.worktree_root) !== canonical) return null;
		return parsed;
	} catch {
		return null;
	}
}

export function summarizeWorktreeDelegation(root: string): WorktreeDelegationSummary {
	const lease = readWorktreeDelegation(root);
	if (!lease || !lease.unattended) {
		return {
			unattended: false,
			no_push: false,
			no_tracker: false,
		};
	}
	return {
		unattended: lease.unattended,
		no_push: lease.no_push,
		no_tracker: lease.no_tracker,
		granted_at: lease.granted_at,
		actor: lease.actor,
		branch: lease.branch,
		lease_id: lease.lease_id,
	};
}

export function hasActiveWorktreeDelegation(root: string): boolean {
	const lease = readWorktreeDelegation(root);
	return lease !== null && lease.unattended === true;
}

export interface GrantWorktreeOptions {
	unattended: boolean;
	no_push?: boolean;
	no_tracker?: boolean;
	force?: boolean;
	actor?: string | null;
	now?: string;
	env?: Record<string, string | undefined>;
}

/**
 * Host-only write of the worktree delegation lease into `.imm/state/kernel.sqlite`.
 * Enforces both the in-session agent self-grant block and the default-branch safety guard.
 */
export function writeWorktreeDelegation(root: string, options: GrantWorktreeOptions): WorktreeDelegationLeaseV1 {
	const agentEnv = detectInSessionAgentEnv(options.env);
	if (agentEnv.length > 0) {
		throw new WorktreeDelegationFenceError(
			"agent_self_grant_refused",
			`imm-kernel grant-worktree cannot be invoked from an in-session agent environment (${agentEnv.join(", ")})`,
		);
	}
	const canonical = canonicalRoot(root);
	const branchInfo = inspectCurrentBranch(canonical);
	if (!branchInfo.isGitRepo) {
		throw new WorktreeDelegationFenceError(
			"invalid_worktree",
			"imm-kernel grant-worktree requires a Git worktree",
		);
	}
	if (options.unattended && branchInfo.isDefaultBranch && !options.force) {
		throw new WorktreeDelegationFenceError(
			"default_branch_refused",
			`refusing --unattended delegation on default branch '${branchInfo.branch}'; pass --force to override`,
		);
	}
	const actor =
		options.actor !== undefined && options.actor !== null && options.actor.trim().length > 0
			? canonicalActorId(options.actor)
			: LITERAL_USER_ACTOR_ID;
	const now = options.now ?? new Date().toISOString();
	const lease: WorktreeDelegationLeaseV1 = {
		contract: WORKTREE_DELEGATION_CONTRACT,
		lease_id: randomUUID(),
		unattended: Boolean(options.unattended),
		no_push: Boolean(options.no_push),
		no_tracker: Boolean(options.no_tracker),
		forced: Boolean(options.force),
		granted_at: now,
		actor,
		branch: branchInfo.branch,
		worktree_root: canonical,
	};
	withKernelTransaction(
		canonical,
		(db) => {
			writeStoreMetaKey(db, WORKTREE_DELEGATION_META_KEY, JSON.stringify(lease));
		},
		{ now },
	);
	return lease;
}

export function assertPushAllowed(root: string): void {
	const lease = readWorktreeDelegation(root);
	if (lease?.unattended && lease.no_push) {
		throw new WorktreeDelegationFenceError(
			"delegation_no_push",
			"git push is blocked by active worktree delegation (--no-push)",
		);
	}
}

export function assertTrackerWriteAllowed(root: string): void {
	const lease = readWorktreeDelegation(root);
	if (lease?.unattended && lease.no_tracker) {
		throw new WorktreeDelegationFenceError(
			"delegation_no_tracker",
			"remote GitHub issue/PR writes are disabled by active worktree delegation (--no-tracker)",
		);
	}
}
