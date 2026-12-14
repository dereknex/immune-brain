import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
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

const KNOWN_AGENT_PROCESS_NAMES = new Set([
	"agy",
	"antigravity",
	"herdr",
	"herdr-core",
	"herdr_core",
	"claude",
	"claude-code",
	"pi",
	"pi-coding-agent",
	"codex",
	"opencode",
	"aider",
	"goose",
]);

const KNOWN_AGENT_ENTRYPOINT_PATTERNS = [
	/(?:^|[\\/])imm-canary-work\.(?:[cm]?ts|[cm]?js)$/,
	/(?:^|[\\/])mcp_server\.(?:[cm]?ts|[cm]?js)$/,
	/(?:^|[\\/])mcp_runtime\.(?:[cm]?ts|[cm]?js)$/,
	/(?:^|[\\/])lane_guard\.(?:[cm]?ts|[cm]?js)$/,
	/(?:^|[\\/])@anthropic-ai[\\/]claude-code(?:[\\/]|$)/,
	/(?:^|[\\/])@mariozechner[\\/]pi-coding-agent(?:[\\/]|$)/,
	/(?:^|[\\/])antigravity(?:-cli)?(?:[\\/]|$)/i,
	/(?:^|[\\/])herdr(?:-core|_core)?(?:[\\/]|$)/i,
];

let inSessionAgentHostMarker: string | null = null;

/** Mark the running process as an in-session agent extension, MCP server, or hook host. */
export function markInSessionAgentHostProcess(source: string): void {
	if (typeof source === "string" && source.trim().length > 0) {
		inSessionAgentHostMarker = source.trim();
	}
}

export function inSessionAgentHostProcess(): string | null {
	return inSessionAgentHostMarker;
}

export interface ProcessAncestorDescriptor {
	pid: number;
	ppid: number;
	comm: string;
	args: string;
}

export interface HostGrantOrigin {
	inProcessAgent: string | null;
	agentEnvVars: string[];
	processTreeVerified: boolean;
	ancestors: ProcessAncestorDescriptor[];
	uid: number | null;
	euid: number | null;
}

export interface HostGrantOriginDecision {
	authorized: boolean;
	reason: string | null;
}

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

