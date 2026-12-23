import { humanExitHint } from "../runtime/assurance/human_exit";
import { LITERAL_USER_ACTOR_ID } from "../runtime/kernel/actor_identity";
import type { AssuranceProjectionResult } from "../runtime/kernel/assurance_projection";
import { readBackendClaim, readTaskTombstone } from "../runtime/kernel/backend_claim";
import { parseTaskIntentV1 } from "../runtime/kernel/intent";
import { readTaskRecordRaw } from "../runtime/kernel/storage";
import type { TaskOverviewEntry, TaskRailState } from "./pi-canary-interaction";
import { listReviewRefs, reconcileReviewRefs } from "./pi-canary-review-bundle";
import { type AssuranceFailureDetails, isToolFailureState, throwToolFailure, type ToolFailureV1 } from "./pi-canary-tool-failure";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getSharedPiProgression, projectAssuranceForTask } from "./imm-canary-work-core";

/**
 * Ordinary Kernel operation mapping, exported so the conformance suite can
 * prove the Tool schema and this projection cannot drift apart.
 */
export function toCanaryOperation(action: { op: string }, actorId: string) {
	switch (action.op) {
		case "freeze_artifacts":
			return { op: "freeze_artifacts", actor_id: actorId };
		case "record_finding":
			return {
				op: "record_finding",
				finding: (action as unknown as { finding: unknown }).finding,
				actor_id: actorId,
			};
		case "resolve_finding":
			return { op: "resolve_finding", finding_id: (action as unknown as { finding_id: string }).finding_id, actor_id: actorId };
		case "refute_finding":
			return {
				op: "refute_finding",
				finding_id: (action as unknown as { finding_id: string }).finding_id,
				attestation_id: (action as unknown as { attestation_id: string }).attestation_id,
				actor_id: actorId,
			};
		case "revise_intent":
			return { op: "revise_intent", next_intent: (action as unknown as { next_intent: unknown }).next_intent, actor_id: actorId };
		case "complete":
			return { op: "complete", actor_id: actorId };
		default:
			throw new Error(`unsupported ordinary operation: ${action.op}`);
	}
}

export async function recordCancelledUserDecision(
	ctx: ExtensionContext,
	taskId: string,
	operation: string,
	snapshotDigestRef: string,
): Promise<{ recorded: boolean; finding_id: string }> {
	const findingId = `user-decision-${operation}`;
	const current = await readTaskRecordRaw(ctx.cwd, taskId);
	const openDecision = current.record?.findings.find(
		(finding) =>
			finding.kind === "unresolved_user_decision" && finding.status === "open",
	);
	// Deduplicate onto the existing open decision trail regardless of its id:
	// a pending decision must never be shadowed by a second trail entry.
	if (openDecision) return { recorded: false, finding_id: openDecision.id };
	const runtime = await getSharedPiProgression();
	await runtime.executeOrdinary({ cwd: ctx.cwd }, {
		taskId,
		operation: {
			op: "record_finding",
			finding: {
				id: findingId,
				kind: "unresolved_user_decision",
				acceptance_id: null,
				summary: `${operation} confirmation cancelled by literal user; snapshot ${snapshotDigestRef}`,
			},
			actor_id: LITERAL_USER_ACTOR_ID,
		} as never,
	});
	return { recorded: true, finding_id: findingId };
}

export function buildUserDecisionOperation(record: {
	findings: Array<{ id: string; kind: string; status: string; summary?: string }>;
}) {
	const open = record.findings.filter(
		(finding) => finding.kind === "unresolved_user_decision" && finding.status === "open",
	);
	if (open.length !== 1)
		throw new Error(`resolve-user-decision requires exactly one open user decision; found ${open.length}`);
	return {
		op: "resolve_user_decision" as const,
		finding_id: open[0].id,
		resolution: `resume after literal-user decision: ${open[0].summary}`,
	};
}

// Translation-only adapter for the internal Kernel assurance projection. All
// freshness, approval, finding, claim, and authorization facts come from the
// Kernel module; this wrapper only binds the host diff provider. The retired
// active-v2 migrator is gone: a v2 TaskRecord in the state layout is a
// fail-closed projection error, never an automatic migration trigger.
/**
 * Read-only task overview for the /imm-tasks overlay: the active claim's
 * task plus every not-enrolled docs/plans/*.intent.json draft. Settled
 * history stays on the CLI (BR-DEC-3); no second state source is created.
 */
