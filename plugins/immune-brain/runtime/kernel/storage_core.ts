// Kernel authority store: revision vocabulary, secure file helpers, locking
// primitives and committed-state readers. Split out of `storage.ts`, which
// remains the public facade; import from `./storage` outside the kernel store.
import { parseTaskTombstone, type TaskTombstone } from "./backend_claim";
import { parseTaskRecordV3 } from "./legacy_task_record";
import { canonicalRecordHash } from "./reducer";
import { type KernelRunRow, KernelStoreConflictError, KernelStoreSecurityError, readRunRowById, readRunRowByTask, readWorkspaceRow, setStoreFaultForTest, withKernelRead } from "./sqlite_store";
import { FILE_STORE_CLAIM_RELATIVE, FILE_STORE_TRANSACTIONS_RELATIVE, FILE_STORE_WORKSPACE_RELATIVE, inspectRetiredStateResidue } from "./storage_paths";
import { isLiveTaskRecordContract, type TaskPhase, type TaskRecord, type TaskRecordV3, type V3AuthorityObservation } from "./types";
import { KernelInvariantError, parseTaskRecord } from "./validation";
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export const MISSING_REVISION = "missing";

/**
 * The revision token of a workspace that has recorded no write yet. A worktree
 * whose store has not been created reports this same token, so a preparation
 * taken before the store exists still matches the store's own bootstrap
 * revision instead of changing identity when the first writer creates it.
 */
export const INITIAL_WORKSPACE_REVISION = recordRevision(0);

export interface WorkspaceState {
	contract: "assurance_kernel/workspace/v1";
	current_working: string | null;
}

export type JournalReasonCode =
	| "command_ok"
	| "authority_commit_observed"
	| "invalid_command"
	| "dry_run_required"
	| "source_missing"
	| "source_invalid"
	| "source_read_failed"
	| "shadow_divergence"
	| "migration_ambiguous"
	| "readiness_query_nonqualifying"
	// Emitted by runtime/commands/kernel.ts. Absent from this union until the
	// journal types were first exported and type checked.
	| "routing_policy_invalid"
	| "routing_unavailable"
	| "kernel_owner_active"
	| "v3_owner_nonterminal"
	| "input_oversize"
	| "input_invalid"
	| "intent_invalid"
	| "task_path_mismatch"
	| "destination_invalid"
	| "destination_parent_invalid"
	| "destination_parent_missing"
	| "destination_exists"
	| "destination_write_failed";

export interface JournalEntry {
	contract: "assurance_kernel/journal/v1";
	timestamp: string;
	task_id: string | null;
	command: string;
	entry_phase: TaskPhase | null;
	result: "ok" | "rejected" | "escalated";
	reason_code: JournalReasonCode;
	recovery_hint: string | null;
	planner_reentry: boolean;
	user_intervention: boolean;
	observation?: V3AuthorityObservation;
}

// ---------------------------------------------------------------------------
// Revision vocabulary: monotonic integers instead of serialized byte hashes.
// ---------------------------------------------------------------------------

export function revisionFor(content: string): string {
	return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

export function revisionForContent(content: string): string {
	return revisionFor(content);
}

/**
 * The workspace CAS token. The contract requires a `sha256:` token, and the
 * value must be revision-based: two workspaces with identical serialized
 * content at different revisions are different states, so the token binds the
 * store's monotonic revision instead of the bytes.
 */
export function recordRevision(revision: number): string {
	return revisionFor(`assurance_kernel/workspace_revision/v1:${revision}`);
}

export function nowIso(): string {
	return new Date().toISOString();
}

export function validateTaskId(taskId: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId))
		throw new KernelStoreSecurityError("task_id is not a safe file identity");
}

export function canonicalRoot(root: string): string {
	try {
		return realpathSync(root);
	} catch {
		throw new KernelStoreSecurityError("project root is unavailable");
	}
}

// ---------------------------------------------------------------------------
// Retired file-store guard: a worktree must never mix two authority stores.
// ---------------------------------------------------------------------------

