// Host-neutral adapter runtime (Issue #414 slice S3, Spec
// docs/specs/host-neutral-adapter-core.spec.md D7). One `HostRuntime` holds the
// body the two Hosts used to share by inheritance; each adapter supplies a
// `HostRuntimeProfile` and owns the instance.
//
// Interface: `HostRuntime`, `HostRuntimeOptions`, `HostRuntimeProfile`,
// `ToolMeta`, `diffSnapshotOf`, `diffHashOf`, `settledKernelResult`,
// Invariants: every Host-specific fact arrives through the profile; this module
// imports no adapter, and no adapter extends another.
// Side Effects: through the coordinator and the Kernel store.
// Verification: `bun test tests/dual-host-assurance-conformance.test.ts -t 'runtime composition'`.

import { projectTerminalTrackerState, TRACKER_PROJECTION_FAILURE } from "../assurance/coordinator";
import { inspectUpstreamDivergence } from "../assurance/enrollment_git_base";
import { preparePiCanary } from "../assurance/enrollment";
import { readStopTarget, stopRun } from "../assurance/run_exit";
import { stagePlanningArtifactTransition } from "../assurance/verdict_authority";
import { withSettleCommit } from "../assurance/workflow_autocommit";
import { deriveAuthorizationOperation, reviewRetryNotice } from "../authorization_operation";
import { runGithubTrackerOperation } from "../github_issue_tracker";
import { canonicalActorId, LITERAL_USER_ACTOR_ID } from "../kernel/actor_identity";
import type { ReworkChoice, ReworkExitsReadiness } from "../kernel/assurance_projection";
import { readBackendClaim, readTaskTombstone } from "../kernel/backend_claim";
import { classifySingleTaskEnrollmentDirt, EnrollmentRehearsalError, enrollTask, formatEnrollmentDirtMessage } from "../kernel/enrollment";
import type { EnrollmentCapabilityBinding } from "../kernel/enrollment_authority";
import type { EnrollmentConfirmationInput } from "../kernel/enrollment_confirmation";
import { canonicalIntentHash, classifyIntentRevision, isLocalIntentPath, localIntentSidecarPath, parseProjectTaskIntent, readTaskIntent } from "../kernel/intent";
import { applyScopeRiskFloor, readRiskFloor } from "../kernel/risk_floor";
import { inspectSpecBinding } from "../kernel/spec_binding";
import { readTaskRecordRaw, readWorkspaceStateRaw, reconcileKernelAuthority, repairKernelAuthority } from "../kernel/storage";
import { assertTrackerWriteAllowed, readWorktreeDelegation, WorktreeDelegationFenceError } from "../kernel/worktree_delegation";
import { canonicalDescriptorBytes, expandVerificationShorthand } from "../verification_descriptor";
import { normalizeInitiativeSlug, observeInitiative, planSerialInitiativeQueue, type SerialInitiativePlan } from "../local_initiative";
import { currentReviewContractHash } from "../role_prompt_bridge";
import { captureStagedIntent, restoreStagedIntent as restoreStagedIntentShared } from "../staged_intent";
import { ENTRY_TOKEN_REQUEST_PREFIX, enrollmentNonce, entryTokenRequestId, isPrivilegedOperation, NativeAuthorityError, type NativeConfirmationInput, type NativeConfirmationResult, type PrivilegedOperation } from "./interaction";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HostRuntimeBase } from "./runtime_base";
import { assertProjectionBinding, classifyDirtyDiagnostic, classifySerialHaltFromResult, diffSnapshotOf, mintCapability, nextScopeDiffProvider, readTaskIntentForRecord, settledKernelResult, stopReason, submitHostReview, throwIfCancelled, type SerialInitiativeCallbacks, type SerialInitiativeHaltReason, type SerialInitiativeRunResult, type SerialInitiativeSession, type ToolMeta } from "./runtime_support";
export { extractVerdictJson } from "../assurance/review_mediation";
export { diffHashOf, diffSnapshotOf, executeOrdinaryKernelOperation, settledKernelResult, submitHostReview } from "./runtime_support";
export type { HostKind, HostProbe, HostRuntimeOptions, HostRuntimeProfile, PermissionMode, SerialInitiativeCallbacks, SerialInitiativeCompletedSlice, SerialInitiativeHaltReason, SerialInitiativeRunResult, SerialInitiativeSessionSummary, ToolMeta } from "./runtime_support";

/** The composed Host runtime: Enrollment, settling calls and the shared terminal tracker step over `HostRuntimeBase`. */
export type GateWaitNotice = {
	kind: "awaiting_native_confirmation";
	operation: string;
	task_id: string;
	message: string;
};

export class HostRuntime extends HostRuntimeBase {
	private gateWaitListener?: (notice: GateWaitNotice) => void;

	bindGateWaitListener(listener: ((notice: GateWaitNotice) => void) | undefined): void {
		this.gateWaitListener = listener;
	}

	private emitGateWaitNotice(operation: string, taskId: string): void {
		if (this.previewing) return;
		this.gateWaitListener?.({
			kind: "awaiting_native_confirmation",
			operation,
			task_id: taskId,
			message: `Awaiting native Enrollment confirmation for ${taskId}`,
		});
	}

	private buildEnrollmentGitBaseNotice(goal: string, head: string | null, suffix: string): string {
		const base = `Goal: ${goal}\nGit base: ${head} (${suffix})`;
		const divergence = inspectUpstreamDivergence(this.cwd);
		return divergence ? `${base}\n${divergence.notice}` : base;
	}

	private preflightSliceEnrollment(
		taskId: string,
		now: string,
		stagedInline?: { relativePath: string; intent: ReturnType<typeof parseProjectTaskIntent>; content_hash: string } | null,
	) {
		const preparation = preparePiCanary(this.cwd, {
			task_id: taskId,
			now,
			...(stagedInline
				? {
						inline_intent: {
							path: stagedInline.relativePath,
							revision: stagedInline.intent.revision,
							content_hash: stagedInline.content_hash,
						},
					}
				: {}),
		});
		// No TaskRecord exists yet, so the sidecar path comes from the preparation's own read or staged inline intent.
		const { intent, intent_ref, content_hash } = stagedInline
			? {
					intent: stagedInline.intent,
					intent_ref: { path: stagedInline.relativePath },
					content_hash: stagedInline.content_hash,
				}
			: readTaskIntent(this.cwd, taskId, preparation.intent?.path);
		if (preparation.task_record_v3?.present || preparation.task_tombstone.present)
			throw new EnrollmentRehearsalError([`task ${taskId} already has a Kernel record; read its status instead of enrolling`]);
		if (preparation.workspace.current_working !== null)
			throw new EnrollmentRehearsalError([`workspace is owned by ${preparation.workspace.current_working}; finish or stop it first`]);
		if (!preparation.intent || preparation.intent.content_hash !== content_hash)
			throw new EnrollmentRehearsalError(["TaskIntent changed during preparation; retry enroll"]);
		if (!preparation.git_base_head)
			throw new EnrollmentRehearsalError([preparation.git_error ?? "enrollment requires a committed Git HEAD"]);
		const binding = inspectSpecBinding(intent);
		if (!binding.ok) throw new EnrollmentRehearsalError([binding.message]);
		const dirt = classifySingleTaskEnrollmentDirt(this.cwd, intent_ref.path, intent);
		if (dirt.all.length > 0) throw new EnrollmentRehearsalError([formatEnrollmentDirtMessage(dirt)]);
		const projectedRisk = applyScopeRiskFloor(intent, readRiskFloor(this.cwd)).risk;
		return { preparation, intent, projectedRisk };
	}