function psLine(pid: number, column: string): string | null {
	try {
		return execFileSync("ps", ["-ww", "-p", String(pid), "-o", `${column}=`], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}
}

function inspectProcessNode(pid: number): ProcessAncestorDescriptor | null {
	if (!Number.isInteger(pid) || pid <= 0) return null;
	const ppidComm = psLine(pid, "ppid=,comm");
	if (!ppidComm) return null;
	const match = /^(\d+)\s+(.+)$/.exec(ppidComm);
	if (!match) return null;
	const ppid = Number.parseInt(match[1], 10);
	const comm = match[2].trim();
	const args = psLine(pid, "args") ?? comm;
	return { pid, ppid, comm, args };
}

/**
 * Inspect the OS-level process ancestry and process-local descriptors of the
 * caller so grant authorization does not depend on forgeable env flags alone.
 */
export function inspectCurrentProcessOrigin(): HostGrantOrigin {
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	const euid = typeof process.geteuid === "function" ? process.geteuid() : null;
	const agentEnvVars = detectInSessionAgentEnv(process.env);
	const ancestors: ProcessAncestorDescriptor[] = [];
	let processTreeVerified = process.platform !== "win32";
	if (processTreeVerified) {
		const visited = new Set<number>();
		let currentPid = process.pid;
		for (let depth = 0; depth < 32 && currentPid > 0; depth++) {
			if (visited.has(currentPid)) {
				processTreeVerified = false;
				break;
			}
			visited.add(currentPid);
			const node = inspectProcessNode(currentPid);
			if (!node) {
				processTreeVerified = false;
				break;
			}
			ancestors.push(node);
			if (node.pid === 1 || node.ppid === 0) break;
			if (node.ppid < 0 || node.ppid === node.pid) {
				processTreeVerified = false;
				break;
			}
			currentPid = node.ppid;
		}
		if (ancestors.length < 2) {
			processTreeVerified = false;
		}
	}
	return {
		inProcessAgent: inSessionAgentHostMarker,
		agentEnvVars,
		processTreeVerified,
		ancestors,
		uid,
		euid,
	};
}

function commandTokensFromArgs(args: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | null = null;
	for (let i = 0; i < args.length; i++) {
		const ch = args[i];
		if (quote !== null) {
			if (ch === quote) {
				quote = null;
			} else {
				current += ch;
			}
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			continue;
		}
		if (/\s/.test(ch)) {
			if (current.length > 0) {
				tokens.push(current);
				current = "";
			}
			continue;
		}
		current += ch;
	}
	if (current.length > 0) tokens.push(current);
	return tokens;
}

function detectAgentAncestor(node: ProcessAncestorDescriptor): string | null {
	const commBase = basename(node.comm.replace(/^-/, "")).toLowerCase();
	if (KNOWN_AGENT_PROCESS_NAMES.has(commBase)) {
		return `${node.pid}:${commBase}`;
	}
	const tokens = commandTokensFromArgs(node.args).slice(0, 4);
	for (const token of tokens) {
		if (token.startsWith("-")) continue;
		const tokenBase = basename(token).toLowerCase();
		if (KNOWN_AGENT_PROCESS_NAMES.has(tokenBase)) {
			return `${node.pid}:${tokenBase}`;
		}
		if (KNOWN_AGENT_ENTRYPOINT_PATTERNS.some((pattern) => pattern.test(token))) {
			return `${node.pid}:${token}`;
		}
	}
	return null;
}

/**
 * Evaluate whether a caller origin represents an external host process rather
 * than an in-session agent, reparented subshell orphan, or unverified runtime.
 */
export function evaluateHostGrantOrigin(origin: HostGrantOrigin): HostGrantOriginDecision {
	if (origin.inProcessAgent) {
		return {
			authorized: false,
			reason: `running inside in-session agent host (${origin.inProcessAgent})`,
		};
	}
	if (origin.agentEnvVars.length > 0) {
		return {
			authorized: false,
			reason: `in-session agent markers detected (${origin.agentEnvVars.join(", ")})`,
		};
	}
	if (!origin.processTreeVerified || origin.ancestors.length < 2) {
		return {
			authorized: false,
			reason: "host grant origin could not be established from process ancestry",
		};
	}
	if (origin.uid !== null && origin.euid !== null && origin.uid !== origin.euid) {
		return {
			authorized: false,
			reason: "host grant origin rejected due to uid/euid mismatch",
		};
	}
	// An orphaned/reparented subshell directly parented by PID 1 cannot prove host provenance.
	const parent = origin.ancestors[1];
	if (parent.pid === 1) {
		return {
			authorized: false,
			reason: "host grant origin could not be established for orphaned pid-1 parent",
		};
	}
	for (const ancestor of origin.ancestors) {
		const detected = detectAgentAncestor(ancestor);
		if (detected) {
			return {
				authorized: false,
				reason: `in-session agent process ancestor detected (${detected})`,
			};
		}
	}
	return { authorized: true, reason: null };
}

export function assertVerifiedHostGrantOrigin(): void {
	const decision = evaluateHostGrantOrigin(inspectCurrentProcessOrigin());
	if (!decision.authorized) {
		throw new WorktreeDelegationFenceError(
			"agent_self_grant_refused",
			`imm-kernel grant-worktree cannot be invoked from an in-session or unverified origin: ${decision.reason}`,
		);
	}
}

/**
 * Normalize POSIX quotes, line continuations, and backslash escapes so hook
 * guards catch obfuscated invocations of `grant-worktree` or `git push`.
 */
export function normalizeShellCommandForGuard(raw: string): string {
	const joined = raw.replace(/\\\r?\n/g, " ");
	let out = "";
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < joined.length; i++) {
		const ch = joined[i];
		if (!inSingle && ch === "\\" && i + 1 < joined.length) {
			const next = joined[i + 1];
			if (!/\s/.test(next)) {
				out += next;
				i++;
				continue;
			}
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			continue;
		}
		out += ch;
	}
	return out.replace(/\s+/g, " ").trim();
}

export function extractShellCommandsFromToolArgs(input: unknown, depth = 0): string[] {
	if (depth > 4 || input === null || input === undefined) return [];
	if (typeof input === "string") return input.trim().length > 0 ? [input] : [];
	if (Array.isArray(input)) {
		return input.flatMap((entry) => extractShellCommandsFromToolArgs(entry, depth + 1));
	}
	if (typeof input !== "object") return [];
	const record = input as Record<string, unknown>;
	const commands: string[] = [];
	const candidateKeys = ["CommandLine", "command", "cmd", "script", "Script", "args", "Args", "argv"];
	for (const key of candidateKeys) {
		if (key in record) {
			commands.push(...extractShellCommandsFromToolArgs(record[key], depth + 1));
		}
	}
	return commands;
}

