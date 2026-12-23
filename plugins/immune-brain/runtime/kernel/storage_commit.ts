// Kernel authority store: audit export, store locks and the committed
// transactions (record, enrollment, drain, terminal) plus authority projection.
// Split out of `storage.ts`, which remains the public facade.
import { readAuditExportMode } from "../config/layered_config";
import { type BackendClaim, claimFromRunRow, parseBackendClaim, parseTaskTombstone, serializeBackendClaim, serializeTaskTombstone, type TaskTombstone } from "./backend_claim";
import { parseTaskRecordV2, parseTaskRecordV3, type TaskRecordV2 } from "./legacy_task_record";
import { canonicalRecordHash } from "./reducer";
import { assertRunBinding, drainOperationId, enrollmentOperationId, enrollmentRequestDigest, mintRunId, runIdentity, type RunIdentity, terminalOperationId } from "./run_identity";
import { activeRunId, appendJournalRow, insertOperationRow, insertRunRow, type KernelRunRow, KernelStoreConflictError, KernelStoreSecurityError, listPendingAuditExports, listTerminalRunRows, markAuditExported, readOperationRow, readRunRowById, readRunRowByTask, readWorkspaceRow, updateRunClaim, updateRunRecord, updateRunTerminal, withKernelRead, withKernelTransaction, writeWorkspaceRow } from "./sqlite_store";
import { auditEvidencePaths, auditRunRecordPath, auditRunTerminalProofPath } from "./storage_paths";
import type { StoredTaskMutationV3, TaskLifecycle, TaskRecord, TaskRecordV3 } from "./types";
import { parseTaskRecord } from "./validation";
import type { DatabaseSync } from "node:sqlite";
import { MISSING_REVISION, assertNoRetiredFileStore, convergeFile, currentRevision, nowIso, parseAndValidateSettledRun, parseWorkspaceContent, readSecureProjectFile, readSettledRunEvidence, recordFromRun, recordRevision, retiredFileStoreConflict, revisionFor, runAuditExportFault, validateTaskId, type JournalEntry, type LocalSqliteAuditRunResult, type WorkspaceState, type WorkspaceTransactionV2 } from "./storage_core";

/**
 * The run this worktree currently holds for a task, read straight from the
 * store. Capability validation needs only this identity, so it never pays for
 * a full authority projection on the mutation path.
 */
/**
 * The committed result of a terminal operation, if this worktree already
 * committed it. Settlement clears the active run, so a lost response can only
 * be answered from the durable operation row — and only with the committed
 * result, never by re-running the operation.
 */
export function readCommittedTerminalResult(
	root: string,
	taskId: string,
	eventId: string,
	requestDigest?: string,
): { record: TaskRecord; workspace: WorkspaceState } | null {
	validateTaskId(taskId);
	const read = withKernelRead(root, (db) => {
		const row = readOperationRow(db, terminalOperationId(taskId, eventId));
		if (!row) return null;
		const parsed = JSON.parse(row.result_json) as CommittedOperationResult;
		if ((parsed.request_digest ?? null) !== (requestDigest ?? null))
			throw new KernelStoreConflictError(
				`terminal operation for ${taskId} was committed for a different request; resubmit the exact request that settled it`,
			);
		return decodeOperationResult(row.result_json);
	});
	return read ?? null;
}

/**
 * The committed result of an enrollment, if this worktree already committed
 * it. A lost response cannot pass the first-execution checks (the capability
 * is consumed and the record exists), so the durable operation is the only
 * correct answer — and only for the exact request that enrolled it.
 */
export function readCommittedEnrollmentResult(
	root: string,
	taskId: string,
	eventId: string,
	requestDigest?: string,
): { record: TaskRecord; workspace: WorkspaceState; claim: BackendClaim } | null {
	validateTaskId(taskId);
	const read = withKernelRead(root, (db) => {
		const row = readOperationRow(db, enrollmentOperationId(taskId, eventId));
		if (!row) return null;
		const parsed = JSON.parse(row.result_json) as CommittedOperationResult;
		if ((parsed.request_digest ?? null) !== (requestDigest ?? null))
			throw new KernelStoreConflictError(
				`enrollment operation for ${taskId} was committed for a different request; resubmit the exact request that enrolled it`,
			);
		const decoded = decodeOperationResult(row.result_json);
		if (typeof parsed.claim_json !== "string")
			throw new KernelStoreConflictError(
				`enrollment operation for ${taskId} has no committed claim`,
			);
		return {
			...decoded,
			claim: parseBackendClaim(JSON.parse(parsed.claim_json) as Record<string, unknown>),
		};
	});
	return read ?? null;
}

