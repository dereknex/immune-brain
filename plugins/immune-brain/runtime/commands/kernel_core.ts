import type { JournalEntry, JournalReasonCode, TaskPhase } from "../kernel";
import { KernelStoreSecurityError, readSecureProjectFile, readTaskRecordRaw, readWorkspaceStateRaw } from "../kernel";
import { deriveAssuranceAuthorization } from "../kernel/assurance_projection";
import { readBackendClaim } from "../kernel/backend_claim";
import { projectTask, resolveProjectedRisk } from "../kernel/completion";
import { canonicalIntentHash, parseProjectTaskIntent } from "../kernel/intent";
import { floorMatchingScopeEntries, floorScopePrefixes, readRiskFloor } from "../kernel/risk_floor";
import { currentRunId, localRunId, readAuditTaskPair, readSettledRunEvidence } from "../kernel/storage";
import { auditEvidencePaths, auditRunRecordPath, inspectStorageLayout } from "../kernel/storage_paths";
import type { TaskIntentV1, TaskRecord, TaskRecordV3, TaskRisk } from "../kernel/types";
import { isLiveTaskRecordContract } from "../kernel/types";
import { isNonDeliveryPath, taskCommitRevisionIdentity, taskDeliveryIdentity, taskPathMatchesScope, taskStatusIdentity } from "../workspace_scope";
import {
	buildDelegationProjection,
	buildInspectDiagnostics,
	classifyInspectVerdict,
	evaluateBaseRiskFloorCoverage,
	extractAuthoritySource,
	formatProofRef,
	inspectDirtyWorktreePaths,
	readHeadSha,
	readWorktreeRunMetadata,
	type InspectExpect,
	type InspectRunSummary,
} from "../kernel/inspect_projection";
import type { RiskFloor } from "../kernel/risk_floor";
import { WorktreeDelegationFenceError, type WorktreeDelegationSummary } from "../kernel/worktree_delegation";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

export interface KernelCommandResult {
	stdout: string;
	stderr: string;
	returncode: number;
}

export interface KernelExecution {
	result: KernelCommandResult;
	journal: Omit<JournalEntry, "contract" | "timestamp">;
}

export function jsonResult(payload: unknown, returncode = 0): KernelCommandResult {
	return {
		stdout: `${JSON.stringify(payload, null, 2)}\n`,
		stderr: "",
		returncode,
	};
}

export function errorResult(code: string, message: string, returncode: number): KernelCommandResult {
	return jsonResult({ error: { code, message } }, returncode);
}

export function journalFor(
	command: string,
	phase: TaskPhase | null,
	result: JournalEntry["result"],
	reasonCode: JournalReasonCode,
	taskId: string | null,
	recoveryHint: string | null,
	userIntervention = false,
): Omit<JournalEntry, "contract" | "timestamp"> {
	return {
		task_id: taskId,
		command,
		entry_phase: phase,
		result,
		reason_code: reasonCode,
		recovery_hint: recoveryHint,
		planner_reentry: false,
		user_intervention: userIntervention,
	};
}

export function sourceFailure(command: string, error: unknown): KernelExecution {
	if (error instanceof WorktreeDelegationFenceError) {
		return {
			result: errorResult(error.code, error.message, 1),
			journal: journalFor(
				command,
				null,
				"rejected",
				"source_invalid",
				null,
				"Repair or re-grant the worktree delegation lease from the host before retrying.",
			),
		};
	}
	const message = error instanceof Error ? error.message : String(error);
	const code: JournalReasonCode = message.startsWith("source_missing:")
		? "source_missing"
		: error instanceof KernelStoreSecurityError
			? "source_invalid"
			: "source_read_failed";
	return {
		result: errorResult(code, message, 1),
		journal: journalFor(
			command,
			null,
			"rejected",
			code,
			null,
			"Resolve the reported storage or legacy-reader condition before retrying.",
		),
	};
}

