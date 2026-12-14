import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { taskStatusIdentity } from "../workspace_scope";
import { projectTask } from "./completion";
import type { RiskFloor } from "./risk_floor";
import { changedPathRiskFloor, floorScopePrefixes } from "./risk_floor";
import { listTerminalRunRows, readLatestRunRow, readRunRowById, readRunRowByTask, withKernelRead } from "./sqlite_store";
import { readSettledRunEvidence } from "./storage_core";
import { auditRunTerminalProofPath } from "./storage_paths";
import type { TaskRecordV3, TaskRecordV4, TaskRisk } from "./types";
import { summarizeWorktreeDelegation, type WorktreeDelegationSummary } from "./worktree_delegation";

export interface InspectRunSummary {
	task_id: string;
	run_id: string;
	status: string;
	settled: boolean;
	risk_class: TaskRisk | null;
	intent_hash: string | null;
	head_sha: string | null;
	diff_hash: string | null;
	proof_ref: string | null;
	authority_source: string | null;
}

export interface InspectRiskFloorProjection {
	base_ref: string | null;
	base_valid: boolean;
	highest_risk: TaskRisk | null;
	floor_invalid: boolean;
	floor_prefixes: string[];
	changed_paths: string[];
	covered_by_settled_proof: boolean;
	uncovered_paths: string[];
	coverage_reason: string;
	error?: string;
}

export interface InspectFeedback {
	status: "rework_required";
	reasons: string[];
	summary: string;
	next_obligation: string | null;
	scope_drift_paths: string[];
	failed_qa: Array<{ id: string; acceptance_id: string | null; summary: string }>;
	blocking_findings: Array<{ id: string; kind: string; acceptance_id: string | null; summary: string }>;
	uncovered_paths: string[];
}

