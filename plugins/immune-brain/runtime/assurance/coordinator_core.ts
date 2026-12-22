import { resolveConfig } from "../config/layered_config.ts";
import { acceptanceRepeatSeries } from "../kernel/acceptance_repeats";
import type { AssuranceProjectionResult } from "../kernel/assurance_projection";
import { reviewIncompleteHistory } from "../kernel/reducer";
import { applyScopeRiskFloor, readRiskFloor } from "../kernel/risk_floor";
import { isLiveTaskRecordContract, type ReviewVerificationHistoryV1 } from "../kernel/types";
import { normalizeSettlementDisclosure } from "../kernel/validation";
import { currentReviewContractHash } from "../role_prompt_bridge";
import { type HostReviewReservation, ReviewPreparationError } from "./host_port";
import type { InvocationState, InvocationToken } from "./invocations";
import { createReviewPacketWriter } from "./review_evidence";
import { createVerdictAuthority, type VerdictAuthority } from "./verdict_authority";
import { VerificationAbortedError } from "./verification";
import { randomUUID } from "node:crypto";
import { QA_DRIFT_NOTE, QA_JOB_TIMEOUT_SECONDS, QA_MAX_IDENTICAL_FAILURES, QA_PREPARE_REPRODUCTION_NOTE, QaPreparationError, REVIEW_INCOMPLETE_RECOVERY, REVIEW_TIMING_PROFILES, buildReviewBrief, classifyReviewWorkload, deriveAssuranceRecovery, deriveQaJobTimeoutMs, prepareReviewVerificationDispatch, qaDiagnosticMetadata, qaPrepareObservationMetadata, reviewDispatchFailure, reviewReadyDispatch, reviewSecurityBoundarySources, reviewTurnBudget, snapshotDigest, withSessionStop, type ActiveAssuranceState, type AssuranceAdvanceResult, type AssuranceCoordinatorPorts, type AssuranceSubmitReviewResult, type AssuranceVerdict, type ChildReviewResult, type ForegroundToolUpdate, type HostContext, type QaCheckDiagnostic, type ReviewSubmissionOptions, type ReworkConvergence, type VerificationReadyResult } from "./coordinator_support";
import { boundedAssuranceError, compareReservationSnapshot, consumeReviewVerification, invocationRegistry, parseChildVerdict, reservationStillValid, type ReviewReservation, type VerificationReservation } from "./coordinator_verdict";

export class AssuranceCoordinator {
	private readonly activeOperations = new Map<string, string>();
	private readonly operationControllers = new Map<string, { operationId: string; controller: AbortController }>();
	private readonly reviewReservations = new Map<string, ReviewReservation>();
	private readonly verificationReservations = new Map<string, VerificationReservation>();
	private readonly rejectedReviewOperations = new Map<string, { operationId: string; reason: string }>();
	private readonly qaFailureStreaks = new Map<string, { key: string; count: number }>();
	private readonly qaAttemptKeys = new Map<string, string>();
	private readonly unknownOperations = new Map<string, { operation: "qa" | "review"; operationId: string; reason: string }>();
	private readonly sessionInvocations = new Set<InvocationToken>();
	private sessionActive = true;
	private sessionGeneration = 0;

	readonly authority: VerdictAuthority;
	constructor(private readonly ports: AssuranceCoordinatorPorts, authorityOverrides: Partial<VerdictAuthority> = {}) {
		this.authority = { ...createVerdictAuthority({
			confirmationReference: ports.confirmationReference,
			commitInvocation: token => this.commitInvocation(token),
			onReworkApplied: ports.onReworkApplied,
		}), ...authorityOverrides };
	}

	onSessionStart(): void {
		this.sessionActive = true;
		this.sessionGeneration += 1;
	}

	async onSessionShutdown(): Promise<void> {
		this.sessionActive = false;
		this.sessionGeneration += 1;
		for (const { controller } of this.operationControllers.values()) {
			if (!controller.signal.aborted) controller.abort(new Error("session shutdown"));
		}
		this.operationControllers.clear();
		this.activeOperations.clear();
		this.rejectedReviewOperations.clear();
		for (const reservation of this.reviewReservations.values()) {
			try { this.ports.host.releaseReview(reservation.hostReservation); } catch { /* cleanup cannot create authority */ }
			this.removeEvidence(reservation);
		}
		this.reviewReservations.clear();
		for (const reservation of this.verificationReservations.values()) {
			try { this.ports.host.releaseReview(reservation.dispatch.reservation); } catch { /* cleanup cannot create authority */ }
			this.removeEvidence(reservation.review);
		}
		this.verificationReservations.clear();
		this.qaFailureStreaks.clear();
		this.qaAttemptKeys.clear();
		for (const invocation of [...this.sessionInvocations]) this.closeSessionInvocation(invocation);
	}

	active(taskId: string): ActiveAssuranceState | null {
		const operationId = this.activeOperations.get(taskId);
		if (operationId) return { state: "running", operation: "qa", operation_id: operationId, deadline_seconds: QA_JOB_TIMEOUT_SECONDS };
		const unknown = this.unknownOperations.get(taskId);
		if (unknown) return { state: "settlement_unknown", operation: unknown.operation, operation_id: unknown.operationId, reason: unknown.reason };
		const verification = this.verificationReservations.get(taskId);
		if (verification) return { state: "verification_ready", operation: "verification", operation_id: verification.dispatch.reservation.id };
		const reservation = this.reviewReservations.get(taskId);
		if (reservation) return { state: "review_ready", operation: "review", operation_id: reservation.operationId };
		return null;
	}

	openInvocation(taskId: string): InvocationToken {
		const invocation = invocationRegistry.open(taskId);
		this.sessionInvocations.add(invocation);
		return invocation;
	}
	closeInvocation(invocation: InvocationToken): void { this.closeSessionInvocation(invocation); }
	private closeSessionInvocation(invocation: InvocationToken): void {
		try { invocationRegistry.cancel(invocation); } catch { /* already terminal */ }
		this.sessionInvocations.delete(invocation);
	}
	commitInvocation(invocation: InvocationToken): void { invocationRegistry.commit(invocation); }
	invocationState(invocation: InvocationToken): InvocationState { return invocationRegistry.stateOf(invocation); }
	isInvocationOpen(taskId: string): boolean { return invocationRegistry.isOpen(taskId); }
	sessionActiveValue(): boolean { return this.sessionActive; }
	sessionGenerationValue(): number { return this.sessionGeneration; }

	async advance(taskId: string, ctx: HostContext, signal?: AbortSignal, onUpdate?: (update: ForegroundToolUpdate) => void, settlementDisclosure?: readonly string[]): Promise<AssuranceAdvanceResult> {
		const normalizedDisclosure = settlementDisclosure === undefined ? undefined : normalizeSettlementDisclosure(settlementDisclosure);
		const checks = new Map<string, QaCheckDiagnostic>();
		const started = performance.now();
		const stageMs: Record<string, number> = {};
		let stage = "preparing";
		let stageStarted = started;
		const closeStage = (now: number) => { stageMs[stage] = (stageMs[stage] ?? 0) + Math.round(now - stageStarted); };
		const result = await this.advanceOnce(taskId, ctx, signal, update => {
			const next = update.details.stage;
			if (typeof next === "string" && next !== stage) {
				const now = performance.now();
				closeStage(now);
				stage = next;
				stageStarted = now;
			}
			const diagnostic = update.details.diagnostic as QaCheckDiagnostic | undefined;
			if (diagnostic) {
				checks.set(diagnostic.descriptor_ref, diagnostic);
				if (Buffer.byteLength(JSON.stringify([...checks.values()])) > 16_384)
					throw new QaPreparationError("prepare", [diagnostic.acceptance_id], "execution_metadata_limit_exceeded",
						[{ ...diagnostic, stage: "prepare", outcome: "execution_metadata_limit_exceeded" }]);
			}
			onUpdate?.(update);
		}, normalizedDisclosure);
		this.recordQaAttempt(taskId, result);
		const diagnostics = result.diagnostics ?? [...checks.values()];
		const enriched = diagnostics.length ? { ...result, diagnostics } : result;
		if (!(this.ports.reportTimings ?? process.env.IMM_ASSURANCE_TIMINGS === "1")) return this.withRecovery(taskId, ctx, enriched);
		const finished = performance.now();
		closeStage(finished);
		return this.withRecovery(taskId, ctx, { ...enriched, timings: { total_ms: Math.round(finished - started), stage_ms: stageMs } });
	}