/**
 * Retire the retired claim/owner files that provably duplicate this task's own
 * committed run. Called only from an authority repair, whose proof is what
 * authorizes the deletion; ordinary mutations never delete retired authority.
 */
export function retireSupersededRetiredFiles(root: string, db: DatabaseSync, taskId: string): void {
	const canonical = canonicalRoot(root);
	for (const path of [FILE_STORE_CLAIM_RELATIVE, FILE_STORE_WORKSPACE_RELATIVE]) {
		const full = resolve(canonical, path);
		if (!existsSync(full)) continue;
		if (isRetiredFileProvablySuperseded(full, db, taskId)) rmSync(full, { force: true });
	}
}

/**
 * True only when the retired file's own identity matches the committed run for
 * this task: the same task id, and — when the file carries them — the same
 * enrollment event and intent hash. An unreadable or foreign file is never
 * treated as superseded.
 */
export function isRetiredFileProvablySuperseded(
	path: string,
	db: DatabaseSync,
	taskId: string,
): boolean {
	const run = readRunRowByTask(db, taskId);
	if (!run) return false;
	let raw: Record<string, unknown>;
	try {
		raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
	} catch {
		return false;
	}
	// Ownership, not freshness: a stale copy of this task's own claim is exactly
	// what a repair removes, while another task's claim is never this task's to
	// retire. The store holding this task's run is what makes the file a
	// duplicate of committed authority — but only the *same execution* proves it:
	// another enrollment of the same task (different event, revision or content
	// hash) is a different authority decision and must survive.
	if (raw.task_id !== taskId) return false;
	if (raw.contract !== "assurance_kernel/backend_claim/v2") {
		// The retired workspace owner names its owner directly.
		return raw.current_working === taskId;
	}
	if (raw.backend !== "kernel") return false;
	if (raw.enrollment_event_id !== run.enrollment_event_id) return false;
	if (raw.intent_revision !== run.intent_revision) return false;
	if (raw.intent_content_hash !== run.intent_content_hash) return false;
	return true;
}

/**
 * Refuse mutation while the retired `.imm/state/*.json` file store (or the
 * pre-cutover `.imm/tasks` layout) still holds authority. The check is bounded
 * to retired paths so it can run on every locked mutation.
 */
