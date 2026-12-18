import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CliReviewHost } from "../assurance/cli_review";
import { AssuranceCoordinator, type AssuranceCoordinatorPorts, type HostContext, projectTaskStatus } from "../assurance/coordinator";
import type { AssuranceHostPort } from "../assurance/host_port";
import { runDeterministicQa } from "../assurance/qa";
import { reconcileReviewRefs } from "../assurance/review_evidence";
import { commitPendingDeliveryBeforeComplete, type SettleCommitResult } from "../assurance/workflow_autocommit";
import { projectAssurance, type ReworkChoice, type ReworkExitsReadiness } from "../kernel/assurance_projection";
import { createMutationAuthorityRegistry, type MutationAuthorityRegistry } from "../kernel/authority_port";
import { readBackendClaim, readTaskTombstone } from "../kernel/backend_claim";
import { createCanaryApplication } from "../kernel/canary_application";
import { createEnrollmentAuthorityRegistry } from "../kernel/enrollment_authority";
import { classifySingleTaskEnrollmentDirt, formatEnrollmentDirtMessage } from "../kernel/enrollment";
import { observeTaskIntent } from "../kernel/intent";
import { readTaskRecordRaw } from "../kernel/storage";
import { inspectStorageLayout, SERIAL_INITIATIVE_STATE_RELATIVE } from "../kernel/storage_paths";
import { readWorktreeDelegation } from "../kernel/worktree_delegation";
import { normalizeInitiativeSlug, observeInitiative, planSerialInitiativeQueue, type SerialInitiativePlan, type SerialInitiativeQueueItem, type SerialInitiativeSliceStatus } from "../local_initiative";
import { ENTRY_TOKEN_REQUEST_PREFIX, evaluateNativeGate, isPrivilegedOperation, NativeAuthorityError, type NativeConfirmationInput, type NativeConfirmationPort, type NativeConfirmationResult } from "./interaction";
import { ConfirmationPreviewSignal, classifySerialHaltFromResult, diffSnapshotOf, executeOrdinaryKernelOperation, nextScopeDiffProvider, readTaskIntentForRecord, throwIfCancelled, type HostKind, type HostProbe, type HostRuntimeOptions, type HostRuntimeProfile, type SerialInitiativeCompletedSlice, type SerialInitiativeHaltReason, type SerialInitiativeSession, type SerialInitiativeSessionSummary, type ToolMeta } from "./runtime_support";

export const SERIAL_INITIATIVE_STATE_CONTRACT = "immune_brain/serial_initiative_session/v1";

const VALID_HALT_REASONS = new Set<SerialInitiativeHaltReason>([
	"qa_failed",
	"review_rework",
	"review_blocked",
	"commit_failed",
	"critical_slice",
	"dirty_conflict",
	"awaiting_user",
	"user_cancelled",
	"stopped",
	"enrollment_refused",
]);

function safeRealpath(root: string): string | null {
	try {
		return realpathSync(root);
	} catch {
		return null;
	}
}

export function serialInitiativeStatePath(root: string): string {
	return join(root, SERIAL_INITIATIVE_STATE_RELATIVE);
}

function computeSerialPlanDigest(session: Pick<SerialInitiativeSession, "initiative_id" | "carrier" | "queue">): string {
	return `sha256:${createHash("sha256")
		.update(
			JSON.stringify({
				initiative_id: session.initiative_id,
				carrier: session.carrier,
				queue: session.queue.map((item) => ({
					task_id: item.task_id,
					slice_id: item.slice_id,
					intent_path: item.intent_path,
					intent_revision: item.intent_revision,
					intent_content_hash: item.intent_content_hash,
					risk: item.risk,
				})),
			}),
		)
		.digest("hex")}`;
}

function isValidQueueItem(value: unknown, allowCritical = false): value is SerialInitiativeQueueItem {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.task_id === "string" && item.task_id.length > 0
		&& typeof item.slice_id === "string" && item.slice_id.length > 0
		&& Array.isArray(item.blocked_by) && item.blocked_by.every((b) => typeof b === "string")
		&& (item.risk === "routine" || item.risk === "material" || (allowCritical && item.risk === "critical"))
		&& typeof item.intent_path === "string" && item.intent_path.length > 0
		&& typeof item.intent_revision === "number" && Number.isInteger(item.intent_revision) && item.intent_revision >= 1
		&& typeof item.intent_content_hash === "string" && item.intent_content_hash.length > 0
	);
}

