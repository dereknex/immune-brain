// TaskRecord v3 mutation port. The single locked application path that
// rereads and consumes Intent identity, validates action/record/diff/CAS
// identity, consumes authority when privileged, reduces, and commits through
// the dedicated recoverable workspace transaction. Consumed by the Pi canary
// host adapter via canary_application.

import { terminalRequestDigest } from "./run_identity";
import {
	type MutationAuthorityRegistry,
} from "./authority_port";
import { asTaskDiffSnapshot } from "./completion";
import { taskDeliveryIdentity } from "../workspace_scope";
import { canonicalIntentHash, readTaskIntent } from "./intent";
import { readRiskFloor } from "./risk_floor";
import {
	assertIntentTokenFileIdentity,
	consumeIntentToken,
	type TaskIntentIdentityToken,
} from "./intent_token_registry";
import {
	reduceTask,
	canonicalRecordHash,
	findingsDigestV2,
	isReducedMutation,
} from "./reducer";
import {
	commitTaskRecordLocked,
	commitTerminalLocked,
	readTaskRecordRaw,
	readWorkspaceStateRaw,
	currentRunId,
	revisionForContent,
	serializeWorkspace,
	withKernelStoreLock,
	type WorkspaceState,
	type WorkspaceTransactionV2,
} from "./storage";
import type {
	AuthorityAuditDescriptor,
	MutationAuthorityCapabilityV2,
	StoredTaskMutationV3,
	TaskRecord,
} from "./types";
import { TASK_TOMBSTONE_CONTRACT, type TaskTombstone } from "./backend_claim";
import { KernelInvariantError, parseTaskAction } from "./validation";

export interface ApplyTaskActionInput {
	root: string;
	task_id: string;
	action: unknown;
	/** Required for every action except `stop`, which does not depend on the sidecar. */
	prior_intent_token?: TaskIntentIdentityToken;
	/** Paired mutation authority registry that must recognize every supplied capability. */
	registry: MutationAuthorityRegistry;
	capability?: MutationAuthorityCapabilityV2;
	/** Trusted injected diff provider; the action's diff_hash is only an expectation.
	 * Defaults to the shared delivery identity selector when omitted. */
	diffProvider?: (root: string, record: TaskRecord) => string | { diff_hash: string; changed_paths?: readonly string[] };
	/**
	 * Terminal commit mode: record + workspace + active-claim removal + task
	 * tombstone converge through one recoverable terminal transaction marker
	 * instead of the ordinary v2 transaction.
	 */
	terminal?: {
		terminalized_at: string;
	};
	/** Workspace exceptions to record on a `stop`; no other action accepts them. */
	stop_exceptions?: readonly string[];
	artifact_transition?: {
		next_intent_path: string;
		next_artifact_state: "active" | "frozen";
	};
}

