import type { EnrollmentGitBase } from "../assurance/enrollment_git_base";
import { inspectEnrollmentGitBase } from "../assurance/enrollment_git_base";
import { readStopTarget, stopRun, type StopTarget } from "../assurance/run_exit";
import { stagePlanningArtifactTransition } from "../assurance/verdict_authority";
import { resolveConfig } from "../config/layered_config";
import { appendJournalEntry, readSecureProjectFile, readTaskRecordRaw } from "../kernel";
import { LITERAL_USER_ACTOR_ID, canonicalActorId } from "../kernel/actor_identity";
import { evaluateReleaseOrigin, inspectCurrentProcessOrigin, WorktreeDelegationFenceError, writeWorktreeDelegation, type HostGrantOrigin } from "../kernel/worktree_delegation";
import { projectAssurance } from "../kernel/assurance_projection";
import { createMutationAuthorityRegistry, digestOfAction } from "../kernel/authority_port";
import type { CapabilityBindingV2 } from "../kernel/authority_port";
import { readBackendClaim } from "../kernel/backend_claim";
import { capabilityActionFor, createCanaryApplication } from "../kernel/canary_application";
import { enrollTask } from "../kernel/enrollment";
import { createEnrollmentAuthorityRegistry } from "../kernel/enrollment_authority";
import { INTENT_MAX_BYTES, LOCAL_INTENT_SIDECAR_RELATIVE_PREFIX, canonicalIntentHash, isLocalIntentPath, parseProjectTaskIntent, parseTaskIntentV1, readTaskIntent } from "../kernel/intent";
import { scopeEstimateFailure } from "../kernel/intent_readiness";
import { projectLegacyAudit } from "../kernel/legacy_audit";
import { preparePiCanary } from "../kernel/pi_canary_prepare";
import { inspectSpecBinding } from "../kernel/spec_binding";
import { currentRunId, readSettledRunEvidence, recoverKernelStoreFollowUps } from "../kernel/storage";
import { migrateAndCommitLegacyLayout } from "../kernel/storage_layout_migration";
import { auditRunDirPath, inspectStorageLayout } from "../kernel/storage_paths";
import { parseVerificationDescriptor } from "../verification_descriptor";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import { INTENT_SIDECAR_PREFIX, RUN_ID_PATTERN, TASK_ID_PATTERN, errorResult, intentSidecarPath, journalFor, jsonResult, runInspect, runStatus, sourceFailure } from "./kernel_core";
import type { InspectTarget, KernelCommandResult, KernelExecution } from "./kernel_core";
import type { InspectExpect } from "../kernel/inspect_projection";
import { runIntentAuthor, runIntentOverlap } from "./kernel_intent_author";

