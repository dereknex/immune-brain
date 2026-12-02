// P2B2 backend claim ownership. NOT exported from kernel/index.ts.
// The workspace-active claim is DERIVED from the single active run in the
// worktree authority store (`.imm/state/kernel.sqlite`); terminal state lives
// exclusively in the immutable tracked audit proof
// `.imm/audit/<task-id>/terminal-proof.json`. No writer is exported from this
// module: every claim change goes through the Kernel store transactions owned
// by storage.ts (enrollment, drain, terminalization).

import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { auditEvidencePaths, auditRunTerminalProofPath } from "./storage_paths";
import {
	activeRunId,
	readRunRowById,
	readRunRowByTask,
	withKernelRead,
	type KernelRunRow,
} from "./sqlite_store";
import type { TaskLifecycle } from "./types";
import { readWorkspaceStateRaw } from "./storage";

export type BackendLifecycleStatus = "active" | "draining";

export interface BackendClaim {
	contract: "assurance_kernel/backend_claim/v2";
	backend: "kernel";
	task_id: string;
	intent_revision: number;
	intent_content_hash: string;
	enrollment_event_id: string;
	lifecycle_status: BackendLifecycleStatus;
	created_at: string;
	updated_at: string;
}

const ALLOWED = [
	"contract",
	"backend",
	"task_id",
	"intent_revision",
	"intent_content_hash",
	"enrollment_event_id",
	"lifecycle_status",
	"created_at",
	"updated_at",
];

export const TASK_TOMBSTONE_CONTRACT = "assurance_kernel/task_tombstone/v2" as const;
const LEGACY_TASK_TOMBSTONE_CONTRACT = "assurance_kernel/task_tombstone/v1" as const;

export interface TaskTombstone {
	contract: typeof TASK_TOMBSTONE_CONTRACT;
	task_id: string;
	lifecycle_status: "terminal";
	terminal_lifecycle: Exclude<TaskLifecycle, "active">;
	terminal_event_id: string;
	final_record_hash: string;
	terminalized_at: string;
}

const TOMBSTONE_ALLOWED = [
	"contract",
	"task_id",
	"lifecycle_status",
	"terminal_lifecycle",
	"terminal_event_id",
	"final_record_hash",
	"terminalized_at",
];

export class KernelBackendClaimError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "KernelBackendClaimError";
	}
}

function validateTaskId(taskId: string): void {
	if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(taskId))
		throw new KernelBackendClaimError("task_id is not a safe file identity");
}

function readJsonOrNull(path: string): Record<string, unknown> | null {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink())
			throw new KernelBackendClaimError("owner file must not be a symlink");
		if (!stat.isFile())
			throw new KernelBackendClaimError("owner file is not a regular file");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

export function parseBackendClaim(raw: Record<string, unknown>): BackendClaim {
	const unknown = Object.keys(raw).filter((key) => !ALLOWED.includes(key));
	if (unknown.length > 0)
		throw new KernelBackendClaimError(`backend claim has unknown field: ${unknown[0]}`);
	if (raw.contract !== "assurance_kernel/backend_claim/v2")
		throw new KernelBackendClaimError("backend claim contract is invalid");
	if (raw.backend !== "kernel")
		throw new KernelBackendClaimError("backend claim backend must be kernel");
	if (typeof raw.task_id !== "string" || !raw.task_id.trim())
		throw new KernelBackendClaimError("backend claim task_id is invalid");
	validateTaskId(raw.task_id);
	if (typeof raw.intent_revision !== "number" || !Number.isInteger(raw.intent_revision) || raw.intent_revision < 1)
		throw new KernelBackendClaimError("backend claim intent_revision is invalid");
	for (const field of ["intent_content_hash", "enrollment_event_id", "created_at", "updated_at"]) {
		if (typeof raw[field] !== "string" || !String(raw[field]).trim())
			throw new KernelBackendClaimError(`backend claim ${field} is invalid`);
	}
	if (raw.lifecycle_status !== "active" && raw.lifecycle_status !== "draining")
		throw new KernelBackendClaimError(
			`backend claim lifecycle_status must be active or draining; terminal state lives only in the task tombstone`,
		);
	return raw as unknown as BackendClaim;
}

export function readBackendClaim(root: string): BackendClaim | null {
	return (
		withKernelRead(root, (db) => {
			const run = readRunRowById(db, activeRunId(db) ?? "");
			if (!run || run.state !== "active" || run.claim_status === null) return null;
			return claimFromRunRow(run);
		}) ?? null
	);
}

/**
 * The live claim's task id, or null: the workspace owner first, then an active
 * backend claim. Read-only and lock-free, so a preflight or a drift check can
 * call it before any literal-user approval without writing anything.
 */
export function readActiveClaimTaskId(root: string): string | null {
	const workspace = readWorkspaceStateRaw(root);
	const claim = readBackendClaim(root);
	return workspace.state.current_working || (claim?.lifecycle_status === "active" ? claim.task_id : null);
}