/**
 * `status --json` is strictly read-only and reports layout facts plus Kernel
 * ownership facts. It never projects the archived v3 Ledger as current
 * authority; `audit --legacy` is the only legacy reader.
 */
export function runStatus(root: string): KernelExecution {
	try {
		const layout = inspectStorageLayout(root);
		const claim = readBackendClaim(root);
		const workspace = readWorkspaceOwner(root);
		return {
			result: jsonResult({
				contract: "assurance_kernel/status/v1",
				layout,
				kernel: {
					claim: claim
						? {
								task_id: claim.task_id,
								lifecycle_status: claim.lifecycle_status,
							}
						: null,
					workspace: { current_working: workspace },
				},
			}),
			journal: journalFor(
				"status",
				null,
				layout.layout === "ready" || layout.layout === "migration_uncommitted" ? "ok" : "escalated",
				layout.layout === "ready" ? "command_ok" : "source_invalid",
				null,
				layout.reason,
			),
		};
	} catch (error) {
		return sourceFailure("status", error);
	}
}

export const UNOBSERVABLE = {
	capability: "unobservable",
	rehearsal: "unobservable",
	cas_holder: "unobservable",
} as const;

export const RISK_ORDER: Record<TaskRisk, number> = {
	routine: 0,
	material: 1,
	critical: 2,
};

export function readWorkspaceOwner(root: string): string | null {
	try {
		return readWorkspaceStateRaw(root).state.current_working;
	} catch {
		return null;
	}
}

/**
 * `inspect --json` is a read-only Inspect Projection. It never journals,
 * never takes a Kernel store lock, and never becomes authority.
 */
export interface InspectTarget {
	task_id: string | null;
	run_id: string | null;
	base_ref?: string | null;
	expect?: InspectExpect;
}

function summarizeInactiveRun(
	root: string,
	taskId: string | null,
	runId: string | null,
	floor: RiskFloor,
): { run: InspectRunSummary | null; record: TaskRecordV3 | TaskRecord | null; extraUnmetReasons: string[] } {
	const meta = readWorktreeRunMetadata(root, taskId, runId);
	if (!meta) return { run: null, record: null, extraUnmetReasons: [] };
	const record = meta.record;
	const extraUnmetReasons: string[] = [];
	const proofDiffHash = record?.attestations?.at(-1)?.diff_hash ?? null;
	let changedPaths: string[] = [];
	let proofValid = false;
	if (meta.state === "done") {
		try {
			const evidence = readSettledRunEvidence(root, meta.task_id, meta.run_id);
			proofValid = Boolean(evidence && evidence.lifecycle === "done" && evidence.proof.terminal_lifecycle === "done");
			if (!proofValid) {
				extraUnmetReasons.push("terminal_proof_invalid");
			}
		} catch {
			extraUnmetReasons.push(meta.terminal_proof_json === null ? "terminal_proof_missing" : "terminal_proof_invalid");
		}
	}
	const headSha = readHeadSha(root);
	const dirty = inspectDirtyWorktreePaths(root);
	let matchesCheckout = false;
	const liveRecord = record && isLiveTaskRecordContract(record.contract) ? (record as TaskRecord) : null;
	if (
		proofValid &&
		liveRecord &&
		liveRecord.git_base_head &&
		proofDiffHash !== null
	) {
		if (dirty.dirty) {
			extraUnmetReasons.push(dirty.status_error ? "worktree_status_unreadable" : "dirty_working_tree");
		} else if (!headSha) {
			extraUnmetReasons.push("settled_proof_hash_mismatch");
		} else {
			try {
				const commitIdentity = taskCommitRevisionIdentity(
					root,
					liveRecord.intent_snapshot.scope_hint,
					liveRecord.git_base_head,
					headSha,
				);
				changedPaths = commitIdentity.changed_paths;
				if (commitIdentity.diff_hash === proofDiffHash) {
					matchesCheckout = true;
				} else {
					extraUnmetReasons.push("settled_proof_hash_mismatch");
				}
			} catch {
				extraUnmetReasons.push("settled_proof_hash_mismatch");
			}
		}
	} else if (proofValid && liveRecord && proofDiffHash === null) {
		extraUnmetReasons.push("settled_proof_hash_mismatch");
	}
	const riskClass = record?.intent_snapshot
		? resolveProjectedRisk(record.intent_snapshot, changedPaths, floor)
		: null;
	const settled = meta.state === "done" && proofValid && matchesCheckout;
	return {
		run: {
			task_id: meta.task_id,
			run_id: meta.run_id,
			status: meta.state,
			settled,
			risk_class: riskClass,
			intent_hash: record?.intent_ref?.content_hash ?? meta.intent_content_hash ?? null,
			head_sha: settled ? headSha : null,
			diff_hash: proofDiffHash,
			proof_ref: formatProofRef(root, meta.task_id, meta.run_id, meta.terminal_proof_json),
			authority_source: extractAuthoritySource(record),
		},
		record,
		extraUnmetReasons,
	};
}