function isValidCompletedSlice(value: unknown): value is SerialInitiativeCompletedSlice {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.task_id === "string" && item.task_id.length > 0
		&& typeof item.slice_id === "string" && item.slice_id.length > 0
		&& typeof item.commit === "string" && item.commit.length > 0
		&& Array.isArray(item.paths) && item.paths.every((p) => typeof p === "string")
	);
}

function isValidSliceStatus(value: unknown): value is SerialInitiativeSliceStatus {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.task_id === "string" && item.task_id.length > 0
		&& typeof item.slice_id === "string" && item.slice_id.length > 0
		&& Array.isArray(item.blocked_by) && item.blocked_by.every((b) => typeof b === "string")
		&& typeof item.status === "string"
		&& (item.reason === null || typeof item.reason === "string")
	);
}

/**
 * Fail-closed reader for persisted upfront-confirmed serial Initiative sessions.
 * Returns null if absent, symlinked, malformed, bound to a different workspace,
 * carrying a critical slice in a queue without active delegation or entry-token
 * authorization, or failing plan_digest integrity.
 */
export function readPersistedSerialInitiative(root: string): SerialInitiativeSession | null {
	const expectedWorkspace = safeRealpath(root);
	if (!expectedWorkspace) return null;
	const filePath = serialInitiativeStatePath(root);
	let stat;
	try {
		stat = lstatSync(filePath);
	} catch {
		return null;
	}
	if (stat.isSymbolicLink() || !stat.isFile()) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(filePath, "utf8"));
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const raw = parsed as Record<string, unknown>;
	if (raw.contract !== SERIAL_INITIATIVE_STATE_CONTRACT) return null;
	if (typeof raw.initiative_id !== "string" || !raw.initiative_id) return null;
	if (raw.carrier !== "local" && raw.carrier !== "github") return null;
	const carrier: "local" | "github" = raw.carrier;
	if (typeof raw.workspace !== "string" || raw.workspace !== expectedWorkspace) return null;
	if (typeof raw.request_id !== "string" || !raw.request_id) return null;
	if (
		raw.delegation_lease_id !== undefined &&
		raw.delegation_lease_id !== null &&
		(typeof raw.delegation_lease_id !== "string" || raw.delegation_lease_id.length === 0)
	) {
		return null;
	}
	const delegationLeaseId = typeof raw.delegation_lease_id === "string" ? raw.delegation_lease_id : null;
	const isDelegatedSession = raw.request_id.startsWith("delegated_worktree:") || delegationLeaseId !== null;
	const isEntryAuthorizedSession = raw.request_id.startsWith(ENTRY_TOKEN_REQUEST_PREFIX);
	if (isDelegatedSession) {
		let activeLease: ReturnType<typeof readWorktreeDelegation> = null;
		try {
			activeLease = readWorktreeDelegation(root);
		} catch {
			return null;
		}
		if (!activeLease?.unattended) return null;
		if (delegationLeaseId !== null && activeLease.lease_id !== delegationLeaseId) return null;
		if (raw.request_id !== `delegated_worktree:${activeLease.lease_id}`) return null;
	}
	if (typeof raw.plan_digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(raw.plan_digest)) return null;
	const allowCriticalQueue = isDelegatedSession || isEntryAuthorizedSession;
	if (!Array.isArray(raw.queue) || !raw.queue.every((entry) => isValidQueueItem(entry, allowCriticalQueue))) return null;
	const sessionCandidate = {
		initiative_id: raw.initiative_id,
		carrier,
		queue: raw.queue,
	};
	if (computeSerialPlanDigest(sessionCandidate) !== raw.plan_digest) return null;
	if (typeof raw.cursor !== "number" || !Number.isInteger(raw.cursor) || raw.cursor < 0 || raw.cursor > raw.queue.length) return null;
	if (!Array.isArray(raw.completed) || !raw.completed.every(isValidCompletedSlice)) return null;
	const ordered = Array.isArray(raw.ordered) && raw.ordered.every(isValidSliceStatus)
		? raw.ordered
		: [];
	let haltedAt: SerialInitiativePlan["halted_at"] = null;
	if (raw.halted_at !== null && raw.halted_at !== undefined) {
		if (typeof raw.halted_at !== "object" || Array.isArray(raw.halted_at)) return null;
		const h = raw.halted_at as Record<string, unknown>;
		if (typeof h.task_id !== "string" || typeof h.slice_id !== "string" || typeof h.status !== "string" || typeof h.reason !== "string") {
			return null;
		}
		haltedAt = {
			task_id: h.task_id,
			slice_id: h.slice_id,
			status: h.status as SerialInitiativeSliceStatus["status"],
			reason: h.reason,
		};
	}
	let halted: SerialInitiativeSession["halted"] = null;
	if (raw.halted !== null && raw.halted !== undefined) {
		if (typeof raw.halted !== "object" || Array.isArray(raw.halted)) return null;
		const h = raw.halted as Record<string, unknown>;
		if (
			typeof h.reason !== "string"
			|| !VALID_HALT_REASONS.has(h.reason as SerialInitiativeHaltReason)
			|| typeof h.task_id !== "string"
			|| typeof h.detail !== "string"
		) {
			return null;
		}
		halted = {
			reason: h.reason as SerialInitiativeHaltReason,
			task_id: h.task_id,
			detail: h.detail,
		};
	}
	return {
		initiative_id: raw.initiative_id,
		carrier: raw.carrier,
		workspace: raw.workspace,
		request_id: raw.request_id,
		...(delegationLeaseId !== null ? { delegation_lease_id: delegationLeaseId } : {}),
		plan_digest: raw.plan_digest,
		queue: raw.queue.map((item) => ({ ...item, blocked_by: [...item.blocked_by] })),
		ordered: ordered.map((item) => ({ ...item, blocked_by: [...item.blocked_by] })),
		halted_at: haltedAt ? { ...haltedAt } : null,
		cursor: raw.cursor,
		completed: raw.completed.map((item) => ({ ...item, paths: [...item.paths] })),
		halted,
	};
}