	private recordQaAttempt(taskId: string, result: AssuranceAdvanceResult): void {
		const key = this.qaAttemptKeys.get(taskId);
		this.qaAttemptKeys.delete(taskId);
		if (!key || result.state === "cancelled") return;
		if (result.state !== "failed" || result.operation !== "qa") {
			this.qaFailureStreaks.delete(taskId);
			return;
		}
		const streak = this.qaFailureStreaks.get(taskId);
		this.qaFailureStreaks.set(taskId, { key, count: streak?.key === key ? streak.count + 1 : 1 });
	}

	private async withRecovery<T extends AssuranceAdvanceResult | AssuranceSubmitReviewResult>(taskId: string, ctx: HostContext, enriched: T): Promise<T> {
		if (enriched.recovery_error || !["failed", "blocked", "rework", "review_preparation_failed"].includes(enriched.state)) return enriched;
		try {
			const fresh = await this.ports.projectTask(ctx.cwd, taskId);
			if (fresh.error || fresh.claim?.task_id !== taskId || fresh.projection.lifecycle !== "active")
				return { ...enriched, recovery_error: "fresh_kernel_projection_unavailable" };
			const record = await this.ports.readTaskRecord(ctx.cwd, taskId);
			if (!record.record || record.revision !== fresh.projection.record_revision)
				return { ...enriched, recovery_error: "fresh_kernel_projection_unavailable" };
			const recovery = deriveAssuranceRecovery(taskId, fresh, enriched, record.record?.findings);
			return recovery ? { ...enriched, recovery } : enriched;
		} catch { return { ...enriched, recovery_error: "fresh_kernel_projection_unavailable" }; }
	}