export function assertNoRetiredFileStore(
	root: string,
	db?: DatabaseSync,
	taskId?: string | null,
): void {
	const canonical = canonicalRoot(root);
	let residue: ReturnType<typeof inspectRetiredStateResidue>;
	try {
		residue = inspectRetiredStateResidue(canonical);
	} catch (error) {
		throw new KernelStoreSecurityError(
			`retired file-store residue is invalid: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	// Real authority in the retired store: must be imported, never ignored.
	const retired: Array<[string, string]> = [
		[".imm/tasks", "pre-cutover task store"],
		[".imm/workspace.json", "pre-cutover workspace owner"],
		...(residue.task_entries.length > 0 ? [[".imm/state/tasks", "task records"] as [string, string]] : []),
	];
	for (const [path, label] of retired) {
		if (existsSync(resolve(canonical, path)))
			throw new KernelStoreSecurityError(
				`retired file-store authority is present (${label}: ${path}); import it with the supported migration before mutating this worktree`,
			);
	}
	// A retired claim/owner file is inert only when its own bytes prove that this
	// exact task and enrollment already own the SQLite run: it is then a
	// duplicate of committed authority. Nothing is deleted here — removal
	// belongs to the supported migration — and a file whose owner is anything
	// else keeps its authority and fails the mutation closed.
	const derived: Array<[string, string]> = [
		[FILE_STORE_CLAIM_RELATIVE, "workspace claim"],
		[FILE_STORE_WORKSPACE_RELATIVE, "workspace owner"],
	];
	for (const [path, label] of derived) {
		const full = resolve(canonical, path);
		if (path === FILE_STORE_WORKSPACE_RELATIVE && residue.workspace_owner === null) continue;
		if (!existsSync(full)) continue;
		if (db === undefined || typeof taskId !== "string" || taskId.length === 0)
			throw new KernelStoreSecurityError(
				`retired file-store authority is present (${label}: ${path}); import it with the supported migration before mutating this worktree`,
			);
		if (!isRetiredFileProvablySuperseded(full, db, taskId))
			throw new KernelStoreSecurityError(
				`retired file-store authority is present (${label}: ${path}) and does not belong to this task; import it with the supported migration before mutating this worktree`,
			);
	}
	if (existsSync(resolve(canonical, FILE_STORE_TRANSACTIONS_RELATIVE))) {
		const entries = readdirNames(resolve(canonical, FILE_STORE_TRANSACTIONS_RELATIVE));
		const pending = entries.filter((entry) => entry.endsWith(".json") && entry !== "storage-layout-migration.json");
		if (pending.length > 0)
			throw new KernelStoreSecurityError(
				`retired file-store transaction marker is present (${pending[0]}); settle it with the runtime that wrote it before mutating this worktree`,
			);
	}
}

/**
 * Read-only file-store conflict inspection. Real authority in the retired store
 * always conflicts; a derived claim/owner file conflicts only while the store
 * has no run for the requested task (a leftover for a known task is inert and
 * gets retired by the next mutation).
 */
export function retiredFileStoreConflict(
	root: string,
	db: DatabaseSync | null,
	taskId: string | null,
): string | null {
	const canonical = canonicalRoot(root);
	let residue: ReturnType<typeof inspectRetiredStateResidue>;
	try {
		residue = inspectRetiredStateResidue(canonical);
	} catch (error) {
		return `retired file-store residue is invalid: ${error instanceof Error ? error.message : String(error)}`;
	}
	const authority: Array<[string, string]> = [
		[".imm/tasks", "pre-cutover task store"],
		[".imm/workspace.json", "pre-cutover workspace owner"],
		...(residue.task_entries.length > 0 ? [[".imm/state/tasks", "task records"] as [string, string]] : []),
	];
	for (const [path, label] of authority)
		if (existsSync(resolve(canonical, path)))
			return `retired file-store authority is present (${label}: ${path}); import it with the supported migration before mutating this worktree`;
	const storeHasTask = db !== null && taskId !== null && readRunRowByTask(db, taskId) !== null;
	if (!storeHasTask) {
		const derived: Array<[string, string]> = [
			[FILE_STORE_CLAIM_RELATIVE, "workspace claim"],
			[FILE_STORE_WORKSPACE_RELATIVE, "workspace owner"],
		];
		for (const [path, label] of derived)
			if ((path !== FILE_STORE_WORKSPACE_RELATIVE || residue.workspace_owner !== null) && existsSync(resolve(canonical, path)))
				return `retired file-store authority is present (${label}: ${path}); import it with the supported migration before mutating this worktree`;
	}
	const transactions = resolve(canonical, FILE_STORE_TRANSACTIONS_RELATIVE);
	if (existsSync(transactions)) {
		const pending = readdirNames(transactions).filter(
			(entry) => entry.endsWith(".json") && entry !== "storage-layout-migration.json",
		);
		if (pending.length > 0)
			return `retired file-store transaction marker is present (${pending[0]}); settle it with the runtime that wrote it before mutating this worktree`;
	}
	return null;
}

export function readdirNames(path: string): string[] {
	try {
		return readdirSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		// A missing directory is an empty one; anything else (permissions, I/O) is
		// an unverifiable listing and must never be read as "no retired authority".
		if (code === "ENOENT" || code === "ENOTDIR") return [];
		throw new KernelStoreSecurityError(
			`retired store directory ${path} could not be listed (${code ?? "unknown"}); resolve the filesystem condition before mutating`,
		);
	}
}

// ---------------------------------------------------------------------------
// Secure file helpers (tracked evidence + artifact relocation only).
// ---------------------------------------------------------------------------

export function withinRoot(root: string, candidate: string): boolean {
	const rel = relative(root, candidate);
	return (
		rel === "" ||
		(!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`))
	);
}