export function writePersistedSerialInitiative(root: string, session: SerialInitiativeSession | null): void {
	const filePath = serialInitiativeStatePath(root);
	if (session === null) {
		try {
			const stat = lstatSync(filePath);
			if (!stat.isSymbolicLink() && stat.isFile()) rmSync(filePath);
		} catch {
			// Absent: nothing to clear.
		}
		return;
	}
	mkdirSync(dirname(filePath), { recursive: true });
	try {
		if (lstatSync(filePath).isSymbolicLink()) throw new Error("refusing symlinked serial initiative state file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const payload = {
		contract: SERIAL_INITIATIVE_STATE_CONTRACT,
		...session,
	};
	const tmpPath = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		renameSync(tmpPath, filePath);
	} catch (error) {
		try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup */ }
		throw error;
	}
}

/**
 * One Host's adapter runtime. Every host-neutral step — Kernel operations and
 * native gate plumbing — lives here; the adapter supplies a
 * `HostRuntimeProfile` and composes an instance.
 */
export abstract class HostRuntimeBase {
	protected readonly parentHost: HostKind;
	readonly host: AssuranceHostPort & {
		observe(event: any): void;
	};
	/** The Review port the coordinator and `submit_review` use: the CLI dispatcher (D11). */
	protected readonly reviewHost: CliReviewHost;
	readonly coordinator: AssuranceCoordinator;
	protected cwd: string;
	protected readonly options: HostRuntimeOptions;
	protected readonly env: Record<string, string | undefined>;
	protected readonly interactive: boolean;
	protected requestConfirmation?: NativeConfirmationPort;
	protected hostVersion: string | undefined;
	protected mutationRegistry: MutationAuthorityRegistry | null = null;
	protected enrollmentRegistry = createEnrollmentAuthorityRegistry();
	protected app: ReturnType<typeof createCanaryApplication> | null = null;
	/** Ephemeral serial Initiative frontier; never persisted as a second workflow store (ADR 0044 D7). */
	protected serialInitiative: SerialInitiativeSession | null = null;