export function runInspect(
	root: string,
	target: InspectTarget = { task_id: null, run_id: null, base_ref: null, expect: "run" },
): KernelExecution {
	try {
		const expectMode: InspectExpect = target.expect ?? "run";
		const layout = inspectStorageLayout(root);
		const claim = readBackendClaim(root);
		const workspace = readWorkspaceOwner(root);
		const delegation = buildDelegationProjection(root);
		const kernel = {
			claim: claim
				? {
						task_id: claim.task_id,
						lifecycle_status: claim.lifecycle_status,
					}
				: null,
			workspace: { current_working: workspace },
		};
		const floor = readRiskFloor(root);
		const riskFloor = evaluateBaseRiskFloorCoverage(root, target.base_ref ?? null, floor);
		const idleRisk = {
			declared: null as TaskRisk | null,
			resolved: null as TaskRisk | null,
			floor_prefixes: floorScopePrefixes(floor),
			floor_invalid: floor.invalid,
			floor_applied: false,
			matching_scope_entries: [] as string[],
			routine_classes: null as string[] | null,
			outside_routine_allowlist: [] as string[],
		};
		const ok = layout.layout === "ready" || layout.layout === "migration_uncommitted";
		// A named task without an active claim, or an explicit run, reads settled
		// audit evidence: read-only, lock-free, journal-free (BR-DEC-5).
		if (target.task_id !== null && (target.run_id !== null || !claim || claim.task_id !== target.task_id))
			return runInspectAudit(root, target.task_id, target.run_id, {
				layout,
				kernel,
				risk: idleRisk,
				floor,
				delegation,
				riskFloor,
				expect: expectMode,
			});
		if (!claim || !ok || layout.layout !== "ready") {
			const inactive = ok
				? summarizeInactiveRun(root, target.task_id, target.run_id, floor)
				: { run: null, record: null, extraUnmetReasons: [] };
			const diagnostics = buildInspectDiagnostics({
				expect: expectMode,
				delegation,
				run: inactive.run,
				record: inactive.record,
				riskFloor,
			});
			const unmetReasons = [...new Set([...diagnostics.unmet_reasons, ...inactive.extraUnmetReasons])];
			const verdict = classifyInspectVerdict(unmetReasons, null);
			const feedback = unmetReasons.length > 0 && diagnostics.feedback
				? { ...diagnostics.feedback, reasons: unmetReasons }
				: unmetReasons.length > 0
					? {
							status: "rework_required" as const,
							reasons: unmetReasons,
							summary: `Unmet obligations: ${unmetReasons.join(", ")}`,
							next_obligation: null,
							scope_drift_paths: [],
							failed_qa: [],
							blocking_findings: [],
							uncovered_paths: riskFloor.uncovered_paths,
						}
					: null;
			return {
				result: jsonResult({
					contract: "assurance_kernel/inspect/v1",
					expect: expectMode,
					verdict,
					layout,
					kernel,
					delegation,
					run: inactive.run,
					risk_floor: riskFloor,
					unmet_reasons: unmetReasons,
					feedback,
					assurance: null,
					risk: idleRisk,
					unobservable: UNOBSERVABLE,
				}),
				journal: journalFor(
					"inspect",
					null,
					ok ? "ok" : "escalated",
					layout.layout === "ready" ? "command_ok" : "source_invalid",
					null,
					layout.reason,
				),
			};
		}
		let recordRead: ReturnType<typeof readTaskRecordRaw>;
		try {
			recordRead = readTaskRecordRaw(root, claim.task_id);
		} catch (error) {
			return sourceFailure("inspect", error);
		}
		if (!recordRead.record) {
			return {
				result: errorResult(
					"source_read_failed",
					`task ${claim.task_id} has no TaskRecord`,
					1,
				),
				journal: journalFor(
					"inspect",
					null,
					"rejected",
					"source_read_failed",
					claim.task_id,
					"Resolve the claimed TaskRecord before retrying inspect.",
				),
			};
		}
		const record = recordRead.record;
		let declared: TaskRisk;
		let intent: TaskIntentV1;
		try {
			const raw = JSON.parse(
				readSecureProjectFile(root, record.intent_ref.path),
			) as { risk?: unknown };
			if (raw.risk !== "routine" && raw.risk !== "material" && raw.risk !== "critical")
				throw new Error(`intent.risk is unreadable for ${claim.task_id}`);
			declared = raw.risk;
			intent = parseProjectTaskIntent(root, raw, record.intent_snapshot);
			if (canonicalIntentHash(intent) !== record.intent_ref.content_hash)
				throw new Error("TaskIntent sidecar does not match TaskRecord content hash");
		} catch (error) {
			return sourceFailure("inspect", error);
		}
		const workspaceState = readWorkspaceStateRaw(root);
		let identity: { diff_hash: string; changed_paths: string[] };
		let outOfScopePaths: string[] = [];
		let unstagedPaths: string[] = [];
		try {
			identity = taskDeliveryIdentity(root, record);
		} catch (deliveryError) {
			try {
				const fallback = taskStatusIdentity(root, record);
				identity = fallback;
				outOfScopePaths = fallback.out_of_scope_paths;
				unstagedPaths = fallback.unstaged_scope_paths;
				if (outOfScopePaths.length === 0 && unstagedPaths.length === 0) {
					outOfScopePaths = [deliveryError instanceof Error ? deliveryError.message : String(deliveryError)];
				}
			} catch {
				return sourceFailure("inspect", deliveryError);
			}
		}
		const diffHash = identity.diff_hash;
		const changedPaths = identity.changed_paths;
		const outsideIntentScope = changedPaths.filter(
			(p) => !isNonDeliveryPath(p) && !taskPathMatchesScope(p, intent.scope_hint),
		);
		if (outsideIntentScope.length > 0) {
			outOfScopePaths = [...new Set([...outOfScopePaths, ...outsideIntentScope])].sort();
		}
		const decision = projectTask(intent, record, diffHash, record.intent_ref.content_hash, changedPaths, floor);
		const openUserDecisions = record.findings.filter(
			(finding) => finding.kind === "unresolved_user_decision" && finding.status === "open",
		);
		const openUserDecisionCount = openUserDecisions.length;
		const resolved = resolveProjectedRisk(intent, changedPaths, floor);
		const activeMeta = readWorktreeRunMetadata(root, claim.task_id, null);
		const activeRunSummary: InspectRunSummary = {
			task_id: claim.task_id,
			run_id: activeMeta?.run_id ?? (localRunId(root, claim.task_id) ?? claim.task_id),
			status: record.lifecycle,
			settled: false,
			risk_class: resolved,
			intent_hash: record.intent_ref.content_hash,
			head_sha: readHeadSha(root),
			diff_hash: diffHash,
			proof_ref: null,
			authority_source: extractAuthoritySource(record),
		};
		const diagnostics = buildInspectDiagnostics({
			expect: expectMode,
			delegation,
			run: activeRunSummary,
			record,
			riskFloor,
			nextObligation: decision.next_obligation,
			missingAcceptanceIds: decision.missing_acceptance_ids,
			missingApprovalKinds: decision.missing_approval_kinds,
			staleAttestationIds: decision.stale_attestation_ids,
			blockingFindingIds: decision.blocking_finding_ids,
			replanRequiredIds: decision.replan_required_ids,
			independenceViolations: decision.independence_violations,
			openUserDecisionCount,
			outOfScopePaths,
			unstagedPaths,
		});
		const verdict = classifyInspectVerdict(diagnostics.unmet_reasons, decision.next_obligation);
		return {
			result: jsonResult({
				contract: "assurance_kernel/inspect/v1",
				expect: expectMode,
				verdict,
				layout,
				kernel,
				delegation,
				run: activeRunSummary,
				risk_floor: riskFloor,
				unmet_reasons: diagnostics.unmet_reasons,
				feedback: diagnostics.feedback,
				assurance: {
					contract: "assurance_kernel/assurance_projection/v1",
					task_id: claim.task_id,
					error: null,
					claim: kernel.claim,
					projection: {
						record_revision: recordRead.revision,
						workspace_revision: workspaceState.revision,
						intent_revision: intent.revision,
						intent_content_hash: record.intent_ref.content_hash,
						diff_hash: diffHash,
						lifecycle: record.lifecycle,
						artifact_state: record.artifact_state,
						risk: resolved,
						next_obligation: decision.next_obligation,
						fresh_acceptance_ids: decision.fresh_acceptance_ids,
						missing_acceptance_ids: decision.missing_acceptance_ids,
						stale_attestation_ids: decision.stale_attestation_ids,
						fresh_approval_kinds: [],
						missing_approval_kinds: decision.missing_approval_kinds,
						blocking_finding_ids: decision.blocking_finding_ids,
						unresolved_user_decision_ids: decision.unresolved_user_decision_ids,
						replan_required_ids: decision.replan_required_ids,
						independence_violations: decision.independence_violations,
						open_user_decision_count: openUserDecisionCount,
						unresolved_user_decisions: openUserDecisions.map((finding) => ({
							id: finding.id,
							summary: finding.summary,
							acceptance_id: finding.acceptance_id ?? null,
						})),
						completion_ready: decision.complete,
						authorization: deriveAssuranceAuthorization({
							next_obligation: decision.next_obligation,
							open_user_decision_count: openUserDecisionCount,
						}),
					},
				},
				risk: {
					declared,
					resolved,
					floor_prefixes: floorScopePrefixes(floor),
					floor_invalid: floor.invalid,
					floor_applied: RISK_ORDER[resolved] > RISK_ORDER[declared],
					matching_scope_entries: floorMatchingScopeEntries(intent.scope_hint, floor),
					routine_classes: null as string[] | null,
					outside_routine_allowlist: [] as string[],
				},
				unobservable: UNOBSERVABLE,
				...(target.task_id !== null ? { audit: null } : {}),
			}),
			journal: journalFor("inspect", null, "ok", "command_ok", claim.task_id, null),
		};
	} catch (error) {
		return sourceFailure("inspect", error);
	}
}