	private async advanceOnce(taskId: string, ctx: HostContext, signal?: AbortSignal, onUpdate?: (update: ForegroundToolUpdate) => void, normalizedDisclosure?: string[]): Promise<AssuranceAdvanceResult> {
		if (this.isInvocationOpen(taskId)) return { state: "blocked", reason: "an authority invocation is already open" };
		const active = this.active(taskId);
		if (active?.state === "verification_ready") {
			const pending = this.verificationReservations.get(taskId)!;
			let projection: AssuranceProjectionResult;
			try { projection = await this.ports.projectTask(ctx.cwd, taskId); }
			catch (error) { return { state: "blocked", reason: `cannot validate verifier reservation: ${boundedAssuranceError(error)}`, recovery_error: "fresh_kernel_projection_unavailable" }; }
			if (!reservationStillValid(pending.review, projection, taskId)) {
				this.releaseVerificationReservation(taskId, pending);
				return { state: "blocked", reason: projection.error ?? "assurance snapshot changed before verification" };
			}
			return this.verificationReadyResult(pending);
		}
		if (active?.state === "review_ready") {
			const reservation = this.reviewReservations.get(taskId);
			let projection: AssuranceProjectionResult;
			try {
				projection = await this.ports.projectTask(ctx.cwd, taskId);
			} catch (error) {
				return { state: "blocked", reason: `cannot validate Review reservation: ${boundedAssuranceError(error)}`, recovery_error: "fresh_kernel_projection_unavailable" };
			}
			const matches = reservationStillValid(reservation, projection, taskId);
			if (matches) return this.reviewReadyResult(taskId);
			if (reservation) this.releaseReviewReservation(taskId, reservation);
			this.rejectedReviewOperations.delete(taskId);
			if (projection.error || (projection.projection.lifecycle !== "done" && projection.projection.lifecycle !== "stopped" && (!projection.claim || projection.claim.task_id !== taskId)))
				return { state: "blocked", reason: projection.error ?? "no active backend claim for this task", recovery_error: "fresh_kernel_projection_unavailable" };
		}
		const refreshed = this.active(taskId);
		if (refreshed?.state === "running") return { state: "blocked", reason: `assurance operation ${refreshed.operation_id} is already running` };
		const operationId = randomUUID();
		const operationGeneration = this.sessionGeneration;
		const operationController = new AbortController();
		const relayExternalAbort = () => operationController.abort(
			signal?.reason instanceof Error ? signal.reason : new Error("assurance operation cancelled"),
		);
		signal?.addEventListener("abort", relayExternalAbort, { once: true });
		if (signal?.aborted) relayExternalAbort();
		this.activeOperations.set(taskId, operationId);
		this.operationControllers.set(taskId, { operationId, controller: operationController });
		this.rejectedReviewOperations.delete(taskId);
		let authorityCommitted = false;
		let authorityBoundaryStarted = false;
		// Record revision observed immediately before an in-flight ordinary
		// mutation, so a rejected precondition can be proven to have written
		// nothing instead of being reported as an unknown settlement.
		let boundaryBaseline: string | null = null;
		let reviewPreparationStarted = false;
		let initialProjectionAvailable = false;
		// Set only by the QA job-budget deadline, which is not a host cancellation.
		let qaJobBudgetExceeded = false;
		let phase = "preparing";
		const operationLive = () => this.sessionActive
			&& this.sessionGeneration === operationGeneration
			&& this.activeOperations.get(taskId) === operationId
			&& !operationController.signal.aborted;
		const ensureOperationLive = () => {
			if (!operationLive()) throw new VerificationAbortedError();
		};
		const progress = (stage: string, summary: string, details: Record<string, unknown> = {}) => {
			phase = stage;
			onUpdate?.({ content: [{ type: "text", text: summary }], details: { state: "running", operation: "qa", operation_id: operationId, stage, ...details } });
		};
		const aborted = () => operationController.signal.aborted;
		// A declared job budget past the ceiling is refused here, before any
		// preparation command runs or any snapshot is captured.
		const qaBudgetFailure = () => ({
			state: "failed" as const,
			operation: "qa" as const,
			operation_id: operationId,
			reason: `${phase}: deterministic QA exceeded its declared job budget before settlement`,
		});
		try {
			ensureOperationLive();
			progress(phase, `Preparing deterministic QA for ${taskId}`);
			await this.ports.advanceBeforeProjection?.();
			ensureOperationLive();
			let projection: AssuranceProjectionResult;
			try {
				projection = await this.ports.projectTask(ctx.cwd, taskId);
			} catch (error) {
				// Retry only an explicit transient read failure, before any write.
				if (!(error instanceof Error) || !("code" in error) || !["EINTR", "EAGAIN"].includes(String(error.code))) throw error;
				ensureOperationLive();
				progress("retrying_projection", "Retrying the initial authority read once; no writes replayed", { retry_attempt: 1 });
				ensureOperationLive();
				projection = await this.ports.projectTask(ctx.cwd, taskId);
			}
			ensureOperationLive();
			if (projection.error) return { state: "blocked", reason: projection.error, recovery_error: "fresh_kernel_projection_unavailable" };
			if (projection.projection.lifecycle === "done" || projection.projection.lifecycle === "stopped") {
				this.unknownOperations.delete(taskId);
				return { state: projection.projection.lifecycle === "done" ? "completed" : "stopped" };
			}
			if (!projection.claim) return { state: "blocked", reason: "no active backend claim", recovery_error: "fresh_kernel_projection_unavailable" };
			if (projection.claim.task_id !== taskId) return { state: "blocked", reason: `backend claim belongs to ${projection.claim.task_id}, not ${taskId}`, recovery_error: "fresh_kernel_projection_unavailable" };
			initialProjectionAvailable = true;
			// A closed Kernel projection, not the lost host reply, decides what
			// remains. Committed QA/Review is never replayed from local memory.
			const parked = await this.ports.readTaskRecord(ctx.cwd, taskId);
			if (this.unknownOperations.has(taskId)) {
				if (!parked.record || parked.revision !== projection.projection.record_revision) throw new Error("cannot reconcile unknown settlement");
				reviewIncompleteHistory(parked.record.history, projection.projection);
				const pending = this.reviewReservations.get(taskId);
				if (pending) this.releaseReviewReservation(taskId, pending);
				this.unknownOperations.delete(taskId);
			}
			if (projection.projection.authorization.state === "authorize_review_retry")
				return { state: "blocked", reason: "review_retry_requires_authorization", recovery_action: "request_authorization" };
			const incomplete = reviewIncompleteHistory(parked.record?.history, projection.projection);
			if (incomplete.retry_authorized && incomplete.authorized_contract_hash !== currentReviewContractHash())
				return { state: "blocked", reason: "authorized Review contract changed; restore the confirmed contract before dispatch" };
			if (incomplete.count >= incomplete.round_limit)
				return { state: "review_incomplete", reason: "Review coverage remained incomplete after two rounds", recovery_action: REVIEW_INCOMPLETE_RECOVERY };
			ensureOperationLive();
			if (parked.record?.findings.some((finding) => finding.kind === "replan_required" && finding.status === "open")) return { state: "blocked", reason: "review requires a durable replan; the task is paused for a user decision" };
			const needsDisclosureUpdate = normalizedDisclosure !== undefined
				&& projection.projection.artifact_state === "frozen"
				&& JSON.stringify(parked.record?.settlement_disclosure ?? null) !== JSON.stringify(normalizedDisclosure);
			if (projection.projection.artifact_state === "active" || needsDisclosureUpdate) {
				if (projection.projection.artifact_state === "active" && projection.projection.next_obligation !== "submit_assurance")
					return { state: "blocked", reason: `Kernel requires ${projection.projection.next_obligation}` };
				if (aborted()) return this.cancelled("qa", operationId, "host cancellation before artifact freeze");
				progress(
					projection.projection.artifact_state === "active" ? "freezing_artifacts" : "recording_settlement_disclosure",
					projection.projection.artifact_state === "active"
						? "Freezing planning artifacts for deterministic assurance"
						: "Recording Executor settlement disclosure on the frozen TaskRecord",
				);
				boundaryBaseline = projection.projection.record_revision;
				const freeze = this.ports.applyOrdinaryOperation(ctx, {
					taskId,
					operation: {
						op: "freeze_artifacts",
						actor_id: "executor",
						...(normalizedDisclosure !== undefined ? { settlement_disclosure: normalizedDisclosure } : {}),
					},
				});
				authorityBoundaryStarted = true;
				await freeze;
				ensureOperationLive();
				projection = await this.ports.projectTask(ctx.cwd, taskId);
				ensureOperationLive();
				if (projection.error || projection.projection.lifecycle !== "active" || projection.projection.artifact_state !== "frozen")
					return this.unknownAfterCommit(taskId, "qa", operationId, projection.error ?? "artifact freeze did not settle");
				// The freeze outcome is proven by the re-projection above, so later
				// read-only preparation failures are never a committed-authority mystery.
				authorityBoundaryStarted = false;
				boundaryBaseline = null;
			}
			if (projection.projection.next_obligation === "resolve_user_decision") {
				const decisionId = projection.projection.unresolved_user_decision_ids[0] ?? "";
				const openFinding = parked.record?.findings.find((finding) => finding.id === decisionId && finding.status === "open") as { summary?: string } | undefined;
				return { state: "awaiting_user", operation: "qa", operation_id: operationId, decision_id: decisionId, reason: openFinding?.summary ?? "Waiting for literal-user decision before continuing assurance" };
			}
			const initialIntent = parked.record?.intent_snapshot;
			if (initialIntent && projection.projection.risk === "critical") {
				const initialRisk = applyScopeRiskFloor(initialIntent, readRiskFloor(ctx.cwd)).risk;
				if (initialRisk !== "critical") {
					const escalationId = `user-decision-critical-escalation-${projection.projection.diff_hash.slice(7, 19)}`;
					const latest = await this.ports.readTaskRecord(ctx.cwd, taskId);
					if (!latest.record?.findings.some((finding) => finding.id === escalationId)) {
						const reason = "Staged delivery touched inner-ring critical path(s); confirm critical risk escalation";
						await this.ports.applyOrdinaryOperation(ctx, {
							taskId,
							operation: {
								op: "record_finding",
								actor_id: "kernel-assurance",
								finding: {
									id: escalationId,
									kind: "unresolved_user_decision",
									acceptance_id: null,
									summary: reason,
								},
							},
						});
						return { state: "awaiting_user", operation: "qa", operation_id: operationId, decision_id: escalationId, reason };
					}
				}
			}
			if (projection.projection.next_obligation === "complete") {
				progress("completing", "Completing the routine task after deterministic QA");
				const completionBaseline = projection.projection.record_revision;
				try {
					return await this.completeTask(ctx, taskId, { signal });
				} catch (error) {
					if (await this.mutationProvablyRejected(ctx, taskId, completionBaseline))
						return { state: "failed", operation: "qa", operation_id: operationId, reason: `${phase}: ${boundedAssuranceError(error)}` };
					return this.unknownAfterCommit(taskId, "qa", operationId, boundedAssuranceError(error));
				}
			}
			if (projection.projection.next_obligation !== "run_qa" && projection.projection.next_obligation !== "run_review")
				return { state: "blocked", reason: `Kernel requires ${projection.projection.next_obligation}` };
			const qaAlreadySettled = projection.projection.next_obligation === "run_review";
			if (qaAlreadySettled) reviewPreparationStarted = true;
			ensureOperationLive();
			// Prove the immutable Review revision before any descriptor runs. A task
			// that cannot publish its revision must stop with zero QA attestation
			// rather than approving bytes nobody can review.
			if (!qaAlreadySettled && projection.projection.risk !== "routine") {
				progress("preparing_review_revision", "Proving the immutable Review revision before QA");
				try {
					if (isLiveTaskRecordContract(parked.record?.contract)) {
						if (!this.authority.ensureReviewRevision)
							throw new Error("Review revision preparation is unavailable");
						await this.authority.ensureReviewRevision(ctx.cwd, taskId, projection);
					}
				} catch (error) {
					return { state: "blocked", reason: `review revision preparation failed: ${boundedAssuranceError(error)}` };
				}
				ensureOperationLive();
			}
			let qaVerdict: AssuranceVerdict | undefined;
			if (qaAlreadySettled) {
				progress("resuming_review", "Resuming Review preparation from the Kernel assurance projection");
			} else {
				progress("capturing_snapshot", "Capturing the immutable QA snapshot");
				await this.ports.qaBeforeProjection?.();
				ensureOperationLive();
				const assurance = await this.authority.buildAssurance(ctx.cwd, taskId, "qa", projection);
				ensureOperationLive();
				// Preparation counts against the same ceiling as the checks, so the
				// aggregate clock starts before the first prepared group runs. A host
				// may only tighten the derived budget, never raise it past the ceiling.
				const qaKey = `${assurance.snapshot.record_revision}|${assurance.snapshot.intent_content_hash}|${assurance.snapshot.diff_hash}`;
					const streak = this.qaFailureStreaks.get(taskId);
					const maxFailures = this.ports.qaMaxIdenticalFailures ?? QA_MAX_IDENTICAL_FAILURES;
					if (streak?.key === qaKey && streak.count >= maxFailures)
						return { state: "blocked", reason: `deterministic QA already failed ${streak.count} times on this exact snapshot; change the workspace diff or intent, or restart the session after fixing the environment, before retrying` };
					this.qaAttemptKeys.set(taskId, qaKey);
					const declaredQaJobMs = deriveQaJobTimeoutMs(assurance.descriptors.values());
				const qaJobTimeoutMs = Math.min(declaredQaJobMs, this.ports.qaJobTimeoutMs ?? declaredQaJobMs);
				const qaJobDeadline = setTimeout(() => {
					qaJobBudgetExceeded = true;
					operationController.abort(new Error(`deterministic QA exceeded its declared ${Math.ceil(qaJobTimeoutMs / 60_000)} minute job budget`));
				}, qaJobTimeoutMs);
				try {
					phase = "verifying";
					qaVerdict = await this.ports.runQa(assurance.snapshot, assurance.descriptors, {
						signal: operationController.signal,
						onProgress: (item) => progress("verifying", `QA ${item.index}/${item.total} ${item.acceptance_id} ${item.phase}`, {
							current: item.index,
							total: item.total,
							acceptance_id: item.acceptance_id,
							acceptance_phase: item.phase,
							elapsed_ms: item.elapsed_ms,
							...(item.diagnostic ? { diagnostic: qaDiagnosticMetadata(item.diagnostic) } : {}),
						}),
					});
				} finally {
					clearTimeout(qaJobDeadline);
				}
				ensureOperationLive();
				const invocation = this.openInvocation(taskId);
				try {
					progress("settling_qa", "Settling deterministic QA through the Kernel revision boundary");
					authorityBoundaryStarted = true;
					await this.authority.applyVerdict(ctx, {
						taskId,
						snapshot: assurance.snapshot,
						verdict: qaVerdict,
						invocation,
						actorId: "deterministic-qa",
						hooks: {
							beforeCommit: async () => {
								ensureOperationLive();
								await this.ports.qaBeforeAuthorityCommit?.();
								ensureOperationLive();
							},
							onCommit: () => { authorityCommitted = true; this.ports.qaOnAuthorityCommit?.(); },
							afterCommit: async () => {
								await this.ports.qaAfterAuthorityCommit?.();
							},
						},
					});
					if (!(authorityCommitted && aborted())) {
						ensureOperationLive();
						authorityBoundaryStarted = false;
					}
				} catch (error) {
					if (qaJobBudgetExceeded) return qaBudgetFailure();
					if (!authorityCommitted && (aborted() || error instanceof VerificationAbortedError)) return this.cancelled("qa", operationId, "host cancellation before QA authority commit");
					return authorityCommitted
						? this.unknownAfterCommit(taskId, "qa", operationId, boundedAssuranceError(error))
						: { state: "failed", operation: "qa", operation_id: operationId, reason: boundedAssuranceError(error) };
				} finally {
					if (this.invocationState(invocation) === "open") this.closeInvocation(invocation);
				}
			}
			if (qaVerdict?.decision === "rework") return { state: "rework", operation: "qa", operation_id: operationId, summary: qaVerdict.findings?.map((finding) => finding.summary).join("; ") ?? "deterministic QA requested rework" };
			if (!(authorityCommitted && aborted())) ensureOperationLive();
			progress("preparing_review", "Preparing the reserved foreground Review bundle");
			let fresh: AssuranceProjectionResult;
			try {
				fresh = await this.ports.projectTask(ctx.cwd, taskId);
			} catch (error) {
				return this.reviewPreparationFailed(taskId, operationId, boundedAssuranceError(error));
			}
			if (fresh.error || !fresh.claim) {
				if (qaAlreadySettled) return this.reviewPreparationFailed(taskId, operationId, fresh.error ?? "claim disappeared after QA settlement");
				return this.unknownAfterCommit(taskId, "qa", operationId, fresh.error ?? "claim disappeared after QA settlement");
			}
			if (fresh.projection.next_obligation === "complete") {
				progress("completing", "Deterministic QA passed; completing the routine task");
				try {
					return await this.completeTask(ctx, taskId, { signal });
				} catch (error) {
					return this.unknownAfterCommit(taskId, "qa", operationId, boundedAssuranceError(error));
				}
			}
			if (fresh.projection.next_obligation !== "run_review") {
				if (authorityCommitted && aborted()) return this.unknownAfterCommit(taskId, "qa", operationId, "QA settlement projection did not require Review after cancellation");
				return { state: "blocked", reason: `Kernel requires ${fresh.projection.next_obligation} after QA` };
			}
			reviewPreparationStarted = true;
			authorityCommitted = false;
			authorityBoundaryStarted = false;
			if (aborted()) return this.reviewPreparationFailed(taskId, operationId, "host cancellation after QA authority settlement");
			progress("preparing_review", "Preparing the reserved foreground Review evidence");
			let review: Awaited<ReturnType<VerdictAuthority["buildAssurance"]>>;
			let facts: NonNullable<typeof review.reviewFacts>;
			try {
				review = await this.authority.buildAssurance(ctx.cwd, taskId, "review", fresh);
				if (!review.reviewFacts) throw new Error("review revision is missing after QA settlement");
				facts = review.reviewFacts;
			} catch (error) {
				// QA authority is already settled and durable; only the read-only
				// revision capture failed. Keep run_review and allow a retry.
				return this.reviewPreparationFailed(taskId, operationId, boundedAssuranceError(error));
			}
			ensureOperationLive();
			const evidence = (this.ports.reviewPackets ?? createReviewPacketWriter)(ctx.cwd);
			let hostReservation: HostReviewReservation;
			let turnBudget: number;
			let verificationTimeoutMs: number;
			try {
				const stored = await this.ports.readTaskRecord(ctx.cwd, taskId);
				const rounds = reviewIncompleteHistory(stored.record?.history, review.snapshot);
				if (rounds.retry_authorized && rounds.authorized_contract_hash !== currentReviewContractHash()) throw new Error("authorized Review contract changed before dispatch");
				if (rounds.count >= rounds.round_limit) {
					evidence.remove();
					return { state: "review_incomplete", reason: "Review coverage remained incomplete after two rounds", recovery_action: REVIEW_INCOMPLETE_RECOVERY };
				}
				ensureOperationLive();
				const workload = classifyReviewWorkload(review.snapshot, facts);
				verificationTimeoutMs = this.ports.reviewVerificationTimeoutMs ?? REVIEW_TIMING_PROFILES[workload].stopThresholdSeconds * 1000;
				turnBudget = reviewTurnBudget(workload, facts.changed_paths.length, rounds.previous_budget);
				const counterEvidence = [...(stored.record?.history ?? [])].reverse().find(entry =>
					entry.type === "verification" && entry.verification?.intent_content_hash === review.snapshot.intent_content_hash
					&& entry.verification.diff_hash === review.snapshot.diff_hash && !entry.verification.failure
					&& entry.verification.checked === entry.verification.verifier_refutations.length)?.verification?.verifier_refutations
					.map(({ anchor, counter_path }) => ({ anchor, counter_path }));
				const host = this.ports.host;
				if (!host.prepareReview) throw new Error("the Review host reserves no reviewer");
				hostReservation = host.prepareReview({
					taskId,
					operationId,
					root: review.snapshot.root,
					snapshotPrompt: buildReviewBrief(review.snapshot, facts, turnBudget, counterEvidence, stored.record?.settlement_disclosure),
					maxTurns: turnBudget,
				});
				ensureOperationLive();
			} catch (error) {
				try { evidence.remove(); } catch { /* cleanup cannot create authority */ }
				return this.reviewPreparationFailed(taskId, operationId, boundedAssuranceError(error), reviewDispatchFailure(error));
			}
			const reservation: ReviewReservation = {
				taskId,
				reviewStartedAt: new Date().toISOString(),
				operationId,
				correlation: { record_revision: review.snapshot.record_revision, intent_content_hash: review.snapshot.intent_content_hash, diff_hash: review.snapshot.diff_hash },
				snapshot: review.snapshot,
				hostReservation,
				turnBudget,
				verificationTimeoutMs,
				reviewContractHash: currentReviewContractHash(),
				verdictCorrectionRequired: false,
				evidence,
			};
			this.reviewReservations.set(taskId, reservation);
			progress("review_ready", hostReservation.review_session
				? `QA passed; run review_session.run_command (or create_command then await_command), then call submit_review`
				: "QA passed; invoke the reserved foreground Agent, then call submit_review",
				{ snapshot_digest: snapshotDigest(review.snapshot), ...reviewReadyDispatch(hostReservation) });
			return { state: "review_ready", operation: "review", operation_id: operationId, snapshot_digest: snapshotDigest(review.snapshot), ...reviewReadyDispatch(hostReservation) };
		} catch (error) {
			// Recovery decoration must not bypass the initial read retry policy.
			if (!initialProjectionAvailable && !aborted() && !(error instanceof VerificationAbortedError))
				return { state: "failed", operation: "qa", operation_id: operationId, reason: `${phase}: ${boundedAssuranceError(error)}`,
					recovery_error: "fresh_kernel_projection_unavailable" };
			if (error instanceof QaPreparationError && !authorityCommitted && !authorityBoundaryStarted && !aborted())
				return { state: "failed", operation: "qa", operation_id: operationId,
					reason: error.prepare_observation?.drift_paths ? `${error.message}; ${QA_DRIFT_NOTE}`
						: error.prepare_observation?.conditions.delivery === "isolated_materialization" ? `${error.message}; ${QA_PREPARE_REPRODUCTION_NOTE}` : error.message,
					environment_failure: true, diagnostics: error.diagnostics.map(qaDiagnosticMetadata),
					...(error.prepare_observation ? { prepare_observation: qaPrepareObservationMetadata(error.prepare_observation) } : {}) };
			if (phase === "verifying" && !authorityCommitted && !authorityBoundaryStarted && !aborted() && !(error instanceof VerificationAbortedError))
				return { state: "failed", operation: "qa", operation_id: operationId,
					reason: "QA execution failed before attestation (execution_failed)", environment_failure: true };
			if (reviewPreparationStarted) {
				const reason = aborted() || error instanceof VerificationAbortedError
					? `${phase}: host cancellation`
					: `${phase}: ${boundedAssuranceError(error)}`;
				return this.reviewPreparationFailed(taskId, operationId, reason);
			}
			if (authorityCommitted || authorityBoundaryStarted) {
				// An in-flight mutation is genuinely unknown only when the authority
				// state cannot be proven. A Kernel precondition rejection — a missing
				// scope-bound Spec, for example — writes nothing, and reporting it as
				// `settlement_unknown` sends the Loop into a reconciling retry that
				// can never change the outcome.
				const cancelling = aborted() || error instanceof VerificationAbortedError;
				if (!authorityCommitted && boundaryBaseline !== null && !cancelling
					&& await this.mutationProvablyRejected(ctx, taskId, boundaryBaseline))
					return { state: "failed", operation: "qa", operation_id: operationId, reason: `${phase}: ${boundedAssuranceError(error)}` };
				return this.unknownAfterCommit(taskId, "qa", operationId, `${phase}: ${boundedAssuranceError(error)}`);
			}
			if (qaJobBudgetExceeded) return qaBudgetFailure();
			if (aborted() || error instanceof VerificationAbortedError) return this.cancelled("qa", operationId, `${phase}: host cancellation`);
			return { state: "failed", operation: "qa", operation_id: operationId, reason: `${phase}: ${boundedAssuranceError(error)}` };
		} finally {
			if (this.activeOperations.get(taskId) === operationId) this.activeOperations.delete(taskId);
			const controller = this.operationControllers.get(taskId);
			if (controller?.operationId === operationId) this.operationControllers.delete(taskId);
			signal?.removeEventListener("abort", relayExternalAbort);
		}
	}