/**
 * Read-only fallback over terminal runs stored in `.imm/state/kernel.sqlite`
 * for `audit_export: "local"` statistics and audit inspection.
 */
export function readLocalSqliteAuditRuns(root: string): LocalSqliteAuditRunResult[] {
	const rows = withKernelRead(root, (db) => listTerminalRunRows(db));
	if (!rows) return [];
	return rows.map((run) => {
		try {
			const settled = parseAndValidateSettledRun(run);
			return {
				ok: true as const,
				task_id: settled.task_id,
				run_id: settled.run_id,
				recordRevision: settled.record_revision_raw,
				record: settled.record,
				proof: settled.proof,
			};
		} catch (error) {
			return {
				ok: false as const,
				task_id: run.task_id,
				run_id: run.run_id,
				error: error instanceof Error ? error.message : String(error),
			};
		}
	});
}

/**
 * Read the immutable terminal audit pair for one task:
 * `.imm/audit/<task-id>/task-record.json` plus `terminal-proof.json`.
 * Both files must exist, be identity-consistent, and the proof's
 * `final_record_hash` must equal the record bytes' revision. Only ENOENT on
 * the whole task directory means absent; a partial pair fails closed.
 * The audit record may be TaskRecord v3/v4 or historical terminal v2.
 */
export function readAuditTaskPair(
	root: string,
	taskId: string,
	runId?: string,
): {
	recordRevision: string;
	record: TaskRecordV2 | TaskRecordV3 | TaskRecord;
	proof: TaskTombstone;
} | null {
	validateTaskId(taskId);
	let recordPath: string;
	let proofPath: string;
	if (runId !== undefined) {
		// An exact run's own evidence, with no fallback: a run that has not
		// exported yet reads as absent rather than as another run's proof.
		recordPath = auditRunRecordPath(taskId, runId);
		proofPath = auditRunTerminalProofPath(taskId, runId);
	} else {
		const resolved = auditEvidencePaths(root, taskId);
		recordPath = resolved.record;
		proofPath = resolved.proof;
	}
	const recordRevision = currentRevision(root, recordPath);
	const proofRevision = currentRevision(root, proofPath);
	if (recordRevision === MISSING_REVISION && proofRevision === MISSING_REVISION)
		return null;
	if (recordRevision === MISSING_REVISION || proofRevision === MISSING_REVISION)
		throw new KernelStoreSecurityError("terminal audit pair is incomplete");
	const recordContent = readSecureProjectFile(root, recordPath);
	const proof = parseTaskTombstone(
		JSON.parse(readSecureProjectFile(root, proofPath)) as Record<string, unknown>,
	);
	if (proof.task_id !== taskId)
		throw new KernelStoreSecurityError("terminal audit proof identity is inconsistent");
	if (proof.final_record_hash !== recordRevision)
		throw new KernelStoreSecurityError("terminal audit proof does not match its task record");
	const raw = JSON.parse(recordContent) as { contract?: unknown };
	let record: TaskRecordV2 | TaskRecordV3 | TaskRecord;
	if (raw.contract === "assurance_kernel/task_record/v2") {
		const legacy = parseTaskRecordV2(raw);
		if (
			legacy.task_id !== taskId ||
			(legacy.phase !== "done" && legacy.phase !== "stopped")
		)
			throw new KernelStoreSecurityError(
				"historical audit TaskRecord v2 must be terminal and identity-consistent",
			);
		record = legacy;
	} else {
		let current: TaskRecordV3 | TaskRecord;
		try {
			current = parseTaskRecord(raw);
		} catch {
			current = parseTaskRecordV3(raw);
		}
		if (
			current.task_id !== taskId ||
			(current.lifecycle !== "done" && current.lifecycle !== "stopped")
		)
			throw new KernelStoreSecurityError(
				"audit TaskRecord must be terminal and identity-consistent",
			);
		record = current;
	}
	return { recordRevision, record, proof };
}

// ---------------------------------------------------------------------------
// Audit export: deterministic, idempotent, retryable, never authority.
// ---------------------------------------------------------------------------

