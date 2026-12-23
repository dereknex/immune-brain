import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
	closeSync,
	constants,
	existsSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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

export interface WorktreeDelegationLeasePayload {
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

export interface WorktreeDelegationLeaseV1 extends WorktreeDelegationLeasePayload {
	mac: string;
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
	| "delegation_read_failed"
	| "delegation_integrity_invalid"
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

/**
 * Who may run `imm-kernel release` (ADR 0045). Unlike a grant, a release only ever
 * gives authority up, so it refuses a positively identified agent and nothing else:
 * an unreadable process tree must not lock the user in. Herdr is a terminal the user
 * types in, and PI_CODING_AGENT_DIR is configuration a user shell may export.
 */
export function evaluateReleaseOrigin(origin: HostGrantOrigin): HostGrantOriginDecision {
	if (origin.inProcessAgent)
		return { authorized: false, reason: `running inside in-session agent host (${origin.inProcessAgent})` };
	const markers = origin.agentEnvVars.filter((name) => name !== "PI_CODING_AGENT_DIR");
	if (markers.length > 0)
		return { authorized: false, reason: `in-session agent markers detected (${markers.join(", ")})` };
	for (const ancestor of origin.ancestors) {
		const detected = detectAgentAncestor(ancestor);
		if (detected && !/herdr/i.test(detected))
			return { authorized: false, reason: `in-session agent process ancestor detected (${detected})` };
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
		if (/\bimm-kernel\s+release(?:$|[\s;|&)`])/.test(lower))
			return "agent_release_refused: imm-kernel release is the user's own exit; ask them to run it in their terminal, or call the native stop";
		if (/\bwriteworktreedelegation\b/.test(lower) || /\bworktree_delegation\b/.test(lower) && /\bstore_meta\b|\bsqlite\b|\binsert\b|\bupdate\b/.test(lower)) {
			return "agent_self_grant_refused: in-session agents cannot forge worktree delegation leases";
		}
	}
	return null;
}

function containsGitPushCommand(rawCommand: string): boolean {
	const variants = [rawCommand, normalizeShellCommandForGuard(rawCommand)];
	for (const text of variants) {
		const segments = text.split(/(?:&&|\|\||;|\||\r?\n|\$\(|`)/);
		for (const segment of segments) {
			const trimmed = segment.trim();
			if (!trimmed) continue;
			if (/^(?:(?:env|command|exec)\s+(?:[^\s=]+=[^\s]+\s+)*)?(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:\S*[\\/])?git(?:\s+(?:-[A-Za-z]\s+\S+|-\S+|--[a-z0-9-]+(?:=\S+)?))*\s+push(?:\s|$)/i.test(trimmed)) {
				return true;
			}
		}
	}
	return false;
}

export function detectBlockedPushCommand(rawCommand: string, root: string): string | null {
	if (!containsGitPushCommand(rawCommand)) return null;
	try {
		assertPushAllowed(root);
		return null;
	} catch (error) {
		if (error instanceof WorktreeDelegationFenceError) {
			return `${error.code}: ${error.message}`;
		}
		return `delegation_read_failed: ${error instanceof Error ? error.message : String(error)}`;
	}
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

const LEASE_MAC_PATTERN = /^hmac-sha256:[a-f0-9]{64}$/;
const HEX_SECRET_PATTERN = /^[a-f0-9]{64}$/;

export function worktreeDelegationAuthorityDir(): string {
	const xdg = process.env.XDG_STATE_HOME;
	const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state");
	return join(base, "immune-brain", "worktree-delegation");
}

function hostSecretKeyPath(authorityDir = worktreeDelegationAuthorityDir()): string {
	return join(authorityDir, "host-secret.key");
}

function hostLeaseRecordPath(canonical: string, authorityDir = worktreeDelegationAuthorityDir()): string {
	const digest = createHash("sha256").update(canonical).digest("hex");
	return join(authorityDir, "leases", `${digest}.json`);
}

function ownedByCurrentUid(stat: { uid: number; isSymbolicLink(): boolean }): boolean {
	if (stat.isSymbolicLink()) return false;
	const uid = process.getuid?.();
	return uid === undefined || stat.uid === uid;
}

function ensurePrivateAuthorityDir(dir: string): void {
	let existing: ReturnType<typeof lstatSync> | null = null;
	try {
		existing = lstatSync(dir);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			throw new WorktreeDelegationFenceError(
				"delegation_integrity_invalid",
				`cannot inspect delegation authority directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	if (!existing) {
		const parent = dirname(dir);
		if (parent !== dir) {
			if (!existsSync(parent)) {
				mkdirSync(parent, { recursive: true, mode: 0o700 });
			}
		}
		try {
			mkdirSync(dir, { mode: 0o700 });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
				throw new WorktreeDelegationFenceError(
					"delegation_integrity_invalid",
					`cannot create delegation authority directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}
		existing = lstatSync(dir);
	}
	if (!existing.isDirectory() || !ownedByCurrentUid(existing) || (existing.mode & 0o777) !== 0o700) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			`delegation authority directory ${dir} failed ownership or permission check`,
		);
	}
}

function verifyPrivateParentDirs(filePath: string, authorityDir: string): void {
	const leasesDir = join(authorityDir, "leases");
	const dirs = dirname(filePath) === leasesDir ? [authorityDir, leasesDir] : [authorityDir];
	for (const dir of dirs) {
		let stat: ReturnType<typeof lstatSync>;
		try {
			stat = lstatSync(dir);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				throw new WorktreeDelegationFenceError(
					"delegation_integrity_invalid",
					`delegation authority directory missing: ${dir}`,
				);
			}
			throw new WorktreeDelegationFenceError(
				"delegation_read_failed",
				`cannot inspect delegation authority directory ${dir}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (!stat.isDirectory() || !ownedByCurrentUid(stat) || (stat.mode & 0o777) !== 0o700) {
			throw new WorktreeDelegationFenceError(
				"delegation_integrity_invalid",
				`delegation authority directory ${dir} failed ownership or permission check`,
			);
		}
	}
}

function readPrivateAuthorityFile(filePath: string, authorityDir: string): string | null {
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new WorktreeDelegationFenceError(
			"delegation_read_failed",
			`cannot stat delegation authority file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (!stat.isFile() || !ownedByCurrentUid(stat) || (stat.mode & 0o777) !== 0o600) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			`delegation authority file ${filePath} failed ownership or permission check`,
		);
	}
	verifyPrivateParentDirs(filePath, authorityDir);
	let fd: number;
	try {
		fd = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new WorktreeDelegationFenceError(
			"delegation_read_failed",
			`cannot open delegation authority file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	try {
		const fstat = fstatSync(fd);
		if (!fstat.isFile() || !ownedByCurrentUid(fstat) || (fstat.mode & 0o777) !== 0o600) {
			throw new WorktreeDelegationFenceError(
				"delegation_integrity_invalid",
				`delegation authority file ${filePath} failed fd ownership or permission check`,
			);
		}
		const buf = Buffer.alloc(fstat.size);
		let offset = 0;
		while (offset < fstat.size) {
			const bytesRead = readSync(fd, buf, offset, fstat.size - offset, offset);
			if (bytesRead === 0) break;
			offset += bytesRead;
		}
		return buf.subarray(0, offset).toString("utf8");
	} catch (error) {
		if (error instanceof WorktreeDelegationFenceError) throw error;
		throw new WorktreeDelegationFenceError(
			"delegation_read_failed",
			`cannot read delegation authority file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	} finally {
		closeSync(fd);
	}
}

function readHostSecretKey(authorityDir = worktreeDelegationAuthorityDir()): string | null {
	const keyPath = hostSecretKeyPath(authorityDir);
	const raw = readPrivateAuthorityFile(keyPath, authorityDir);
	if (raw === null) return null;
	const trimmed = raw.trim();
	if (!HEX_SECRET_PATTERN.test(trimmed)) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			"host delegation secret key is malformed",
		);
	}
	return trimmed;
}