	constructor(readonly profile: HostRuntimeProfile, options: HostRuntimeOptions) {
		this.cwd = options.cwd;
		this.options = options;
		this.env = options.env ?? process.env;
		this.interactive = options.interactive ?? true;
		this.parentHost = options.parentHost ?? profile.hostId;
		this.requestConfirmation = options.requestConfirmation;
		this.host = options.host ?? profile.createHost();
		this.reviewHost = new CliReviewHost(this.host, { env: this.env });
		this.coordinator = new AssuranceCoordinator({
			...this.createKernelPorts(),
			...options.ports,
			host: this.reviewHost,
			confirmationReference: this.actorConfirmationRef,
		}, options.authorityOverrides);
		this.rehydrateSerialInitiative();
	}

	/** The coordinator-facing confirmation reference: this Host's name over the exact actor. */
	protected actorConfirmationRef = ({ actorId }: { actorId: string }): string =>
		`${this.parentHost === "claude-code" ? "claude" : this.parentHost}:${actorId}`;

	observe(event: unknown): void {
		this.profile.observe(this.host, event);
	}

	/** Bind the version announced by the connected Host during the MCP handshake. */
	/**
	 * Bind the workspace this connection's next call runs in. The MCP server
	 * resolves it per tool call, so a long-lived server started from the plugin
	 * root follows the session workspace instead of its own `cwd`.
	 */
	bindWorkspace(cwd: string): void {
		this.cwd = cwd;
		this.serialInitiative = null;
		this.rehydrateSerialInitiative();
	}

	protected rehydrateSerialInitiative(): SerialInitiativeSession | null {
		this.serialInitiative = readPersistedSerialInitiative(this.cwd);
		return this.serialInitiative;
	}

	protected ensureSerialInitiativeLoaded(): SerialInitiativeSession | null {
		const workspace = safeRealpath(this.cwd);
		if (!this.serialInitiative || (workspace && this.serialInitiative.workspace !== workspace)) {
			return this.rehydrateSerialInitiative();
		}
		const session = this.serialInitiative;
		const isDelegated = Boolean(session.delegation_lease_id) || session.request_id.startsWith("delegated_worktree:");
		if (isDelegated) {
			let lease: ReturnType<typeof readWorktreeDelegation> = null;
			try {
				lease = readWorktreeDelegation(this.cwd);
			} catch {
				lease = null;
			}
			const matchesLease =
				lease?.unattended === true
				&& session.request_id === `delegated_worktree:${lease.lease_id}`
				&& (!session.delegation_lease_id || session.delegation_lease_id === lease.lease_id);
			if (!matchesLease) {
				this.serialInitiative = null;
				this.persistSerialInitiative();
				return null;
			}
		}
		return session;
	}

	protected persistSerialInitiative(): void {
		writePersistedSerialInitiative(this.cwd, this.serialInitiative);
	}

	bindHostVersion(version: string | undefined): void {
		this.hostVersion = version || undefined;
	}

	protected probeHost(): HostProbe {
		return (this.options.probeHost ?? this.profile.probeHost)(this.env, process.platform, this.hostVersion);
	}

	bindNativeConfirmation(port: NativeConfirmationPort): void {
		this.requestConfirmation = port;
	}

	async shutdown(): Promise<void> {
		this.serialInitiative = null;
		await this.coordinator.onSessionShutdown();
		this.reconcileWorkspaceReviewRefs();
	}

	protected reconcileWorkspaceReviewRefs(): void {
		try {
			this.reviewHost.reclaimStaleSnapshots(this.cwd);
			if (inspectStorageLayout(this.cwd).layout === "ready") {
				const claim = readBackendClaim(this.cwd);
				const live = claim ? new Set([claim.task_id]) : new Set<string>();
				reconcileReviewRefs(this.cwd, live);
			}
		} catch { /* Ref cleanup is transport maintenance and never blocks authority operations. */ }
	}

	/** Read-only view of the active serial Initiative session, or null. */
	serialInitiativeState(): SerialInitiativeSessionSummary | null {
		const session = this.ensureSerialInitiativeLoaded();
		if (!session) return null;
		return {
			initiative_id: session.initiative_id,
			carrier: session.carrier,
			plan_digest: session.plan_digest,
			cursor: session.cursor,
			queue_length: session.queue.length,
			completed: session.completed.map((item) => ({ ...item, paths: [...item.paths] })),
			halted: session.halted ? { ...session.halted } : null,
		};
	}

