/**
 * Kernel authority store adapter.
 *
 * One worktree-local SQLite database (`.imm/state/kernel.sqlite`) is the single
 * transaction boundary for runs, lifecycle, revisions, findings, attestations
 * and operation outcomes. This module owns the authority decisions that used to
 * be spread across file-level CAS writes and recoverable transaction markers:
 *
 * - the workspace owner is derived from the single active run,
 * - concurrent writes are checked by monotonic integer revisions,
 * - every replayable operation records its result in the same transaction, so a
 *   lost response reuses durable facts instead of writing again,
 * - terminal settlement commits atomically and exports audit evidence
 *   afterwards, where an interrupted export stays retryable and can never
 *   reactivate a settled run.
 *
 * File-level helpers still exist for tracked audit evidence under `.imm/audit/`.
 */

export { INITIAL_WORKSPACE_REVISION, MISSING_REVISION, currentRunId, enrollmentEventIdFor, localRunId, readCommittedRecord, readSecureProjectBytes, readSecureProjectFile, readSettledRunEvidence, readTaskRecordRaw, readWorkspaceStateRaw, revisionForContent, setAfterTaskTransactionWriteForTest, setAuditExportFaultForTest } from "./storage_core";
export type { JournalEntry, JournalReasonCode, LocalSqliteAuditRunResult, SettledRunEvidence, WorkspaceState } from "./storage_core";
export { appendJournalEntry, assertCapabilityRun, commitDrainLocked, commitEnrollmentLocked, commitTaskRecordLocked, commitTerminalLocked, probeKernelStore, readAuditTaskPair, readCommittedEnrollmentResult, readCommittedTerminalResult, readLocalSqliteAuditRuns, readSettledTaskEvidence, recoverKernelStoreFollowUps, retryStoreFollowUps, withKernelStoreLock, withKernelStoreLockForTask } from "./storage_commit";
export type { KernelAuthorityProjection, KernelAuthorityState, SettledTaskEvidence } from "./storage_commit";
export { reconcileKernelAuthority, repairKernelAuthority } from "./storage_reconcile";

export {
	KernelSchemaError,
	KernelStoreConflictError,
	KernelStoreSecurityError,
} from "./sqlite_store";

export type { WorkspaceTransactionV2 } from "./storage_core";

export { serializeWorkspace } from "./storage_core";

export { stateDatabasePath } from "./storage_paths";