export const RUN_ID_PATTERN = /^run-[A-Za-z0-9-]+$/;

/**
 * Settled audit verification for `inspect --task <id> [--run <run-id>]`.
 * The run is the explicit `--run`, else the local terminal run when the store
 * already exists (never created here), else the single run directory the audit
 * tree holds. `readAuditTaskPair` validates `.imm/audit/` pairs first; when
 * absent (`audit_export: "local"` default), read-only SQLite fallback answers
 * through `readSettledRunEvidence`.
 */
export function runInspectAudit(
	root: string,
	taskId: string,
	explicitRunId: string | null,
	base: {
		layout: unknown;
		kernel: unknown;
		risk: unknown;
		floor?: RiskFloor;
		delegation?: WorktreeDelegationSummary;
		riskFloor?: ReturnType<typeof evaluateBaseRiskFloorCoverage>;
		expect?: InspectExpect;
	},
): KernelExecution {
	const expectMode: InspectExpect = base.expect ?? "run";
	const failure = (code: string, message: string): KernelExecution => ({
		result: errorResult(code, message, 1),
		journal: journalFor("inspect", null, "rejected", "source_invalid", taskId, null),
	});
	const floor = base.floor ?? readRiskFloor(root);
	const delegation = base.delegation ?? buildDelegationProjection(root);
	const riskFloor = base.riskFloor ?? evaluateBaseRiskFloorCoverage(root, null, floor);
	let runId = explicitRunId;
	if (runId === null) {
		try {
			const local = localRunId(root, taskId);
			if (local !== null && local !== currentRunId(root, taskId)) runId = local;
		} catch {
			runId = null;
		}
	}
	let pair: ReturnType<typeof readAuditTaskPair>;
	try {
		pair = readAuditTaskPair(root, taskId, runId ?? undefined);
	} catch (error) {
		return failure("task_audit_invalid", error instanceof Error ? error.message : String(error));
	}
	if (pair) {
		const recordPath = runId !== null ? auditRunRecordPath(taskId, runId) : auditEvidencePaths(root, taskId).record;
		const auditDir = dirname(recordPath);
		const dirName = auditDir.slice(auditDir.lastIndexOf("/") + 1);
		const record = pair.record as {
			lifecycle?: string;
			phase?: string;
			intent_ref?: { content_hash?: string };
			confirmation_source?: string;
			authority_source?: string;
			intent_snapshot?: TaskIntentV1;
			attestations?: Array<{ diff_hash?: string }>;
		};
		const resolvedRunId = runId ?? (RUN_ID_PATTERN.test(dirName) ? dirName : null);
		const lifecycle = record.lifecycle ?? record.phase ?? null;
		const terminalProofPath = existsSync(resolve(root, `${auditDir}/terminal-proof.json`))
			? `${auditDir}/terminal-proof.json`
			: existsSync(resolve(root, `${auditDir}/proof.json`))
				? `${auditDir}/proof.json`
				: null;
		const runSummary: InspectRunSummary = {
			task_id: taskId,
			run_id: resolvedRunId ?? taskId,
			status: lifecycle ?? "unknown",
			settled: lifecycle === "done" && pair.proof.terminal_lifecycle === "done",
			risk_class: record.intent_snapshot ? resolveProjectedRisk(record.intent_snapshot, [], floor) : null,
			intent_hash: record.intent_ref?.content_hash ?? null,
			head_sha: null,
			diff_hash: record.attestations?.at(-1)?.diff_hash ?? null,
			proof_ref: terminalProofPath,
			authority_source: record.authority_source ?? record.confirmation_source ?? null,
		};
		const diagnostics = buildInspectDiagnostics({
			expect: expectMode,
			delegation,
			run: runSummary,
			record: pair.record as TaskRecordV3 | TaskRecord,
			riskFloor,
		});
		const verdict = classifyInspectVerdict(diagnostics.unmet_reasons, null);
		return {
			result: jsonResult({
				contract: "assurance_kernel/inspect/v1",
				expect: expectMode,
				verdict,
				layout: base.layout,
				kernel: base.kernel,
				delegation,
				run: runSummary,
				risk_floor: riskFloor,
				unmet_reasons: diagnostics.unmet_reasons,
				feedback: diagnostics.feedback,
				assurance: null,
				risk: base.risk,
				unobservable: UNOBSERVABLE,
				audit: {
					valid: true,
					source: "git",
					task_id: taskId,
					run_id: resolvedRunId,
					lifecycle,
					audit_dir: auditDir,
					intent_content_hash: record.intent_ref?.content_hash ?? null,
					final_record_hash: pair.proof.final_record_hash,
					confirmation_source: record.confirmation_source ?? null,
					authority_source: record.authority_source ?? record.confirmation_source ?? null,
				},
			}),
			journal: journalFor("inspect", null, "ok", "command_ok", taskId, null),
		};
	}

	let settled: ReturnType<typeof readSettledRunEvidence>;
	try {
		settled = readSettledRunEvidence(root, taskId, explicitRunId ?? undefined);
	} catch (error) {
		return failure("task_audit_invalid", error instanceof Error ? error.message : String(error));
	}
	if (!settled) return failure("task_audit_missing", `no settled audit evidence for task ${taskId}`);
	const record = settled.record as {
		intent_ref?: { content_hash?: string };
		confirmation_source?: string;
		authority_source?: string;
		intent_snapshot?: TaskIntentV1;
		attestations?: Array<{ diff_hash?: string }>;
	};
	const settledRunSummary: InspectRunSummary = {
		task_id: taskId,
		run_id: settled.run_id,
		status: settled.lifecycle,
		settled: settled.lifecycle === "done" && settled.proof.terminal_lifecycle === "done",
		risk_class: record.intent_snapshot ? resolveProjectedRisk(record.intent_snapshot, [], floor) : null,
		intent_hash: record.intent_ref?.content_hash ?? null,
		head_sha: null,
		diff_hash: record.attestations?.at(-1)?.diff_hash ?? null,
		proof_ref: formatProofRef(root, taskId, settled.run_id, settled.proof_json),
		authority_source: record.authority_source ?? record.confirmation_source ?? null,
	};
	const settledDiagnostics = buildInspectDiagnostics({
		expect: expectMode,
		delegation,
		run: settledRunSummary,
		record: settled.record,
		riskFloor,
	});
	const settledVerdict = classifyInspectVerdict(settledDiagnostics.unmet_reasons, null);
	return {
		result: jsonResult({
			contract: "assurance_kernel/inspect/v1",
			expect: expectMode,
			verdict: settledVerdict,
			layout: base.layout,
			kernel: base.kernel,
			delegation,
			run: settledRunSummary,
			risk_floor: riskFloor,
			unmet_reasons: settledDiagnostics.unmet_reasons,
			feedback: settledDiagnostics.feedback,
			assurance: null,
			risk: base.risk,
			unobservable: UNOBSERVABLE,
			audit: {
				valid: true,
				source: "sqlite",
				task_id: taskId,
				run_id: settled.run_id,
				lifecycle: settled.lifecycle,
				audit_dir: null,
				intent_content_hash: record.intent_ref?.content_hash ?? null,
				final_record_hash: settled.proof.final_record_hash,
				confirmation_source: record.confirmation_source ?? null,
				authority_source: record.authority_source ?? record.confirmation_source ?? null,
			},
		}),
		journal: journalFor("inspect", null, "ok", "command_ok", taskId, null),
	};
}