export function exportTerminalAudit(root: string, run: KernelRunRow): void {
	runAuditExportFault();
	if (!run.terminal_proof_json)
		throw new KernelStoreSecurityError(
			`terminal run ${run.run_id} has no committed terminal proof`,
		);
	// Keyed by run: another worktree's run of the same logical task owns its own
	// audit directory, so neither export can block the other.
	convergeFile(root, auditRunRecordPath(run.task_id, run.run_id), MISSING_REVISION, run.record_json);
	convergeFile(
		root,
		auditRunTerminalProofPath(run.task_id, run.run_id),
		MISSING_REVISION,
		run.terminal_proof_json,
	);
}

/** Retry any terminal settlement whose audit export did not complete (only under `audit_export: "git"`). */
export function retryPendingAuditExports(root: string, db: DatabaseSync): void {
	if (readAuditExportMode(root) !== "git") return;
	for (const run of listPendingAuditExports(db)) {
		exportTerminalAudit(root, run);
		markAuditExported(db, run.run_id, nowIso());
	}
}

/** Settled task evidence: the terminal record and proof of a task's own run. */
export interface SettledTaskEvidence {
	/** The run that owns this evidence; `null` for the legacy flat layout. */
	runId: string | null;
	record: TaskRecordV2 | TaskRecordV3 | TaskRecord;
	recordRevision: string;
	proof: TaskTombstone;
}

/**
 * The settled evidence of a task, read run-aware.
 *
 * One read decides which of three worlds this worktree is in, because a
 * decision made from two reads can be stale between them:
 *
 * - **absent** (no Kernel store, or no row for the task): a pre-store terminal
 *   or a repository fixture, whose single flat audit pair is this worktree's
 *   evidence. This is the only world where the flat layout is read at all.
 * - **active**: the task's run is in flight, so it has no settled evidence; an
 *   exported or fetched pair of the same task is another run's and never
 *   answers while this worktree's own run is live.
 * - **terminal**: the task's own terminal run, read run-scoped; until its
 *   export exists the evidence is unreadable (fail closed), never another run's.
 *
 * A settlement committed between two reads cannot turn the terminal world into
 * the absent one, because the world is decided before any pair is resolved.
 */
export function readSettledTaskEvidence(root: string, taskId: string): SettledTaskEvidence | null {
	validateTaskId(taskId);
	const localRun = withKernelRead(root, (db) => readRunRowByTask(db, taskId));
	if (!localRun) {
		const legacy = readAuditTaskPair(root, taskId);
		if (!legacy) return null;
		return {
			runId: null,
			record: legacy.record as SettledTaskEvidence["record"],
			recordRevision: legacy.recordRevision,
			proof: legacy.proof,
		};
	}
	if (localRun.state === "active") return null;
	const settled = readSettledRunEvidence(root, taskId);
	if (!settled) return null;
	return {
		runId: settled.run_id,
		record: settled.record,
		// The pair identity is the raw committed bytes the proof binds; the
		// canonical revision stays available on the run evidence for callers
		// that need the TaskRecord's canonical CAS identity.
		recordRevision: settled.record_revision_raw,
		proof: settled.proof,
	};
}

// ---------------------------------------------------------------------------
// Journal.
// ---------------------------------------------------------------------------

export function appendJournalEntry(root: string, entry: JournalEntry): void {
	withKernelStoreLock(root, () => {
		withKernelTransaction(root, (db) => {
			appendJournalRow(
				db,
				JSON.stringify(entry),
				entry.task_id,
				entry.observation?.commit_id ?? null,
				entry.observation?.observation_id ?? null,
			);
		});
	});
}

// ---------------------------------------------------------------------------
// Locked transaction boundary.
// ---------------------------------------------------------------------------

/**
 * Run one authority operation under the workspace write transaction. Retired
 * file-store authority blocks every mutation, and interrupted audit exports are
 * retried before the operation observes state.
 */
/**
 * Run one authority operation under the workspace write transaction for an
 * explicit task. A leftover derived claim/owner file whose task the store
 * already superseded is retired here; anything else fails closed.
 */
export function withKernelStoreLockForTask<T>(
	root: string,
	taskId: string,
	operation: () => T,
): T {
	validateTaskId(taskId);
	return withKernelTransaction(root, (db) => {
		assertNoRetiredFileStore(root, db, taskId);
		retryPendingAuditExports(root, db);
		return operation();
	});
}

/**
 * Converge committed-but-unapplied terminal audit exports before a Host reads
 * anything the record points at.
 */
export function recoverKernelStoreFollowUps(root: string, taskId?: string): void {
	if (typeof taskId === "string" && taskId.length > 0)
		return void withKernelStoreLockForTask(root, taskId, () => undefined);
	return void withKernelStoreLock(root, () => undefined);
}