	async submitReview(taskId: string, ctx: HostContext, verdictInput: unknown, options?: ReviewSubmissionOptions): Promise<AssuranceSubmitReviewResult> {
		const reservation = this.reviewReservations.get(taskId);
		const session = reservation?.hostReservation.review_session;
		const stopSession = reservation ? (this.ports.host.prepareSessionStop?.(reservation.hostReservation) ?? null) : null;
		const result = await this.submitReviewOnce(taskId, ctx, verdictInput, options);
		return this.withRecovery(taskId, ctx, withSessionStop(result, session, stopSession));
	}

	private async submitReviewOnce(taskId: string, ctx: HostContext, verdictInput: unknown, options?: ReviewSubmissionOptions): Promise<AssuranceSubmitReviewResult> {
		const unknown = this.unknownOperations.get(taskId);
		if (unknown) return { state: "settlement_unknown", operation: unknown.operation, operation_id: unknown.operationId, reason: unknown.reason };
		const rejected = this.rejectedReviewOperations.get(taskId);
		if (rejected) return { state: "blocked", reason: rejected.reason };
		const reservation = this.reviewReservations.get(taskId);
		if (!reservation) return { state: "blocked", reason: "no active Review operation" };
		let fresh: AssuranceProjectionResult;
		try {
			fresh = await this.ports.projectTask(ctx.cwd, taskId);
		} catch (error) {
			const reason = boundedAssuranceError(error);
			this.releaseReviewReservation(taskId, reservation, reason);
			return { state: "blocked", reason, recovery_error: "fresh_kernel_projection_unavailable" };
		}
		if (fresh.error || !fresh.claim || fresh.claim.task_id !== taskId || compareReservationSnapshot(reservation.snapshot, fresh.projection).length > 0 || fresh.projection.lifecycle !== reservation.snapshot.lifecycle || fresh.projection.artifact_state !== reservation.snapshot.artifact_state) {
			const reason = fresh.error ?? "assurance snapshot changed before Review submission";
			this.releaseReviewReservation(taskId, reservation, reason);
			return { state: "blocked", reason, ...(fresh.error || !fresh.claim || fresh.claim.task_id !== taskId ? { recovery_error: "fresh_kernel_projection_unavailable" as const } : {}) };
		}
		if (reservation.snapshot.review_revision) {
			try {
				if (!this.authority.ensureReviewRevision)
					throw new Error("v4 Review revision verification is unavailable");
				const revision = await this.authority.ensureReviewRevision(ctx.cwd, taskId, fresh);
				if (revision.base_head !== reservation.snapshot.review_revision.base_head || revision.review_commit !== reservation.snapshot.review_revision.review_commit)
					throw new Error("Review revision changed before submission");
			} catch (error) {
				return this.reviewPreparationFailed(taskId, reservation.operationId, boundedAssuranceError(error));
			}
		}
		let verdict: ChildReviewResult;
		try { verdict = parseChildVerdict(verdictInput, reservation.snapshot); }
		catch (error) {
			reservation.verdictCorrectionRequired = true;
			return { state: "blocked", code: "verdict_invalid", reason: boundedAssuranceError(error) };
		}
		const receiptError = options?.validateReceipt?.();
		if (receiptError) {
			if (receiptError.release) this.releaseReviewReservation(taskId, reservation, receiptError.reason);
			return { state: "blocked", reason: receiptError.reason, recovery_action: receiptError.recovery_action };
		}
		if (reservation.reviewContractHash !== currentReviewContractHash()) {
			this.releaseReviewReservation(taskId, reservation);
			return { state: "blocked", reason: "Review contract changed during dispatch", recovery_action: "advance_assurance" };
		}
		const reviewSubmittedAt = new Date().toISOString();
		const reviewObservation = reviewSubmittedAt >= reservation.reviewStartedAt ? { review_started_at: reservation.reviewStartedAt, review_submitted_at: reviewSubmittedAt, ...(options?.reviewer_model?.trim() ? { reviewer_model: options.reviewer_model } : {}) } : undefined;
		if (verdict.decision === "incomplete") {
			try {
				await this.ports.applyOrdinaryOperation(ctx, { taskId, operation: {
					op: "record_review_incomplete", actor_id: this.reviewActor(reservation), snapshot: { ...reservation.correlation, workspace_revision: reservation.snapshot.workspace_revision },
					turn_budget: reservation.turnBudget, review_contract_hash: reservation.reviewContractHash, inspected_paths: verdict.inspected_paths, reason: verdict.reason,
					...(reviewObservation ? { review_observation: reviewObservation } : {}),
				} });
				const stored = await this.ports.readTaskRecord(ctx.cwd, taskId);
				const rounds = reviewIncompleteHistory(stored.record?.history, reservation.snapshot);
				if (rounds.count === 0 || rounds.previous_budget !== reservation.turnBudget) throw new Error("incomplete mutation is not observable");
				this.releaseReviewReservation(taskId, reservation);
				return rounds.count >= rounds.round_limit
					? { state: "review_incomplete", reason: verdict.reason, recovery_action: REVIEW_INCOMPLETE_RECOVERY }
					: { state: "blocked", reason: "review_incomplete_retry", recovery_action: "advance_assurance" };
			} catch (error) {
				if (await this.mutationProvablyRejected(ctx, taskId, reservation.snapshot.record_revision)) return { state: "blocked", reason: boundedAssuranceError(error) };
				return this.unknownAfterCommit(taskId, "review", reservation.operationId, boundedAssuranceError(error));
			}
		}
		if (verdict.decision === "rework") {
			const mode = this.ports.reviewVerifierMode?.(ctx.cwd) ?? resolveConfig(ctx.cwd).review_verifier.value;
			if (mode !== "off" && mode !== "on") return { state: "blocked", reason: "invalid review_verifier configuration" };
			if (mode === "on") {
				const dispute = await this.detectRepeatedRefutation(taskId, ctx, reservation, verdict, options);
				if (dispute) return dispute;
				return this.beginReviewVerification(taskId, ctx, reservation, verdict, options);
			}
		}
		const invocation = this.openInvocation(taskId);
		this.releaseReviewReservation(taskId, reservation);
		try {
			await this.authority.applyVerdict(ctx, {
				taskId,
				snapshot: reservation.snapshot,
				verdict,
				invocation,
				actorId: this.reviewActor(reservation),
				...(options?.reviewer_verdict_sha256 ? { reviewer_verdict_sha256: options.reviewer_verdict_sha256 } : {}),
				...(reviewObservation ? { review_observation: reviewObservation } : {}),
			});
		} catch (error) {
			const reason = boundedAssuranceError(error);
			return this.invocationState(invocation) === "committed"
				? this.unknownAfterCommit(taskId, "review", reservation.operationId, reason)
				: { state: "blocked", reason };
		} finally {
			this.closeInvocation(invocation);
		}
		if (verdict.decision === "rework") {
			const convergence = await this.reworkConvergence(ctx, taskId);
			return {
				state: "rework",
				operation: "review",
				operation_id: reservation.operationId,
				summary: verdict.findings?.map((finding) => finding.summary).join("; ") ?? "independent Review requested rework",
				...(convergence.length > 0 ? { convergence } : {}),
			};
		}
		let settled: AssuranceProjectionResult;
		try {
			settled = await this.ports.projectTask(ctx.cwd, taskId);
		} catch (error) {
			return this.unknownAfterCommit(taskId, "review", reservation.operationId, boundedAssuranceError(error));
		}
		if (settled.error || !settled.claim)
			return this.unknownAfterCommit(taskId, "review", reservation.operationId, settled.error ?? "claim disappeared after Review settlement");
		if (settled.projection.next_obligation === "complete") {
			try {
				return await this.completeTask(ctx, taskId);
			} catch (error) {
				return this.unknownAfterCommit(taskId, "review", reservation.operationId, boundedAssuranceError(error));
			}
		}
		return { state: "blocked", reason: `Kernel requires ${settled.projection.next_obligation} after Review` };
	}