function ensureHostSecretKey(authorityDir = worktreeDelegationAuthorityDir()): string {
	ensurePrivateAuthorityDir(authorityDir);
	ensurePrivateAuthorityDir(join(authorityDir, "leases"));
	const keyPath = hostSecretKeyPath(authorityDir);
	const generated = randomBytes(32).toString("hex");
	try {
		const fd = openSync(
			keyPath,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		try {
			const content = `${generated}\n`;
			const written = writeFileSyncSafe(fd, content);
			if (!written) {
				throw new WorktreeDelegationFenceError(
					"delegation_integrity_invalid",
					"failed to write host delegation secret key",
				);
			}
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		return generated;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			if (error instanceof WorktreeDelegationFenceError) throw error;
			throw new WorktreeDelegationFenceError(
				"delegation_integrity_invalid",
				`cannot initialize host delegation secret key: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		const existing = readHostSecretKey(authorityDir);
		if (!existing) {
			throw new WorktreeDelegationFenceError(
				"delegation_integrity_invalid",
				"host delegation secret key disappeared during initialization",
			);
		}
		return existing;
	}
}

function writeFileSyncSafe(fd: number, content: string): boolean {
	const buf = Buffer.from(content, "utf8");
	let offset = 0;
	while (offset < buf.length) {
		const wrote = writeSync(fd, buf, offset, buf.length - offset);
		if (wrote <= 0) return false;
		offset += wrote;
	}
	return true;
}

export function canonicalLeasePayloadJson(payload: WorktreeDelegationLeasePayload): string {
	return JSON.stringify({
		contract: payload.contract,
		lease_id: payload.lease_id,
		unattended: payload.unattended,
		no_push: payload.no_push,
		no_tracker: payload.no_tracker,
		forced: payload.forced,
		granted_at: payload.granted_at,
		actor: payload.actor,
		branch: payload.branch,
		worktree_root: payload.worktree_root,
	});
}

export function computeWorktreeDelegationMac(
	payload: WorktreeDelegationLeasePayload,
	secretHex: string,
): string {
	const mac = createHmac("sha256", Buffer.from(secretHex, "hex"))
		.update(canonicalLeasePayloadJson(payload))
		.digest("hex");
	return `hmac-sha256:${mac}`;
}

export function verifyWorktreeDelegationMac(
	lease: WorktreeDelegationLeaseV1,
	secretHex: string,
): boolean {
	if (!LEASE_MAC_PATTERN.test(lease.mac) || !HEX_SECRET_PATTERN.test(secretHex)) return false;
	const expected = computeWorktreeDelegationMac(lease, secretHex);
	const a = Buffer.from(lease.mac, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function writeHostLeaseRecord(
	canonical: string,
	lease: WorktreeDelegationLeaseV1,
	authorityDir = worktreeDelegationAuthorityDir(),
): void {
	ensurePrivateAuthorityDir(authorityDir);
	ensurePrivateAuthorityDir(join(authorityDir, "leases"));
	const target = hostLeaseRecordPath(canonical, authorityDir);
	const tmpPath = `${target}.${randomUUID()}.tmp`;
	const fd = openSync(
		tmpPath,
		constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
		0o600,
	);
	try {
		if (!writeFileSyncSafe(fd, `${JSON.stringify(lease)}\n`)) {
			throw new WorktreeDelegationFenceError(
				"delegation_integrity_invalid",
				"failed to write host delegation lease record",
			);
		}
		fsyncSync(fd);
	} catch (error) {
		closeSync(fd);
		try { rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
		throw error;
	}
	closeSync(fd);
	renameSync(tmpPath, target);
}

function readVerifiedHostLeaseRecord(
	canonical: string,
	authorityDir = worktreeDelegationAuthorityDir(),
): WorktreeDelegationLeaseV1 | null {
	const recordPath = hostLeaseRecordPath(canonical, authorityDir);
	const raw = readPrivateAuthorityFile(recordPath, authorityDir);
	if (raw === null) return null;
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch (error) {
		throw new WorktreeDelegationFenceError(
			"delegation_read_failed",
			`host delegation lease record is corrupted JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const parsed = parseWorktreeDelegation(decoded);
	if (!parsed || canonicalRoot(parsed.worktree_root) !== canonical) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			"host delegation lease record failed schema or worktree binding validation",
		);
	}
	const secret = readHostSecretKey(authorityDir);
	if (!secret || !verifyWorktreeDelegationMac(parsed, secret)) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			"host delegation lease record failed integrity verification",
		);
	}
	return parsed;
}