export function withKernelStoreLock<T>(
	root: string,
	operation: () => T,
	options?: { allowRetiredFileStore?: boolean },
): T {
	const result = withKernelTransaction(root, (db) => {
		if (!options?.allowRetiredFileStore) assertNoRetiredFileStore(root);
		return operation();
	});
	// Deterministic follow-ups run after the authority transaction committed:
	// audit evidence can never roll back or revive an already settled run, and
	// an interruption stays retryable here.
	retryStoreFollowUps(root);
	return result;
}

/** Converge interrupted terminal audit exports. */
export function retryStoreFollowUps(root: string): void {
	withKernelTransaction(root, (db) => {
		retryPendingAuditExports(root, db);
	});
}

// ---------------------------------------------------------------------------
// CAS writes.
// ---------------------------------------------------------------------------

export function assertWorkspaceExpectation(db: DatabaseSync, expected: string, label: string): number {
	const row = readWorkspaceRow(db);
	const currentRevision = recordRevision(row.revision);
	if (expected === MISSING_REVISION) {
		// The store itself is created by this transaction: only the pristine
		// workspace may accept a missing expectation.
		if (row.revision !== 0)
			throw new KernelStoreConflictError(
				`CAS mismatch for ${label}: expected ${expected}, got ${currentRevision}`,
			);
		return row.revision;
	}
	if (currentRevision !== expected)
		throw new KernelStoreConflictError(
			`CAS mismatch for ${label}: expected ${expected}, got ${currentRevision}`,
		);
	return row.revision;
}

export interface CommittedOperationResult {
	record_json: string;
	workspace_json: string;
	/**
	 * Digest of the request this operation committed. A lost response replays
	 * only when the retry carries the same request: operation, task and time are
	 * not enough, because a different reason or actor at the same instant is a
	 * different authorization decision. Absent on operations committed before
	 * this field existed; absence never authorizes a different request.
	 */
	request_digest?: string;
	/**
	 * Enrollment's committed claim. Replays must return these bytes, not a
	 * projection of the live run: drain or settlement can change claim_status
	 * after the enrollment committed.
	 */
	claim_json?: string;
}

export function decodeOperationResult(
	resultJson: string,
): { record: TaskRecord; workspace: WorkspaceState } {
	const parsed = JSON.parse(resultJson) as CommittedOperationResult;
	return {
		record: parseTaskRecord(JSON.parse(parsed.record_json) as Record<string, unknown>),
		workspace: parseWorkspaceContent(parsed.workspace_json),
	};
}

export function requireActiveRun(db: DatabaseSync, taskId: string): KernelRunRow {
	const run = readRunRowByTask(db, taskId);
	if (!run)
		throw new KernelStoreConflictError(`task ${taskId} has no enrolled run in this worktree`);
	if (run.state !== "active")
		throw new KernelStoreConflictError(
			`task ${taskId} is ${run.state}; only an active run can be mutated`,
		);
	if (run.claim_status === null)
		throw new KernelStoreConflictError(`task ${taskId} has no workspace claim to mutate`);
	return run;
}

/**
 * Read-only store probe for commands that must not create authority state:
 * retired file-store authority fails closed, and an existing store is opened
 * and validated without writing.
 */
export function probeKernelStore(root: string): void {
	assertNoRetiredFileStore(root);
	withKernelRead(root, () => undefined);
}

/** Commit a TaskRecord result through one revision-checked transaction. */
export function commitTaskRecordLocked(
	root: string,
	taskId: string,
	expectedRecordHash: string,
	nextRecord: TaskRecord,
	expectedWorkspaceHash: string,
	nextWorkspace: WorkspaceState,
	capabilityRunId?: string,
	preserveWorkspace = false,
): StoredTaskMutationV3 {
	validateTaskId(taskId);
	const nextRecordContent = `${JSON.stringify(nextRecord, null, 2)}\n`;
	const timestamp = nowIso();
	const committed = withKernelTransaction(root, (db) => {
		assertNoRetiredFileStore(root);
		const run = requireActiveRun(db, taskId);
		const identity = runIdentity(db, run);
		assertRunBinding(identity, { task_id: taskId, run_id: run.run_id }, "task record commit");
		assertCapabilityRun(identity, capabilityRunId, "task record commit");
		const committedRecord = parseTaskRecord(nextRecord as unknown as Record<string, unknown>);
		const currentRevision = canonicalRecordHash(recordFromRun(run));
		if (currentRevision !== expectedRecordHash)
			throw new KernelStoreConflictError(
				`CAS mismatch for run ${run.run_id}: expected ${expectedRecordHash}, got ${currentRevision}`,
			);
		updateRunRecord(db, run.run_id, run.revision, nextRecordContent, timestamp);
		const workspaceRevision = assertWorkspaceExpectation(db, expectedWorkspaceHash, "workspace");
		if (preserveWorkspace && readWorkspaceRow(db).current_run_id !== run.run_id)
			throw new KernelStoreConflictError("history-only mutation requires the current workspace owner");
		const workspaceRevisionAfter = preserveWorkspace ? workspaceRevision : writeWorkspaceRow(
			db,
			workspaceRevision,
			run.run_id,
			timestamp,
		);
		return {
			revision: canonicalRecordHash(committedRecord),
			record: committedRecord,
			workspace: {
				revision: recordRevision(workspaceRevisionAfter),
				state: nextWorkspace,
			},
		};
	});
	return committed;
}