	private async completeTask(
		ctx: HostContext,
		taskId: string,
		options: { signal?: AbortSignal } = {},
	): Promise<
		| { state: "completed"; settle_commit?: NonNullable<Awaited<ReturnType<NonNullable<AssuranceCoordinatorPorts["beforeComplete"]>>>> }
		| { state: "failed"; operation: "complete"; code?: string; reason: string; settle_commit?: NonNullable<Awaited<ReturnType<NonNullable<AssuranceCoordinatorPorts["beforeComplete"]>>>> }
	> {
		const preCommit = this.ports.beforeComplete
			? await this.ports.beforeComplete(ctx, taskId, { signal: options.signal })
			: null;
		if (preCommit && !preCommit.committed) {
			return {
				state: "failed",
				operation: "complete",
				...(preCommit.code ? { code: preCommit.code } : {}),
				reason: preCommit.reason ?? "settle commit failed before completion",
				settle_commit: preCommit,
			};
		}
		await this.ports.applyOrdinaryOperation(ctx, {
			taskId,
			operation: { op: "complete", actor_id: "kernel-assurance" },
		});
		return preCommit ? { state: "completed", settle_commit: preCommit } : { state: "completed" };
	}

	private reviewActor(reservation: ReviewReservation): string {
		return reservation.hostReservation.review_actor_id ?? "parent-mediated-review";
	}

