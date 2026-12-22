import { AssuranceCoordinator, type AssuranceCoordinatorPorts, type AssuranceSubmitReviewResult, type HostContext } from "../assurance/coordinator";
import type { AssuranceHostPort } from "../assurance/host_port";
import { submitMediatedReview } from "../assurance/review_mediation";
import { stagePlanningArtifactTransition, type VerdictAuthority } from "../assurance/verdict_authority";
import type { AssuranceProjection, AssuranceProjectionResult } from "../kernel/assurance_projection";
import { type CapabilityBindingV2, digestOfAction, type MutationAuthorityRegistry } from "../kernel/authority_port";
import { type CanaryApplication, capabilityActionFor } from "../kernel/canary_application";
import { isLocalIntentPath, parseProjectTaskIntent, readTaskIntent, withNextScope } from "../kernel/intent";
import { findingsDigestV2 } from "../kernel/reducer";
import { readTaskRecordRaw, recoverKernelStoreFollowUps } from "../kernel/storage";
import type { TaskFinding, TaskRecord } from "../kernel/types";
import type { InitiativeObservationReader, SerialInitiativePlan, SerialInitiativeQueueItem, SerialInitiativeSliceStatus } from "../local_initiative";
import { currentReviewContractHash } from "../role_prompt_bridge";
import { captureStagedIntent, restoreStagedIntent as restoreStagedIntentShared } from "../staged_intent";
import { taskDeliveryIdentity } from "../workspace_scope";
import { type ConfirmationRefInput, NativeAuthorityError, type NativeConfirmationInput, type NativeConfirmationPort } from "./interaction";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** The Hosts an adapter runtime serves. */
export type HostKind = "claude-code" | "pi" | "antigravity";

/** The Host's native permission mode; each adapter's capability module validates its own accepted set. */
export type PermissionMode = "manual" | "acceptEdits" | "auto" | "bypassPermissions" | "dontAsk";

/** What a Host probe reports; the shared runtime reads only the refusal reason. */
export type HostProbe = { ok: true } | { ok: false; reason: string };

export function diffSnapshotOf(root: string, record: TaskRecord): {
	diff_hash: string;
	changed_paths: readonly string[];
} {
	return taskDeliveryIdentity(root, record);
}

export function diffHashOf(root: string, record: TaskRecord): string {
	return diffSnapshotOf(root, record).diff_hash;
}

/**
 * A revision is prepared, checked and bound against the scope it asks for, so
 * the delivery identity of that operation reads the next scope (ADR 0021, D6).
 */
export function nextScopeDiffProvider(nextScope: readonly string[]): typeof diffSnapshotOf {
	return (root, record) => diffSnapshotOf(root, withNextScope(record, nextScope));
}

/**
 * Read the TaskIntent through the TaskRecord's `intent_ref.path`.
 *
 * `freeze_artifacts` binds the sidecar in place. Every post-freeze read — QA
 * settlement included — must follow the record instead of guessing a default
 * path. Historical archived sidecars remain readable. The Pi adapter resolves
 * the same way in its own runtime stub; both Hosts must stay in step.
 */
export function readTaskIntentForRecord(root: string, taskId: string) {
	// Converge committed follow-ups first, then follow the record.
	recoverKernelStoreFollowUps(root, taskId);
	const record = readTaskRecordRaw(root, taskId).record;
	return readTaskIntent(root, taskId, record?.intent_ref.path, record?.intent_snapshot);
}

/**
 * Ordinary Kernel mutation shared by all Hosts; only Intent recovery is injected.
 * A content-changing revision writes the sidecar before the Kernel's drift check
 * runs, and an unstaged write is itself scoped drift that deadlocks the
 * revision. So the written sidecar is staged (worktree == index) and, if the
 * revision fails, the exact prior bytes and index entry are restored, verified.
 */