/**
 * A native capability names the exact run it was issued for. Two worktrees can
 * hold the same logical task with identical record, intent and diff content, so
 * task and content bindings alone cannot keep authority in the worktree that
 * issued it; the run identity can.
 */
export function assertCapabilityRun(
	current: RunIdentity,
	capabilityRunId: string | undefined,
	operation: string,
): void {
	if (capabilityRunId === undefined) return;
	if (capabilityRunId !== current.run_id)
		throw new KernelStoreSecurityError(
			`${operation} authority was issued for run ${capabilityRunId} but this worktree holds run ${current.run_id}`,
		);
}

export function claimBytesFromRun(run: KernelRunRow): string {
	return serializeBackendClaim(claimFromRunRow(run));
}

/**
 * Enroll one run: the TaskRecord, the workspace owner and the derived claim
 * commit together, or nothing does. A replayed call with the same enrollment
 * event returns the committed result instead of writing again.
 */
export function commitEnrollmentLocked(
	root: string,
	taskId: string,
	transaction: WorkspaceTransactionV2,
	claim: Record<string, unknown>,
	requestDigest?: string,
): { record: TaskRecord; workspace: WorkspaceState } {
	validateTaskId(taskId);
	if (transaction.task_id !== taskId)
		throw new KernelStoreSecurityError("enrollment transaction task identity is inconsistent");
	const parsedClaim = parseBackendClaim(claim);
	if (parsedClaim.task_id !== taskId)
		throw new KernelStoreSecurityError("enrollment claim task identity is inconsistent");
	if (parsedClaim.lifecycle_status !== "active")
		throw new KernelStoreSecurityError("enrollment claim must be active");
	const nextRecord = parseTaskRecord(
		JSON.parse(transaction.next_record_content) as Record<string, unknown>,
	);
	if (nextRecord.task_id !== taskId)
		throw new KernelStoreSecurityError("enrollment task record identity is inconsistent");
	const nextWorkspace = parseWorkspaceContent(transaction.next_workspace_content);
	if (nextWorkspace.current_working !== taskId)
		throw new KernelStoreSecurityError("enrollment must claim the workspace for its task");

	const digest =
		requestDigest ??
		enrollmentRequestDigest({
			task_id: parsedClaim.task_id,
			intent_path: "",
			intent_revision: parsedClaim.intent_revision,
			intent_content_hash: parsedClaim.intent_content_hash,
			preparation_digest: "",
			enrollment_event_id: parsedClaim.enrollment_event_id,
			actor_id: "",
			confirmation_ref: "",
			nonce: "",
		});
	return withKernelTransaction(root, (db) => {
		assertNoRetiredFileStore(root, db, taskId);
		const runId = mintRunId();
		const operationId = enrollmentOperationId(taskId, parsedClaim.enrollment_event_id);
		const replay = readOperationRow(db, operationId);
		if (replay) {
			const parsed = JSON.parse(replay.result_json) as CommittedOperationResult;
			if ((parsed.request_digest ?? null) !== digest)
				throw new KernelStoreConflictError(
					`enrollment operation for ${taskId} was committed for a different request; resubmit the exact request that enrolled it`,
				);
			return decodeOperationResult(replay.result_json);
		}
		const existing = readRunRowByTask(db, taskId);
		if (existing)
			throw new KernelStoreConflictError(
				`task ${taskId} already has run ${existing.run_id} (${existing.state}); same-task re-enrollment is forbidden`,
			);
		const active = readRunRowById(db, activeRunId(db) ?? "");
		if (active)
			throw new KernelStoreConflictError(
				`workspace is already owned by ${active.task_id} (run ${active.run_id})`,
			);
		const workspaceRevision = assertWorkspaceExpectation(
			db,
			transaction.expected_workspace_hash,
			"workspace",
		);
		const run = insertRunRow(db, {
			run_id: runId,
			task_id: taskId,
			record_json: transaction.next_record_content,
			intent_revision: parsedClaim.intent_revision,
			intent_content_hash: parsedClaim.intent_content_hash,
			enrollment_event_id: parsedClaim.enrollment_event_id,
			claim_status: "active",
			created_at: parsedClaim.created_at,
			updated_at: parsedClaim.updated_at,
		});
		writeWorkspaceRow(db, workspaceRevision, run.run_id, parsedClaim.updated_at);
		insertOperationRow(db, {
			operation_id: operationId,
			kind: "enrollment",
			run_id: run.run_id,
			result_json: JSON.stringify({
				record_json: transaction.next_record_content,
				workspace_json: transaction.next_workspace_content,
				request_digest: digest,
				claim_json: JSON.stringify(parsedClaim),
			} satisfies CommittedOperationResult),
			committed_at: parsedClaim.updated_at,
		});
		return { record: nextRecord, workspace: nextWorkspace };
	});
}