	private async detectRepeatedRefutation(taskId: string, ctx: HostContext, review: ReviewReservation, verdict: AssuranceVerdict,
		options?: ReviewSubmissionOptions): Promise<AssuranceSubmitReviewResult | null> {
		const stored = await this.ports.readTaskRecord(ctx.cwd, taskId);
		if (!stored.record || stored.revision !== review.snapshot.record_revision)
			return { state: "blocked", reason: "TaskRecord changed before repeated-anchor check" };
		const prior = [...(stored.record.history ?? [])].reverse().flatMap(entry =>
			entry.verification?.intent_content_hash === review.snapshot.intent_content_hash && entry.verification.diff_hash === review.snapshot.diff_hash
				? entry.verification.verifier_refutations : []);
		const finding = verdict.findings?.find(item => prior.some(refutation => refutation.anchor === item.anchor));
		if (!finding) return null;
		if (!options?.reviewer_verdict_sha256 || !options.validateReceipt || !finding.anchor || !finding.evidence)
			return { state: "blocked", reason: "repeated-anchor dispute requires a bound Review receipt" };
		const receiptError = options.validateReceipt();
		if (receiptError) {
			if (receiptError.release) this.releaseReviewReservation(taskId, review, receiptError.reason);
			return { state: "blocked", reason: receiptError.reason, recovery_action: receiptError.recovery_action };
		}
		const counterPath = prior.find(refutation => refutation.anchor === finding.anchor)!.counter_path;
		const decisionId = `user-decision-verifier-${randomUUID()}`;
		const invocation = this.openInvocation(taskId);
		this.releaseReviewReservation(taskId, review);
		try {
			await this.authority.recordReviewDispute(ctx, { taskId, snapshot: review.snapshot, verdict, invocation,
				actorId: this.reviewActor(review), reviewer_verdict_sha256: options.reviewer_verdict_sha256,
				dispute: { decision_id: decisionId, finding: { id: finding.id, acceptance_id: finding.acceptance_id,
					summary: finding.summary, anchor: finding.anchor, evidence: finding.evidence }, counter_path: counterPath,
					verdict_sha256: options.reviewer_verdict_sha256, intent_content_hash: review.snapshot.intent_content_hash, diff_hash: review.snapshot.diff_hash } });
		} catch (error) {
			const reason = boundedAssuranceError(error);
			return this.invocationState(invocation) === "committed" ? this.unknownAfterCommit(taskId, "review", review.operationId, reason) : { state: "blocked", reason };
		} finally { this.closeInvocation(invocation); }
		return { state: "awaiting_user", operation: "review", operation_id: review.operationId, decision_id: decisionId,
			reason: `Claim: ${finding.summary}\nTrigger: ${finding.evidence.trigger}\nCounter-path: ${counterPath}` };
	}