/** Project the workspace claim from the committed run row that owns it. */
export function claimFromRunRow(run: KernelRunRow): BackendClaim {
	return parseBackendClaim({
		contract: "assurance_kernel/backend_claim/v2",
		backend: "kernel",
		task_id: run.task_id,
		intent_revision: run.intent_revision,
		intent_content_hash: run.intent_content_hash,
		enrollment_event_id: run.enrollment_event_id,
		lifecycle_status: run.claim_status ?? "active",
		created_at: run.created_at,
		updated_at: run.updated_at,
	});
}

/** Serialize a validated claim to the canonical file bytes. Transaction-only writer consumers. */
export function serializeBackendClaim(claim: BackendClaim): string {
	parseBackendClaim(claim as unknown as Record<string, unknown>);
	return `${JSON.stringify(claim, null, 2)}\n`;
}

export function parseTaskTombstone(raw: Record<string, unknown>): TaskTombstone {
	const legacy = raw.contract === LEGACY_TASK_TOMBSTONE_CONTRACT;
	const allowed = legacy
		? TOMBSTONE_ALLOWED.map((field) => field === "terminal_lifecycle" ? "terminal_phase" : field)
		: TOMBSTONE_ALLOWED;
	const unknown = Object.keys(raw).filter((key) => !allowed.includes(key));
	if (unknown.length > 0)
		throw new KernelBackendClaimError(`task tombstone has unknown field: ${unknown[0]}`);
	if (!legacy && raw.contract !== TASK_TOMBSTONE_CONTRACT)
		throw new KernelBackendClaimError("task tombstone contract is invalid");
	if (typeof raw.task_id !== "string" || !raw.task_id.trim())
		throw new KernelBackendClaimError("task tombstone task_id is invalid");
	validateTaskId(raw.task_id);
	if (raw.lifecycle_status !== "terminal")
		throw new KernelBackendClaimError("task tombstone lifecycle_status must be terminal");
	const terminalLifecycle = legacy ? raw.terminal_phase : raw.terminal_lifecycle;
	if (terminalLifecycle !== "done" && terminalLifecycle !== "stopped")
		throw new KernelBackendClaimError("task tombstone terminal_lifecycle must be done or stopped");
	for (const field of ["terminal_event_id", "final_record_hash", "terminalized_at"]) {
		if (typeof raw[field] !== "string" || !String(raw[field]).trim())
			throw new KernelBackendClaimError(`task tombstone ${field} is invalid`);
	}
	if (!/^sha256:[a-f0-9]{64}$/.test(raw.final_record_hash as string))
		throw new KernelBackendClaimError("task tombstone final_record_hash must be a canonical sha256 hash");
	return {
		contract: TASK_TOMBSTONE_CONTRACT,
		task_id: raw.task_id,
		lifecycle_status: "terminal",
		terminal_lifecycle: terminalLifecycle,
		terminal_event_id: raw.terminal_event_id as string,
		final_record_hash: raw.final_record_hash as string,
		terminalized_at: raw.terminalized_at as string,
	};
}

/** Fail-closed task-scoped tombstone read. Malformed/unreadable/symlinked state throws; only ENOENT means absent. */
export function readTaskTombstone(root: string, taskId: string): TaskTombstone | null {
	validateTaskId(taskId);
	// A local run's proof is that run's evidence. Directory counting cannot
	// choose among several run directories, and a foreign run must not be
	// adopted while this worktree has its own run.
	const localRun = withKernelRead(root, (db) => readRunRowByTask(db, taskId));
	if (localRun) {
		if (localRun.state === "active") return null;
		const proofPath = auditRunTerminalProofPath(taskId, localRun.run_id);
		const fileRaw = readJsonOrNull(join(resolve(root), proofPath));
		if (fileRaw) {
			const tombstone = parseTaskTombstone(fileRaw);
			if (tombstone.task_id !== taskId)
				throw new KernelBackendClaimError("task tombstone identity is inconsistent");
			return tombstone;
		}
		if (localRun.terminal_proof_json === null) return null;
		const parsed = JSON.parse(localRun.terminal_proof_json) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			throw new KernelBackendClaimError("task tombstone must be a JSON object");
		const tombstone = parseTaskTombstone(parsed as Record<string, unknown>);
		if (tombstone.task_id !== taskId)
			throw new KernelBackendClaimError("task tombstone identity is inconsistent");
		return tombstone;
	}
	const proofPath = auditEvidencePaths(root, taskId).proof;
	const raw = readJsonOrNull(join(resolve(root), proofPath));
	if (!raw) return null;
	const tombstone = parseTaskTombstone(raw);
	if (tombstone.task_id !== taskId)
		throw new KernelBackendClaimError("task tombstone identity is inconsistent");
	return tombstone;
}

/** Serialize a validated tombstone to canonical bytes. Transaction-only writer consumers. */
export function serializeTaskTombstone(tombstone: TaskTombstone): string {
	parseTaskTombstone(tombstone as unknown as Record<string, unknown>);
	return `${JSON.stringify(tombstone, null, 2)}\n`;
}