export const INTENT_SIDECAR_PREFIX = "docs/plans/";

export const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function intentSidecarPath(taskId: string): string {
	if (!TASK_ID_PATTERN.test(taskId))
		throw new Error("task id must match [A-Za-z0-9][A-Za-z0-9._-]{0,127}");
	return `${INTENT_SIDECAR_PREFIX}${taskId}.intent.json`;
}

export class StdinInputError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "StdinInputError";
		this.code = code;
	}
}

/**
 * Bounded synchronous stdin read, used ONLY by the exact
 * `intent author <path> --stdin` branch. Help, validation, and all pre-existing
 * imm-kernel commands never read file descriptor 0.
 */
export function readBoundedStdin(
	maxBytes: number,
	options: { isTTY?: boolean; readFd?: () => Buffer } = {},
): string {
	const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
	if (isTTY) {
		throw new StdinInputError(
			"stdin_is_tty",
			"stdin is a terminal (TTY); pass --from <file> or pipe TaskIntent JSON via stdin (e.g. <<'EOF')",
		);
	}
	const bytes = (options.readFd ?? (() => readFileSync(0)))();
	if (bytes.byteLength > maxBytes)
		throw new StdinInputError("candidate_oversize", `candidate exceeds the ${maxBytes} byte TaskIntent bound`);
	const text = bytes.toString("utf8");
	if (text.trim().length === 0) {
		throw new StdinInputError(
			"stdin_empty",
			"stdin is empty; pass --from <file> or pipe TaskIntent JSON via stdin",
		);
	}
	return text;
}