	/**
	 * The exact ports object the coordinator runs on. Public so a conformance
	 * suite can drive what production wires instead of a hand-built double: the
	 * host adapter defects that reached published plugins all lived in this
	 * object and none of them were reachable from a test while it was private.
	 */
	kernelPorts(): AssuranceCoordinatorPorts {
		return this.createKernelPorts();
	}

	protected createKernelPorts(): AssuranceCoordinatorPorts {
		return {
			host: this.reviewHost,
			confirmationReference: this.actorConfirmationRef,
			projectTask: (root, taskId) => projectAssurance(root, taskId, diffSnapshotOf),
			readTaskRecord: async (root, taskId) => readTaskRecordRaw(root, taskId),
			readTaskIntent: async (root, taskId) => readTaskIntentForRecord(root, taskId),
			runQa: (snapshot, descriptors, options) => runDeterministicQa(snapshot, descriptors, options),
			applyOrdinaryOperation: (ctx, input) => this.executeOrdinary(ctx, input),
			beforeComplete: (ctx, taskId, options) =>
				commitPendingDeliveryBeforeComplete(ctx.cwd, taskId, {
					signal: options?.signal,
					sequentialInitiativeAuthorized: this.isSerialAuthorizedSlice(taskId),
				}),
		};
	}

	protected authority() {
		this.mutationRegistry ??= createMutationAuthorityRegistry();
		this.app ??= createCanaryApplication(this.mutationRegistry);
		return { registry: this.mutationRegistry, app: this.app };
	}

	/** ADR 0025: every privileged operation opens this Host's native gate; no entry token stands in for it. */
	protected async confirm(input: NativeConfirmationInput, meta: ToolMeta): Promise<NativeConfirmationResult> {
		if (!this.requestConfirmation)
			throw new NativeAuthorityError("interaction_not_opened", "native confirmation port is unavailable");
		return this.requestConfirmation({
			...input,
			...(meta.admissionId ? { admissionId: meta.admissionId } : {}),
			...(meta.workspace ? { workspace: meta.workspace } : {}),
		});
	}

	protected async gate(operation: string, meta: ToolMeta, binding: {
		risk?: string;
		intentRevision?: number;
		intentContentHash?: string;
		bindingDigest?: string;
		gitBaseNotice?: string;
		reworkExits?: ReworkExitsReadiness;
		verifierDispute?: NativeConfirmationInput["verifierDispute"];
		reviewRetryNotice?: string;
		initiativeSerial?: NativeConfirmationInput["initiativeSerial"];
	} = {}): Promise<{ requestId: string; confirmation_ref: string; reworkChoice?: ReworkChoice; verifierChoice?: NativeConfirmationResult["verifierChoice"] }> {
		throwIfCancelled(meta.signal);
		const probe = this.probeHost();
		if (!probe.ok) throw new NativeAuthorityError("unsupported_host", probe.reason);
		const interactive = meta.interactive ?? this.interactive;
		if (!interactive) throw new NativeAuthorityError("unsupported_host", "interactive MCP elicitation is unavailable");
		if (!isPrivilegedOperation(operation)) throw new Error(`unsupported native operation ${operation}`);
		// The text is table-owned; only the form (a thrown native error rather than
		// a returned envelope) is this Host's.
		const result = await this.confirm({ operation, taskId: meta.taskId, toolCallId: meta.toolCallId, signal: meta.signal, ...binding }, meta);
		throwIfCancelled(meta.signal);
		const gate = evaluateNativeGate({ operation, interactive, decision: result.decision });
		if (!gate.ok) throw gate.error;
		const { reworkExits: _exits, verifierDispute: _dispute, initiativeSerial, ...refBinding } = binding;
		return {
			requestId: result.requestId,
			confirmation_ref: this.profile.confirmationRef({
				connectionId: meta.sessionId,
				toolCallId: meta.toolCallId,
				requestId: result.requestId,
				operation,
				taskId: meta.taskId,
				...(initiativeSerial ? { initiativeSlug: initiativeSerial.initiativeId, planDigest: initiativeSerial.planDigest } : {}),
				...refBinding,
			}),
			...(result.reworkChoice ? { reworkChoice: result.reworkChoice } : {}),
			...(result.verifierChoice ? { verifierChoice: result.verifierChoice } : {}),
		};
	}