	private async beginReviewVerification(taskId: string, ctx: HostContext, review: ReviewReservation, verdict: AssuranceVerdict, options?: ReviewSubmissionOptions): Promise<AssuranceSubmitReviewResult> {
		if (!options?.reviewer_verdict_sha256 || !options.validateReceipt)
			return { state: "blocked", reason: "verification requires a host-observed Review receipt" };
		let dispatch: ReturnType<typeof prepareReviewVerificationDispatch> | undefined;
		const dispatchedAt = new Date().toISOString();
		try {
			if (!options.reviewer_model) throw new Error("reviewer model identity unavailable");
			let securityBoundaries: Record<string, { path: string; line: string }> | undefined;
			if (verdict.findings?.some(finding => finding.evidence?.violated.kind === "security_boundary")) {
				const stored = await this.ports.readTaskRecord(ctx.cwd, taskId);
				if (stored.revision !== review.snapshot.record_revision || !stored.record) throw new Error("TaskRecord changed before verifier preparation");
				securityBoundaries = reviewSecurityBoundarySources(review.snapshot, verdict, stored.record.intent_snapshot);
			}
			dispatch = prepareReviewVerificationDispatch({ host: this.ports.host, snapshot: review.snapshot, verdict,
				verdictSha256: options.reviewer_verdict_sha256, reviewerModel: options.reviewer_model,
				offeredModels: options.offered_models ?? [], operationId: randomUUID(), writePacket: review.evidence.writePacket, securityBoundaries,
				...(review.hostReservation.review_profile ? { profile: review.hostReservation.review_profile } : {}) });
			let receiptError: ReturnType<NonNullable<ReviewSubmissionOptions["validateReceipt"]>>;
			try { receiptError = options.validateReceipt(); }
			catch (error) {
				try { this.ports.host.releaseReview(dispatch.reservation); } catch { /* no authority from cleanup */ }
				this.releaseReviewReservation(taskId, review, "reviewer receipt validation failed");
				return { state: "blocked", reason: `reviewer receipt validation failed: ${boundedAssuranceError(error)}`, recovery_action: "advance_assurance" };
			}
			if (receiptError) {
				try { this.ports.host.releaseReview(dispatch.reservation); } catch { /* no authority from cleanup */ }
				if (receiptError.release) this.releaseReviewReservation(taskId, review, receiptError.reason);
				return { state: "blocked", reason: receiptError.reason, recovery_action: receiptError.recovery_action };
			}
			this.ports.host.releaseReview(review.hostReservation);
			this.reviewReservations.delete(taskId);
			const pending: VerificationReservation = { review, verdict, verdictSha256: options.reviewer_verdict_sha256,
				dispatch, dispatchedAt, deadline: Date.now() + review.verificationTimeoutMs };
			this.verificationReservations.set(taskId, pending);
			return this.verificationReadyResult(pending);
		} catch (error) {
			if (dispatch) try { this.ports.host.releaseReview(dispatch.reservation); } catch { /* no authority from cleanup */ }
			this.releaseReviewReservation(taskId, review);
			const result = await this.applyVerifiedReview(taskId, ctx, review, verdict, options.reviewer_verdict_sha256, {
				contract: "assurance_kernel/review_verification_attestation/v1", task_id: taskId,
				snapshot_digest: snapshotDigest(review.snapshot), verdict_sha256: options.reviewer_verdict_sha256,
				reviewer_model: options.reviewer_model ?? "", verifier_model: "", model_relation: "same",
				verifier_actor: null, result_sha256: null, valid: false,
				results: (verdict.findings ?? []).map(finding => ({ finding_id: finding.id, anchor: finding.anchor!, verdict: "kept" as const })),
				failure: "dispatch_failed",
			}, dispatchedAt);
			if (result.state === "blocked" || result.state === "settlement_unknown" || (result.state === "rework" && result.operation === "review")) return result;
			throw new Error("failed verification unexpectedly did not project Review rework");
		}
	}

	async submitVerification(taskId: string, ctx: HostContext, relayedResult?: string): Promise<AssuranceAdvanceResult | AssuranceSubmitReviewResult> {
		const pending = this.verificationReservations.get(taskId);
		if (!pending) return { state: "blocked", reason: "no active verification operation" };
		let projection: AssuranceProjectionResult;
		try { projection = await this.ports.projectTask(ctx.cwd, taskId); }
		catch (error) { return { state: "blocked", reason: `cannot validate verifier reservation: ${boundedAssuranceError(error)}`, recovery_error: "fresh_kernel_projection_unavailable" }; }
		if (!reservationStillValid(pending.review, projection, taskId)) {
			this.releaseVerificationReservation(taskId, pending);
			return { state: "blocked", reason: projection.error ?? "assurance snapshot changed before verification submission" };
		}
		const session = pending.dispatch.reservation.verification_session;
		const stopSession = this.ports.host.prepareSessionStop?.(pending.dispatch.reservation) ?? null;
		const consumed = consumeReviewVerification({ host: this.ports.host, dispatch: pending.dispatch, root: ctx.cwd,
			reviewerModel: pending.dispatch.reviewer_model, relayedResult,
			...(Date.now() >= pending.deadline ? { failure: "timeout" as const } : {}) });
		if (consumed.state === "pending") return { state: "blocked", reason: "verification result pending",
			recovery_action: pending.dispatch.reservation.verification_session
				? `Await the reserved verifier session with its await_command, then call submit_verification once; do not poll submit_verification`
				: "Await the reserved verifier, then call submit_verification once; do not poll submit_verification" };
		this.verificationReservations.delete(taskId);
		this.removeEvidence(pending.review);
		const result = await this.applyVerifiedReview(taskId, ctx, pending.review, pending.verdict, pending.verdictSha256, consumed.attestation, pending.dispatchedAt);
		// A valid verification is consumed whatever the Kernel does next; a failed one keeps
		// every finding, and its tab stays open for inspection (D5).
		if (session && consumed.attestation.valid && result.state !== "blocked" && result.state !== "settlement_unknown") {
			if (stopSession) {
				let stopped = false;
				try {
					stopped = stopSession() === true;
				} catch {
					stopped = false;
				}
				return stopped
					? { ...result, session_stopped: true }
					: { ...result, session_stopped: false, stop_command: session.stop_command };
			}
			return { ...result, stop_command: session.stop_command };
		}
		return result;
	}

	private async applyVerifiedReview(taskId: string, ctx: HostContext, review: ReviewReservation, verdict: AssuranceVerdict, verdictSha256: string,
		attestation: Extract<ReturnType<typeof consumeReviewVerification>, { state: "complete" }>["attestation"], dispatchedAt: string): Promise<AssuranceSubmitReviewResult | AssuranceAdvanceResult> {
		const refutations = attestation.results.filter(result => result.verdict === "refuted").map(result => ({
			anchor: result.anchor, finding_id: result.finding_id, counter_path: result.counter_path!, verifier_actor: attestation.verifier_actor!,
		}));
		const facts: ReviewVerificationHistoryV1 = { snapshot_digest: attestation.snapshot_digest, intent_content_hash: review.snapshot.intent_content_hash,
			diff_hash: review.snapshot.diff_hash, verdict_sha256: verdictSha256, dispatched_at: dispatchedAt, submitted_at: new Date().toISOString(), result_sha256: attestation.result_sha256,
			verifier_actor: attestation.verifier_actor, reviewer_model: attestation.reviewer_model || null,
			verifier_model: attestation.verifier_model || null, model_relation: attestation.reviewer_model && attestation.verifier_model ? attestation.model_relation : null,
			checked: verdict.findings!.length, verifier_refutations: refutations,
			...(attestation.valid ? {} : { failure: attestation.failure ?? "verification_failed" }) };
		const kept = attestation.results.filter(result => result.verdict === "kept").map(result => result.finding_id);
		let exhaustedDispute: import("../kernel/types").ReviewVerifierDisputeV1 | undefined;
		if (kept.length === 0) {
			const stored = await this.ports.readTaskRecord(ctx.cwd, taskId);
			if (!stored.record || stored.revision !== review.snapshot.record_revision) return { state: "blocked", reason: "TaskRecord changed before verification projection" };
			const exhausted = (stored.record.history ?? []).some(entry => entry.verification?.intent_content_hash === facts.intent_content_hash
				&& entry.verification.diff_hash === facts.diff_hash && !entry.verification.failure
				&& entry.verification.checked === entry.verification.verifier_refutations.length);
			if (exhausted) {
				const refutation = refutations[0];
				const finding = verdict.findings!.find(item => item.id === refutation.finding_id)!;
				exhaustedDispute = { decision_id: `user-decision-verifier-${randomUUID()}`,
					finding: { id: finding.id, acceptance_id: finding.acceptance_id, summary: finding.summary, anchor: finding.anchor!, evidence: finding.evidence! },
					counter_path: refutation.counter_path, verdict_sha256: verdictSha256, intent_content_hash: facts.intent_content_hash, diff_hash: facts.diff_hash };
			}
		}
		const invocation = this.openInvocation(taskId);
		try {
			const input = { taskId, snapshot: review.snapshot, verdict, invocation, actorId: this.reviewActor(review),
				reviewer_verdict_sha256: verdictSha256, verification: { facts, kept_finding_ids: kept } };
			if (exhaustedDispute) await this.authority.recordReviewDispute(ctx, { ...input, dispute: exhaustedDispute });
			else if (kept.length === 0) await this.authority.recordVerification(ctx, input);
			else await this.authority.applyVerdict(ctx, input);
		} catch (error) {
			const reason = boundedAssuranceError(error);
			return this.invocationState(invocation) === "committed"
				? this.unknownAfterCommit(taskId, "review", review.operationId, reason)
				: { state: "blocked", reason };
		} finally { this.closeInvocation(invocation); }
		if (exhaustedDispute) return { state: "awaiting_user", operation: "review", operation_id: review.operationId,
			decision_id: exhaustedDispute.decision_id, reason: `Claim: ${exhaustedDispute.finding.summary}\nTrigger: ${exhaustedDispute.finding.evidence.trigger}\nCounter-path: ${exhaustedDispute.counter_path}` };
		if (kept.length === 0) return this.advance(taskId, ctx);
		const convergence = await this.reworkConvergence(ctx, taskId);
		return { state: "rework", operation: "review", operation_id: review.operationId,
			summary: verdict.findings!.filter(finding => kept.includes(finding.id)).map(finding => finding.summary).join("; "),
			...(convergence.length ? { convergence } : {}) };
	}