export function inspectCurrentBranch(root: string): {
	isGitRepo: boolean;
	branch: string | null;
	branchRef: string | null;
	defaultBranch: string | null;
	defaultBranchRef: string | null;
	defaultBranchUnresolvable: boolean;
	isDefaultBranch: boolean;
	detached: boolean;
} {
	const resolved = canonicalRoot(root);
	const inside = gitStdout(resolved, ["rev-parse", "--is-inside-work-tree"]);
	if (inside !== "true") {
		return {
			isGitRepo: false,
			branch: null,
			branchRef: null,
			defaultBranch: null,
			defaultBranchRef: null,
			defaultBranchUnresolvable: false,
			isDefaultBranch: false,
			detached: false,
		};
	}
	// Never use `--short` here: a tag named `main` makes `--short HEAD` print `heads/main`.
	const rawHeadRef = gitStdout(resolved, ["symbolic-ref", "--quiet", "HEAD"]);
	const branchRef = rawHeadRef && rawHeadRef.startsWith("refs/heads/") ? rawHeadRef : null;
	const detached = branchRef === null;
	const branch = branchRef ? branchRef.slice("refs/heads/".length) : null;

	const protectedDefaultRefs = new Set<string>(["refs/heads/main", "refs/heads/master"]);
	let defaultBranchRef: string | null = null;
	let defaultBranchUnresolvable = false;

	const originHead = gitStdout(resolved, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"]);
	if (originHead && originHead.startsWith("refs/remotes/origin/")) {
		const target = originHead.slice("refs/remotes/origin/".length);
		if (target && target !== "HEAD") {
			defaultBranchRef = `refs/heads/${target}`;
			protectedDefaultRefs.add(defaultBranchRef);
		}
	}

	const remotesOut = gitStdout(resolved, ["for-each-ref", "--format=%(refname)%09%(symref)", "refs/remotes"]);
	if (remotesOut === null) {
		defaultBranchUnresolvable = true;
	} else {
		let hasRemoteTrackingBranch = false;
		let hasRemoteHeadSymref = defaultBranchRef !== null;
		for (const line of remotesOut.split(/\r?\n/)) {
			if (!line) continue;
			const tab = line.indexOf("\t");
			const refname = tab >= 0 ? line.slice(0, tab) : line;
			const symref = tab >= 0 ? line.slice(tab + 1) : "";
			const remoteHeadMatch = /^refs\/remotes\/([^/]+)\/HEAD$/.exec(refname);
			if (remoteHeadMatch) {
				const remotePrefix = `refs/remotes/${remoteHeadMatch[1]}/`;
				if (symref.startsWith(remotePrefix)) {
					const target = symref.slice(remotePrefix.length);
					if (target && target !== "HEAD") {
						const candidateRef = `refs/heads/${target}`;
						protectedDefaultRefs.add(candidateRef);
						if (!defaultBranchRef) defaultBranchRef = candidateRef;
						hasRemoteHeadSymref = true;
					}
				}
				continue;
			}
			if (/^refs\/remotes\/[^/]+\/.+$/.test(refname)) {
				hasRemoteTrackingBranch = true;
			}
		}
		if (hasRemoteTrackingBranch && !hasRemoteHeadSymref) {
			defaultBranchUnresolvable = true;
		}
	}

	const configuredDefault = gitStdout(resolved, ["config", "--get", "init.defaultBranch"]);
	if (configuredDefault && configuredDefault.length > 0) {
		const normalized = configuredDefault.startsWith("refs/heads/")
			? configuredDefault
			: `refs/heads/${configuredDefault.replace(/^heads\//, "")}`;
		protectedDefaultRefs.add(normalized);
		if (!defaultBranchRef) defaultBranchRef = normalized;
	}

	const defaultBranch = defaultBranchRef ? defaultBranchRef.slice("refs/heads/".length) : null;
	const isDefaultBranch = branchRef !== null && protectedDefaultRefs.has(branchRef);
	return {
		isGitRepo: true,
		branch,
		branchRef,
		defaultBranch,
		defaultBranchRef,
		defaultBranchUnresolvable,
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
	if (typeof record.mac !== "string" || !LEASE_MAC_PATTERN.test(record.mac)) return null;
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
		mac: record.mac,
	};
}

function readVerifiedStoredWorktreeDelegation(canonical: string): WorktreeDelegationLeaseV1 | null {
	let raw: string | null;
	try {
		raw = withKernelRead(canonical, (db) => readStoreMetaKey(db, WORKTREE_DELEGATION_META_KEY));
	} catch (error) {
		throw new WorktreeDelegationFenceError(
			"delegation_read_failed",
			`failed to read worktree delegation lease: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (raw === null) return null;
	let decoded: unknown;
	try {
		decoded = JSON.parse(raw);
	} catch (error) {
		throw new WorktreeDelegationFenceError(
			"delegation_read_failed",
			`worktree delegation lease is corrupted JSON: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const parsed = parseWorktreeDelegation(decoded);
	if (!parsed || canonicalRoot(parsed.worktree_root) !== canonical) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			"worktree delegation lease failed schema or worktree binding validation",
		);
	}
	const secret = readHostSecretKey();
	if (!secret || !verifyWorktreeDelegationMac(parsed, secret)) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			"worktree delegation lease failed host integrity MAC verification",
		);
	}
	const hostRecord = readVerifiedHostLeaseRecord(canonical);
	if (
		!hostRecord ||
		hostRecord.mac !== parsed.mac ||
		canonicalLeasePayloadJson(hostRecord) !== canonicalLeasePayloadJson(parsed)
	) {
		throw new WorktreeDelegationFenceError(
			"delegation_integrity_invalid",
			"worktree delegation lease does not match host-held authority record",
		);
	}
	return parsed;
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
	if (parsed.unattended && !parsed.forced && (branchInfo.isDefaultBranch || branchInfo.defaultBranchUnresolvable)) {
		return null;
	}
	return parsed;
}