	/** The status Tool: readable with unstaged in-scope paths, which come back as a warning. */
	async status(taskId: string, nextScope?: readonly string[]) {
		return nextScope ? this.project(taskId, nextScope) : projectTaskStatus(this.cwd, taskId);
	}

	/** Read-only check whether a task already owns an active record or terminal tombstone. */
	hasTaskRecordOrTombstone(taskId: string): boolean {
		return Boolean(readTaskRecordRaw(this.cwd, taskId).record || readTaskTombstone(this.cwd, taskId));
	}

	/**
	 * Zero-write Enrollment conflict preflight for status({ task_id | initiative_slug }).
	 * Surfaces exact in-scope dirt blockers before code exploration without mutating `.imm/state/`.
	 */
	async preflightEnrollmentBlockers(options: { taskId?: string; initiativeSlug?: string }): Promise<string[]> {
		const cwd = this.cwd;
		if (readBackendClaim(cwd) !== null) return [];
		const explicitTaskId = options.taskId?.trim() ?? "";
		const initiativeSlug = options.initiativeSlug?.trim() ?? "";
		let targetTaskId = explicitTaskId;
		if (!targetTaskId && initiativeSlug) {
			try {
				const slug = normalizeInitiativeSlug(initiativeSlug);
				const observation = await observeInitiative(cwd, slug);
				const plan = planSerialInitiativeQueue(cwd, observation, { allowCritical: true });
				targetTaskId = plan.queue[0]?.task_id ?? plan.halted_at?.task_id ?? "";
				if (!targetTaskId) return [];
			} catch (error) {
				return [error instanceof Error ? error.message : String(error)];
			}
		}
		if (!targetTaskId) return [];
		if (Boolean(readTaskRecordRaw(cwd, targetTaskId).record || readTaskTombstone(cwd, targetTaskId))) return [];
		let candidate: ReturnType<typeof observeTaskIntent>;
		try {
			candidate = observeTaskIntent(cwd, targetTaskId);
		} catch (error) {
			if (initiativeSlug && !explicitTaskId) {
				return [error instanceof Error ? error.message : String(error)];
			}
			return [];
		}
		const classified = classifySingleTaskEnrollmentDirt(cwd, candidate.intent_ref.path, candidate.intent);
		return classified.all.length > 0 ? [formatEnrollmentDirtMessage(classified)] : [];
	}

	/** The refusing projection every mutation and authorization is bound to. */
	protected async project(taskId: string, nextScope?: readonly string[]) {
		return projectAssurance(this.cwd, taskId, nextScope ? nextScopeDiffProvider(nextScope) : diffSnapshotOf);
	}

	protected isSerialAuthorizedSlice(taskId: string): boolean {
		const session = this.ensureSerialInitiativeLoaded();
		if (!session || session.halted) return false;
		const current = session.queue[session.cursor];
		return current?.task_id === taskId;
	}