export function detectSelfGrantCommand(rawCommand: string): string | null {
	const variants = [rawCommand, normalizeShellCommandForGuard(rawCommand)];
	for (const text of variants) {
		const lower = text.toLowerCase();
		const hasGrantSubcommand =
			/(?:^|[\s;|&(`=])grant-worktree(?:$|[\s;|&)`])/.test(lower) &&
			(/\bimm-kernel\b/.test(lower) ||
				/\bkernel(?:_command|_core)?\.(?:[cm]?ts|[cm]?js)\b/.test(lower) ||
				/\bv4_runtime\.(?:[cm]?ts|[cm]?js)\b/.test(lower) ||
				/\bimmune-brain\b/.test(lower));
		if (hasGrantSubcommand) {
			return "agent_self_grant_refused: in-session agents cannot invoke imm-kernel grant-worktree";
		}
		if (/\bwriteworktreedelegation\b/.test(lower) || /\bworktree_delegation\b/.test(lower) && /\bstore_meta\b|\bsqlite\b|\binsert\b|\bupdate\b/.test(lower)) {
			return "agent_self_grant_refused: in-session agents cannot forge worktree delegation leases";
		}
	}
	return null;
}

export function detectBlockedPushCommand(rawCommand: string, root: string): string | null {
	const lease = readWorktreeDelegation(root);
	if (!lease?.unattended || !lease.no_push) return null;
	const variants = [rawCommand, normalizeShellCommandForGuard(rawCommand)];
	for (const text of variants) {
		const segments = text.split(/(?:&&|\|\||;|\||\r?\n|\$\(|`)/);
		for (const segment of segments) {
			const trimmed = segment.trim();
			if (!trimmed) continue;
			if (/^(?:(?:env|command|exec)\s+(?:[^\s=]+=[^\s]+\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:\S*[\\/])?git(?:\s+(?:-[A-Za-z]\s+\S+|-\S+|--[a-z0-9-]+(?:=\S+)?))*\s+push(?:\s|$)/i.test(trimmed)) {
				return "delegation_no_push: git push is blocked by active worktree delegation (--no-push)";
			}
		}
	}
	return null;
}

function gitStdout(root: string, args: string[]): string | null {
	try {
		return execFileSync("git", ["--no-optional-locks", "-c", "diff.autoRefreshIndex=false", ...args], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}).trim();
	} catch {
		return null;
	}
}

function gitExitCode(root: string, args: string[]): number | null {
	try {
		execFileSync("git", ["--no-optional-locks", "-c", "diff.autoRefreshIndex=false", ...args], {
			cwd: root,
			stdio: ["ignore", "pipe", "pipe"],
		});
		return 0;
	} catch (error) {
		const status = (error as { status?: unknown }).status;
		return typeof status === "number" ? status : null;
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

function readStoredWorktreeDelegationUnvalidated(canonical: string): WorktreeDelegationLeaseV1 | null {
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

export function validateStoredWorktreeDelegation(
	root: string,
	parsed: WorktreeDelegationLeaseV1,
): WorktreeDelegationLeaseV1 | null {
	const canonical = canonicalRoot(root);
	if (canonicalRoot(parsed.worktree_root) !== canonical) return null;
	const branchInfo = inspectCurrentBranch(canonical);
	if (!branchInfo.isGitRepo) return null;
	if (parsed.branch !== branchInfo.branch) return null;
	if (parsed.unattended && branchInfo.isDefaultBranch && !parsed.forced) return null;
	return parsed;
}

/**
 * Strictly read-only: returns null when `.imm/state/kernel.sqlite` or the lease
 * is absent, or when the current checkout branch / default-branch state invalidates it.
 */
export function readWorktreeDelegation(root: string): WorktreeDelegationLeaseV1 | null {
	const canonical = canonicalRoot(root);
	const parsed = readStoredWorktreeDelegationUnvalidated(canonical);
	if (!parsed) return null;
	return validateStoredWorktreeDelegation(canonical, parsed);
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

export function ensureKernelDbGitIgnored(root: string): {
	ignored: boolean;
	created: boolean;
	target_file?: string;
} {
	const canonical = canonicalRoot(root);
	const trackedCode = gitExitCode(canonical, ["ls-files", "--error-unmatch", ".imm/state/kernel.sqlite"]);
	if (trackedCode === 0) {
		throw new WorktreeDelegationFenceError(
			"invalid_worktree",
			".imm/state/kernel.sqlite is tracked by Git; delegation leases cannot be written to tracked files",
		);
	}
	if (gitExitCode(canonical, ["check-ignore", "--quiet", "--no-index", ".imm/state/kernel.sqlite"]) === 0) {
		return { ignored: true, created: false };
	}
	const stateDir = join(canonical, ".imm", "state");
	const stateGitignore = join(stateDir, ".gitignore");
	mkdirSync(stateDir, { recursive: true });
	const existing = existsSync(stateGitignore) ? readFileSync(stateGitignore, "utf8") : "";
	const lines = existing.split(/\r?\n/).map((line) => line.trim());
	if (!lines.includes("*")) {
		const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
		writeFileSync(stateGitignore, `${existing}${prefix}*\n`, "utf8");
	}
	if (gitExitCode(canonical, ["check-ignore", "--quiet", "--no-index", ".imm/state/kernel.sqlite"]) !== 0) {
		throw new WorktreeDelegationFenceError(
			"invalid_worktree",
			"failed to verify Git ignore rule for .imm/state/kernel.sqlite before granting delegation",
		);
	}
	return { ignored: true, created: true, target_file: stateGitignore };
}

export interface GrantWorktreeOptions {
	unattended: boolean;
	no_push?: boolean;
	no_tracker?: boolean;
	force?: boolean;
	allow_downgrade?: boolean;
	actor?: string | null;
	now?: string;
}

export function planWorktreeDelegationGrant(
	root: string,
	options: GrantWorktreeOptions,
	existingLease: WorktreeDelegationLeaseV1 | null = readStoredWorktreeDelegationUnvalidated(canonicalRoot(root)),
): WorktreeDelegationLeaseV1 {
	const canonical = canonicalRoot(root);
	const branchInfo = inspectCurrentBranch(canonical);
	if (!branchInfo.isGitRepo) {
		throw new WorktreeDelegationFenceError(
			"invalid_worktree",
			"imm-kernel grant-worktree requires a Git worktree",
		);
	}
	const requestedUnattended = Boolean(options.unattended);
	const requestedNoPush = Boolean(options.no_push);
	const requestedNoTracker = Boolean(options.no_tracker);
	const requestedForce = Boolean(options.force);
	const allowDowngrade = Boolean(options.allow_downgrade);

	const sameWorktreeExisting =
		existingLease && canonicalRoot(existingLease.worktree_root) === canonical
			? existingLease
			: null;
	const sameBranchExisting =
		sameWorktreeExisting && sameWorktreeExisting.branch === branchInfo.branch
			? sameWorktreeExisting
			: null;

	const unattended = allowDowngrade
		? requestedUnattended
		: Boolean(sameBranchExisting?.unattended || requestedUnattended);
	const forced = allowDowngrade
		? requestedForce
		: requestedForce;

	if (unattended && branchInfo.isDefaultBranch && !forced) {
		throw new WorktreeDelegationFenceError(
			"default_branch_refused",
			`refusing --unattended delegation on default branch '${branchInfo.branch}'; pass --force to override`,
		);
	}

	// Side-effect fences are monotonic within a worktree unless explicitly downgraded.
	const noPush = allowDowngrade
		? requestedNoPush
		: Boolean(sameWorktreeExisting?.no_push || requestedNoPush);
	const noTracker = allowDowngrade
		? requestedNoTracker
		: Boolean(sameWorktreeExisting?.no_tracker || requestedNoTracker);

	const actor =
		options.actor !== undefined && options.actor !== null && options.actor.trim().length > 0
			? canonicalActorId(options.actor)
			: sameBranchExisting?.actor ?? LITERAL_USER_ACTOR_ID;
	const now = options.now ?? new Date().toISOString();
	const preserveIdentity = Boolean(sameBranchExisting) && !allowDowngrade;
	return {
		contract: WORKTREE_DELEGATION_CONTRACT,
		lease_id: preserveIdentity && sameBranchExisting ? sameBranchExisting.lease_id : randomUUID(),
		unattended,
		no_push: noPush,
		no_tracker: noTracker,
		forced,
		granted_at: preserveIdentity && sameBranchExisting ? sameBranchExisting.granted_at : now,
		actor,
		branch: branchInfo.branch,
		worktree_root: canonical,
	};
}

/**
 * Host-only write of the worktree delegation lease into `.imm/state/kernel.sqlite`.
 * Enforces verified non-agent process origin, default-branch safety guard,
 * monotonic fences, and Git-ignore verification before writing.
 */
export function writeWorktreeDelegation(root: string, options: GrantWorktreeOptions): WorktreeDelegationLeaseV1 {
	assertVerifiedHostGrantOrigin();
	const canonical = canonicalRoot(root);
	const lease = planWorktreeDelegationGrant(canonical, options);
	ensureKernelDbGitIgnored(canonical);
	withKernelTransaction(
		canonical,
		(db) => {
			writeStoreMetaKey(db, WORKTREE_DELEGATION_META_KEY, JSON.stringify(lease));
		},
		{ now: options.now ?? lease.granted_at },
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