/**
 * Commit the recoverable active -> draining claim transition under the store
 * transaction. The derived claim bytes are the CAS identity, so a divergent
 * claim fails closed before anything is written.
 */
export function commitDrainLocked(
	root: string,
	taskId: string,
	expectedClaimContent: string,
	nextClaimContent: string,
	at: string,
	capabilityRunId?: string,
): BackendClaim {
	validateTaskId(taskId);
	const expected = parseBackendClaim(JSON.parse(expectedClaimContent) as Record<string, unknown>);
	const next = parseBackendClaim(JSON.parse(nextClaimContent) as Record<string, unknown>);
	if (expected.task_id !== taskId || next.task_id !== taskId)
		throw new KernelStoreSecurityError("drain claim identity is inconsistent");
	if (expected.lifecycle_status !== "active" || next.lifecycle_status !== "draining")
		throw new KernelStoreSecurityError("drain transaction must transition active -> draining");
	return withKernelTransaction(root, (db) => {
		assertNoRetiredFileStore(root);
		const run = readRunRowByTask(db, taskId);
		if (!run)
			throw new KernelStoreConflictError(`task ${taskId} has no enrolled run in this worktree`);
		const operationId = drainOperationId(taskId, next.updated_at);
		const replay = readOperationRow(db, operationId);
		if (replay) {
			// A replay returns the committed claim, never the caller's request:
			// the same task and timestamp with different content is a conflicting
			// reuse of one operation identity, not a successful replay.
			const committed = parseBackendClaim(
				JSON.parse(replay.result_json) as Record<string, unknown>,
			);
			if (
				committed.task_id !== next.task_id ||
				committed.lifecycle_status !== next.lifecycle_status ||
				committed.intent_content_hash !== next.intent_content_hash ||
				committed.enrollment_event_id !== next.enrollment_event_id
			)
				throw new KernelStoreConflictError(
					`drain transaction ${operationId} was already committed with different facts`,
				);
			return committed;
		}
		const active = requireActiveRun(db, taskId);
		const identity = runIdentity(db, active);
		assertRunBinding(identity, { task_id: taskId, run_id: active.run_id }, "drain transaction");
		assertCapabilityRun(identity, capabilityRunId, "drain transaction");
		if (claimBytesFromRun(active) !== expectedClaimContent)
			throw new KernelStoreConflictError(
				`drain transaction claim bytes changed for ${taskId}`,
			);
		updateRunClaim(db, active.run_id, "active", "draining", at);
		insertOperationRow(db, {
			operation_id: operationId,
			kind: "drain",
			run_id: active.run_id,
			result_json: JSON.stringify(next),
			committed_at: at,
		});
		return next;
	});
}

/**
 * Commit terminal ownership transfer under the store transaction: the terminal
 * TaskRecord, the cleared workspace owner and the released claim commit
 * together. Audit evidence is exported afterwards; an interrupted export stays
 * retryable and never reactivates the run.
 */