export function safeCandidate(root: string, relativePath: string): {
	root: string;
	path: string;
} {
	if (
		!relativePath ||
		relativePath.includes("\0") ||
		isAbsolute(relativePath) ||
		relativePath.includes("\\")
	)
		throw new KernelStoreSecurityError("project-relative path is invalid");
	const canonical = canonicalRoot(root);
	const candidate = resolve(canonical, relativePath);
	if (!withinRoot(canonical, candidate))
		throw new KernelStoreSecurityError("path escapes the project root");
	return { root: canonical, path: candidate };
}

export function pathStatOrNull(path: string): ReturnType<typeof lstatSync> | null {
	try {
		return lstatSync(path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") return null;
		throw error;
	}
}

export function assertNoSymlinkSegments(root: string, candidate: string): void {
	const rel = relative(root, candidate);
	let current = root;
	for (const segment of rel.split(sep).filter(Boolean)) {
		current = resolve(current, segment);
		const stat = pathStatOrNull(current);
		if (!stat) continue;
		if (stat.isSymbolicLink())
			throw new KernelStoreSecurityError(
				`symlink storage segment is forbidden: ${relative(root, current)}`,
			);
	}
}

export function capturePathIdentities(
	root: string,
	candidate: string,
): Array<{ path: string; dev: number; ino: number }> {
	const paths = [root];
	let current = root;
	for (const segment of relative(root, candidate).split(sep).filter(Boolean)) {
		current = resolve(current, segment);
		paths.push(current);
	}
	return paths.map((path) => {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink())
			throw new KernelStoreSecurityError(
				`symlink storage segment is forbidden: ${relative(root, path)}`,
			);
		return { path, dev: stat.dev, ino: stat.ino };
	});
}

export function assertPathIdentitiesUnchanged(
	before: Array<{ path: string; dev: number; ino: number }>,
): void {
	for (const identity of before) {
		const after = lstatSync(identity.path);
		if (
			after.isSymbolicLink() ||
			after.dev !== identity.dev ||
			after.ino !== identity.ino
		)
			throw new KernelStoreSecurityError(
				`path identity changed during access: ${identity.path}`,
			);
	}
}

export function ensureSecureDirectory(root: string, relativePath: string): string {
	const target = safeCandidate(root, relativePath);
	const rel = relative(target.root, target.path);
	let current = target.root;
	for (const segment of rel.split(sep).filter(Boolean)) {
		current = resolve(current, segment);
		const stat = pathStatOrNull(current);
		if (stat) {
			if (stat.isSymbolicLink())
				throw new KernelStoreSecurityError(
					`symlink storage segment is forbidden: ${relative(target.root, current)}`,
				);
			if (!stat.isDirectory())
				throw new KernelStoreSecurityError(
					`storage segment is not a directory: ${relative(target.root, current)}`,
				);
			continue;
		}
		mkdirSync(current);
	}
	return target.path;
}

export function readSecureProjectFile(root: string, relativePath: string): string {
	return readSecureProjectBytes(root, relativePath).toString("utf8");
}

/** Preserve byte identity while retaining the same secure filesystem checks. */
export function readSecureProjectBytes(
	root: string,
	relativePath: string,
): Buffer {
	const candidate = safeCandidate(root, relativePath);
	assertNoSymlinkSegments(candidate.root, candidate.path);
	const before = pathStatOrNull(candidate.path);
	if (!before) throw new Error(`source_missing: ${relativePath}`);
	const identities = capturePathIdentities(candidate.root, candidate.path);
	if (!before.isFile())
		throw new KernelStoreSecurityError(`source is not a regular file: ${relativePath}`);
	const noFollow = constants.O_NOFOLLOW ?? 0;
	let fd: number | null = null;
	try {
		fd = openSync(candidate.path, constants.O_RDONLY | noFollow);
		const opened = fstatSync(fd);
		if (opened.dev !== before.dev || opened.ino !== before.ino)
			throw new KernelStoreSecurityError(`source identity changed: ${relativePath}`);
		const content = readFileSync(fd);
		const after = lstatSync(candidate.path);
		if (after.dev !== opened.dev || after.ino !== opened.ino)
			throw new KernelStoreSecurityError(`source identity changed: ${relativePath}`);
		assertPathIdentitiesUnchanged(identities);
		return content;
	} finally {
		if (fd !== null) closeSync(fd);
	}
}

