// The human exit (ADR 0045). Every stop entry (three Hosts, `approve --stop` and
// `release`) settles through `stopRun`, so none can grow a precondition of its own.
//
// Interface: `readStopTarget`, `stopRun`.
// Invariants: only the Kernel store and the user's confirmation decide a stop. The
// diff, baseline, intent sidecar, Spec, risk floor and storage layout are observed
// for audit, never required, and no files or Git index entries are modified.
// Verification: `bun test tests/human-exit.test.ts`.

import { digestOfAction, createMutationAuthorityRegistry } from "../kernel/authority_port";
import { capabilityActionFor, createCanaryApplication } from "../kernel/canary_application";
import { UNOBSERVED_DIFF_HASH } from "../kernel/stop_observation";
import { currentRunId, readCommittedRecord, readTaskRecordRaw, readWorkspaceStateRaw } from "../kernel/storage";
import type { StoredTaskMutationV3, TaskRecord } from "../kernel/types";

export interface StopTarget {
	task_id: string;
	run_id: string;
	record_revision: string;
	record: TaskRecord;
}

export type StoppedRun = StoredTaskMutationV3 & {
	/** Steps after the settlement that failed. The run is stopped regardless. */
	follow_up_warnings?: string[];
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The run a stop would settle, read from the Kernel store alone. */
export function readStopTarget(root: string, taskId: string): StopTarget {
	const { record, revision } = readTaskRecordRaw(root, taskId);
	const runId = currentRunId(root, taskId);
	if (!record || !runId) throw new Error(`no active backend claim: task ${taskId} has no active run`);
	return { task_id: taskId, run_id: runId, record_revision: revision, record };
}

/** Settle exactly the run the user confirmed as `stopped`; a newer record revision is refused. */
export function stopRun(root: string, target: StopTarget, input: {
	reason: string;
	actor_id: string;
	confirmation_ref: string;
	now?: string;
}): StoppedRun {
	const current = readStopTarget(root, target.task_id);
	if (current.run_id !== target.run_id || current.record_revision !== target.record_revision)
		throw new Error("Task changed after confirmation; stop was not applied");
	const now = input.now ?? new Date().toISOString();
	const registry = createMutationAuthorityRegistry();
	const operation = { op: "stop" as const, reason: input.reason, actor_id: input.actor_id };
	const capability = registry.issue({
		authority_kind: "user",
		task_id: target.task_id,
		run_id: target.run_id,
		action_digest: digestOfAction(capabilityActionFor({ ...operation, task_id: target.task_id, at: now })),
		expected_record_hash: target.record_revision,
		intent_revision: target.record.intent_snapshot.revision,
		intent_content_hash: target.record.intent_ref.content_hash,
		diff_hash: UNOBSERVED_DIFF_HASH,
		actor_id: input.actor_id,
		confirmation_ref: input.confirmation_ref,
		findings_digest: null,
	});
	const warnings: string[] = [];
	let result: StoredTaskMutationV3;
	try {
		result = createCanaryApplication(registry).execute({
			root,
			task_id: target.task_id,
			operation: { ...operation, capability },
			now,
		});
	} catch (error) {
		// The store commits before its follow-ups (audit export, cleanup) run. If this
		// run is settled, the failure belongs to a follow-up, not to the stop.
		const settled = currentRunId(root, target.task_id) === null ? readCommittedRecord(root, target.task_id) : null;
		if (settled?.record.lifecycle !== "stopped") throw error;
		warnings.push(`store follow-up: ${messageOf(error)}`);
		result = { ...settled, workspace: readWorkspaceStateRaw(root) };
	}
	return warnings.length > 0 ? { ...result, follow_up_warnings: warnings } : result;
}