	private verificationReadyResult(pending: VerificationReservation): VerificationReadyResult {
		const reservation = pending.dispatch.reservation;
		return { state: "verification_ready", operation: "verification", operation_id: reservation.id,
			snapshot_digest: snapshotDigest(pending.review.snapshot), agent_params: reservation.dispatch,
			...(reservation.verification_session ? { verification_session: reservation.verification_session } : {}) };
	}

	private releaseVerificationReservation(taskId: string, pending: VerificationReservation): void {
		if (this.verificationReservations.get(taskId) !== pending) return;
		this.verificationReservations.delete(taskId);
		try { this.ports.host.releaseReview(pending.dispatch.reservation); } catch { /* cleanup cannot create authority */ }
		this.removeEvidence(pending.review);
	}

	/**
	 * Derived from the committed record, never from the verdict: a missing or unreadable record yields no
	 * obligation, because the rework itself is already committed and this only annotates the handoff.
	 */
	private async reworkConvergence(ctx: HostContext, taskId: string): Promise<ReworkConvergence[]> {
		try {
			const stored = await this.ports.readTaskRecord(ctx.cwd, taskId);
			const blocking = (stored.record?.findings ?? []).flatMap((finding) =>
				finding.source === "review" && finding.kind === "blocking" && typeof finding.review_round === "number"
					? [{ acceptance_id: finding.acceptance_id ?? null, review_round: finding.review_round }]
					: []);
			if (blocking.length === 0) return [];
			const latestRound = Math.max(...blocking.map((finding) => finding.review_round));
			return acceptanceRepeatSeries(blocking, latestRound).flatMap((row) =>
				row.acceptance_id !== null && row.current_streak >= 2
					? [{ acceptance_id: row.acceptance_id, streak: row.current_streak, obligation: "generalize_or_refute" as const }]
					: []);
		} catch {
			return [];
		}
	}

	isReviewVerdictValid(taskId: string, verdictInput: unknown): boolean {
		const reservation = this.reviewReservations.get(taskId);
		if (!reservation) return false;
		try {
			parseChildVerdict(verdictInput, reservation.snapshot);
			return true;
		} catch {
			return false;
		}
	}

	abandonReview(taskId: string, reason: string): AssuranceSubmitReviewResult {
		const reservation = this.reviewReservations.get(taskId);
		if (!reservation) return { state: "blocked", reason };
		this.releaseReviewReservation(taskId, reservation, reason);
		return { state: "blocked", reason };
	}

	private reviewReadyResult(taskId: string): AssuranceAdvanceResult {
		const reservation = this.reviewReservations.get(taskId);
		if (!reservation) return { state: "blocked", reason: "Review reservation disappeared" };
		if (reservation.verdictCorrectionRequired) return { state: "blocked", code: "verdict_invalid", reason: "Review verdict correction is required before advancing" };
		return { state: "review_ready", operation: "review", operation_id: reservation.operationId, snapshot_digest: snapshotDigest(reservation.snapshot), ...reviewReadyDispatch(reservation.hostReservation) };
	}

	releaseStoppedReview(taskId: string): void {
		const reservation = this.reviewReservations.get(taskId);
		if (reservation) this.releaseReviewReservation(taskId, reservation);
		const verification = this.verificationReservations.get(taskId);
		if (verification) this.releaseVerificationReservation(taskId, verification);
		this.rejectedReviewOperations.delete(taskId);
	}

	private releaseReviewReservation(taskId: string, reservation: ReviewReservation, rejectionReason?: string): void {
		if (this.reviewReservations.get(taskId) !== reservation) return;
		this.reviewReservations.delete(taskId);
		try { this.ports.host.releaseReview(reservation.hostReservation); } catch { /* cleanup cannot create authority */ }
		if (rejectionReason) this.rejectedReviewOperations.set(taskId, { operationId: reservation.operationId, reason: rejectionReason });
		this.removeEvidence(reservation);
	}

	private removeEvidence(reservation: ReviewReservation): void {
		try { reservation.evidence.remove(); } catch { /* cleanup cannot create authority */ }
	}

	private cancelled(operation: "qa" | "review", operationId: string, reason: string): AssuranceAdvanceResult {
		return { state: "cancelled", operation, operation_id: operationId, reason };
	}

	private reviewPreparationFailed(
		taskId: string,
		operationId: string,
		reason: string,
		failure?: { code?: ReviewPreparationError["code"]; recovery_action?: string },
	): Extract<AssuranceAdvanceResult, { state: "review_preparation_failed" }> {
		const reservation = this.reviewReservations.get(taskId);
		if (reservation) this.releaseReviewReservation(taskId, reservation);
		this.rejectedReviewOperations.delete(taskId);
		return { state: "review_preparation_failed", operation: "review", operation_id: operationId, reason, ...failure };
	}

	/**
	 * Prove that a failed ordinary mutation wrote nothing.
	 *
	 * Re-reads the projection once and compares the record revision with the one
	 * observed immediately before the mutation. An unchanged revision means the
	 * Kernel rejected a precondition, which is a deterministic failure the caller
	 * must act on — not an unknown settlement to reconcile. Any read failure or
	 * drift stays unknown, so the conservative answer is the default.
	 */
	private async mutationProvablyRejected(ctx: HostContext, taskId: string, baselineRevision: string): Promise<boolean> {
		try {
			const fresh = await this.ports.projectTask(ctx.cwd, taskId);
			return !fresh.error && fresh.projection.record_revision === baselineRevision;
		} catch {
			return false;
		}
	}

	/**
	 * Declared as the wider advance result, which made it unusable from
	 * `submitReview` without an implicit widen. The value has always been the
	 * settlement_unknown member both result unions share.
	 */
	private unknownAfterCommit(
		taskId: string,
		operation: "qa" | "review",
		operationId: string,
		reason: string,
	): { state: "settlement_unknown"; operation: "qa" | "review"; operation_id: string; reason: string } {
		this.unknownOperations.set(taskId, { operation, operationId, reason });
		return { state: "settlement_unknown", operation, operation_id: operationId, reason };
	}
}