export async function buildTaskOverview(root: string): Promise<{
	active: TaskOverviewEntry | null;
	pending: TaskOverviewEntry[];
}> {
	const claim = await readBackendClaim(root);
	let active: TaskOverviewEntry | null = null;
	if (claim) {
		const projection = await projectAssuranceForTask(root, claim.task_id);
		if (!projection.error) {
			const state = projection.projection;
			const obligation = String(state.next_obligation);
			active = {
				task_id: claim.task_id,
				state: overviewRailState(state.lifecycle, obligation),
				result: `Assurance: ${obligation.replace(/_/g, " ")}`,
				next: `${state.fresh_acceptance_ids.length}/${state.fresh_acceptance_ids.length + state.missing_acceptance_ids.length} acceptance fresh · ${state.artifact_state}`,
			};
		} else {
			active = {
				task_id: claim.task_id,
				state: "Blocked",
				result: projection.error,
				next: "inspect authority state",
			};
		}
	}
	const pending: TaskOverviewEntry[] = [];
	const plansDir = resolve(root, "docs/plans");
	if (existsSync(plansDir)) {
		for (const name of readdirSync(plansDir).sort()) {
			if (!name.endsWith(".intent.json")) continue;
			const taskId = name.slice(0, -".intent.json".length);
			if (claim && taskId === claim.task_id) continue;
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId)) continue;
			let summary: string;
			try {
				if (await readTaskTombstone(root, taskId)) continue;
				const intent = await parseTaskIntentV1(JSON.parse(readFileSync(join(plansDir, name), "utf8")));
				if (intent.task_id !== taskId) continue;
				summary = intent.goal;
			} catch {
				continue;
			}
			pending.push({ task_id: taskId, state: "Planning", result: summary, next: "not enrolled" });
		}
	}
	return { active, pending };
}

export function overviewRailState(lifecycle: string, obligation: string): TaskRailState {
	if (lifecycle === "done") return "Completed";
	if (lifecycle === "stopped") return "Stopped";
	if (obligation === "run_review") return "Reviewing";
	if (obligation === "submit_assurance" || obligation === "run_qa") return "Verifying";
	if (obligation === "resolve_findings" || obligation === "resolve_user_decision" || obligation === "revise_intent") return "Blocked";
	return "Working";
}

/**
 * The canonical scope a `revise_intent` payload asks for. It goes through the
 * Intent parser so entries it would fold away (covered by a directory) match the
 * scope the Kernel later records; a payload the parser rejects is reported by
 * the revision path itself, not here.
 */
export function requestedScope(action: { op: string; next_intent?: unknown }): string[] | undefined {
	if (action.op !== "revise_intent") return undefined;
	try {
		return parseTaskIntentV1(action.next_intent).scope_hint;
	} catch {
		return undefined;
	}
}

/**
 * Publish and prove the task-scoped synthetic revision for a v4 record. v3
 * records keep the legacy full-source bundle and return null here.
 */
/**
 * Review refs are reconstructible evidence transport, never workflow authority.
 * A ref survives only while its task owns a nonterminal TaskRecord.
 */
export async function reconcileReviewRevisionRefs(root: string): Promise<{ removed: string[]; failed: string[] }> {
	let listed: ReturnType<typeof listReviewRefs>;
	try {
		listed = listReviewRefs(root);
	} catch {
		return { removed: [], failed: [] };
	}
	const live = new Set<string>();
	try {
		const claim = await readBackendClaim(root);
		for (const entry of listed) {
			if (live.has(entry.taskId)) continue;
			try {
				const record = await readTaskRecordRaw(root, entry.taskId);
				if (record.record && record.record.lifecycle === "active" && claim?.task_id === entry.taskId)
					live.add(entry.taskId);
			} catch {
				// An unreadable owner is never proof of life, but deleting evidence on
				// a transient read failure is worse: leave it for the next pass.
				live.add(entry.taskId);
			}
		}
	} catch {
		for (const entry of listed) live.add(entry.taskId);
	}
	return reconcileReviewRefs(root, live);
}

export type AssuranceTaskState = AssuranceProjectionResult["projection"] | { error: string };

/**
 * Ref cleanup is transport hygiene, never workflow authority: a failure is
 * swallowed here and retried by the next startup or terminal reconciliation.
 */
export async function reconcileRefsQuietly(root: string): Promise<void> {
	try {
		await reconcileReviewRevisionRefs(root);
	} catch {
		/* non-authoritative */
	}
}

export async function enrichAssuranceResult(
	ctx: ExtensionContext,
	taskId: string,
	result: Record<string, unknown>,
): Promise<Record<string, unknown>> {
	if (result.recovery_error) {
		// Do not replay a failed observation for Host decoration or tracker hygiene.
		const taskState = { error: typeof result.reason === "string" ? result.reason : "authority projection unavailable" };
		return { ...result, task_state: taskState, next_action: nextActionForAssuranceResult(result, taskState) };
	}
	const targetRoot = ctx.cwd;
	const projection = await projectAssuranceForTask(targetRoot, taskId);
	const taskState: AssuranceTaskState = projection.error
		? { error: projection.error }
		: projection.projection;
	await reconcileRefsQuietly(targetRoot);
	const tracker = result.tracker;
	return {
		...result,
		task_state: taskState,
		...(tracker ? { tracker } : {}),
		next_action: nextActionForAssuranceResult(result, taskState),
	};
}