	protected observeSerialSliceResult<T>(taskId: string, result: T): T {
		const session = this.ensureSerialInitiativeLoaded();
		if (!session || result === null || typeof result !== "object") return result;
		const current = session.queue[session.cursor];
		if (current?.task_id !== taskId) return result;

		const recordObj = result as Record<string, unknown>;
		const lifecycle = (recordObj.record as { lifecycle?: unknown } | undefined)?.lifecycle;
		if (recordObj.state === "completed" || lifecycle === "done") {
			const settle = recordObj.settle_commit as SettleCommitResult | undefined;
			if (!settle || !settle.committed) {
				session.halted = {
					reason: "commit_failed",
					task_id: taskId,
					detail: settle && !settle.committed ? settle.reason : "serial Initiative slice did not create a settle commit",
				};
			} else {
				session.completed.push({
					task_id: current.task_id,
					slice_id: current.slice_id,
					commit: settle.commit,
					paths: [...settle.paths],
				});
				session.cursor += 1;
				if (session.cursor === session.queue.length && session.halted_at) {
					session.halted = {
						reason: session.halted_at.status === "critical_stop" ? "critical_slice" : "enrollment_refused",
						task_id: session.halted_at.task_id,
						detail: session.halted_at.status === "critical_stop"
							? `critical Slice ${session.halted_at.slice_id} (${session.halted_at.task_id}) requires explicit human confirmation`
							: session.halted_at.reason,
					};
				}
			}
			this.persistSerialInitiative();
		} else {
			let escalatedFindings = false;
			if (recordObj.state === "rework") {
				try {
					// Coordinator rework results omit task_state; inspect the committed record for open escalations.
					const stored = readTaskRecordRaw(this.cwd, taskId).record;
					escalatedFindings = Boolean(stored?.findings.some(
						(finding) => finding.status === "open"
							&& (finding.kind === "replan_required" || finding.kind === "unresolved_user_decision"),
					));
				} catch {
					escalatedFindings = true;
				}
			}
			const halt = classifySerialHaltFromResult(taskId, recordObj, { escalatedFindings });
			if (halt) {
				session.halted = halt;
				this.persistSerialInitiative();
			}
		}
		return { ...recordObj, serial_initiative: this.serialInitiativeState() } as T;
	}

	async reviseIntent(taskId: string, nextIntent: unknown) {
		return this.executeOrdinary({ cwd: this.cwd }, {
			taskId,
			operation: { op: "revise_intent", next_intent: nextIntent, actor_id: "executor" },
		});
	}

	/**
	 * Ordinary Kernel operation, not a privileged one: canary_application builds
	 * the action without a capability and the Pi Host lists resolve_finding in
	 * its ordinary KERNEL_OPERATIONS. The reducer owns every precondition, so
	 * this port reads no findings and tests no kind.
	 */
	async resolveFinding(taskId: string, findingId: string) {
		return this.executeOrdinary({ cwd: this.cwd }, {
			taskId,
			operation: { op: "resolve_finding", finding_id: findingId, actor_id: "executor" },
		});
	}

	/**
	 * Ordinary Kernel operation, not a privileged one: the actor cannot assert a
	 * refutation, it can only bind a fresh passing QA attestation the Kernel
	 * already validated. The reducer owns every precondition.
	 */
	async refuteFinding(taskId: string, findingId: string, attestationId: string) {
		return this.executeOrdinary({ cwd: this.cwd }, {
			taskId,
			operation: {
				op: "refute_finding",
				finding_id: findingId,
				attestation_id: attestationId,
				actor_id: "executor",
			},
		});
	}

	protected async executeOrdinary(ctx: HostContext, input: { taskId: string; operation: { op: string; actor_id: string; next_intent?: unknown; finding_id?: string; attestation_id?: string; finding?: { id: string; kind: "blocking" | "advisory" | "unresolved_user_decision"; acceptance_id: string | null; summary: string } } }) {
		const { app } = await this.authority();
		return executeOrdinaryKernelOperation({ root: ctx.cwd, taskId: input.taskId, operation: input.operation, app });
	}

	/**
	 * Build the exact native-gate input without accepting, declining or applying
	 * the operation. Hook-based Hosts use this instead of running a second,
	 * deliberately-cancelled authorization implementation. Breaking revisions
	 * still roll their staged sidecar back in the ordinary gate error path.
	 *
	 * It swaps the instance's confirmation port for the duration of `run`, so it
	 * is only safe on a runtime that serves one call at a time (the Hook builds a
	 * fresh one per preview); concurrent calls on a shared instance are refused.
	 */
	protected previewing = false;

	protected async previewConfirmation(run: () => Promise<unknown>): Promise<NativeConfirmationInput | null> {
		if (this.previewing) throw new Error("a confirmation preview is already running on this runtime");
		this.previewing = true;
		const previous = this.requestConfirmation;
		this.requestConfirmation = async (input) => { throw new ConfirmationPreviewSignal(input); };
		try {
			await run();
			return null;
		} catch (error) {
			if (error instanceof ConfirmationPreviewSignal) return error.input;
			throw error;
		} finally {
			this.requestConfirmation = previous;
			this.previewing = false;
		}
	}
}