function gitRun(root: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = execFileSync("git", args, {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		return { ok: true, stdout, stderr: "" };
	} catch (error) {
		const err = error as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
		const stderr = typeof err.stderr === "string"
			? err.stderr
			: err.stderr instanceof Buffer
				? err.stderr.toString("utf8")
				: err.message ?? "git error";
		return { ok: false, stdout: "", stderr: stderr.trim() };
	}
}

export function readHeadSha(root: string): string | null {
	const res = gitRun(root, ["rev-parse", "--verify", "HEAD"]);
	if (!res.ok) return null;
	const trimmed = res.stdout.trim();
	return trimmed.length > 0 ? trimmed : null;
}

function isIgnoredInspectPath(path: string): boolean {
	return (
		path === ".imm/state" ||
		path.startsWith(".imm/state/") ||
		path === ".imm/config.json" ||
		path === ".imm/audit" ||
		path.startsWith(".imm/audit/")
	);
}

export function inspectDirtyWorktreePaths(root: string): { dirty: boolean; dirty_paths: string[] } {
	const res = gitRun(root, ["status", "--porcelain", "-z", "--untracked-files=all"]);
	if (!res.ok) return { dirty: false, dirty_paths: [] };
	const entries = res.stdout.split("\0").filter((entry) => entry.length > 0);
	const dirtyPaths: string[] = [];
	for (const entry of entries) {
		if (entry.length < 4) continue;
		const path = entry.slice(3);
		if (!path || isIgnoredInspectPath(path)) continue;
		dirtyPaths.push(path);
	}
	return { dirty: dirtyPaths.length > 0, dirty_paths: [...new Set(dirtyPaths)].sort() };
}

export function resolveBaseDiff(root: string, baseRef: string): {
	valid: boolean;
	base_sha: string | null;
	head_sha: string | null;
	changed_paths: string[];
	error: string | null;
} {
	const baseVerify = gitRun(root, ["rev-parse", "--verify", `${baseRef}^{commit}`]);
	if (!baseVerify.ok) {
		return {
			valid: false,
			base_sha: null,
			head_sha: readHeadSha(root),
			changed_paths: [],
			error: baseVerify.stderr || `cannot resolve base ref '${baseRef}'`,
		};
	}
	const headSha = readHeadSha(root);
	if (!headSha) {
		return {
			valid: false,
			base_sha: baseVerify.stdout.trim(),
			head_sha: null,
			changed_paths: [],
			error: "HEAD is not a committed revision",
		};
	}
	const baseSha = baseVerify.stdout.trim();
	const diff = gitRun(root, ["diff", "--no-renames", "--name-only", "-z", `${baseSha}..${headSha}`, "--"]);
	if (!diff.ok) {
		return {
			valid: false,
			base_sha: baseSha,
			head_sha: headSha,
			changed_paths: [],
			error: diff.stderr || `git diff ${baseRef}..HEAD failed`,
		};
	}
	const paths = [...new Set(diff.stdout.split("\0").filter((p) => p.length > 0))].sort();
	return {
		valid: true,
		base_sha: baseSha,
		head_sha: headSha,
		changed_paths: paths,
		error: null,
	};
}

export function readWorktreeRunMetadata(
	root: string,
	taskId: string | null,
	explicitRunId: string | null,
): {
	task_id: string;
	run_id: string;
	state: string;
	intent_content_hash: string;
	terminal_proof_json: string | null;
	audit_exported_at: string | null;
	record: TaskRecordV3 | TaskRecordV4 | null;
} | null {
	try {
		const row = withKernelRead(root, (db) => {
			if (explicitRunId !== null) return readRunRowById(db, explicitRunId);
			if (taskId !== null) return readRunRowByTask(db, taskId) ?? readLatestRunRow(db);
			return readLatestRunRow(db);
		});
		if (!row) return null;
		let parsed: TaskRecordV3 | TaskRecordV4 | null = null;
		try {
			parsed = JSON.parse(row.record_json) as TaskRecordV3 | TaskRecordV4;
		} catch {
			parsed = null;
		}
		return {
			task_id: row.task_id,
			run_id: row.run_id,
			state: row.state,
			intent_content_hash: row.intent_content_hash,
			terminal_proof_json: row.terminal_proof_json,
			audit_exported_at: row.audit_exported_at,
			record: parsed,
		};
	} catch {
		return null;
	}
}

export function formatProofRef(
	root: string,
	taskId: string,
	runId: string,
	terminalProofJson: string | null,
	auditDir: string | null = null,
): string | null {
	if (!terminalProofJson) {
		if (auditDir) return `${auditDir}/proof.json`;
		return null;
	}
	const diskProof = auditRunTerminalProofPath(taskId, runId);
	if (existsSync(resolve(root, diskProof))) return diskProof;
	try {
		const parsed = JSON.parse(terminalProofJson) as { final_record_hash?: unknown };
		if (typeof parsed.final_record_hash === "string") {
			return `sqlite:runs/${taskId}/${runId}#${parsed.final_record_hash}`;
		}
	} catch {
		// fall back to sqlite run locator
	}
	return `sqlite:runs/${taskId}/${runId}`;
}

function resolveSettledCoveredPaths(root: string, floor: RiskFloor): {
	settledCount: number;
	coveredPaths: Set<string>;
} {
	let terminalRows: ReturnType<typeof listTerminalRunRows> = [];
	try {
		terminalRows = withKernelRead(root, (db) => listTerminalRunRows(db)) ?? [];
	} catch {
		return { settledCount: 0, coveredPaths: new Set<string>() };
	}
	const validSettled: Array<{
		record: TaskRecordV4;
	}> = [];
	for (const row of terminalRows) {
		if (row.state !== "done") continue;
		try {
			const settled = readSettledRunEvidence(root, row.task_id, row.run_id);
			if (!settled || settled.lifecycle !== "done") continue;
			if (settled.record.contract !== "assurance_kernel/task_record/v4") continue;
			validSettled.push({ record: settled.record });
		} catch {
			// Invalid or corrupted settled run cannot prove coverage.
		}
	}

	const coveredPaths = new Set<string>();
	let settledCount = 0;
	for (let i = 0; i < validSettled.length; i += 1) {
		const current = validSettled[i]!;
		const record = current.record;
		const isLatest = i === validSettled.length - 1;
		try {
			if (isLatest) {
				const identity = taskStatusIdentity(root, record);
				const decision = projectTask(
					record.intent_snapshot,
					record,
					identity.diff_hash,
					record.intent_ref.content_hash,
					identity.changed_paths,
					floor,
				);
				if (!decision.complete) continue;
				settledCount += 1;
				for (const path of identity.changed_paths) coveredPaths.add(path);
			} else {
				const nextBase = validSettled[i + 1]!.record.git_base_head;
				const baseHead = record.git_base_head;
				const settledDiffHash = record.attestations.at(-1)?.diff_hash;
				if (!settledDiffHash || !baseHead || !nextBase) continue;
				const intervalDiff = gitRun(root, [
					"diff",
					"--no-renames",
					"--name-only",
					"-z",
					`${baseHead}..${nextBase}`,
					"--",
				]);
				if (!intervalDiff.ok) continue;
				const intervalPaths = [...new Set(intervalDiff.stdout.split("\0").filter((p) => p.length > 0))].sort();
				const decision = projectTask(
					record.intent_snapshot,
					record,
					settledDiffHash,
					record.intent_ref.content_hash,
					intervalPaths,
					floor,
				);
				if (!decision.complete) continue;
				// Re-verify the latest HEAD has not altered any file covered by this earlier settled slice unless re-attested later.
				const laterDiff = gitRun(root, [
					"diff",
					"--no-renames",
					"--name-only",
					"-z",
					`${nextBase}..HEAD`,
					"--",
				]);
				const laterPaths = laterDiff.ok
					? new Set(laterDiff.stdout.split("\0").filter((p) => p.length > 0))
					: new Set<string>();
				settledCount += 1;
				for (const path of intervalPaths) {
					if (!laterPaths.has(path)) coveredPaths.add(path);
				}
			}
		} catch {
			// Invalid, corrupted, or drifted settled run cannot prove coverage.
		}
	}
	return { settledCount, coveredPaths };
}

export function evaluateBaseRiskFloorCoverage(
	root: string,
	baseRef: string | null,
	floor: RiskFloor,
): InspectRiskFloorProjection {
	const prefixes = floorScopePrefixes(floor);
	const floorInvalid = floor.invalid !== null;
	if (baseRef === null) {
		return {
			base_ref: null,
			base_valid: true,
			highest_risk: floorInvalid ? "critical" : null,
			floor_invalid: floorInvalid,
			floor_prefixes: prefixes,
			changed_paths: [],
			covered_by_settled_proof: false,
			uncovered_paths: [],
			coverage_reason: "no_base_ref",
		};
	}

	const diff = resolveBaseDiff(root, baseRef);
	if (!diff.valid) {
		return {
			base_ref: baseRef,
			base_valid: false,
			highest_risk: floorInvalid ? "critical" : null,
			floor_invalid: floorInvalid,
			floor_prefixes: prefixes,
			changed_paths: [],
			covered_by_settled_proof: false,
			uncovered_paths: [],
			coverage_reason: "invalid_base_ref",
			error: diff.error ?? `invalid base ref: ${baseRef}`,
		};
	}

	const floorTier = changedPathRiskFloor(diff.changed_paths, floor);
	const highestRisk: TaskRisk | null =
		floorTier ?? (diff.changed_paths.length > 0 ? "routine" : null);
	const dirty = inspectDirtyWorktreePaths(root);
	if (dirty.dirty) {
		return {
			base_ref: baseRef,
			base_valid: true,
			highest_risk: highestRisk,
			floor_invalid: floorInvalid,
			floor_prefixes: prefixes,
			changed_paths: diff.changed_paths,
			covered_by_settled_proof: false,
			uncovered_paths: dirty.dirty_paths,
			coverage_reason: "dirty_working_tree",
		};
	}

	const { settledCount, coveredPaths } = resolveSettledCoveredPaths(root, floor);
	if (diff.changed_paths.length === 0) {
		const covered = settledCount > 0;
		return {
			base_ref: baseRef,
			base_valid: true,
			highest_risk: highestRisk,
			floor_invalid: floorInvalid,
			floor_prefixes: prefixes,
			changed_paths: [],
			covered_by_settled_proof: covered,
			uncovered_paths: [],
			coverage_reason: covered ? "settled_clean_no_diff" : "no_settled_run",
		};
	}

	const uncovered = diff.changed_paths.filter((path) => !coveredPaths.has(path));
	const covered = settledCount > 0 && uncovered.length === 0;
	return {
		base_ref: baseRef,
		base_valid: true,
		highest_risk: highestRisk,
		floor_invalid: floorInvalid,
		floor_prefixes: prefixes,
		changed_paths: diff.changed_paths,
		covered_by_settled_proof: covered,
		uncovered_paths: uncovered,
		coverage_reason: covered
			? "settled_proof_covers_base_diff"
			: settledCount === 0
				? "no_settled_run"
				: "uncovered_base_changes",
	};
}

export function extractAuthoritySource(record: TaskRecordV3 | TaskRecordV4 | null): string | null {
	if (!record || record.contract !== "assurance_kernel/task_record/v4") return null;
	return record.authority_source ?? record.confirmation_source ?? null;
}

export interface DiagnosticsInput {
	delegation: WorktreeDelegationSummary;
	run: InspectRunSummary | null;
	record: TaskRecordV3 | TaskRecordV4 | null;
	riskFloor: InspectRiskFloorProjection;
	nextObligation?: string | null;
	missingAcceptanceIds?: readonly string[];
	missingApprovalKinds?: readonly string[];
	staleAttestationIds?: readonly string[];
	blockingFindingIds?: readonly string[];
	replanRequiredIds?: readonly string[];
	independenceViolations?: readonly string[];
	openUserDecisionCount?: number;
	outOfScopePaths?: readonly string[];
	unstagedPaths?: readonly string[];
}

export function buildInspectDiagnostics(input: DiagnosticsInput): {
	unmet_reasons: string[];
	feedback: InspectFeedback | null;
} {
	const reasons: string[] = [];
	const pushReason = (reason: string) => {
		if (!reasons.includes(reason)) reasons.push(reason);
	};

	const failedQa: InspectFeedback["failed_qa"] = [];
	const blockingFindings: InspectFeedback["blocking_findings"] = [];

	if (!input.riskFloor.base_valid) pushReason("invalid_base_ref");

	if (!input.run) {
		if (input.delegation.unattended || input.riskFloor.base_ref !== null) {
			pushReason("no_run");
		}
	} else if (!input.run.settled) {
		pushReason("unsettled_run");
	}

	const outOfScope = [...(input.outOfScopePaths ?? [])];
	const unstaged = [...(input.unstagedPaths ?? [])];
	if (outOfScope.length > 0) pushReason("scope_drift");
	if (unstaged.length > 0 || input.riskFloor.coverage_reason === "dirty_working_tree") {
		pushReason("dirty_working_tree");
	}

	if (input.record) {
		const passedByAcceptance = new Map<string, number>();
		const failedQaEntries: InspectFeedback["failed_qa"] = [];
		input.record.attestations.forEach((att, idx) => {
			if (att.kind !== "qa") return;
			for (const res of att.acceptance_results) {
				if (res.status === "passed") {
					passedByAcceptance.set(res.acceptance_id, idx);
				} else {
					failedQaEntries.push({
						id: att.id,
						acceptance_id: res.acceptance_id,
						summary: res.summary,
					});
				}
			}
		});
		for (const item of failedQaEntries) {
			const accId = item.acceptance_id ?? "";
			const staleOrMissing =
				(input.missingAcceptanceIds ?? []).includes(accId) ||
				passedByAcceptance.get(accId) === undefined;
			if (staleOrMissing || (input.staleAttestationIds ?? []).includes(item.id)) {
				failedQa.push(item);
			}
		}
		if (failedQa.length > 0) pushReason("qa_failed");

		const blockingSet = new Set([
			...(input.blockingFindingIds ?? []),
			...(input.replanRequiredIds ?? []),
		]);
		const seenQaIds = new Set(failedQa.map((item) => item.id));
		for (const finding of input.record.findings) {
			if (finding.status !== "open") continue;
			if (
				finding.source === "execution" &&
				(finding.kind === "blocking" || blockingSet.has(finding.id))
			) {
				if (!seenQaIds.has(finding.id)) {
					seenQaIds.add(finding.id);
					failedQa.push({
						id: finding.id,
						acceptance_id: finding.acceptance_id ?? null,
						summary: finding.summary,
					});
				}
				continue;
			}
			if (
				blockingSet.has(finding.id) ||
				finding.kind === "blocking" ||
				finding.kind === "replan_required"
			) {
				blockingFindings.push({
					id: finding.id,
					kind: finding.kind,
					acceptance_id: finding.acceptance_id ?? null,
					summary: finding.summary,
				});
			}
		}
		if (failedQa.length > 0) pushReason("qa_failed");
		if (blockingFindings.length > 0) pushReason("reviewer_rejected");
	}

	if ((input.missingApprovalKinds ?? []).includes("review")) {
		pushReason("reviewer_missing");
	}
	if ((input.independenceViolations ?? []).length > 0) {
		pushReason("independence_violation");
	}
	if ((input.openUserDecisionCount ?? 0) > 0) {
		pushReason("unresolved_user_decision");
	}
	if (
		input.riskFloor.base_ref !== null &&
		input.riskFloor.base_valid &&
		!input.riskFloor.covered_by_settled_proof
	) {
		if (
			input.riskFloor.coverage_reason === "uncovered_base_changes" ||
			input.riskFloor.coverage_reason === "no_settled_run"
		) {
			pushReason("uncovered_base_changes");
		}
	}

	if (reasons.length === 0) {
		return { unmet_reasons: [], feedback: null };
	}

	const summaryParts: string[] = [];
	if (reasons.includes("invalid_base_ref") && input.riskFloor.error) summaryParts.push(input.riskFloor.error);
	if (reasons.includes("no_run")) summaryParts.push("No Kernel run recorded in this worktree");
	if (reasons.includes("unsettled_run") && input.run) {
		summaryParts.push(`Run ${input.run.run_id} is ${input.run.status}, not settled`);
	}
	if (outOfScope.length > 0) summaryParts.push(`Scope drift outside TaskIntent: ${outOfScope.join(", ")}`);
	if (unstaged.length > 0) summaryParts.push(`Unstaged/untracked paths: ${unstaged.join(", ")}`);
	if (failedQa.length > 0) summaryParts.push(`QA failures: ${failedQa.map((q) => q.summary).join("; ")}`);
	if (blockingFindings.length > 0) {
		summaryParts.push(`Reviewer blocking findings: ${blockingFindings.map((f) => f.summary).join("; ")}`);
	}
	if (reasons.includes("uncovered_base_changes") && input.riskFloor.uncovered_paths.length > 0) {
		summaryParts.push(`Uncovered ${input.riskFloor.base_ref}..HEAD paths: ${input.riskFloor.uncovered_paths.join(", ")}`);
	}
	if (summaryParts.length === 0) {
		summaryParts.push(`Unmet obligations: ${reasons.join(", ")}`);
	}

	return {
		unmet_reasons: reasons,
		feedback: {
			status: "rework_required",
			reasons,
			summary: summaryParts.join(" | "),
			next_obligation: input.nextObligation ?? null,
			scope_drift_paths: outOfScope,
			failed_qa: failedQa,
			blocking_findings: blockingFindings,
			uncovered_paths: input.riskFloor.uncovered_paths,
		},
	};
}

export function buildDelegationProjection(root: string): WorktreeDelegationSummary {
	return summarizeWorktreeDelegation(root);
}