export function nextActionForAssuranceResult(result: Record<string, unknown>, taskState: AssuranceTaskState): string {
	const derived = result.recovery as { next_action: string } | undefined;
	if (derived) return derived.next_action;
	if (typeof result.recovery_action === "string") return result.recovery_action;
	const recovery = recoveryActionForAssuranceFailure(
		"error" in taskState ? taskState.error : result.reason,
	);
	if (recovery) return recovery;
	if (result.recovery_error || "error" in taskState) return "inspect authority state";
	if (result.state === "review_preparation_failed") return "repair Review preparation, then retry advance_assurance; QA is already committed";
	if (result.code === "verdict_invalid") return "fix the verdict payload and resubmit submit_review; the Review reservation remains active; do not re-dispatch the reviewer";
	if (taskState.lifecycle === "done" || taskState.lifecycle === "stopped") return "none";
	switch (result.state) {
		case "review_ready": return typeof (result as { review_session?: unknown }).review_session === "object"
			? "run review_session.run_command (or create_command then await_command), then submit_review"
			: "invoke the foreground reviewer and submit its verdict";
		case "verification_ready": return typeof (result as { verification_session?: unknown }).verification_session === "object"
			? "run verification_session.run_command (or create_command then await_command), then submit_verification"
			: "invoke the reserved foreground verifier and submit_verification";
		case "awaiting_user": return "request_authorization";
		case "applied": return taskState.completion_ready ? "complete task" : taskState.next_obligation;
		case "completed":
		case "stopped": return "none";
		case "rework": return "repair findings, then advance assurance";
		case "cancelled": return "retry the interrupted foreground operation";
		case "settlement_unknown": return "advance_assurance to reconcile Kernel state; do not replay the uncertain write";
		case "blocked":
		case "failed":
		default: return taskState.next_obligation;
	}
}

export function recoveryActionForAssuranceFailure(reason: unknown): string | null {
	if (typeof reason !== "string") return null;
	if (reason.includes("task scope contains unstaged or untracked changes:"))
		return "stage only the listed task-owned paths, then retry the blocked operation";
	if (reason.includes("QA resolution failed ("))
		return "repair the verification command or delivery environment, then retry advance_assurance";
	if (reason.includes("task delivery contains paths outside the authorization envelope:"))
		return "reconcile the listed paths: unstage unrelated paths or revise TaskIntent scope for task-owned paths, then retry advance_assurance";
	return null;
}

export function toolResult(text: string, details?: Record<string, unknown>) {
	return { content: [{ type: "text" as const, text }], details };
}

export function failCanaryTool(
	taskId: string,
	operation: string,
	// `review_preparation_failed` is a declared ToolFailureV1 state and a
	// documented Loop recovery path; omitting it here made it unreportable.
	state: ToolFailureV1["state"],
	code: string,
	message: string,
	nextAction: string,
	details: AssuranceFailureDetails = {},
): never {
	return throwToolFailure({
		tool: "imm_kernel_canary",
		task_id: taskId,
		operation,
		state,
		code,
		message,
		next_action: nextAction,
		...(operation === "enroll" || operation === "status" ? {} : { human_exit: humanExitHint(taskId) }),
		...details,
	});
}

export function throwIfCanaryToolFailure(
	taskId: string,
	operation: string,
	result: Record<string, unknown>,
): void {
	if (!isToolFailureState(result.state)) return;
	const details = result as AssuranceFailureDetails;
	failCanaryTool(
		taskId,
		operation,
		result.state,
		typeof result.code === "string" ? result.code : `assurance_${result.state}`,
		typeof result.reason === "string"
			? result.reason
			: typeof result.result === "string"
				? result.result
				: "Kernel assurance operation failed",
		typeof result.next_action === "string"
			? result.next_action
			: "inspect authority state",
		// Preserve only the coordinator's bounded observation metadata.
		{
			...(details.diagnostics ? { diagnostics: details.diagnostics } : {}),
			...(details.prepare_observation ? { prepare_observation: details.prepare_observation } : {}),
			...(details.environment_failure ? { environment_failure: true } : {}),
			...(details.recovery ? { recovery: details.recovery } : {}),
			...(details.recovery_error ? { recovery_error: details.recovery_error } : {}),
		},
	);
}