/**
 * Bounded candidate file read for `intent author --from <file>`. Rejects
 * missing/non-regular files, oversized files, empty files, and symlinks inside
 * the workspace that escape the repository root.
 */
export function readBoundedCandidateFile(root: string, filePath: string, maxBytes: number): string {
	if (!filePath.trim()) {
		throw new StdinInputError("invalid_command", "imm-kernel intent author --from requires a non-empty file path");
	}
	const absRoot = resolve(root);
	const realRoot = realpathSync(absRoot);
	const candidatePath = isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath);
	const relLexical = relative(absRoot, candidatePath);
	const relRealPrefix = relative(realRoot, candidatePath);
	const underWorkspace =
		(relLexical !== ".." && !relLexical.startsWith(`..${sep}`) && !isAbsolute(relLexical)) ||
		(relRealPrefix !== ".." && !relRealPrefix.startsWith(`..${sep}`) && !isAbsolute(relRealPrefix));
	try {
		lstatSync(candidatePath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "ENOENT") {
			throw new StdinInputError("candidate_file_missing", `candidate file not found: ${filePath}`);
		}
		throw new StdinInputError(
			"candidate_file_invalid",
			`cannot inspect candidate file ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	const realCandidate = realpathSync(candidatePath);
	if (underWorkspace) {
		const relReal = relative(realRoot, realCandidate);
		if (relReal === ".." || relReal.startsWith(`..${sep}`) || isAbsolute(relReal)) {
			throw new StdinInputError(
				"candidate_path_unsafe",
				`candidate file ${filePath} resolves via symlink outside workspace root`,
			);
		}
	}
	const st = statSync(realCandidate);
	if (!st.isFile()) {
		throw new StdinInputError("candidate_file_invalid", `candidate path is not a regular file: ${filePath}`);
	}
	if (st.size > maxBytes) {
		throw new StdinInputError("candidate_oversize", `candidate exceeds the ${maxBytes} byte TaskIntent bound`);
	}
	const bytes = readFileSync(realCandidate);
	if (bytes.byteLength > maxBytes) {
		throw new StdinInputError("candidate_oversize", `candidate exceeds the ${maxBytes} byte TaskIntent bound`);
	}
	const text = bytes.toString("utf8");
	if (text.trim().length === 0) {
		throw new StdinInputError("candidate_empty", `candidate file is empty: ${filePath}`);
	}
	return text;
}

export function intentActiveOwner(root: string): { kernel: boolean; v3: boolean } {
	let kernelOwner = false;
	let v3Owner = false;
	try {
		const claim = readBackendClaim(root);
		kernelOwner = claim !== null;
	} catch {
		kernelOwner = false;
	}
	try {
		const state = JSON.parse(
			readSecureProjectFile(root, ".imm/memory/current_iteration.json"),
		) as Record<string, unknown>;
		if (typeof state.runtime_status === "string" && state.runtime_status !== "idle")
			v3Owner = true;
	} catch {
		// No readable v3 Ledger means no v3 owner.
	}
	return { kernel: kernelOwner, v3: v3Owner };
}
