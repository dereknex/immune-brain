// Kernel authority store: authority reconciliation and repair entry points.
// Split out of `storage.ts`, which remains the public facade.
import { KernelStoreConflictError, withKernelRead, withKernelTransaction } from "./sqlite_store";
import { conflictProjection, projectKernelAuthorityLocked, readAuditTaskPair, retiredFileStoreDiagnostic, type KernelAuthorityProjection } from "./storage_commit";
import { assertNoRetiredFileStore, localRunId, nowIso, retireSupersededRetiredFiles, retiredFileStoreConflict, validateTaskId } from "./storage_core";

export function reconcileKernelAuthority(
	root: string,
	taskId: string,
): KernelAuthorityProjection {
	validateTaskId(taskId);
	const projected = withKernelRead(root, (db) => {
		const conflict = retiredFileStoreConflict(root, db, taskId);
		if (conflict) return conflictProjection(taskId, conflict);
		return projectKernelAuthorityLocked(db, root, taskId);
	});
	// A store that confirms no run for this task is unowned *in this worktree*,
	// but committed audit evidence may still describe the task (a fresh clone
	// that has since recorded one unrelated mutation). Terminal evidence alone
	// classifies as terminal_owner in both states.
	if (projected && projected.state !== "unowned") return projected;
	const legacy = projected ? null : retiredFileStoreDiagnostic(root, null, taskId);
	if (legacy) return conflictProjection(taskId, legacy);
	try {
		// Run-aware: when this worktree's store carries the task's run, only that
		// run's own evidence may classify the task; the resolved/flat fallback
		// below serves only pre-run-layout evidence of a task with no local run.
		const localRun = localRunId(root, taskId);
		const audit = readAuditTaskPair(root, taskId, localRun ?? undefined);
		if (audit)
			return {
				contract: "assurance_kernel/authority_projection/v1",
				requested_task_id: taskId,
				state: "terminal_owner",
				owner_task_id: taskId,
				owner_run_id: null,
				owner_lifecycle: null,
				claim_lifecycle_status: null,
				diagnostic: null,
				revision: audit.recordRevision,
			};
	} catch (error) {
		return {
			contract: "assurance_kernel/authority_projection/v1",
			requested_task_id: taskId,
			state: "authority_conflict",
			owner_task_id: taskId,
			owner_run_id: null,
			owner_lifecycle: null,
			claim_lifecycle_status: null,
			diagnostic: error instanceof Error ? error.message : String(error),
			revision: "",
		};
	}
	return (
		projected ?? {
			contract: "assurance_kernel/authority_projection/v1",
			requested_task_id: taskId,
			state: "unowned",
			owner_task_id: null,
			owner_run_id: null,
			owner_lifecycle: null,
			claim_lifecycle_status: null,
			diagnostic: null,
			revision: "",
		}
	);
}

/**
 * Remove one exactly proven stale terminal claim.
 *
 * The SQLite store derives ownership from the single active run, so a claim
 * that disagrees with the run index cannot exist: the state this operation
 * repaired is unreachable by construction. The entry point stays fail-closed
 * and is retained until the coordinated major release retires the tool.
 */
export function repairKernelAuthority(
	root: string,
	taskId: string,
	expectedProjectionRevision: string,
	_at = nowIso(),
): KernelAuthorityProjection {
	validateTaskId(taskId);
	return withKernelTransaction(root, (db) => {
		assertNoRetiredFileStore(root, db, taskId);
		retireSupersededRetiredFiles(root, db, taskId);
		const projection = projectKernelAuthorityLocked(db, root, taskId);
		if (projection.state === "repairable_stale_claim") {
			if (
				projection.owner_task_id !== taskId ||
				projection.revision !== expectedProjectionRevision
			)
				throw new KernelStoreConflictError(
					"authority repair requires exact stale terminal proof",
				);
			return projection;
		}
		// The workspace owner is derived from the single active run, so a claim
		// that contradicts the run index cannot exist. This task's own retired
		// claim file is a proved duplicate and was just retired; the committed
		// authority is the answer.
		if (projection.state === "terminal_owner" || projection.state === "unowned")
			return projection;
		throw new KernelStoreConflictError(
			`authority repair is not available while authority is ${projection.state}`,
		);
	});
}