export function commitTerminalLocked(
	root: string,
	taskId: string,
	transaction: WorkspaceTransactionV2,
	tombstone: TaskTombstone,
	capabilityRunId?: string,
	requestDigest?: string,
	options?: { allowRetiredFileStore?: boolean },
): { record: TaskRecord; workspace: WorkspaceState } {
	validateTaskId(taskId);
	if (transaction.task_id !== taskId)
		throw new KernelStoreSecurityError("terminal transaction task identity is inconsistent");
	if (tombstone.task_id !== taskId)
		throw new KernelStoreSecurityError("terminal tombstone task identity is inconsistent");
	const nextWorkspaceState = parseWorkspaceContent(transaction.next_workspace_content);
	if (nextWorkspaceState.current_working !== null)
		throw new KernelStoreSecurityError("terminal settlement requires a cleared workspace owner");
	if (tombstone.final_record_hash !== revisionFor(transaction.next_record_content))
		throw new KernelStoreSecurityError(
			"terminal proof must match the terminal record bytes",
		);
	const terminalRecord = parseTaskRecord(
		JSON.parse(transaction.next_record_content) as Record<string, unknown>,
	);
	if (terminalRecord.task_id !== taskId)
		throw new KernelStoreSecurityError("terminal record identity is inconsistent");
	if (tombstone.terminal_lifecycle !== terminalRecord.lifecycle)
		throw new KernelStoreSecurityError(
			"terminal proof lifecycle contradicts the terminal TaskRecord",
		);
	const proofBytes = serializeTaskTombstone(tombstone);

	const committed = withKernelTransaction(root, (db) => {
		if (!options?.allowRetiredFileStore) assertNoRetiredFileStore(root, db, taskId);
		const run = readRunRowByTask(db, taskId);
		if (!run)
			throw new KernelStoreConflictError(`task ${taskId} has no enrolled run in this worktree`);
		const operationId = terminalOperationId(taskId, tombstone.terminal_event_id);
		// A lost response replays the same event identity: the committed
		// settlement is reused before any state guard runs.
		const replay = readOperationRow(db, operationId);
		if (replay) return decodeOperationResult(replay.result_json);
		if (run.state !== "active")
			throw new KernelStoreConflictError(
				`terminal settlement refused: run ${run.run_id} is already ${run.state}`,
			);
		if (run.claim_status !== "active" && run.claim_status !== "draining")
			throw new KernelStoreSecurityError("terminal settlement claim must be active or draining");
		const identity = runIdentity(db, run);
		assertRunBinding(identity, { task_id: taskId, run_id: run.run_id }, "terminal settlement");
		assertCapabilityRun(identity, capabilityRunId, "terminal settlement");
		const workspaceRevision = assertWorkspaceExpectation(
			db,
			transaction.expected_workspace_hash,
			"workspace",
		);
		const lifecycle = terminalRecord.lifecycle === "done" ? "done" : "stopped";
		updateRunTerminal(
			db,
			run.run_id,
			lifecycle,
			transaction.next_record_content,
			proofBytes,
			tombstone.terminalized_at,
		);
		writeWorkspaceRow(db, workspaceRevision, null, tombstone.terminalized_at);
		insertOperationRow(db, {
			operation_id: operationId,
			kind: "terminal",
			run_id: run.run_id,
			result_json: JSON.stringify({
				record_json: transaction.next_record_content,
				workspace_json: transaction.next_workspace_content,
				...(requestDigest ? { request_digest: requestDigest } : {}),
			} satisfies CommittedOperationResult),
			committed_at: tombstone.terminalized_at,
		});
		return { record: terminalRecord, workspace: nextWorkspaceState };
	});

	// Settlement is committed. The relocation and the audit export are
	// deterministic follow-ups performed after this transaction by
	// `withKernelStoreLock` (or by the next locked operation); an interruption
	// stays retryable and can never reactivate the run.
	return committed;
}

// ---------------------------------------------------------------------------
// Authority projection (owner matrix) derived from the store.
// ---------------------------------------------------------------------------

export type KernelAuthorityState =
	| "unowned"
	| "active_owner"
	| "terminal_owner"
	| "repairable_stale_claim"
	| "authority_conflict";

export interface KernelAuthorityProjection {
	contract: "assurance_kernel/authority_projection/v1";
	requested_task_id: string;
	state: KernelAuthorityState;
	owner_task_id: string | null;
	owner_run_id: string | null;
	owner_lifecycle: TaskLifecycle | null;
	claim_lifecycle_status: BackendClaim["lifecycle_status"] | null;
	diagnostic: string | null;
	revision: string;
}