export async function executeOrdinaryKernelOperation(input: {
	root: string;
	taskId: string;
	operation: { op: string; actor_id: string; settlement_disclosure?: string[]; next_intent?: unknown; finding_id?: string; attestation_id?: string };
	app: CanaryApplication;
	readIntent?: (root: string, taskId: string) => ReturnType<typeof readTaskIntent>;
}) {
	const { root, taskId, app } = input;
	const operation = input.operation.op === "revise_intent"
		? { ...input.operation, next_intent: parseProjectTaskIntent(root, input.operation.next_intent) }
		: input.operation;
	const priorIntent = (input.readIntent ?? readTaskIntentForRecord)(root, taskId);
	const nextScope = operation.op === "revise_intent"
		? (operation.next_intent as { scope_hint: string[] }).scope_hint
		: undefined;
	const isLocal = isLocalIntentPath(priorIntent.intent_ref.path);
	const sidecar = join(root, priorIntent.intent_ref.path);
	const priorBytes = operation.op === "revise_intent" ? readFileSync(sidecar) : null;
	const priorStaged = priorBytes !== null && !isLocal ? captureStagedIntent(root, priorIntent.intent_ref.path) : null;
	try {
		if (priorBytes) {
			writeFileSync(sidecar, `${JSON.stringify(operation.next_intent, null, 2)}\n`);
			if (!isLocal) {
				execFileSync("git", ["add", "--", priorIntent.intent_ref.path], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
			}
		}
		const result = await app.execute({
			root,
			task_id: taskId,
			operation: operation as never,
			reviewContractHash: currentReviewContractHash(),
			prior_intent_token: priorIntent.token,
			diffProvider: nextScope ? nextScopeDiffProvider(nextScope) : diffSnapshotOf,
			now: new Date().toISOString(),
		});
		if (operation.op === "freeze_artifacts" || operation.op === "stop") stagePlanningArtifactTransition(root, result.record);
		return result;
	} catch (error) {
		if (priorStaged) {
			const current = await readTaskRecordRaw(root, taskId);
			if (current.record?.intent_snapshot.revision === priorIntent.intent.revision)
				restoreStagedIntentShared(root, priorStaged);
		} else if (isLocal && priorBytes !== null) {
			const current = await readTaskRecordRaw(root, taskId);
			if (current.record?.intent_snapshot.revision === priorIntent.intent.revision)
				writeFileSync(sidecar, priorBytes);
		}
		throw error;
	}
}


export async function submitHostReview(
	host: { inspectReviewForTask(taskId: string): any },
	coordinator: AssuranceCoordinator,
	ctx: HostContext,
	taskId: string,
	verdictInput: unknown,
): Promise<AssuranceSubmitReviewResult> {
	// ADR 0017: an omitted verdict applies the hook-observed reviewer receipt.
	return submitMediatedReview(coordinator, ctx, taskId, verdictInput, () => host.inspectReviewForTask(taskId));
}

/**
 * Whether a Kernel result settled its task: the coordinator's own terminal
 * outcomes, or the lifecycle a privileged mutation committed. Only such a result
 * can have produced the claimless terminal projection the GitHub tracker step
 * needs, and it is exported so the gate's terminal shapes are asserted directly
 * instead of by settling a task against a live tracker.
 */
export function settledKernelResult(result: object): boolean {
	const state = (result as { state?: unknown }).state;
	if (state === "completed" || state === "stopped") return true;
	const lifecycle = (result as { record?: { lifecycle?: unknown } }).record?.lifecycle;
	return lifecycle === "done" || lifecycle === "stopped";
}

/** `extra` arrives as `Record<string, unknown>`; only a real string is a reason. */
export function stopReason(value: unknown): string {
	return typeof value === "string" && value.length > 0 ? value : "user stop";
}

export function assertProjectionBinding(before: AssuranceProjectionResult, after: AssuranceProjectionResult, allowDiffChange = false): void {
	const fields: ReadonlyArray<keyof AssuranceProjection> = allowDiffChange
		? ["record_revision", "workspace_revision", "intent_revision", "intent_content_hash"]
		: ["record_revision", "workspace_revision", "intent_revision", "intent_content_hash", "diff_hash"];
	if (before.error || !before.claim || after.error || !after.claim || before.claim.task_id !== after.claim.task_id
		|| fields.some((field) => before.projection[field] !== after.projection[field])) {
		throw new Error("Task changed after native confirmation; authority aborted before capability issuance");
	}
}

export async function mintCapability(
	registry: MutationAuthorityRegistry,
	input: {
		authority_kind: "review" | "qa" | "user";
		task_id: string;
		run_id?: string | null;
		action_kind: string;
		expected_record_hash: string;
		intent_revision: number;
		intent_content_hash: string;
		diff_hash: string;
		actor_id: string;
		findings?: unknown[];
		approval?: unknown;
		next_intent?: unknown;
		next_intent_ref?: unknown;
		reason?: string;
		rounds?: number;
		review_contract_hash?: string;
		finding_id?: string;
		resolution?: string;
		now: string;
		confirmation_ref: string;
	},
) {
	const action = capabilityActionFor({
		op: input.action_kind,
		task_id: input.task_id,
		at: input.now,
		actor_id: input.actor_id,
		...(input.reason !== undefined ? { reason: input.reason } : {}),
		...(input.rounds !== undefined ? { rounds: input.rounds } : {}),
		...(input.review_contract_hash ? { review_contract_hash: input.review_contract_hash, intent_content_hash: input.intent_content_hash } : {}),
		...(input.findings !== undefined ? { findings: input.findings } : {}),
		...(input.approval !== undefined ? { approval: input.approval } : {}),
		...(input.next_intent !== undefined ? { next_intent: input.next_intent } : {}),
		...(input.next_intent_ref !== undefined ? { next_intent_ref: input.next_intent_ref } : {}),
		...(input.finding_id !== undefined ? { finding_id: input.finding_id } : {}),
		...(input.resolution !== undefined ? { resolution: input.resolution } : {}),
	});
	const binding: CapabilityBindingV2 = {
		authority_kind: input.authority_kind,
		task_id: input.task_id,
		...(input.run_id ? { run_id: input.run_id } : {}),
		action_digest: digestOfAction(action),
		expected_record_hash: input.expected_record_hash,
		intent_revision: input.intent_revision,
		intent_content_hash: input.intent_content_hash,
		diff_hash: input.diff_hash,
		actor_id: input.actor_id,
		confirmation_ref: input.confirmation_ref,
		findings_digest: input.action_kind === "request_rework"
			? findingsDigestV2(input.findings as TaskFinding[])
			: null,
	};
	return registry.issue(binding);
}

export function throwIfCancelled(signal?: AbortSignal): void {
	if (signal?.aborted) throw new NativeAuthorityError("user_cancelled", "Tool call was cancelled");
}

/** Internal control flow for a read-only native-gate preview, never a user decision. */
export class ConfirmationPreviewSignal extends Error {
	constructor(readonly input: NativeConfirmationInput) {
		super("native confirmation preview");
	}
}

/** Every Host-specific fact this runtime needs; each adapter's composition root supplies one. */
export interface HostRuntimeProfile {
	/** The Kernel host id of this adapter, and its default parent host. */
	readonly hostId: HostKind;
	/** The adapter's AssuranceHostPort, built when the runtime needs its default. */
	createHost(): AssuranceHostPort & { observe(event: any): void };
	/** Records one raw Host event on that port. */
	observe(host: AssuranceHostPort & { observe(event: any): void }, event: unknown): void;
	/** The Host probe this composition root chose; the shared runtime never selects one. */
	probeHost: (env: Record<string, string | undefined>, platform: NodeJS.Platform, hostVersion?: string) => HostProbe;
	/** The Kernel-bound reference this Host records for one native confirmation. */
	confirmationRef(input: ConfirmationRefInput): string;
}

export interface HostRuntimeOptions {
	cwd: string;
	env?: Record<string, string | undefined>;
	parentHost?: HostKind;
	probeHost?: HostRuntimeProfile["probeHost"];
	host?: AssuranceHostPort & {
		observe(event: any): void;
	};
	/**
	 * Overrides layered on top of the real production ports, never a
	 * replacement for them. A whole synthetic ports object could previously be
	 * substituted here, so a suite could pass while the object production
	 * actually wires was never constructed once.
	 */
	ports?: Partial<AssuranceCoordinatorPorts>;
	/** Optional authority test seam, separate from host ports. */
	authorityOverrides?: Partial<VerdictAuthority>;
	interactive?: boolean;
	permissionMode?: PermissionMode;
	requestConfirmation?: NativeConfirmationPort;
}

export type SerialInitiativeHaltReason =
	| "qa_failed"
	| "review_rework"
	| "review_blocked"
	| "commit_failed"
	| "critical_slice"
	| "dirty_conflict"
	| "awaiting_user"
	| "user_cancelled"
	| "stopped"
	| "enrollment_refused";

export interface SerialInitiativeCompletedSlice {
	task_id: string;
	slice_id: string;
	commit: string;
	paths: string[];
}

export interface SerialInitiativeSessionSummary {
	initiative_id: string;
	carrier: "local" | "github";
	plan_digest: string;
	cursor: number;
	queue_length: number;
	completed: SerialInitiativeCompletedSlice[];
	halted: { reason: SerialInitiativeHaltReason; task_id: string; detail: string } | null;
}

export interface SerialInitiativeCallbacks {
	readInitiative?: InitiativeObservationReader;
	executeSlice: (slice: SerialInitiativeQueueItem, context: { cwd: string; head: string }) => Promise<void> | void;
	reviewSlice?: (
		slice: SerialInitiativeQueueItem,
		advanceResult: Record<string, unknown>,
	) => Promise<unknown> | unknown;
	verifySlice?: (
		slice: SerialInitiativeQueueItem,
		reviewResult: Record<string, unknown>,
	) => Promise<string | undefined> | string | undefined;
}

export interface SerialInitiativeRunResult {
	contract: "immune_brain/serial_initiative_result/v1";
	initiative_id: string;
	carrier: "local" | "github";
	plan_digest: string;
	state: "completed" | "halted";
	halt_reason: SerialInitiativeHaltReason | null;
	halted_task_id: string | null;
	detail: string | null;
	completed: SerialInitiativeCompletedSlice[];
	remaining: SerialInitiativeSliceStatus[];
}

export interface SerialInitiativeSession {
	initiative_id: string;
	carrier: "local" | "github";
	workspace: string;
	request_id: string;
	delegation_lease_id?: string | null;
	plan_digest: string;
	queue: SerialInitiativeQueueItem[];
	ordered: SerialInitiativeSliceStatus[];
	halted_at: SerialInitiativePlan["halted_at"];
	cursor: number;
	completed: SerialInitiativeCompletedSlice[];
	halted: { reason: SerialInitiativeHaltReason; task_id: string; detail: string } | null;
}

export function classifyDirtyDiagnostic(detail: string): boolean {
	return /baseline_dirt_modified|workspace_not_clean|dirty|protected_input_or_output_drift/i.test(detail);
}

export function classifySerialHaltFromResult(
	taskId: string,
	result: Record<string, unknown>,
	options: { haltOnRepairableRework?: boolean; escalatedFindings?: boolean } = {},
): { reason: SerialInitiativeHaltReason; task_id: string; detail: string } | null {
	const state = result.state;
	const operation = result.operation;
	const summary = typeof result.summary === "string" ? result.summary : "";
	const reasonText = typeof result.reason === "string" ? result.reason : "";
	const recoveryError = typeof result.recovery_error === "string" ? result.recovery_error : "";
	const diag = [summary, reasonText, recoveryError].filter(Boolean).join("; ");
	if (state === "rework") {
		const taskState = (result.task_state && typeof result.task_state === "object"
			? result.task_state
			: null) as { replan_required_ids?: unknown; unresolved_user_decision_ids?: unknown } | null;
		const hasConvergenceEscalation = Array.isArray(result.convergence) && result.convergence.length > 0;
		const hasReplan = Array.isArray(taskState?.replan_required_ids) && taskState.replan_required_ids.length > 0;
		const hasUserDecision = Array.isArray(taskState?.unresolved_user_decision_ids) && taskState.unresolved_user_decision_ids.length > 0;
		if (!options.haltOnRepairableRework && !options.escalatedFindings && !hasConvergenceEscalation && !hasReplan && !hasUserDecision) {
			return null;
		}
		return {
			reason: operation === "qa" ? "qa_failed" : "review_rework",
			task_id: taskId,
			detail: diag || (operation === "qa" ? "deterministic QA requested rework" : "Review requested rework"),
		};
	}
	if (state === "awaiting_user") {
		return { reason: "awaiting_user", task_id: taskId, detail: diag || "awaiting literal-user decision" };
	}
	if (state === "cancelled") {
		return { reason: "user_cancelled", task_id: taskId, detail: diag || "cancelled" };
	}
	if (state === "stopped") {
		return { reason: "stopped", task_id: taskId, detail: diag || "task stopped" };
	}
	if (
		state === "failed"
		|| state === "blocked"
		|| state === "review_preparation_failed"
		|| state === "settlement_unknown"
	) {
		const settleCommit = (result.settle_commit && typeof result.settle_commit === "object"
			? result.settle_commit
			: null) as { committed?: unknown; reason?: unknown } | null;
		if (operation === "complete" || (settleCommit && settleCommit.committed === false)) {
			const commitDetail = typeof settleCommit?.reason === "string" && settleCommit.reason
				? settleCommit.reason
				: diag;
			return { reason: "commit_failed", task_id: taskId, detail: commitDetail || "settle commit failed" };
		}
		if (classifyDirtyDiagnostic(diag)) {
			return { reason: "dirty_conflict", task_id: taskId, detail: diag || "dirty conflict" };
		}
		if (operation === "qa" || /\bqa\b/i.test(diag)) {
			return { reason: "qa_failed", task_id: taskId, detail: diag || "deterministic QA failed" };
		}
		return { reason: "review_blocked", task_id: taskId, detail: diag || `blocked (${String(state)})` };
	}
	return null;
}

export interface ToolMeta {
	sessionId: string;
	toolCallId: string;
	taskId: string;
	initiativeSlug?: string;
	/** ADR 0025: the live entry token the phase entry hook admitted for this call. */
	entryToken?: string;
	requiresUserInteraction?: boolean;
	permissionMode?: PermissionMode;
	interactive?: boolean;
	signal?: AbortSignal;
	/** Absolute workspace resolved for this call from Host metadata or MCP roots. */
	workspace?: string;
	/** The admission the Host correlated with this exact call, when it is not the display call id. */
	admissionId?: string;
	/** Optional inline TaskIntent payload for single-round `/drive` without docs/specs. */
	inlineIntent?: unknown;
}