	private prepareInlineLocalIntent(taskId: string, inlineIntent: unknown): {
		relativePath: string;
		targetPath: string;
		tmpPath: string | null;
		intent: ReturnType<typeof parseProjectTaskIntent>;
		content_hash: string;
	} | null {
		if (inlineIntent === undefined || inlineIntent === null) return null;
		const projectIntentPath = resolve(this.cwd, "docs", "plans", `${taskId}.intent.json`);
		const localPathRelative = localIntentSidecarPath(taskId);
		const localIntentPath = resolve(this.cwd, localPathRelative);
		if (existsSync(projectIntentPath) || existsSync(localIntentPath)) return null;
		if (typeof inlineIntent !== "object" || Array.isArray(inlineIntent)) {
			throw new EnrollmentRehearsalError(["inline intent must be an object"]);
		}
		const raw = inlineIntent as Record<string, unknown>;
		const acceptance = Array.isArray(raw.acceptance)
			? raw.acceptance.map((entry) => {
					if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
						const item = entry as Record<string, unknown>;
						return {
							...item,
							...(Object.hasOwn(item, "verification")
								? { verification: canonicalDescriptorBytes(expandVerificationShorthand(item.verification)) }
								: {}),
						};
					}
					return entry;
				})
			: raw.acceptance;
		const candidate = {
			...raw,
			contract: "assurance_kernel/task_intent/v1",
			task_id: taskId,
			revision: typeof raw.revision === "number" ? raw.revision : 1,
			owner: "user",
			acceptance,
		};
		const parsed = parseProjectTaskIntent(this.cwd, candidate);
		const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
		const contentHash = canonicalIntentHash(parsed);
		let tmpPath: string | null = null;
		if (!this.previewing) {
			mkdirSync(dirname(localIntentPath), { recursive: true });
			tmpPath = resolve(dirname(localIntentPath), `.${taskId}.${randomUUID()}.intent.tmp`);
			const fd = openSync(tmpPath, "wx", 0o600);
			try {
				writeFileSync(fd, serialized, "utf8");
				fsyncSync(fd);
			} finally {
				closeSync(fd);
			}
		}
		return {
			relativePath: localPathRelative,
			targetPath: localIntentPath,
			tmpPath,
			intent: parsed,
			content_hash: contentHash,
		};
	}

	private promoteStagedInlineIntent(
		staged: ReturnType<HostRuntime["prepareInlineLocalIntent"]>,
	): boolean {
		if (!staged || !staged.tmpPath) return false;
		if (existsSync(staged.targetPath)) {
			throw new EnrollmentRehearsalError([`inline intent destination already exists: ${staged.relativePath}`]);
		}
		renameSync(staged.tmpPath, staged.targetPath);
		staged.tmpPath = null;
		return true;
	}

	private cleanupStagedInlineIntent(
		staged: ReturnType<HostRuntime["prepareInlineLocalIntent"]>,
		promoted: boolean,
		removePromoted: boolean,
	): void {
		if (!staged) return;
		if (staged.tmpPath) {
			try { rmSync(staged.tmpPath, { force: true }); } catch { /* best-effort cleanup */ }
			staged.tmpPath = null;
		}
		if (removePromoted && promoted) {
			try { rmSync(staged.targetPath, { force: true }); } catch { /* best-effort cleanup */ }
		}
	}

	private async commitSliceEnrollment(
		taskId: string,
		preflight: ReturnType<HostRuntime["preflightSliceEnrollment"]>,
		confirmationRef: string,
		now: string,
		signal?: AbortSignal,
		confirmation: EnrollmentConfirmationInput = { source: "user_session" },
	) {
		const { preparation } = preflight;
		const capabilityBinding: EnrollmentCapabilityBinding = {
			task_id: taskId,
			intent_path: preparation.intent!.path,
			intent_revision: preparation.intent!.revision,
			intent_content_hash: preparation.intent!.content_hash,
			preparation_digest: preparation.digest,
			actor_id: LITERAL_USER_ACTOR_ID,
			confirmation_ref: confirmationRef,
			nonce: enrollmentNonce(),
		};
		const outcome = await enrollTask(this.cwd, this.enrollmentRegistry, {
			binding: capabilityBinding,
			confirmation,
			now,
			checkpoint: () => !signal?.aborted,
		});
		if (outcome.outcome === "cancelled") throw new NativeAuthorityError("user_cancelled", "enrollment cancelled before commit");
	}

	private buildSerialConfirmationPayload(plan: SerialInitiativePlan): NonNullable<NativeConfirmationInput["initiativeSerial"]> {
		return {
			initiativeId: plan.initiative_id,
			carrier: plan.carrier,
			planDigest: plan.plan_digest,
			queue: plan.queue.map((item) => ({ taskId: item.task_id, sliceId: item.slice_id, risk: item.risk })),
			haltedAt: plan.halted_at
				? { taskId: plan.halted_at.task_id, sliceId: plan.halted_at.slice_id, reason: plan.halted_at.reason }
				: null,
		};
	}

	/**
	 * In-place Enrollment of one validated TaskIntent in this workspace. Every
	 * refusal the Kernel can foresee is raised before the native gate opens, so
	 * the user never confirms a task that cannot commit; the Kernel then
	 * recomputes the confirmed preparation digest under its store lock.
	 */
	async enroll(taskId: string, meta: ToolMeta) {
		const now = new Date().toISOString();
		const delegation = readWorktreeDelegation(this.cwd);
		const delegated = delegation?.unattended === true;
		const entryAuthorized = Boolean(meta.entryToken);
		const allowCritical = delegated || entryAuthorized;
		const stagedInline = this.prepareInlineLocalIntent(taskId, meta.inlineIntent);
		let promotedInline = false;
		try {
			if (meta.initiativeSlug) {
				const slug = normalizeInitiativeSlug(meta.initiativeSlug);
				const workspace = realpathSync(this.cwd);
				let existing = this.ensureSerialInitiativeLoaded();
				if (existing && (existing.halted || existing.cursor >= existing.queue.length)) {
					// A finished or halted session authorizes nothing more: drop it, so this call
					// re-plans the Initiative and opens a fresh upfront confirmation gate.
					this.serialInitiative = null;
					this.persistSerialInitiative();
					existing = null;
				}
				if (existing && !delegated && (existing.delegation_lease_id || existing.request_id.startsWith("delegated_worktree:"))) {
					this.serialInitiative = null;
					this.persistSerialInitiative();
					throw new EnrollmentRehearsalError([
						"serial_initiative_delegation_revoked: delegated worktree lease is no longer active; re-enroll with interactive authority",
					]);
				}
				if (existing && !delegated && !entryAuthorized && existing.request_id.startsWith(ENTRY_TOKEN_REQUEST_PREFIX)) {
					this.serialInitiative = null;
					this.persistSerialInitiative();
					throw new EnrollmentRehearsalError([
						"serial_initiative_entry_revoked: live drive entry token is no longer active; re-enter /drive to continue",
					]);
				}
				if (existing && (existing.initiative_id !== slug || existing.workspace !== workspace)) {
					throw new EnrollmentRehearsalError([
						`serial_initiative_conflict: active serial session owns ${existing.initiative_id}; halt or finish it before starting ${slug}`,
					]);
				}
				if (existing) {
					const expected = existing.queue[existing.cursor];
					if (!expected || expected.task_id !== taskId) {
						throw new EnrollmentRehearsalError([
							`serial_initiative_order_mismatch: expected ${expected?.task_id ?? "none"}, got ${taskId}`,
						]);
					}
					const preflight = this.preflightSliceEnrollment(taskId, now, stagedInline);
					if (preflight.projectedRisk === "critical" && !allowCritical) {
						existing.halted = {
							reason: "critical_slice",
							task_id: taskId,
							detail: `critical Slice ${expected.slice_id} (${taskId}) requires explicit human confirmation`,
						};
						this.persistSerialInitiative();
						throw new EnrollmentRehearsalError([`critical_slice_requires_human: ${existing.halted.detail}`]);
					}
					if (preflight.preparation.intent!.content_hash !== expected.intent_content_hash) {
						existing.halted = {
							reason: "enrollment_refused",
							task_id: taskId,
							detail: `TaskIntent for ${taskId} changed after upfront serial Initiative confirmation`,
						};
						this.persistSerialInitiative();
						throw new EnrollmentRehearsalError([existing.halted.detail]);
					}
					if (this.previewing) return null as never;
					const confirmationRef = delegated && delegation
						? `delegated_worktree:${delegation.lease_id}`
						: this.profile.confirmationRef({
								connectionId: meta.sessionId,
								toolCallId: meta.toolCallId,
								requestId: existing.request_id,
								operation: "enroll",
								taskId,
								initiativeSlug: existing.initiative_id,
								intentRevision: preflight.preparation.intent!.revision,
								intentContentHash: preflight.preparation.intent!.content_hash,
								bindingDigest: preflight.preparation.digest,
								planDigest: existing.plan_digest,
							});
					promotedInline = this.promoteStagedInlineIntent(stagedInline);
					await this.commitSliceEnrollment(
						taskId,
						preflight,
						confirmationRef,
						now,
						meta.signal,
						delegated ? { source: "delegated_worktree" } : { source: "user_session" },
					);
					return {
						...(await this.status(taskId)),
						state: "enrolled" as const,
						task_id: taskId,
						serial_initiative: this.serialInitiativeState(),
					};
				}

				const observation = await observeInitiative(this.cwd, slug);
				const plan = planSerialInitiativeQueue(this.cwd, observation, { allowCritical });
				const untrackedRefusal = this.untrackedIntentRefusal(plan);
				if (untrackedRefusal) return untrackedRefusal;
				if (plan.queue.length === 0) {
					if (plan.halted_at?.status === "critical_stop") {
						throw new EnrollmentRehearsalError([
							`critical_slice_requires_human: critical Slice ${plan.halted_at.slice_id} (${plan.halted_at.task_id}) requires explicit single-task human confirmation`,
						]);
					}
					throw new EnrollmentRehearsalError([plan.halted_at?.reason ?? `Initiative ${slug} has no enrollable Slice`]);
				}
				const first = plan.queue[0]!;
				if (first.task_id !== taskId) {
					throw new EnrollmentRehearsalError([`serial_initiative_order_mismatch: expected ${first.task_id}, got ${taskId}`]);
				}
				const preflight = this.preflightSliceEnrollment(taskId, now, stagedInline);
				if (preflight.projectedRisk === "critical" && !allowCritical) {
					throw new EnrollmentRehearsalError([
						`critical_slice_requires_human: critical Slice ${first.slice_id} (${taskId}) requires explicit single-task human confirmation`,
					]);
				}
				let gateRequestId: string;
				let gateConfirmationRef: string;
				if (delegated && delegation) {
					if (this.previewing) return null as never;
					gateRequestId = `delegated_worktree:${delegation.lease_id}`;
					gateConfirmationRef = `delegated_worktree:${delegation.lease_id}`;
				} else if (entryAuthorized && meta.entryToken) {
					if (this.previewing) return null as never;
					gateRequestId = entryTokenRequestId(meta.entryToken);
					gateConfirmationRef = this.profile.confirmationRef({
						connectionId: meta.sessionId,
						toolCallId: meta.toolCallId,
						requestId: gateRequestId,
						operation: "enroll",
						taskId,
						initiativeSlug: plan.initiative_id,
						intentRevision: preflight.preparation.intent!.revision,
						intentContentHash: preflight.preparation.intent!.content_hash,
						bindingDigest: preflight.preparation.digest,
						planDigest: plan.plan_digest,
					});
				} else {
					this.emitGateWaitNotice("enroll", taskId);
					const gate = await this.gate("enroll", { ...meta, taskId, initiativeSlug: plan.initiative_id }, {
						risk: preflight.projectedRisk,
						intentRevision: preflight.preparation.intent!.revision,
						intentContentHash: preflight.preparation.intent!.content_hash,
						bindingDigest: preflight.preparation.digest,
						gitBaseNotice: this.buildEnrollmentGitBaseNotice(
							preflight.intent.goal,
							preflight.preparation.git_base_head,
							`serial Initiative ${plan.initiative_id}: ${plan.queue.length} slice(s)`,
						),
						initiativeSerial: this.buildSerialConfirmationPayload(plan),
					});
					gateRequestId = gate.requestId;
					gateConfirmationRef = gate.confirmation_ref;
				}
				this.serialInitiative = {
					initiative_id: plan.initiative_id,
					carrier: plan.carrier,
					workspace,
					request_id: gateRequestId,
					delegation_lease_id: delegated && delegation ? delegation.lease_id : null,
					plan_digest: plan.plan_digest,
					queue: plan.queue,
					ordered: plan.ordered,
					halted_at: plan.halted_at,
					cursor: 0,
					completed: [],
					halted: null,
				};
				try {
					promotedInline = this.promoteStagedInlineIntent(stagedInline);
					await this.commitSliceEnrollment(
						taskId,
						preflight,
						gateConfirmationRef,
						now,
						meta.signal,
						delegated ? { source: "delegated_worktree" } : { source: "user_session" },
					);
					this.persistSerialInitiative();
				} catch (error) {
					this.serialInitiative = null;
					this.persistSerialInitiative();
					throw error;
				}
				return {
					...(await this.status(taskId)),
					state: "enrolled" as const,
					task_id: taskId,
					serial_initiative: this.serialInitiativeState(),
				};
			}

			const preflight = this.preflightSliceEnrollment(taskId, now, stagedInline);
			const { preparation, intent, projectedRisk } = preflight;
			let confirmationRef: string;
			let confirmation: EnrollmentConfirmationInput = { source: "user_session" };
			if (delegated && delegation) {
				if (this.previewing) return null as never;
				confirmationRef = `delegated_worktree:${delegation.lease_id}`;
				confirmation = { source: "delegated_worktree" };
			} else if (projectedRisk === "routine" && meta.entryToken) {
				if (this.previewing) return null as never;
				confirmationRef = this.profile.confirmationRef({
					connectionId: meta.sessionId,
					toolCallId: meta.toolCallId,
					requestId: entryTokenRequestId(meta.entryToken),
					operation: "enroll",
					taskId,
					intentRevision: preparation.intent!.revision,
					intentContentHash: preparation.intent!.content_hash,
					bindingDigest: preparation.digest,
				});
			} else {
				this.emitGateWaitNotice("enroll", taskId);
				const gate = await this.gate("enroll", { ...meta, taskId }, {
					risk: intent.risk,
					intentRevision: preparation.intent!.revision,
					intentContentHash: preparation.intent!.content_hash,
					bindingDigest: preparation.digest,
					gitBaseNotice: this.buildEnrollmentGitBaseNotice(
						intent.goal,
						preparation.git_base_head,
						"implemented in this workspace",
					),
				});
				confirmationRef = gate.confirmation_ref;
			}
			promotedInline = this.promoteStagedInlineIntent(stagedInline);
			await this.commitSliceEnrollment(taskId, preflight, confirmationRef, now, meta.signal, confirmation);
			return { ...(await this.status(taskId)), state: "enrolled" as const, task_id: taskId };
		} catch (error) {
			this.cleanupStagedInlineIntent(stagedInline, promotedInline, true);
			throw error;
		} finally {
			this.cleanupStagedInlineIntent(stagedInline, promotedInline, false);
		}
	}

	async advance(taskId: string, signal?: AbortSignal, _meta?: ToolMeta, settlementDisclosure?: readonly string[]) {
		this.reconcileWorkspaceReviewRefs();
		const serialAuthorized = this.isSerialAuthorizedSlice(taskId);
		const settled = withSettleCommit(
			this.cwd,
			taskId,
			await this.withTerminalTracker(taskId, await this.coordinator.advance(taskId, { cwd: this.cwd }, signal, undefined, settlementDisclosure)),
			{ signal, sequentialInitiativeAuthorized: serialAuthorized },
		);
		return this.observeSerialSliceResult(taskId, settled);
	}

	async submitReview(taskId: string, verdictInput: unknown, meta?: ToolMeta) {
		this.reconcileWorkspaceReviewRefs();
		const serialAuthorized = this.isSerialAuthorizedSlice(taskId);
		const settled = withSettleCommit(
			this.cwd,
			taskId,
			await this.withTerminalTracker(
				taskId,
				await submitHostReview(this.reviewHost, this.coordinator, { cwd: this.cwd }, taskId, verdictInput),
			),
			{ signal: meta?.signal, sequentialInitiativeAuthorized: serialAuthorized },
		);
		return this.observeSerialSliceResult(taskId, settled);
	}

	async submitVerification(taskId: string, result: string | undefined, meta?: ToolMeta) {
		this.reconcileWorkspaceReviewRefs();
		const serialAuthorized = this.isSerialAuthorizedSlice(taskId);
		const settled = withSettleCommit(
			this.cwd,
			taskId,
			await this.withTerminalTracker(taskId, await this.coordinator.submitVerification(taskId, { cwd: this.cwd }, result)),
			{ signal: meta?.signal, sequentialInitiativeAuthorized: serialAuthorized },
		);
		return this.observeSerialSliceResult(taskId, settled);
	}

	/**
	 * Execute unblocked non-critical Initiative slices serially in place on the
	 * current branch under one upfront native confirmation, committing each settled
	 * slice to advance HEAD and halting immediately on any QA/Review/hook/dirt/critical blocker.
	 */
	async runSerialInitiative(
		initiativeId: string,
		meta: Omit<ToolMeta, "taskId"> & { taskId?: string },
		callbacks: SerialInitiativeCallbacks,
	): Promise<SerialInitiativeRunResult> {
		const slug = normalizeInitiativeSlug(initiativeId);
		const live = this.ensureSerialInitiativeLoaded();
		if (live && !live.halted && live.cursor < live.queue.length) {
			throw new EnrollmentRehearsalError([
				`serial_initiative_conflict: active serial session owns ${live.initiative_id}; halt or finish it before starting ${slug}`,
			]);
		}
		const delegation = readWorktreeDelegation(this.cwd);
		const delegated = delegation?.unattended === true;
		const entryAuthorized = Boolean(meta.entryToken);
		const allowCritical = delegated || entryAuthorized;
		const observation = callbacks.readInitiative
			? await callbacks.readInitiative(this.cwd, slug)
			: await observeInitiative(this.cwd, slug);
		const plan = planSerialInitiativeQueue(this.cwd, observation, { allowCritical });
		const remainingFrom = (completedIds: Set<string>) =>
			plan.ordered.filter((item) => item.status !== "already_settled" && !completedIds.has(item.task_id));
		const untrackedRefusal = this.untrackedIntentRefusal(plan);
		if (untrackedRefusal) return untrackedRefusal;

		if (plan.queue.length === 0) {
			if (plan.halted_at?.status === "critical_stop") {
				return {
					contract: "immune_brain/serial_initiative_result/v1",
					initiative_id: plan.initiative_id,
					carrier: plan.carrier,
					plan_digest: plan.plan_digest,
					state: "halted",
					halt_reason: "critical_slice",
					halted_task_id: plan.halted_at.task_id,
					detail: `critical Slice ${plan.halted_at.slice_id} (${plan.halted_at.task_id}) requires explicit human confirmation`,
					completed: [],
					remaining: remainingFrom(new Set()),
				};
			}
			if (plan.ordered.every((item) => item.status === "already_settled")) {
				return {
					contract: "immune_brain/serial_initiative_result/v1",
					initiative_id: plan.initiative_id,
					carrier: plan.carrier,
					plan_digest: plan.plan_digest,
					state: "completed",
					halt_reason: null,
					halted_task_id: null,
					detail: null,
					completed: [],
					remaining: [],
				};
			}
			const firstStop = plan.halted_at;
			return {
				contract: "immune_brain/serial_initiative_result/v1",
				initiative_id: plan.initiative_id,
				carrier: plan.carrier,
				plan_digest: plan.plan_digest,
				state: "halted",
				halt_reason: "enrollment_refused",
				halted_task_id: firstStop?.task_id ?? null,
				detail: firstStop?.reason ?? `Initiative ${plan.initiative_id} has no enrollable non-critical Slice`,
				completed: [],
				remaining: remainingFrom(new Set()),
			};
		}

		const firstSlice = plan.queue[0]!;
		const firstNow = new Date().toISOString();
		const workspace = realpathSync(this.cwd);
		let firstPreflight: ReturnType<HostRuntime["preflightSliceEnrollment"]>;
		try {
			firstPreflight = this.preflightSliceEnrollment(firstSlice.task_id, firstNow);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return {
				contract: "immune_brain/serial_initiative_result/v1",
				initiative_id: plan.initiative_id,
				carrier: plan.carrier,
				plan_digest: plan.plan_digest,
				state: "halted",
				halt_reason: classifyDirtyDiagnostic(detail) ? "dirty_conflict" : "enrollment_refused",
				halted_task_id: firstSlice.task_id,
				detail,
				completed: [],
				remaining: remainingFrom(new Set()),
			};
		}

		let serialRequestId: string;
		let serialConfirmationRef: string;
		if (delegated && delegation) {
			serialRequestId = `delegated_worktree:${delegation.lease_id}`;
			serialConfirmationRef = `delegated_worktree:${delegation.lease_id}`;
		} else if (entryAuthorized && meta.entryToken) {
			serialRequestId = entryTokenRequestId(meta.entryToken);
			serialConfirmationRef = this.profile.confirmationRef({
				connectionId: meta.sessionId,
				toolCallId: meta.toolCallId,
				requestId: serialRequestId,
				operation: "enroll",
				taskId: firstSlice.task_id,
				initiativeSlug: plan.initiative_id,
				intentRevision: firstPreflight.preparation.intent!.revision,
				intentContentHash: firstPreflight.preparation.intent!.content_hash,
				bindingDigest: firstPreflight.preparation.digest,
				planDigest: plan.plan_digest,
			});
		} else {
			const gate = await this.gate("enroll", { ...meta, taskId: firstSlice.task_id, initiativeSlug: plan.initiative_id }, {
				risk: firstPreflight.projectedRisk,
				intentRevision: firstPreflight.preparation.intent!.revision,
				intentContentHash: firstPreflight.preparation.intent!.content_hash,
				bindingDigest: firstPreflight.preparation.digest,
				gitBaseNotice: `Goal: ${firstPreflight.intent.goal}\nGit base: ${firstPreflight.preparation.git_base_head} (serial Initiative ${plan.initiative_id}: ${plan.queue.length} slice(s))`,
				initiativeSerial: this.buildSerialConfirmationPayload(plan),
			});
			serialRequestId = gate.requestId;
			serialConfirmationRef = gate.confirmation_ref;
		}

		const session: SerialInitiativeSession = {
			initiative_id: plan.initiative_id,
			carrier: plan.carrier,
			workspace,
			request_id: serialRequestId,
			delegation_lease_id: delegated && delegation ? delegation.lease_id : null,
			plan_digest: plan.plan_digest,
			queue: plan.queue,
			ordered: plan.ordered,
			halted_at: plan.halted_at,
			cursor: 0,
			completed: [],
			halted: null,
		};
		this.serialInitiative = session;
		this.persistSerialInitiative();

		try {
			for (let index = 0; index < plan.queue.length; index += 1) {
				const slice = plan.queue[index]!;
				if (meta.signal?.aborted) {
					session.halted = { reason: "user_cancelled", task_id: slice.task_id, detail: "cancelled before slice" };
					break;
				}
				try {
					if (index === 0) {
						await this.commitSliceEnrollment(
							slice.task_id,
							firstPreflight,
							serialConfirmationRef,
							firstNow,
							meta.signal,
							delegated ? { source: "delegated_worktree" } : { source: "user_session" },
						);
					} else {
						await this.enroll(slice.task_id, { ...meta, taskId: slice.task_id, initiativeSlug: plan.initiative_id });
					}
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					if (!session.halted) {
						session.halted = {
							reason: error instanceof NativeAuthorityError && error.reasonCode === "user_cancelled"
								? "user_cancelled"
								: detail.includes("critical_slice_requires_human")
									? "critical_slice"
									: classifyDirtyDiagnostic(detail)
										? "dirty_conflict"
										: "enrollment_refused",
							task_id: slice.task_id,
							detail,
						};
					}
					break;
				}

				const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: this.cwd, encoding: "utf8" }).trim();
				try {
					await callbacks.executeSlice(slice, { cwd: this.cwd, head });
					let stepResult = await this.advance(slice.task_id, meta.signal, { ...meta, taskId: slice.task_id }) as Record<string, unknown>;
					while (!session.halted && (stepResult.state === "review_ready" || stepResult.state === "verification_ready")) {
						if (stepResult.state === "review_ready") {
							if (!callbacks.reviewSlice) {
								session.halted = {
									reason: "review_blocked",
									task_id: slice.task_id,
									detail: `slice ${slice.task_id} requires Review`,
								};
								break;
							}
							const verdict = await callbacks.reviewSlice(slice, stepResult);
							stepResult = await this.submitReview(slice.task_id, verdict, { ...meta, taskId: slice.task_id }) as Record<string, unknown>;
						} else {
							const verification = callbacks.verifySlice ? await callbacks.verifySlice(slice, stepResult) : undefined;
							stepResult = await this.submitVerification(slice.task_id, verification, { ...meta, taskId: slice.task_id }) as Record<string, unknown>;
						}
					}
					if (!session.halted && stepResult.state !== "completed") {
						session.halted = classifySerialHaltFromResult(slice.task_id, stepResult, { haltOnRepairableRework: true }) ?? {
							reason: "review_blocked",
							task_id: slice.task_id,
							detail: `slice ended in non-terminal state ${String(stepResult.state)}`,
						};
					}
				} catch (error) {
					const detail = error instanceof Error ? error.message : String(error);
					if (!session.halted) {
						session.halted = {
							reason: error instanceof NativeAuthorityError && error.reasonCode === "user_cancelled"
								? "user_cancelled"
								: classifyDirtyDiagnostic(detail)
									? "dirty_conflict"
									: "qa_failed",
							task_id: slice.task_id,
							detail,
						};
					}
				}

				if (session.halted) break;
			}

			const completed = session.completed.map((item) => ({ ...item, paths: [...item.paths] }));
			const completedIds = new Set(completed.map((item) => item.task_id));
			const halted = session.halted
				?? (plan.halted_at
					? {
							reason: (plan.halted_at.status === "critical_stop" ? "critical_slice" : "enrollment_refused") as SerialInitiativeHaltReason,
							task_id: plan.halted_at.task_id,
							detail: plan.halted_at.status === "critical_stop"
								? `critical Slice ${plan.halted_at.slice_id} (${plan.halted_at.task_id}) requires explicit human confirmation`
								: plan.halted_at.reason,
						}
					: null);
			if (halted) {
				return {
					contract: "immune_brain/serial_initiative_result/v1",
					initiative_id: plan.initiative_id,
					carrier: plan.carrier,
					plan_digest: plan.plan_digest,
					state: "halted",
					halt_reason: halted.reason,
					halted_task_id: halted.task_id,
					detail: halted.detail,
					completed,
					remaining: remainingFrom(completedIds),
				};
			}
			return {
				contract: "immune_brain/serial_initiative_result/v1",
				initiative_id: plan.initiative_id,
				carrier: plan.carrier,
				plan_digest: plan.plan_digest,
				state: "completed",
				halt_reason: null,
				halted_task_id: null,
				detail: null,
				completed,
				remaining: [],
			};
		} finally {
			if (this.serialInitiative === session) {
				this.serialInitiative = null;
				this.persistSerialInitiative();
			}
		}
	}

	/**
	 * Post-settlement GitHub tracker projection: the same shared step the Pi Host
	 * runs, so an opted-in terminal projection no longer depends on which Host
	 * settled the task. Only a call that settled its task pays for it: the step
	 * cannot project anything from a result that reports a live obligation, so
	 * every other invocation returns untouched without reading the Kernel.
	 *
	 * Transport, never authority: the shared projection derives nothing unless the
	 * Kernel already shows a fresh claimless done/stopped task with its exact
	 * terminal tombstone, a tracker failure is reported as `tracker` alongside the
	 * authoritative result rather than as evidence or a blocker, and it never
	 * repeats the settling mutation.
	 */
	private async withTerminalTracker<T>(taskId: string, result: T): Promise<T> {
		if (result === null || typeof result !== "object") return result;
		if (!settledKernelResult(result)) return result;
		this.reconcileWorkspaceReviewRefs();
		try {
			assertTrackerWriteAllowed(this.cwd);
		} catch (error) {
			const reason = error instanceof WorktreeDelegationFenceError ? error.code : "delegation_read_failed";
			return { ...(result as object), tracker: { skipped: true, reason } } as T;
		}
		try {
			// An observation after the commit, not an authority binding: it reads
			// through the same status the Tool returns.
			const projection = await this.status(taskId);
			const tracker = await projectTerminalTrackerState({
				root: this.cwd,
				task_id: taskId,
				projection,
				tombstone: readTaskTombstone(this.cwd, taskId),
				markTerminal: (root, input) => runGithubTrackerOperation(root, { op: "mark-terminal", ...input }),
			});
			return tracker ? ({ ...(result as object), tracker } as T) : result;
		} catch {
			// The underlying Kernel mutation already committed, so a failed observation
			// is reported beside the authoritative result instead of rethrown into a
			// path a caller could read as "the mutation did not happen" and retry.
			return { ...(result as object), tracker: TRACKER_PROJECTION_FAILURE } as T;
		}
	}

	/** Enrollment opens its own gate; every other privileged operation runs in this workspace. */
	async authorize(taskId: string, operation: string, meta: ToolMeta, extra: Record<string, unknown> = {}) {
		if (operation === "enroll") return this.enroll(taskId, meta);
		return this.authorizeInRoot(taskId, operation, meta, extra);
	}

	private async authorizeInRoot(taskId: string, operation: string, meta: ToolMeta, extra: Record<string, unknown> = {}) {
		if (operation === "repair_authority_state") {
			const authority = reconcileKernelAuthority(this.cwd, taskId);
			// The workspace owner is derived from the single active run, so a claim
			// that contradicts the run index cannot exist: a settled or unowned
			// authority has nothing to repair, and any leftover retired claim file
			// is inert. A live owner is a conflict the caller must resolve.
			if (authority.state === "terminal_owner" || authority.state === "unowned")
				return repairKernelAuthority(this.cwd, taskId, authority.revision);
			if (authority.state !== "repairable_stale_claim" || authority.owner_task_id !== taskId) {
				throw new Error(authority.diagnostic ?? "authority repair requires a repairable stale claim");
			}
			return repairKernelAuthority(this.cwd, taskId, authority.revision);
		}
		if (operation === "stop") return this.stopInRoot(taskId, meta, stopReason(extra.reason));
		if (!isPrivilegedOperation(operation) && operation !== "request_authorization") throw new Error(`unsupported privileged operation ${operation}`);
		let op: PrivilegedOperation | "request_authorization" | "resolve_user_decision" | "authorize_rework" | "authorize_review_retry" | "accept_residual_risk" = operation;
		let decisionOp: { finding_id: string; resolution: string } | undefined;
		let verifierDispute: NativeConfirmationInput["verifierDispute"];
		// Set only at a replan boundary: the exits the literal user chooses between.
		let reworkExits: ReworkExitsReadiness | undefined;
		let reworkChoice: ReworkChoice | undefined;
		let reviewRetry: { review_contract_hash: string; previous_contract_hash: string | null } | undefined;
		const nextIntent = extra.next_intent ? parseProjectTaskIntent(this.cwd, extra.next_intent) : undefined;
		// The whole operation is judged against the scope it asks for (D6).
		const nextScope = nextIntent?.scope_hint;
		const diffProvider = nextScope ? nextScopeDiffProvider(nextScope) : diffSnapshotOf;
		const projection = await this.project(taskId, nextScope);
		if (projection.error || !projection.claim) throw new Error(projection.error ?? "no active backend claim");
		// Kernel projection is the sole source of authorization readiness, and the
		// derivation is the shared export both Hosts use, so it cannot drift:
		// request_authorization submits the exact operation the projection derives,
		// including the single bound user-decision resolution.
		if (operation === "request_authorization") {
			const derived = deriveAuthorizationOperation({ readiness: projection.projection.authorization });
			if ("blocked" in derived) throw new Error(derived.blocked);
			if (derived.operation === "resolve-user-decision") {
				const record = await readTaskRecordRaw(this.cwd, taskId);
				const open = (record.record?.findings ?? []).filter(
					(finding) => finding.kind === "unresolved_user_decision" && finding.status === "open",
				);
				if (open.length !== 1) throw new Error(`resolve-user-decision requires exactly one open user decision; found ${open.length}`);
				op = "resolve_user_decision";
				decisionOp = { finding_id: open[0].id, resolution: `resume after literal-user decision: ${open[0].summary}` };
				const dispute = record.record?.history.find(entry => entry.review_verifier_dispute?.decision_id === open[0].id)?.review_verifier_dispute;
				if (dispute) verifierDispute = { claim: dispute.finding.summary, trigger: dispute.finding.evidence.trigger,
					caller_chain: dispute.finding.evidence.caller_chain, counter_path: dispute.counter_path };
			} else if (derived.operation === "authorize-review-retry") {
				op = "authorize_review_retry";
				reviewRetry = projection.projection.authorization.review_retry;
				if (!reviewRetry || reviewRetry.review_contract_hash !== currentReviewContractHash()) throw new Error("Review retry contract changed");
			} else {
				op = "authorize_rework";
				reworkExits = projection.projection.authorization.exits;
			}
		}
		const priorIntent = await readTaskIntentForRecord(this.cwd, taskId);
		const now = new Date().toISOString();
		const actorId = LITERAL_USER_ACTOR_ID;
		if (op === "approve_breaking_intent_revision" && !nextIntent) throw new Error("approve_breaking_intent_revision requires next_intent");
		const isLocal = isLocalIntentPath(priorIntent.intent_ref.path);
		const nextIntentHash = nextIntent ? canonicalIntentHash(nextIntent) : undefined;
		const nextIntentRef = nextIntent
			? {
					path: isLocal
						? localIntentSidecarPath(nextIntent.task_id)
						: `docs/plans/${nextIntent.task_id}.intent.json`,
					content_hash: nextIntentHash!,
				}
			: undefined;
		const sidecar = nextIntent ? join(this.cwd, priorIntent.intent_ref.path) : undefined;
		// The snapshot carries the prior bytes; a second read would only be a
		// second source for the same fact.
		const priorLocalBytes = sidecar && isLocal ? readFileSync(sidecar) : null;
		const stagedSnapshot = sidecar && !isLocal ? captureStagedIntent(this.cwd, priorIntent.intent_ref.path) : undefined;
		const restoreStagedIntent = (): void => {
			if (stagedSnapshot) {
				restoreStagedIntentShared(this.cwd, stagedSnapshot);
				return;
			}
			if (sidecar && priorLocalBytes !== null) writeFileSync(sidecar, priorLocalBytes);
		};
		let preparedDiffHash = projection.projection.diff_hash;
		let gate: { confirmation_ref: string; reworkChoice?: ReworkChoice; verifierChoice?: NativeConfirmationResult["verifierChoice"] };
		try {
			if (sidecar && nextIntent) {
				// A gate the Kernel would refuse afterwards is never opened.
				if (op === "approve_breaking_intent_revision" && classifyIntentRevision(priorIntent.intent, nextIntent) !== "breaking")
					throw new Error("approve_breaking_intent_revision requires a breaking revision");
				writeFileSync(sidecar, `${JSON.stringify(nextIntent, null, 2)}\n`);
				if (!isLocal) {
					execFileSync("git", ["add", "--", priorIntent.intent_ref.path], { cwd: this.cwd, stdio: ["ignore", "pipe", "pipe"] });
				}
				const preparedRecord = await readTaskRecordRaw(this.cwd, taskId);
				if (!preparedRecord.record) {
					throw new NativeAuthorityError("workspace_changed", "TaskRecord changed before the breaking revision digest");
				}
				preparedDiffHash = diffProvider(this.cwd, preparedRecord.record).diff_hash;
			}
			const preparedProjection = await this.project(taskId, nextScope);
			try {
				assertProjectionBinding(projection, preparedProjection, Boolean(nextIntent));
				if (preparedProjection.projection.diff_hash !== preparedDiffHash) {
					throw new Error("workspace changed while preparing the authority digest");
				}
			} catch (error) {
				throw new NativeAuthorityError("workspace_changed", error instanceof Error ? error.message : String(error));
			}
			gate = await this.gate(operation, { ...meta, taskId }, {
				risk: projection.projection.risk,
				intentRevision: nextIntent?.revision ?? projection.projection.intent_revision,
				intentContentHash: nextIntentHash ?? projection.projection.intent_content_hash,
				bindingDigest: `${preparedDiffHash}:${nextIntentHash ?? ""}`,
				...(reworkExits ? { reworkExits } : {}),
				...(verifierDispute ? { verifierDispute } : {}),
				...(reviewRetry ? { reviewRetryNotice: reviewRetryNotice(reviewRetry) } : {}),
			});
			reworkChoice = gate.reworkChoice;
		} catch (error) {
			if (stagedSnapshot || priorLocalBytes !== null) {
				const current = await readTaskRecordRaw(this.cwd, taskId);
				if (current.record?.intent_snapshot.revision === priorIntent.intent.revision) {
					restoreStagedIntent();
				}
			}
			throw error;
		}
		if (verifierDispute) {
			if (!decisionOp || (gate.verifierChoice !== "accept_verifier_dispute" && gate.verifierChoice !== "dismiss_verifier_dispute"))
				throw new NativeAuthorityError("interaction_not_opened", "native interaction returned no verifier dispute choice");
			decisionOp.resolution = gate.verifierChoice;
		}
		if (reworkExits) {
			if (!reworkChoice) throw new NativeAuthorityError("interaction_not_opened", "native interaction returned no exit");
			// A replan is not a mutation of this operation: the user chose to revise
			// the Intent, which has its own gate. Nothing is written.
			if (reworkChoice.exit === "replan") {
				return {
					state: "replan_selected",
					task_id: taskId,
					next: "revise the Intent, then call approve_breaking_intent_revision",
				};
			}
			if (reworkChoice.exit === "accept_residual_risk") op = "accept_residual_risk";
		}
		const { registry, app } = this.authority();
		const confirmation = gate.confirmation_ref;
		let committed: ReturnType<typeof app.execute>;
		try {
			const capabilityProjection = await this.project(taskId, nextScope);
			try {
				assertProjectionBinding(projection, capabilityProjection, Boolean(nextIntent));
			} catch (error) {
				throw new NativeAuthorityError("workspace_changed", error instanceof Error ? error.message : String(error));
			}
			const operationDiffHash = capabilityProjection.projection.diff_hash;
			if (nextIntent && operationDiffHash !== preparedDiffHash) {
				throw new NativeAuthorityError("workspace_changed", "workspace changed after native confirmation");
			}
			throwIfCancelled(meta.signal);
			const capability = await mintCapability(registry, {
				authority_kind: "user",
				task_id: taskId,
				run_id: capabilityProjection.projection.run_id,
				action_kind: op,
				expected_record_hash: capabilityProjection.projection.record_revision,
				intent_revision: nextIntent?.revision ?? capabilityProjection.projection.intent_revision,
				intent_content_hash: nextIntentHash ?? capabilityProjection.projection.intent_content_hash,
				diff_hash: operationDiffHash,
				actor_id: canonicalActorId(actorId),
				now,
				confirmation_ref: confirmation,
				...(op === "authorize_review_retry" && reviewRetry ? { review_contract_hash: reviewRetry.review_contract_hash } : {}),				...(op === "approve_breaking_intent_revision" ? { next_intent: nextIntent, next_intent_ref: nextIntentRef } : {}),
				...(op === "resolve_user_decision" && decisionOp ? decisionOp : {}),
				...(op === "authorize_rework" && reworkChoice?.exit === "grant_rounds" ? { rounds: reworkChoice.rounds } : {}),
				...(op === "accept_residual_risk" && reworkChoice?.exit === "accept_residual_risk" ? { reason: reworkChoice.reason } : {}),
			});
			throwIfCancelled(meta.signal);
			const result = app.execute({
				root: this.cwd,
				task_id: taskId,
				operation: {
					op,
					capability,
					...(op === "authorize_review_retry" && reviewRetry ? { review_contract_hash: reviewRetry.review_contract_hash, intent_content_hash: projection.projection.intent_content_hash } : {}),
					actor_id: canonicalActorId(actorId),
					...(op === "approve_breaking_intent_revision" ? { next_intent: nextIntent, next_intent_ref: nextIntentRef } : {}),
					...(op === "resolve_user_decision" && decisionOp ? decisionOp : {}),
					...(op === "authorize_rework" && reworkChoice?.exit === "grant_rounds" ? { rounds: reworkChoice.rounds } : {}),
					...(op === "accept_residual_risk" && reworkChoice?.exit === "accept_residual_risk" ? { reason: reworkChoice.reason } : {}),
				} as never,
				prior_intent_token: priorIntent.token,
				reviewContractHash: currentReviewContractHash(),
				diffProvider,
				now,
			});
			committed = result;
			if (
				op === "authorize_rework" ||
				op === "accept_residual_risk" ||
				(op === "resolve_user_decision" && decisionOp?.resolution === "accept_verifier_dispute") ||
				op === "approve_breaking_intent_revision"
			) stagePlanningArtifactTransition(this.cwd, result.record);
		} catch (error) {
			if (stagedSnapshot || priorLocalBytes !== null) {
				const current = await readTaskRecordRaw(this.cwd, taskId);
				if (current.record?.intent_snapshot.revision === priorIntent.intent.revision) {
					restoreStagedIntent();
				}
			}
			throw error;
		}
		// Runs once the mutation's own try/catch has closed, so observation can never
		// roll the staged intent back or turn a committed mutation into an exception.
		return this.withTerminalTracker(taskId, committed);
	}

	/** The human exit (ADR 0045): bound to the user, the run and the record, never to the workspace. */
	private async stopInRoot(taskId: string, meta: ToolMeta, reason: string) {
		const target = readStopTarget(this.cwd, taskId);
		const gate = await this.gate("stop", { ...meta, taskId }, {
			risk: target.record.intent_snapshot.risk,
			intentRevision: target.record.intent_snapshot.revision,
			intentContentHash: target.record.intent_ref.content_hash,
			bindingDigest: target.record_revision,
		});
		throwIfCancelled(meta.signal);
		const actorId = canonicalActorId(LITERAL_USER_ACTOR_ID);
		let stopped = stopRun(this.cwd, target, { reason, actor_id: actorId, confirmation_ref: gate.confirmation_ref });
		// The run is settled from here on, so nothing below may report it as unstopped.
		try {
			this.ensureSerialInitiativeLoaded();
			if (this.serialInitiative && this.serialInitiative.queue[this.serialInitiative.cursor]?.task_id === taskId) {
				this.serialInitiative.halted = { reason: "stopped", task_id: taskId, detail: reason };
				this.persistSerialInitiative();
			}
		} catch (error) {
			const warning = `serial Initiative: ${error instanceof Error ? error.message : String(error)}`;
			stopped = { ...stopped, follow_up_warnings: [...(stopped.follow_up_warnings ?? []), warning] };
		}
		return this.withTerminalTracker(taskId, stopped);
	}

	/** Resolve the currently active task id from backend claim or workspace state, or null when idle. */
	resolveActiveTaskId(): string | null {
		try {
			const claim = readBackendClaim(this.cwd);
			if (claim?.task_id) return claim.task_id;
		} catch {
			// Fall back to workspace working pointer.
		}
		try {
			return readWorkspaceStateRaw(this.cwd).state.current_working ?? null;
		} catch {
			return null;
		}
	}

	/**
	 * Refuse a serial Initiative before its upfront confirmation when any queued
	 * Slice's tracked-path TaskIntent is not Git-tracked: each Slice Enrollment
	 * requires it, so confirming now would only stop the queue later. The runtime
	 * never stages or commits these files itself.
	 */
	private untrackedIntentRefusal(plan: SerialInitiativePlan): SerialInitiativeRunResult | null {
		const [first] = plan.untracked_intents;
		if (!first) return null;
		const paths = plan.untracked_intents.map((item) => item.path);
		return {
			contract: "immune_brain/serial_initiative_result/v1",
			initiative_id: plan.initiative_id,
			carrier: plan.carrier,
			plan_digest: plan.plan_digest,
			state: "halted",
			halt_reason: "enrollment_refused",
			halted_task_id: first.task_id,
			detail: `serial Initiative ${plan.initiative_id} has TaskIntents that are not Git-tracked: ${paths.join(", ")}; git add or commit them, then enter drive again`,
			completed: [],
			remaining: plan.ordered.filter((item) => item.status !== "already_settled"),
		};
	}

	/** Resolve the first enrollable Slice task id for an Initiative slug when task_id is omitted. */
	async resolveInitiativeFirstTaskId(initiativeSlug: string): Promise<string> {
		const slug = normalizeInitiativeSlug(initiativeSlug);
		const workspace = realpathSync(this.cwd);
		let existing = this.ensureSerialInitiativeLoaded();
		if (existing && (existing.halted || existing.cursor >= existing.queue.length)) {
			existing = null;
		}
		if (existing && existing.initiative_id === slug && existing.workspace === workspace) {
			const next = existing.queue[existing.cursor];
			if (next) return next.task_id;
		}
		const observation = await observeInitiative(this.cwd, slug);
		const plan = planSerialInitiativeQueue(this.cwd, observation, { allowCritical: true });
		if (plan.queue.length === 0) {
			if (plan.halted_at?.status === "critical_stop") {
				throw new EnrollmentRehearsalError([
					`critical_slice_requires_human: critical Slice ${plan.halted_at.slice_id} (${plan.halted_at.task_id}) requires explicit single-task human confirmation`,
				]);
			}
			throw new EnrollmentRehearsalError([plan.halted_at?.reason ?? `Initiative ${slug} has no enrollable non-critical Slice`]);
		}
		return plan.queue[0]!.task_id;
	}

	async previewAuthorization(taskId: string, operation: string, meta: ToolMeta, extra: Record<string, unknown> = {}) {
		return this.previewConfirmation(() => this.authorize(taskId, operation, meta, extra));
	}

	async previewEnrollment(taskId: string, meta: ToolMeta) {
		if (readWorktreeDelegation(this.cwd)?.unattended === true) return null;
		return this.previewConfirmation(() => this.enroll(taskId, meta));
	}
}