export function runIntentValidate(args: string[], root: string): KernelExecution {
	const nonFlags = args.filter((arg) => !arg.startsWith("-"));
	if (nonFlags.length !== 1)
		return {
			result: errorResult(
				"invalid_command",
				"imm-kernel intent validate requires exactly one path",
				2,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"invalid_command",
				null,
				"Run imm-kernel intent validate <path> --json.",
			),
		};
	const unsupported = args.filter(
		(arg) => arg.startsWith("-") && !["--json"].includes(arg),
	);
	if (unsupported.length > 0)
		return {
			result: errorResult("invalid_command", `unsupported intent validate option: ${unsupported[0]}`, 2),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"invalid_command",
				null,
				"Run imm-kernel intent validate <path> --json.",
			),
		};
	const pathArg = nonFlags[0];

	// Shared zero-write gate (review-4): validation reports the layout
	// condition instead of reading authority bytes while migration/recovery
	// is pending.
	const layout = inspectStorageLayout(root);
	if (!["ready", "migration_uncommitted"].includes(layout.layout))
		return {
			result: errorResult(
				"layout_not_ready",
				`intent validate blocked by storage layout (${layout.layout}): ${layout.reason ?? ""}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_invalid",
				null,
				layout.reason,
			),
		};

	// Canonical-root containment, no symlink components.
	let canonicalRoot: string;
	try {
		canonicalRoot = resolve(root);
	} catch {
		return {
			result: errorResult("root_invalid", "project root is unavailable", 1),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_read_failed",
				null,
				null,
			),
		};
	}
	const target = resolve(canonicalRoot, pathArg);
	const relative = target.startsWith(canonicalRoot + "/")
		? target.slice(canonicalRoot.length + 1)
		: null;
	const prefix = relative?.startsWith(LOCAL_INTENT_SIDECAR_RELATIVE_PREFIX)
		? LOCAL_INTENT_SIDECAR_RELATIVE_PREFIX
		: relative?.startsWith(INTENT_SIDECAR_PREFIX)
			? INTENT_SIDECAR_PREFIX
			: null;
	const suffix = prefix && relative ? relative.slice(prefix.length) : "";
	const taskId = suffix.endsWith(".intent.json") ? suffix.slice(0, -".intent.json".length) : "";
	if (!relative || !prefix || !suffix.endsWith(".intent.json") || taskId.includes("/") || !TASK_ID_PATTERN.test(taskId)) {
		return {
			result: errorResult(
				"path_invalid",
				"intent path must be docs/plans/<task-id>.intent.json or .imm/state/intents/<task-id>.intent.json inside the project",
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_invalid",
				null,
				"Validate a canonical intent sidecar path.",
			),
		};
	}
	const isLocal = prefix === LOCAL_INTENT_SIDECAR_RELATIVE_PREFIX;

	let raw: string;
	try {
		raw = readSecureProjectFile(root, relative);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			result: jsonResult(
				{
					contract: "assurance_kernel/intent_validation/v1",
					valid: false,
					path: relative,
					task_id: taskId,
					reason: message,
				},
				0,
			),
			journal: journalFor(
				"intent",
				null,
				"ok",
				"command_ok",
				null,
				null,
			),
		};
	}
	if (Buffer.byteLength(raw, "utf8") > INTENT_MAX_BYTES) {
		return {
			result: jsonResult(
				{
					contract: "assurance_kernel/intent_validation/v1",
					valid: false,
					path: relative,
					task_id: taskId,
					reason: "intent sidecar exceeds 64 KiB",
				},
				0,
			),
			journal: journalFor(
				"intent",
				null,
				"ok",
				"command_ok",
				null,
				null,
			),
		};
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return {
			result: jsonResult(
				{
					contract: "assurance_kernel/intent_validation/v1",
					valid: false,
					path: relative,
					task_id: taskId,
					reason: `not valid JSON: ${error instanceof Error ? error.message : error}`,
				},
				0,
			),
			journal: journalFor(
				"intent",
				null,
				"ok",
				"command_ok",
				null,
				null,
			),
		};
	}

	// Strict parse + verification eligibility per acceptance item.
	let intent: ReturnType<typeof parseTaskIntentV1>;
	try {
		intent = parseProjectTaskIntent(root, parsed);
	} catch (error) {
		return {
			result: jsonResult(
				{
					contract: "assurance_kernel/intent_validation/v1",
					valid: false,
					path: relative,
					task_id: taskId,
					reason: `strict task_intent/v1 parsing failed: ${error instanceof Error ? error.message : error}`,
				},
				0,
			),
			journal: journalFor(
				"intent",
				null,
				"ok",
				"command_ok",
				null,
				null,
			),
		};
	}
	if (intent.task_id !== taskId) {
		return {
			result: jsonResult(
				{
					contract: "assurance_kernel/intent_validation/v1",
					valid: false,
					path: relative,
					task_id: taskId,
					reason: `intent.task_id ${intent.task_id} does not match the sidecar filename task id`,
				},
				0,
			),
			journal: journalFor(
				"intent",
				null,
				"ok",
				"command_ok",
				null,
				null,
			),
		};
	}
	const specBinding = inspectSpecBinding(intent);
	if (!specBinding.ok) {
		return {
			result: jsonResult(
				{
					contract: "assurance_kernel/intent_validation/v1",
					valid: false,
					path: relative,
					task_id: intent.task_id,
					reason: specBinding.message,
				},
				0,
			),
			journal: journalFor(
				"intent",
				null,
				"ok",
				"command_ok",
				null,
				null,
			),
		};
	}

	const verification: Array<{ id: string; eligible: boolean; reason: string | null }> = [];
	let allEligible = true;
	for (const item of intent.acceptance) {
		try {
			parseVerificationDescriptor(item.verification);
			verification.push({ id: item.id, eligible: true, reason: null });
		} catch (error) {
			allEligible = false;
			verification.push({
				id: item.id,
				eligible: false,
				reason: error instanceof Error ? error.message : String(error),
			});
		}
	}

	// Git ownership status: tracked, untracked, or unavailable.
	let gitTracked: boolean;
	try {
		execFileSync(
			"git",
			["ls-files", "--error-unmatch", "--", relative],
			{ cwd: canonicalRoot, stdio: ["ignore", "pipe", "pipe"] },
		);
		gitTracked = true;
	} catch {
		gitTracked = false;
	}

	let gitBase: EnrollmentGitBase | { state: "invalid"; reason: string };
	try { gitBase = inspectEnrollmentGitBase(canonicalRoot); }
	catch (error) { gitBase = { state: "invalid", reason: error instanceof Error ? error.message : String(error) }; }
	const contentHash = canonicalIntentHash(intent);
	let scopeFailure: string | null;
	try { scopeFailure = scopeEstimateFailure(root, intent); }
	catch (error) { return sourceFailure("intent", error); }
	const enrollmentReady = (isLocal || gitTracked) && allEligible && gitBase.state !== "invalid" && !scopeFailure;
	return {
		result: jsonResult(
			{
				contract: "assurance_kernel/intent_validation/v1",
				valid: true,
				path: relative,
				task_id: intent.task_id,
				content_hash: contentHash,
				risk: intent.risk,
				acceptance_ids: intent.acceptance.map((item) => item.id),
				verification: verification,
				git_ownership: gitTracked ? "tracked" : "untracked",
				git_base: gitBase,
				git_base_initialization_required: gitBase.state === "unborn",
				enrollment_ready: enrollmentReady,
				...(scopeFailure ? { code: "scope_estimate_too_wide", reason: scopeFailure } : {}),
			},
			0,
		),
		journal: journalFor(
			"intent",
			null,
			"ok",
			"command_ok",
			null,
			null,
		),
	};
}

export function parseInspectFlags(flags: string[]): InspectTarget | null {
	let json = false;
	let task: string | null = null;
	let run: string | null = null;
	let baseRef: string | null = null;
	let expectMode: InspectExpect | null = null;
	for (let i = 0; i < flags.length; i++) {
		const flag = flags[i];
		if (flag === "--json" && !json) json = true;
		else if (flag === "--task" && task === null && flags[i + 1] !== undefined) task = flags[++i];
		else if (flag === "--run" && run === null && flags[i + 1] !== undefined) run = flags[++i];
		else if (
			flag === "--base" &&
			baseRef === null &&
			flags[i + 1] !== undefined &&
			!flags[i + 1].startsWith("-") &&
			flags[i + 1].length > 0
		) {
			baseRef = flags[++i];
		} else if (
			flag === "--expect" &&
			expectMode === null &&
			flags[i + 1] !== undefined &&
			(flags[i + 1] === "run" || flags[i + 1] === "commit")
		) {
			expectMode = flags[++i] as InspectExpect;
		} else return null;
	}
	if (!json) return null;
	if (run !== null && task === null) return null;
	if (task !== null && !TASK_ID_PATTERN.test(task)) return null;
	if (run !== null && !RUN_ID_PATTERN.test(run)) return null;
	const resolvedExpect: InspectExpect = expectMode ?? "run";
	if (resolvedExpect === "commit" && (baseRef === null || task !== null)) return null;
	return { task_id: task, run_id: run, base_ref: baseRef, expect: resolvedExpect };
}

export function executeKernelCommand(args: string[], root: string): KernelExecution {
	const command = args[0] ?? "";
	const flags = args.slice(1);
	if (command === "intent") {
		const sub = args[1] ?? "";
		if (sub === "author") return runIntentAuthor(args.slice(2), root);
		if (sub === "validate") return runIntentValidate(args.slice(2), root);
		if (sub === "overlap") return runIntentOverlap(args.slice(2), root);
		return {
			result: errorResult(
				"invalid_command",
				"usage: imm-kernel intent author <path> --stdin --json | validate <path> --json | overlap <path> <path>... [--blocked-by <task-id>=<task-id>,...] --json",
				2,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"invalid_command",
				null,
				"Run imm-kernel intent --help.",
			),
		};
	}
	if (command === "status") {
		if (flags.some((flag) => flag !== "--json"))
			return {
				result: errorResult("invalid_command", "status accepts only --json", 2),
				journal: journalFor(
					command,
					null,
					"rejected",
					"invalid_command",
					null,
					"Run imm-kernel status --json.",
				),
			};
		return runStatus(root);
	}
	if (command === "inspect") {
		const target = parseInspectFlags(flags);
		if (!target)
			return {
				result: errorResult(
					"invalid_command",
					"inspect accepts only [--task <task-id> [--run <run-id>]] [--base <ref>] [--expect run|commit] --json",
					2,
				),
				journal: journalFor(
					command,
					null,
					"rejected",
					"invalid_command",
					null,
					"Run imm-kernel inspect --json.",
				),
			};
		return runInspect(root, target);
	}
	if (command === "migrate") {
		const validFlags = new Set(["--storage-layout", "--retire-legacy-batches"]);
		const hasPositional = args.slice(1).some((arg) => !arg.startsWith("-"));
		const uniqueFlags = new Set(flags);
		if (
			hasPositional ||
			uniqueFlags.size !== flags.length ||
			!uniqueFlags.has("--storage-layout") ||
			flags.some((flag) => !validFlags.has(flag))
		)
			return {
				result: errorResult(
					"invalid_command",
					"migrate accepts only --storage-layout [--retire-legacy-batches]",
					2,
				),
				journal: journalFor(
					command,
					null,
					"rejected",
					"invalid_command",
					null,
					"Run imm-kernel migrate --storage-layout [--retire-legacy-batches].",
				),
			};
		return runStorageLayoutMigration(root, {
			retireLegacyBatches: uniqueFlags.has("--retire-legacy-batches"),
		});
	}
	if (command === "audit") {
		if (args.length !== 2 || args[1] !== "--legacy")
			return {
				result: errorResult(
					"invalid_command",
					"audit accepts only --legacy",
					2,
				),
				journal: journalFor(
					"audit",
					null,
					"rejected",
					"invalid_command",
					null,
					"Run imm-kernel audit --legacy.",
				),
			};
		// Shared zero-write gate (review-4): the audit reports the layout
		// condition instead of reading legacy authority while a migration or
		// recovery is pending.
		const layout = inspectStorageLayout(root);
		if (!["ready", "migration_uncommitted"].includes(layout.layout))
			return {
				result: jsonResult({
					contract: "assurance_kernel/legacy_audit/v1",
					source: null,
					read_only: true,
					writes_performed: false,
					plan_path: null,
					runtime_status: null,
					active_step: null,
					step_count: 0,
					phase: null,
					digest: "sha256:none",
					redacted: true,
					layout: {
						layout: layout.layout,
						reason: layout.reason,
						next_action:
							layout.layout === "migration_required"
								? "run imm-kernel migrate --storage-layout, then retry legacy audit"
								: "resolve the reported layout condition before legacy audit",
					},
				}),
				journal: journalFor(
					"audit",
					null,
					"escalated",
					"source_invalid",
					null,
					layout.reason,
				),
			};
		try {
			return {
				result: jsonResult(projectLegacyAudit(root)),
				journal: journalFor(
					"audit",
					null,
					"ok",
					"command_ok",
					null,
					null,
				),
			};
		} catch (error) {
			return sourceFailure("audit", error);
		}
	}
	if (command === "--help" || command === "help")
		return {
			result: {
				stdout:
					"usage: imm-kernel status --json\n       imm-kernel inspect --json\n       imm-kernel audit --legacy\n       imm-kernel intent author <path> --stdin --json\n       imm-kernel intent validate <path> --json\n",
				stderr: "",
				returncode: 0,
			},
			journal: journalFor("help", null, "ok", "command_ok", null, null),
		};
	return {
		result: errorResult(
			"invalid_command",
			"usage: imm-kernel status --json | inspect --json | audit --legacy | intent author <path> --stdin --json | intent validate <path> --json",

			2,
		),
		journal: journalFor(
			command || "<missing>",
			null,
			"rejected",
			"invalid_command",
			null,
			"Run imm-kernel --help.",
		),
	};
}

/**
 * Explicit claimless storage-layout migration.
 *
 * The retired file store is converted here and nowhere else: this command never
 * authors an intent, never opens a task, and never needs an active claim, so a
 * worktree that is still on the retired layout has one reachable entry point.
 * Mutating commands keep their fail-closed gate; this is the command that
 * resolves it.
 */
export function runStorageLayoutMigration(
	root: string,
	options?: { retireLegacyBatches?: boolean },
): KernelExecution {
	const inspection = inspectStorageLayout(root);
	// Only a live owner blocks the command. Every other diagnosis is handed to
	// the migrator, which owns the recovery decisions: an interrupted
	// publication shows both stores and must stay reachable through this CLI.
	if (inspection.layout === "migration_blocked_active")
		return {
			result: errorResult(
				"layout_migration_blocked",
				inspection.reason ?? "a live legacy task still owns work; settle or stop it on the prior runtime first",
				1,
			),
			journal: journalFor(
				"migrate",
				null,
				"rejected",
				"source_invalid",
				null,
				"Resolve the reported layout condition, then rerun imm-kernel migrate --storage-layout.",
			),
		};
	const migration = migrateAndCommitLegacyLayout(root, undefined, options);
	if (migration.outcome === "migrated" || migration.outcome === "already_migrated")
		return {
			result: jsonResult({
				contract: "assurance_kernel/migration_completed/v1",
				operation: "storage layout migration",
				layout: "ready",
				affected_paths: migration.affected_paths,
				next_action: "retry the original command",
			}),
			journal: journalFor("migrate", null, "ok", "command_ok", null, "Retry the original command."),
		};
	// Git integration: manual (ADR 0024): the diff is the user's to commit.
	if (migration.outcome === "migration_uncommitted" && migration.affected_paths.length > 0)
		return {
			result: jsonResult({
				contract: "assurance_kernel/migration_uncommitted/v1",
				operation: "storage layout migration",
				layout: "migration_uncommitted",
				affected_paths: migration.affected_paths,
				reason: migration.reason,
				next_action: "commit the listed paths however you prefer, then rerun imm-kernel migrate --storage-layout",
			}, 1),
			journal: journalFor("migrate", null, "rejected", "source_invalid", null,
				"Commit the listed paths, then rerun imm-kernel migrate --storage-layout."),
		};
	return {
		result: errorResult(
			"layout_migration_blocked",
			migration.reason ?? "the storage layout migration did not complete",
			1,
		),
		journal: journalFor(
			"migrate",
			null,
			"rejected",
			"source_invalid",
			null,
			"Resolve the reported layout condition, then rerun imm-kernel migrate --storage-layout.",
		),
	};
}

export function runKernelCommand(
	args: string[],
	root = process.cwd(),
): KernelCommandResult {
	const execution = executeKernelCommand(args, root);
	// Retained read-only commands (intent/status/audit) and retired
	// subcommands (migrate/readiness/journal) are no-journal: they never
	// append the friction journal. Only the fallback unknown-command path
	// keeps journaling.
	if (["intent", "status", "inspect", "audit", "migrate", "readiness", "journal"].includes(args[0] ?? ""))
		return execution.result;
	let warning = "";
	try {
		appendJournalEntry(root, {
			contract: "assurance_kernel/journal/v1",
			timestamp: new Date().toISOString(),
			...execution.journal,
		});
	} catch (error) {
		warning = `warning: kernel journal append failed: ${error instanceof Error ? error.message : error}\n`;
	}
	return {
		...execution.result,
		stderr: `${execution.result.stderr}${warning}`,
	};
}

// ---------------------------------------------------------------------------
// `imm-kernel approve`: the opt-in single-machine external approval seam
// (ADR 0043 Slice 2). Default-off behind v2 `external_approval`; only
// Enrollment, `resolve_user_decision` and `stop` are reachable. High-risk
// exception actions and headless QA/Review stay out (BR-OUT-2, BR-OUT-3).
// ---------------------------------------------------------------------------

export const APPROVAL_RESULT_CONTRACT = "assurance_kernel/approval_result/v1";

export interface ApproveArgs {
	task_id: string;
	mode: "enroll" | "resolve_user_decision" | "stop";
	finding_id?: string;
	resolution?: string;
	reason?: string;
	actor: string | null;
}

export function parseApproveArgs(args: string[]): ApproveArgs | string {
	const taskId = args[1];
	if (taskId === undefined || taskId.startsWith("--")) return "approve requires <task-id>";
	if (!TASK_ID_PATTERN.test(taskId)) return `invalid task id: ${taskId}`;
	const values = new Map<string, string>();
	let json = false;
	const rest = args.slice(2);
	for (let i = 0; i < rest.length; i++) {
		const flag = rest[i];
		if (flag === "--json") {
			if (json) return "duplicate flag --json";
			json = true;
			continue;
		}
		if (flag !== "--finding" && flag !== "--resolution" && flag !== "--stop" && flag !== "--actor")
			return `unknown flag: ${flag}`;
		if (values.has(flag)) return `duplicate flag ${flag}`;
		const value = rest[i + 1];
		if (value === undefined) return `${flag} requires a value`;
		values.set(flag, value);
		i++;
	}
	if (!json) return "approve requires --json";
	const finding = values.get("--finding");
	const resolution = values.get("--resolution");
	const stop = values.get("--stop");
	const actor = values.get("--actor");
	if (actor !== undefined && actor.trim().length === 0) return "--actor must be non-empty";
	if (stop !== undefined && (finding !== undefined || resolution !== undefined))
		return "--stop cannot be combined with --finding or --resolution";
	if ((finding === undefined) !== (resolution === undefined))
		return "--finding and --resolution must be given together";
	if (finding !== undefined && (finding.trim().length === 0 || resolution!.trim().length === 0))
		return "--finding and --resolution must be non-empty";
	if (stop !== undefined && stop.trim().length === 0) return "--stop requires a non-empty reason";
	const base = { task_id: taskId, actor: actor ?? null };
	if (stop !== undefined) return { ...base, mode: "stop", reason: stop };
	if (finding !== undefined) return { ...base, mode: "resolve_user_decision", finding_id: finding, resolution: resolution! };
	return { ...base, mode: "enroll" };
}

export function gitTracked(root: string, path: string): boolean {
	try {
		execFileSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		return true;
	} catch {
		return false;
	}
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Reporting only: a read fault must not turn a committed Enrollment into a rejection. */
export function runIdForTask(root: string, taskId: string): string | null {
	try {
		return currentRunId(root, taskId);
	} catch {
		return null;
	}
}

export async function approveEnroll(root: string, input: ApproveArgs, actorId: string, confirmationRef: string): Promise<KernelCommandResult> {
	const taskId = input.task_id;
	// The sidecar itself is checked first: an untracked TaskIntent is a
	// planning-input fault, not an Enrollment rejection.
	const sidecar = intentSidecarPath(taskId);
	if (existsSync(resolve(root, sidecar)) && !gitTracked(root, sidecar))
		return errorResult("intent_untracked", `planning inputs must be Git-tracked before approval: ${sidecar}`, 1);
	let read: ReturnType<typeof readTaskIntent>;
	try {
		read = readTaskIntent(root, taskId);
	} catch (error) {
		return errorResult("enrollment_rejected", errorMessage(error), 1);
	}
	const spec = inspectSpecBinding(read.intent);
	const required = [
		...(isLocalIntentPath(read.intent_ref.path) ? [] : [read.intent_ref.path]),
		...(spec.ok && spec.binding ? [spec.binding.active] : []),
	];
	const untracked = required.filter((path) => !gitTracked(root, path));
	if (untracked.length > 0)
		return errorResult("intent_untracked", `planning inputs must be Git-tracked before approval: ${untracked.join(", ")}`, 1);
	const now = new Date().toISOString();
	try {
		const preparation = preparePiCanary(root, { task_id: taskId, now });
		if (!preparation.intent) return errorResult("enrollment_rejected", "enrollment requires a readable TaskIntent", 1);
		const result = await enrollTask(root, createEnrollmentAuthorityRegistry(), {
			binding: {
				task_id: taskId,
				intent_path: preparation.intent.path,
				intent_revision: preparation.intent.revision,
				intent_content_hash: preparation.intent.content_hash,
				preparation_digest: preparation.digest,
				actor_id: actorId,
				confirmation_ref: confirmationRef,
				nonce: randomUUID(),
			},
			now,
			confirmation: { source: "external_approval", external_approval_enabled: true },
		});
		return jsonResult({
			contract: APPROVAL_RESULT_CONTRACT,
			action: "enroll",
			task_id: taskId,
			run_id: runIdForTask(root, taskId),
			lifecycle: result.record.lifecycle,
			intent_content_hash: result.record.intent_ref.content_hash,
			git_base_head: result.record.git_base_head ?? null,
			confirmation_source: result.record.confirmation_source ?? null,
		});
	} catch (error) {
		return errorResult("enrollment_rejected", errorMessage(error), 1);
	}
}

/** Null when evidence stays in the store or when the export did not succeed. */
function exportedAuditDir(root: string, target: StopTarget): string | null {
	return readSettledRunEvidence(root, target.task_id, target.run_id)?.audit_exported
		? auditRunDirPath(target.task_id, target.run_id)
		: null;
}

export async function approveRunOperation(root: string, input: ApproveArgs, actorId: string, confirmationRef: string): Promise<KernelCommandResult> {
	const taskId = input.task_id;
	const rejected = input.mode === "stop" ? "stop_rejected" : "decision_resolution_rejected";
	const claim = readBackendClaim(root);
	if (!claim || claim.task_id !== taskId || claim.lifecycle_status !== "active")
		return errorResult("no_active_claim", `task ${taskId} has no active backend claim`, 1);
	try {
		if (input.mode === "stop") {
			const target = readStopTarget(root, taskId);
			const stopped = stopRun(root, target, { reason: input.reason!, actor_id: actorId, confirmation_ref: confirmationRef });
			return jsonResult({
				contract: APPROVAL_RESULT_CONTRACT,
				action: "stop",
				task_id: taskId,
				run_id: target.run_id,
				lifecycle: stopped.record.lifecycle,
				audit_dir: exportedAuditDir(root, target),
				...(stopped.follow_up_warnings ? { follow_up_warnings: stopped.follow_up_warnings } : {}),
			});
		}
		recoverKernelStoreFollowUps(root, taskId);
		const record = readTaskRecordRaw(root, taskId).record;
		if (!record) return errorResult("no_active_claim", `task ${taskId} has no TaskRecord`, 1);
		const priorIntent = readTaskIntent(root, taskId, record.intent_ref.path, record.intent_snapshot);
		const projected = await projectAssurance(root, taskId);
		if (projected.error) return errorResult(rejected, projected.error, 1);
		const projection = projected.projection;
		const now = new Date().toISOString();
		const op = "resolve_user_decision" as const;
		const payload = { finding_id: input.finding_id!, resolution: input.resolution! };
		const action = capabilityActionFor({ op, task_id: taskId, at: now, actor_id: actorId, ...payload });
		const registry = createMutationAuthorityRegistry();
		const app = createCanaryApplication(registry);
		const binding: CapabilityBindingV2 = {
			authority_kind: "user",
			task_id: taskId,
			...(projection.run_id ? { run_id: projection.run_id } : {}),
			action_digest: digestOfAction(action),
			expected_record_hash: projection.record_revision,
			intent_revision: projection.intent_revision,
			intent_content_hash: projection.intent_content_hash,
			diff_hash: projection.diff_hash,
			actor_id: actorId,
			confirmation_ref: confirmationRef,
			findings_digest: null,
		};
		const capability = registry.issue(binding);
		const result = app.execute({
			root,
			task_id: taskId,
			operation: { op, capability, actor_id: actorId, ...payload } as never,
			prior_intent_token: priorIntent.token,
			now,
		});
		if (input.resolution === "accept_verifier_dispute")
			stagePlanningArtifactTransition(root, result.record);
		return jsonResult({
			contract: APPROVAL_RESULT_CONTRACT,
			action: "resolve_user_decision",
			task_id: taskId,
			run_id: projection.run_id,
			lifecycle: result.record.lifecycle,
			finding_id: input.finding_id,
			resolution: input.resolution,
		});
	} catch (error) {
		return errorResult(rejected, errorMessage(error), 1);
	}
}

/**
 * `imm-kernel approve <task-id> [--finding <id> --resolution <text> | --stop <reason>] [--actor <id>] --json`.
 * Async (Enrollment is), so it is exported beside the synchronous
 * `runKernelCommand` instead of changing that function's contract.
 */
export async function runKernelApproveCommand(args: string[], root = process.cwd()): Promise<KernelCommandResult> {
	const parsed = parseApproveArgs(args);
	if (typeof parsed === "string") return errorResult("invalid_command", parsed, 2);
	let enabled = false;
	try {
		enabled = resolveConfig(root).external_approval.value === true;
	} catch {
		enabled = false;
	}
	if (!enabled)
		return errorResult(
			"external_approval_disabled",
			"imm-kernel approve requires external_approval: true in the effective v2 configuration",
			1,
		);
	if (parsed.mode !== "stop") {
		const layout = inspectStorageLayout(root);
		if (layout.layout !== "ready")
			return errorResult("layout_not_ready", layout.reason ?? `storage layout is ${layout.layout}`, 1);
	}
	const actorId = parsed.actor !== null ? canonicalActorId(parsed.actor) : LITERAL_USER_ACTOR_ID;
	const confirmationRef = parsed.actor !== null ? `external_approval:${actorId}` : "external_approval";
	if (parsed.mode === "enroll") return approveEnroll(root, parsed, actorId, confirmationRef);
	return approveRunOperation(root, parsed, actorId, confirmationRef);
}

// ---------------------------------------------------------------------------
// `imm-kernel release`: the user's Host-independent exit (ADR 0045).
// ---------------------------------------------------------------------------

export const RELEASE_USAGE = "usage: imm-kernel release <task-id> [--reason <text>]";

export interface ReleaseTerminal {
	interactive: boolean;
	ask(question: string): Promise<string>;
	origin(): HostGrantOrigin;
}

function processTerminal(): ReleaseTerminal {
	return {
		interactive: process.stdin.isTTY === true && process.stderr.isTTY === true,
		ask: async (question) => {
			const { createInterface } = await import("node:readline/promises");
			const reader = createInterface({ input: process.stdin, output: process.stderr });
			// End of input is an answer too: it matches no task id, so nothing is released.
			const closed = new Promise<string>((done) => reader.once("close", () => done("")));
			try {
				return await Promise.race([reader.question(question), closed]);
			} finally {
				reader.close();
			}
		},
		origin: inspectCurrentProcessOrigin,
	};
}

/**
 * On by default: it can only give a run up. It records `stopped`, never a pass, and
 * needs the task id typed at a terminal outside any agent session.
 */
export async function runKernelReleaseCommand(
	args: string[],
	root = process.cwd(),
	terminal: ReleaseTerminal = processTerminal(),
): Promise<KernelCommandResult> {
	const [taskId, ...rest] = args;
	const validRest = rest.length === 0 || (rest.length === 2 && rest[0] === "--reason" && rest[1].trim().length > 0);
	if (!taskId || taskId.startsWith("-") || !validRest) return errorResult("invalid_command", RELEASE_USAGE, 2);
	const reason = rest[1]?.trim() ?? "user release from terminal";
	const origin = evaluateReleaseOrigin(terminal.origin());
	if (!origin.authorized)
		return errorResult("agent_release_refused", `imm-kernel release is for the user's own terminal: ${origin.reason}`, 1);
	if (!terminal.interactive)
		return errorResult("terminal_required", "imm-kernel release needs an interactive terminal to confirm the task id", 1);
	try {
		const target = readStopTarget(root, taskId);
		const answer = await terminal.ask(
			`Task: ${taskId}\nGoal: ${target.record.intent_snapshot.goal}\nThis records the task as stopped and frees the workspace. No code is changed.\nType the task id to confirm: `,
		);
		if (answer.trim() !== taskId) return errorResult("release_not_confirmed", "the typed task id does not match; nothing changed", 1);
		const stopped = stopRun(root, target, { reason, actor_id: LITERAL_USER_ACTOR_ID, confirmation_ref: "terminal_release" });
		return {
			stdout: [`Released ${taskId}: recorded as ${stopped.record.lifecycle}; no code was changed.`, ...(stopped.follow_up_warnings ?? []).map((item) => `Warning: ${item}`)].join("\n") + "\n",
			stderr: "",
			returncode: 0,
		};
	} catch (error) {
		return errorResult("release_rejected", errorMessage(error), 1);
	}
}

// ---------------------------------------------------------------------------
// `imm-kernel grant-worktree`: host-only worktree-level unattended sandbox
// delegation lease written into git-ignored `.imm/state/kernel.sqlite`.
// ---------------------------------------------------------------------------

export const GRANT_WORKTREE_USAGE =
	"usage: imm-kernel grant-worktree --unattended [--no-push] [--no-tracker] [--force] [--allow-downgrade] [--actor <id>] --json";

export interface GrantWorktreeArgs {
	unattended: boolean;
	no_push: boolean;
	no_tracker: boolean;
	force: boolean;
	allow_downgrade: boolean;
	actor: string | null;
}

export function parseGrantWorktreeArgs(args: string[]): GrantWorktreeArgs | string {
	let unattended = false;
	let noPush = false;
	let noTracker = false;
	let force = false;
	let allowDowngrade = false;
	let json = false;
	let actor: string | null = null;
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "--unattended" && !unattended) unattended = true;
		else if (arg === "--no-push" && !noPush) noPush = true;
		else if (arg === "--no-tracker" && !noTracker) noTracker = true;
		else if (arg === "--force" && !force) force = true;
		else if (arg === "--allow-downgrade" && !allowDowngrade) allowDowngrade = true;
		else if (arg === "--json" && !json) json = true;
		else if (arg === "--actor" && actor === null && args[i + 1] !== undefined) {
			actor = args[++i];
			if (!actor.trim()) return GRANT_WORKTREE_USAGE;
		} else {
			return GRANT_WORKTREE_USAGE;
		}
	}
	if (!unattended || !json) return GRANT_WORKTREE_USAGE;
	return {
		unattended,
		no_push: noPush,
		no_tracker: noTracker,
		force,
		allow_downgrade: allowDowngrade,
		actor,
	};
}

export function runKernelGrantWorktreeCommand(
	args: string[],
	root = process.cwd(),
): KernelCommandResult {
	const parsed = parseGrantWorktreeArgs(args);
	if (typeof parsed === "string") return errorResult("invalid_command", parsed, 2);
	try {
		const layout = inspectStorageLayout(root);
		if (layout.layout !== "ready") {
			return errorResult("layout_not_ready", layout.reason ?? `storage layout is ${layout.layout}`, 1);
		}
		const lease = writeWorktreeDelegation(root, {
			unattended: parsed.unattended,
			no_push: parsed.no_push,
			no_tracker: parsed.no_tracker,
			force: parsed.force,
			allow_downgrade: parsed.allow_downgrade,
			actor: parsed.actor,
		});
		return jsonResult(lease);
	} catch (error) {
		if (error instanceof WorktreeDelegationFenceError) {
			return errorResult(error.code, error.message, 1);
		}
		return errorResult("grant_worktree_failed", errorMessage(error), 1);
	}
}