export function currentRevision(root: string, relativePath: string): string {
	const candidate = safeCandidate(root, relativePath);
	const stat = pathStatOrNull(candidate.path);
	if (!stat) return MISSING_REVISION;
	if (stat.isSymbolicLink())
		throw new KernelStoreSecurityError(`symlink storage target is forbidden: ${relativePath}`);
	return revisionFor(readSecureProjectFile(root, relativePath));
}

export function processIsAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

export function clearStaleLock(lockPath: string): boolean {
	const before = pathStatOrNull(lockPath);
	if (!before) return true;
	if (before.isSymbolicLink() || !before.isFile())
		throw new KernelStoreSecurityError("kernel store lock is not a regular file");
	let stale = false;
	let fd: number | null = null;
	try {
		fd = openSync(lockPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
		const raw = JSON.parse(readFileSync(fd, "utf8")) as Record<string, unknown>;
		stale =
			Number.isInteger(raw.pid) &&
			Number(raw.pid) > 0 &&
			!processIsAlive(Number(raw.pid));
	} catch {
		stale = Date.now() - Number(before.mtimeMs) > 30_000;
	} finally {
		if (fd !== null) closeSync(fd);
	}
	if (!stale) return false;
	const after = lstatSync(lockPath);
	if (after.isSymbolicLink() || after.dev !== before.dev || after.ino !== before.ino)
		throw new KernelStoreSecurityError(
			"kernel store lock identity changed during recovery",
		);
	rmSync(lockPath);
	return true;
}

/** Bounded exclusive file lock for tracked-evidence writes. */
export function withExclusiveLock<T>(lockPath: string, operation: () => T): T {
	const noFollow = constants.O_NOFOLLOW ?? 0;
	let fd: number | null = null;
	for (let attempt = 0; attempt < 2; attempt += 1) {
		try {
			fd = openSync(
				lockPath,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | noFollow,
				0o600,
			);
			break;
		} catch (error) {
			if (
				attempt === 0 &&
				(error as NodeJS.ErrnoException).code === "EEXIST" &&
				clearStaleLock(lockPath)
			)
				continue;
			throw new KernelStoreConflictError(
				`kernel store lock is busy: ${error instanceof Error ? error.message : error}`,
			);
		}
	}
	if (fd === null)
		throw new KernelStoreConflictError("kernel store lock could not be acquired");
	const identity = fstatSync(fd);
	try {
		writeFileSync(
			fd,
			`${JSON.stringify({ pid: process.pid, started_at: nowIso() })}\n`,
			"utf8",
		);
		fsyncSync(fd);
		return operation();
	} finally {
		closeSync(fd);
		const current = pathStatOrNull(lockPath);
		if (
			current &&
			!current.isSymbolicLink() &&
			current.dev === identity.dev &&
			current.ino === identity.ino
		)
			rmSync(lockPath);
	}
}

export function fsyncDirectory(path: string): void {
	const fd = openSync(path, constants.O_RDONLY);
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

export function atomicCasWrite(
	root: string,
	relativePath: string,
	content: string,
	expectedRevision: string,
): string {
	const candidate = safeCandidate(root, relativePath);
	const parentRelative = relative(candidate.root, dirname(candidate.path));
	ensureSecureDirectory(root, parentRelative);
	assertNoSymlinkSegments(candidate.root, candidate.path);
	return withExclusiveLock(`${candidate.path}.lock`, () => {
		const actualRevision = currentRevision(root, relativePath);
		if (actualRevision !== expectedRevision)
			throw new KernelStoreConflictError(
				`CAS mismatch for ${relativePath}: expected ${expectedRevision}, got ${actualRevision}`,
			);
		const tempPath = `${candidate.path}.${process.pid}.tmp`;
		let fd: number | null = null;
		try {
			fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
			writeFileSync(fd, content, "utf8");
			fsyncSync(fd);
			closeSync(fd);
			fd = null;
			assertNoSymlinkSegments(candidate.root, candidate.path);
			renameSync(tempPath, candidate.path);
			fsyncDirectory(dirname(candidate.path));
		} finally {
			if (fd !== null) closeSync(fd);
			rmSync(tempPath, { force: true });
		}
		return revisionFor(content);
	});
}

/** Converge a tracked evidence file to exact bytes: same bytes are idempotent. */
export function convergeFile(
	root: string,
	relativePath: string,
	expectedRevision: string,
	nextContent: string,
): string {
	const nextRevision = revisionFor(nextContent);
	const actualRevision = currentRevision(root, relativePath);
	if (actualRevision === nextRevision) return nextRevision;
	if (actualRevision !== expectedRevision)
		throw new KernelStoreConflictError(
			`transaction conflict for ${relativePath}: expected ${expectedRevision} or ${nextRevision}, got ${actualRevision}`,
		);
	return atomicCasWrite(root, relativePath, nextContent, expectedRevision);
}

export interface WorkspaceTransactionV2 {
	contract: "assurance_kernel/workspace_transaction/v2";
	task_id: string;
	expected_record_hash: string;
	next_record_content: string;
	expected_workspace_hash: string;
	next_workspace_content: string;
}

// ---------------------------------------------------------------------------
// Test seams.
// ---------------------------------------------------------------------------

/**
 * Test-only seam. Runs after the authority writes of the current transaction
 * and immediately before COMMIT, so a thrown fault must roll the whole
 * transaction back with no partial authority.
 */
export function setAfterTaskTransactionWriteForTest(
	hook: (() => void) | null,
): void {
	setStoreFaultForTest(hook);
}

let auditExportFaultForTest: (() => void) | null = null;

/** Test-only seam: fail the terminal audit export after settlement commits. */
export function setAuditExportFaultForTest(hook: (() => void) | null): void {
	auditExportFaultForTest = hook;
}

export function runAuditExportFault(): void {
	const hook = auditExportFaultForTest;
	auditExportFaultForTest = null;
	hook?.();
}

// ---------------------------------------------------------------------------
// Workspace and TaskRecord reads.
// ---------------------------------------------------------------------------

export function parseWorkspaceContent(content: string): WorkspaceState {
	const raw = JSON.parse(content) as Record<string, unknown>;
	const unknown = Object.keys(raw).filter(
		(key) => !["contract", "current_working"].includes(key),
	);
	if (unknown.length > 0)
		throw new KernelStoreSecurityError(`workspace has unknown field: ${unknown[0]}`);
	if (raw.contract !== "assurance_kernel/workspace/v1")
		throw new KernelStoreSecurityError("workspace contract is invalid");
	if (
		raw.current_working !== null &&
		(typeof raw.current_working !== "string" || !raw.current_working.trim())
	)
		throw new KernelStoreSecurityError("workspace current_working is invalid");
	if (typeof raw.current_working === "string") validateTaskId(raw.current_working);
	return raw as unknown as WorkspaceState;
}

export function serializeWorkspace(state: WorkspaceState): string {
	return `${JSON.stringify(state, null, 2)}\n`;
}

export function workspaceStateFromRow(db: DatabaseSync, runId: string | null): WorkspaceState {
	if (!runId) return { contract: "assurance_kernel/workspace/v1", current_working: null };
	const run = readRunRowById(db, runId);
	return {
		contract: "assurance_kernel/workspace/v1",
		current_working: run && run.state === "active" ? run.task_id : null,
	};
}

/**
 * This worktree's run for a task, including terminal runs. Batch commit and
 * recovery read a *settled* child's evidence, so the active-only lookup is not
 * enough, and another worktree's run of the same logical task must never be
 * chosen: the run identity comes from the local store.
 */
export function localRunId(root: string, taskId: string): string | null {
	validateTaskId(taskId);
	const row = withKernelRead(root, (db) => readRunRowByTask(db, taskId));
	return row?.run_id ?? null;
}

export function currentRunId(root: string, taskId: string): string | null {
	validateTaskId(taskId);
	const read = withKernelRead(root, (db) => {
		const run = readRunRowByTask(db, taskId);
		return run && run.state === "active" ? run.run_id : null;
	});
	return read ?? null;
}

export function readWorkspaceStateRaw(root: string): {
	revision: string;
	state: WorkspaceState;
} {
	const read = withKernelRead(root, (db) => {
		const row = readWorkspaceRow(db);
		return {
			// The CAS token is the store's monotonic revision, never a hash of the
			// serialized owner: two idle workspaces with identical content are
			// still different revisions.
			revision: recordRevision(row.revision),
			state: workspaceStateFromRow(db, row.current_run_id),
		};
	});
	if (read) return read;
	return {
		revision: INITIAL_WORKSPACE_REVISION,
		state: { contract: "assurance_kernel/workspace/v1", current_working: null },
	};
}

/**
 * The record a settled run carries, for a run of any historical contract.
 *
 * A migrated store preserves the terminal record bytes it was imported with:
 * a genuine legacy v3 record is settled evidence the same way a live v4 one
 * is, so the settled read parses both and validates nothing less. A record
 * satisfying neither parser is unreadable and fails closed.
 */
export function settledRecordFromRun(run: KernelRunRow): TaskRecord | TaskRecordV3 {
	let record: TaskRecord | TaskRecordV3;
	try {
		record = parseTaskRecord(JSON.parse(run.record_json) as Record<string, unknown>);
	} catch {
		record = parseTaskRecordV3(JSON.parse(run.record_json) as Record<string, unknown>);
	}
	if (record.task_id !== run.task_id)
		throw new KernelStoreSecurityError("task record identity is inconsistent with its run");
	return record;
}

export function recordFromRun(run: KernelRunRow): TaskRecord {
	const record = settledRecordFromRun(run);
	if (!isLiveTaskRecordContract(record.contract))
		throw new KernelInvariantError([`a live run must hold a v4 or v5 record, found ${record.contract}`]);
	return record as TaskRecord;
}

export function readTaskRecordRaw(
	root: string,
	taskId: string,
): { revision: string; record: TaskRecord | null } {
	validateTaskId(taskId);
	const read = withKernelRead(root, (db) => {
		const run = readRunRowByTask(db, taskId);
		if (!run) return { revision: MISSING_REVISION, record: null };
		// Terminal records stay durable in the store as the run index; the
		// active-record surface mirrors the previous layout, where terminal
		// evidence lives in the immutable audit pair.
		if (run.state !== "active") return { revision: MISSING_REVISION, record: null };
		const record = recordFromRun(run);
		return { revision: canonicalRecordHash(record), record };
	});
	return read ?? { revision: MISSING_REVISION, record: null };
}

/**
 * The committed record straight from the store, for a run of any lifecycle.
 * This is the authority for a settled task; the audit pair is exported
 * evidence and may still be in flight.
 */
export function readCommittedRecord(
	root: string,
	taskId: string,
): { revision: string; record: TaskRecord } | null {
	validateTaskId(taskId);
	const read = withKernelRead(root, (db) => {
		const run = readRunRowByTask(db, taskId);
		if (!run) return null;
		// A settled run always carries the proof its settlement committed; a store
		// missing it is corrupt and must never project as a settled task.
		if (run.state !== "active" && run.terminal_proof_json === null)
			throw new KernelStoreConflictError(
				`task ${taskId} is ${run.state} without a committed terminal proof`,
			);
		const record = recordFromRun(run);
		return { revision: canonicalRecordHash(record), record };
	});
	return read ?? null;
}

/** The one definition of the enrollment Run-id convention: `enroll-<task>-<created_at>`. */
export function enrollmentEventIdFor(taskId: string, createdAt: string): string {
	validateTaskId(taskId);
	return `enroll-${taskId}-${createdAt}`;
}

/**
 * The Authority Store's answer to "the settled Run of this Task": this
 * worktree's run row, its identity-validated record, its proof, whether its
 * audit pair is exported, and the raw bytes for byte-exact comparison. Run
 * resolution and proof matching happen behind this read, so a Task with
 * several Runs never yields another Run's evidence, and an active Task or a
 * Task with no Run reads as null.
 */
export interface SettledRunEvidence {
	contract: "assurance_kernel/settled_run_evidence/v1";
	task_id: string;
	run_id: string;
	created_at: string;
	enrollment_event_id: string;
	lifecycle: "done" | "stopped";
	/** The settled record, which may be a migrated historical v3. */
	record: TaskRecord | TaskRecordV3;
	/** canonicalRecordHash(record): the record's canonical CAS identity. */
	record_revision: string;
	/** revisionForContent(record_json): the identity the proof binds. */
	record_revision_raw: string;
	/** The store's raw record bytes; equal to the exported audit record. */
	record_json: string;
	proof: TaskTombstone;
	/** The store's raw proof bytes; equal to the exported audit proof. */
	proof_json: string;
	audit_exported: boolean;
}

export function parseAndValidateSettledRun(run: KernelRunRow): SettledRunEvidence {
	const taskId = run.task_id;
	// A settled run always carries the proof its settlement committed; a
	// store missing it is corrupt and must never project as a settled task.
	if (run.terminal_proof_json === null)
		throw new KernelStoreSecurityError(
			`task ${taskId} is ${run.state} without a committed terminal proof`,
		);
	const record = settledRecordFromRun(run);
	const record_revision = canonicalRecordHash(record as TaskRecord);
	// The proof binds the raw committed bytes, not the canonical
	// re-serialization: a store migrated from the prior runtime keeps
	// historical record bytes whose serialization need not be canonical.
	const record_revision_raw = revisionForContent(run.record_json);
	const proof = parseTaskTombstone(
		JSON.parse(run.terminal_proof_json) as Record<string, unknown>,
	);
	if (proof.task_id !== taskId)
		throw new KernelStoreSecurityError("settled run proof identity is inconsistent");
	if (proof.final_record_hash !== record_revision_raw)
		throw new KernelStoreSecurityError("settled run proof does not match its task record");
	// Three independent facts of one settlement must agree before the
	// read answers: the run row's state, the record's own lifecycle, and
	// the proof's terminal lifecycle. A store that disagrees with itself
	// is corrupt evidence and must fail closed rather than project a
	// settled task whose record is still live.
	if (record.lifecycle !== run.state || proof.terminal_lifecycle !== run.state)
		throw new KernelStoreSecurityError(
			`settled run facts disagree: run state ${run.state}, record lifecycle ${record.lifecycle}, proof terminal ${proof.terminal_lifecycle}`,
		);
	return {
		contract: "assurance_kernel/settled_run_evidence/v1" as const,
		task_id: taskId,
		run_id: run.run_id,
		created_at: run.created_at,
		enrollment_event_id: run.enrollment_event_id,
		lifecycle: run.state as "done" | "stopped",
		record,
		record_revision,
		record_revision_raw,
		record_json: run.record_json,
		proof,
		proof_json: run.terminal_proof_json,
		audit_exported: run.audit_exported_at !== null,
	};
}

export function readSettledRunEvidence(
	root: string,
	taskId: string,
	runId?: string,
): SettledRunEvidence | null {
	validateTaskId(taskId);
	const read = withKernelRead(root, (db) => {
		const run = readRunRowByTask(db, taskId);
		if (!run || run.state === "active") return null;
		if (runId !== undefined && run.run_id !== runId) return null;
		return parseAndValidateSettledRun(run);
	});
	return read ?? null;
}

export type LocalSqliteAuditRunResult =
	| {
			ok: true;
			task_id: string;
			run_id: string;
			recordRevision: string;
			record: TaskRecord | TaskRecordV3;
			proof: TaskTombstone;
	  }
	| {
			ok: false;
			task_id: string;
			run_id: string;
			error: string;
	  };