/**
 * Strictly read-only: returns null only when `.imm/state/kernel.sqlite` or the
 * lease is absent, or when the current checkout branch / default-branch state
 * deactivates it. Throws `WorktreeDelegationFenceError` fail-closed on store read
 * failures, corrupt JSON, or integrity verification failures.
 */
export function readWorktreeDelegation(root: string): WorktreeDelegationLeaseV1 | null {
	const canonical = canonicalRoot(root);
	const parsed = readVerifiedStoredWorktreeDelegation(canonical);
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
	existingLease: WorktreeDelegationLeasePayload | null = readVerifiedStoredWorktreeDelegation(canonicalRoot(root)),
): WorktreeDelegationLeasePayload {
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

	if (unattended && !forced) {
		if (branchInfo.isDefaultBranch) {
			throw new WorktreeDelegationFenceError(
				"default_branch_refused",
				`refusing --unattended delegation on default branch '${branchInfo.branch}'; pass --force to override`,
			);
		}
		if (branchInfo.defaultBranchUnresolvable) {
			throw new WorktreeDelegationFenceError(
				"default_branch_refused",
				"refusing --unattended delegation because the remote default branch could not be resolved; pass --force to override",
			);
		}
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
 * Host-only write of the worktree delegation lease into `.imm/state/kernel.sqlite`
 * and the host-held authority store outside the worktree.
 * Enforces verified non-agent process origin, default-branch safety guard,
 * monotonic fences, MAC integrity binding, and Git-ignore verification before writing.
 */
export function writeWorktreeDelegation(root: string, options: GrantWorktreeOptions): WorktreeDelegationLeaseV1 {
	assertVerifiedHostGrantOrigin();
	const canonical = canonicalRoot(root);
	// Pre-validate branch & default-branch safety before creating SQLite or host state files.
	const preExisting =
		readVerifiedStoredWorktreeDelegation(canonical) ?? readVerifiedHostLeaseRecord(canonical);
	planWorktreeDelegationGrant(canonical, options, preExisting);
	ensureKernelDbGitIgnored(canonical);
	const secret = ensureHostSecretKey();
	return withKernelTransaction(
		canonical,
		(db) => {
			const rawSql = readStoreMetaKey(db, WORKTREE_DELEGATION_META_KEY);
			let existingSql: WorktreeDelegationLeaseV1 | null = null;
			if (rawSql) {
				existingSql = readVerifiedStoredWorktreeDelegation(canonical);
			}
			const existingHost = readVerifiedHostLeaseRecord(canonical);
			const existing = existingSql ?? existingHost;
			const planned = planWorktreeDelegationGrant(canonical, options, existing);
			const signed: WorktreeDelegationLeaseV1 = {
				...planned,
				mac: computeWorktreeDelegationMac(planned, secret),
			};
			writeHostLeaseRecord(canonical, signed);
			writeStoreMetaKey(db, WORKTREE_DELEGATION_META_KEY, JSON.stringify(signed));
			return signed;
		},
		{ now: options.now },
	);
}

export function assertPushAllowed(root: string): void {
	const canonical = canonicalRoot(root);
	const lease = readWorktreeDelegation(canonical);
	if (lease?.unattended && lease.no_push) {
		throw new WorktreeDelegationFenceError(
			"delegation_no_push",
			"git push is blocked by active worktree delegation (--no-push)",
		);
	}
	const hostLease = readVerifiedHostLeaseRecord(canonical);
	if (hostLease?.unattended && hostLease.no_push && hostLease.branch === inspectCurrentBranch(canonical).branch) {
		throw new WorktreeDelegationFenceError(
			"delegation_no_push",
			"git push is blocked by active worktree delegation (--no-push)",
		);
	}
}

export function assertTrackerWriteAllowed(root: string): void {
	const canonical = canonicalRoot(root);
	const lease = readWorktreeDelegation(canonical);
	if (lease?.unattended && lease.no_tracker) {
		throw new WorktreeDelegationFenceError(
			"delegation_no_tracker",
			"remote GitHub issue/PR writes are disabled by active worktree delegation (--no-tracker)",
		);
	}
	const hostLease = readVerifiedHostLeaseRecord(canonical);
	if (hostLease?.unattended && hostLease.no_tracker && hostLease.branch === inspectCurrentBranch(canonical).branch) {
		throw new WorktreeDelegationFenceError(
			"delegation_no_tracker",
			"remote GitHub issue/PR writes are disabled by active worktree delegation (--no-tracker)",
		);
	}
}