export function applyTaskAction(
	input: ApplyTaskActionInput,
): StoredTaskMutationV3 {
	const { root, task_id, prior_intent_token, registry, capability } = input;
	const diffProvider = input.diffProvider ?? taskDeliveryIdentity;
	const isStopAction =
		typeof input.action === "object" &&
		input.action !== null &&
		(input.action as { type?: unknown }).type === "stop";
	return withKernelStoreLock(root, () => {
		const current = readTaskRecordRaw(root, task_id);
		if (!current.record)
			throw new KernelInvariantError([
				`task ${task_id} has no TaskRecord v3`,
			]);
		const workspace = readWorkspaceStateRaw(root);
		const action = parseTaskAction(input.action);

		// Expected-hash CAS and workspace ownership are validated after the
		// preflight reduction: exact committed replay returns before these
		// checks (the action carries the pre-commit expected hashes), while
		// new events must carry the exact current identities and must fail
		// closed before any token or capability is consumed.

		// ADR 0045: a stop depends on this store and the user's capability only. The
		// diff, baseline, sidecar, Spec and risk floor are never read for it here.
		const isStop = action.type === "stop";
		if (isStop !== isStopAction)
			throw new KernelInvariantError(["action type changed across stop lock boundary"]);

		// Trusted diff provider is the only diff authority.
		const trustedDiff: { diff_hash: string; changed_paths?: readonly string[] } = isStop
			? { diff_hash: action.diff_hash }
			: asTaskDiffSnapshot(diffProvider(root, current.record));
		if (trustedDiff.diff_hash !== action.diff_hash)
			throw new KernelInvariantError([
				`action diff_hash ${action.diff_hash} does not match the trusted diff ${trustedDiff.diff_hash}`,
			]);

		const isRevisionAction =
			action.type === "revise_intent" ||
			action.type === "approve_breaking_intent_revision";
		const intentTokens: TaskIntentIdentityToken[] = [];
		if (!isStop) {
			if (!prior_intent_token) throw new KernelInvariantError([`${action.type} requires a prior intent token`]);
			// Fresh secure reread of the sidecar inside the same lock (with A->B->A swap detection).
			const freshRead = readTaskIntent(root, task_id, current.record.intent_ref.path, current.record.intent_snapshot);
			let priorIdentity;
			try {
				({ prior: priorIdentity } = assertIntentTokenFileIdentity(
					prior_intent_token,
					freshRead.token,
					{
						expectedPath: freshRead.intent_ref.path,
						...(isRevisionAction
							? {}
							: { expectedContentHash: current.record.intent_ref.content_hash }),
					},
				));
			} catch (error) {
				if (
					error instanceof Error &&
					(error.message === "intent token sidecar path mismatch" ||
						error.message === "intent sidecar identity changed between reads" ||
						error.message === "intent token does not match the committed record intent")
				) {
					throw new KernelInvariantError([error.message]);
				}
				throw error;
			}

			if (isRevisionAction) {
				// Prior token must bind the old committed record identity.
				if (
					priorIdentity.intent_content_hash !==
					current.record.intent_ref.content_hash
				)
					throw new KernelInvariantError([
						"prior intent token does not match the committed record intent",
					]);
				// Fresh token must bind the next intent carried by the action.
				if (
					freshRead.content_hash !==
						canonicalIntentHash(action.next_intent) ||
					action.next_intent_ref.content_hash !== freshRead.content_hash ||
					action.next_intent.revision !== freshRead.intent.revision
				)
					throw new KernelInvariantError([
						"fresh intent token does not match the requested next intent",
					]);
			}
			intentTokens.push(prior_intent_token, freshRead.token);
		}

		const privileged =
			action.type === "record_approval" ||
			action.type === "record_verification" ||
			action.type === "record_review_verifier_dispute" ||
			action.type === "approve_breaking_intent_revision" ||
			action.type === "request_rework" ||
			action.type === "authorize_rework" ||
			action.type === "authorize_review_retry" ||
			action.type === "accept_residual_risk" ||
			action.type === "stop" ||
			action.type === "resolve_user_decision";

		// A capability is opaque: its binding lives in the issuing registry, so
		// the run this worktree holds is read here and handed to the registry as
		// the expected identity. Authority issued for another run is refused
		// before any write, which is what keeps it inside the worktree that
		// issued it even when task, record, intent and diff content are identical.
		const expectedAuthority = privileged
			? {
					task_id,
					run_id: currentRunId(root, task_id) ?? undefined,
					action,
					expected_record_hash: current.revision,
					intent_revision: isRevisionAction
						? action.next_intent.revision
						: current.record.intent_snapshot.revision,
					intent_content_hash: isRevisionAction
						? canonicalIntentHash(action.next_intent)
						: current.record.intent_ref.content_hash,
					diff_hash: trustedDiff.diff_hash,
					...(action.type === "request_rework"
						? { findings_digest: findingsDigestV2(action.findings) }
						: {}),
				}
			: null;

		// Preflight reduction with inspected (not consumed) authority. The pure
		// reducer enforces expected-hash equality for new events, lifecycle rules,
		// replay identity, and conflicting reuse, so any throw is a zero-write
		// failure (including stale record/workspace CAS).
		const inspectedAudit = expectedAuthority
			? registry.inspect(capability, expectedAuthority)
			: null;
		const authorityRunId = inspectedAudit?.run_id;
		const mutation = reduceTask(
			current.record,
			action,
			inspectedAudit ? (inspectedAudit.audit as AuthorityAuditDescriptor) : null,
			trustedDiff.changed_paths,
			isStop ? undefined : readRiskFloor(root),
			isStop ? input.stop_exceptions : undefined,
		);
		if (!isReducedMutation(mutation))
			throw new KernelInvariantError(["reducer returned an invalid mutation"]);

		// Exact committed replay: identical record -> return committed snapshot
		// without consuming tokens or authority.
		if (canonicalRecordHash(mutation.record) === current.revision)
			return {
				revision: current.revision,
				record: current.record,
				workspace,
			};

		// New event: enforce stale CAS and workspace ownership preflight.
		if (action.expected_record_hash !== current.revision)
			throw new KernelInvariantError([
				`expected record hash mismatch: ${action.expected_record_hash} != ${current.revision}`,
			]);
		if (action.expected_workspace_hash !== workspace.revision)
			throw new KernelInvariantError([
				`expected workspace hash mismatch: ${action.expected_workspace_hash} != ${workspace.revision}`,
			]);
		if (
			workspace.state.current_working !== null &&
			workspace.state.current_working !== task_id
		)
			throw new KernelInvariantError([
				`workspace is already owned by ${workspace.state.current_working}`,
			]);

		if (action.type === "authorize_review_retry" && workspace.state.current_working !== task_id)
			throw new KernelInvariantError(["review retry requires the current workspace owner"]);

		// All preflight passed: consume tokens and authority, then commit.
		for (const token of intentTokens) consumeIntentToken(token);
		if (expectedAuthority) {
			registry.consume(
				capability as MutationAuthorityCapabilityV2,
				expectedAuthority,
			);
		}

		const nextWorking = mutation.next_workspace_working;
		const nextRecord = input.artifact_transition
			? {
					...mutation.record,
					intent_ref: {
						...mutation.record.intent_ref,
						path: input.artifact_transition.next_intent_path,
					},
					artifact_state: input.artifact_transition.next_artifact_state,
				}
			: mutation.record;
		let nextWorkspaceState: WorkspaceState = workspace.state;
		if (nextWorking !== null) {
			nextWorkspaceState = {
				...workspace.state,
				current_working: task_id,
			};
		} else if (workspace.state.current_working === task_id) {
			nextWorkspaceState = {
				...workspace.state,
				current_working: null,
			};
		}

		if (input.terminal) {
			// A tombstone may only record a terminal lifecycle. Nothing upstream
			// proved that, so an active record could have been tombstoned as
			// `terminal_lifecycle: "active"` in violation of its own contract.
			if (nextRecord.lifecycle === "active")
				throw new Error("terminal settlement requires a done or stopped TaskRecord lifecycle");
			const tombstone: TaskTombstone = {
				contract: TASK_TOMBSTONE_CONTRACT,
				task_id,
				lifecycle_status: "terminal",
				terminal_lifecycle: nextRecord.lifecycle,
				terminal_event_id: action.event_id,
				final_record_hash: canonicalRecordHash(nextRecord),
				terminalized_at: input.terminal.terminalized_at,
			};
			const transaction: WorkspaceTransactionV2 = {
				contract: "assurance_kernel/workspace_transaction/v2",
				task_id,
				expected_record_hash: current.revision,
				next_record_content: `${JSON.stringify(nextRecord, null, 2)}\n`,
				expected_workspace_hash: workspace.revision,
				next_workspace_content: serializeWorkspace(nextWorkspaceState),
			};
			commitTerminalLocked(
				root,
				task_id,
				transaction,
				tombstone,
				authorityRunId,
				// The request this settlement answers: a retry with a different
				// reason, actor or event time is a different decision and must be
				// authorized again rather than replayed.
				terminalRequestDigest(action),
				{ allowRetiredFileStore: isStop },
			);
			return {
				revision: canonicalRecordHash(nextRecord),
				record: nextRecord,
				workspace: {
					revision: revisionForContent(serializeWorkspace(nextWorkspaceState)),
					state: nextWorkspaceState,
				},
			};
		}

		return commitTaskRecordLocked(
			root,
			task_id,
			current.revision,
			nextRecord,
			workspace.revision,
			nextWorkspaceState,
			authorityRunId,
			action.type === "authorize_review_retry",
		);
	}, { allowRetiredFileStore: isStopAction });
}