export interface AuthorityFacts {
	workspace_revision: number;
	current_run_id: string | null;
	active_run_id: string | null;
	requested_run_state: TaskLifecycle | null;
	requested_run_id: string | null;
	terminal_proof_present: boolean;
}

export function authorityFacts(
	db: DatabaseSync,
	root: string,
	taskId: string,
): AuthorityFacts {
	const workspace = readWorkspaceRow(db);
	const active = readRunRowById(db, activeRunId(db) ?? "");
	const requested = readRunRowByTask(db, taskId);
	return {
		workspace_revision: workspace.revision,
		current_run_id: workspace.current_run_id,
		active_run_id: active && active.state === "active" ? active.run_id : null,
		requested_run_state: requested ? requested.state : null,
		requested_run_id: requested ? requested.run_id : null,
		// Settlement commits the terminal proof with the run. The audit export is
		// evidence with its own retryable state, so it never gates the projection.
		terminal_proof_present: requested?.terminal_proof_json !== null && requested !== null,
	};
}

export function projectKernelAuthorityLocked(
	db: DatabaseSync,
	root: string,
	taskId: string,
): KernelAuthorityProjection {
	const projection = (fields: {
		state: KernelAuthorityState;
		owner_task_id?: string | null;
		owner_run_id?: string | null;
		owner_lifecycle?: TaskLifecycle | null;
		claim_lifecycle_status?: BackendClaim["lifecycle_status"] | null;
		diagnostic?: string | null;
		revision: string;
	}): KernelAuthorityProjection => ({
		contract: "assurance_kernel/authority_projection/v1",
		requested_task_id: taskId,
		state: fields.state,
		owner_task_id: fields.owner_task_id ?? null,
		owner_run_id: fields.owner_run_id ?? null,
		owner_lifecycle: fields.owner_lifecycle ?? null,
		claim_lifecycle_status: fields.claim_lifecycle_status ?? null,
		diagnostic: fields.diagnostic ?? null,
		revision: fields.revision,
	});
	try {
		const facts = authorityFacts(db, root, taskId);
		const revision = revisionFor(JSON.stringify(facts));
		const active = facts.active_run_id ? readRunRowById(db, facts.active_run_id) : null;
		if (facts.current_run_id && !active)
			return projection({
				state: "authority_conflict",
				owner_task_id: facts.current_run_id,
				diagnostic: `workspace owner references run ${facts.current_run_id}, which is not active`,
				revision,
			});
		if (active) {
			if (facts.current_run_id !== active.run_id)
				return projection({
					state: "authority_conflict",
					owner_task_id: active.task_id,
					owner_run_id: active.run_id,
					diagnostic: "workspace owner contradicts the active run",
					revision,
				});
			if (active.claim_status === null)
				return projection({
					state: "authority_conflict",
					owner_task_id: active.task_id,
					owner_run_id: active.run_id,
					diagnostic: "active run carries no workspace claim",
					revision,
				});
			return projection({
				state: "active_owner",
				owner_task_id: active.task_id,
				owner_run_id: active.run_id,
				owner_lifecycle: "active",
				claim_lifecycle_status: active.claim_status,
				revision,
			});
		}
		if (facts.requested_run_state && facts.requested_run_state !== "active")
			return projection({
				state: "terminal_owner",
				owner_task_id: taskId,
				owner_run_id: facts.requested_run_id,
				owner_lifecycle: facts.requested_run_state,
				revision,
			});
		if (facts.requested_run_state)
			return projection({
				state: "authority_conflict",
				owner_task_id: taskId,
				owner_run_id: facts.requested_run_id,
				diagnostic: "nonterminal run exists without a workspace owner",
				revision,
			});
		return projection({ state: "unowned", revision });
	} catch (error) {
		return projection({
			state: "authority_conflict",
			diagnostic: error instanceof Error ? error.message : String(error),
			revision: "",
		});
	}
}

export function conflictProjection(taskId: string, diagnostic: string): KernelAuthorityProjection {
	return {
		contract: "assurance_kernel/authority_projection/v1",
		requested_task_id: taskId,
		state: "authority_conflict",
		owner_task_id: null,
		owner_run_id: null,
		owner_lifecycle: null,
		claim_lifecycle_status: null,
		diagnostic,
		revision: "",
	};
}

export function retiredFileStoreDiagnostic(
	root: string,
	db: DatabaseSync | null = null,
	taskId: string | null = null,
): string | null {
	return retiredFileStoreConflict(root, db, taskId);
}
