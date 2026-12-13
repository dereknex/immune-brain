import { inspectEnrollmentGitBase } from "../assurance/enrollment_git_base";
import { probeKernelStore } from "../kernel";
import { INTENT_MAX_BYTES, canonicalIntentHash, localIntentSidecarPath, parseProjectTaskIntent, parseTaskIntentV1 } from "../kernel/intent";
import { scopeEstimateFailure } from "../kernel/intent_readiness";
import { projectScopeOverlap } from "../kernel/scope_overlap";
import { commitPendingMigrationDiff } from "../kernel/storage_layout_migration";
import { LOCAL_INTENTS_RELATIVE, inspectStorageLayout } from "../kernel/storage_paths";
import { inspectRoutingPolicy } from "../managed_task_routing_policy";
import { canonicalDescriptorBytes, expandVerificationShorthand, parseVerificationDescriptor } from "../verification_descriptor";
import { closeSync, constants as fsConstants, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { INTENT_SIDECAR_PREFIX, StdinInputError, errorResult, intentActiveOwner, intentSidecarPath, journalFor, jsonResult, readBoundedCandidateFile, readBoundedStdin, sourceFailure } from "./kernel_core";
import type { KernelExecution } from "./kernel_core";

function parseAuthorFlags(args: string[]): {
	local: boolean;
	stdin: boolean;
	fromFile: string | null;
	nonFlags: string[];
	error?: KernelExecution;
} {
	let local = false;
	let stdin = false;
	let fromFile: string | null = null;
	const nonFlags: string[] = [];
	const reject = (code: string, message: string): KernelExecution => ({
		result: errorResult(code, message, 2),
		journal: journalFor(
			"intent",
			null,
			"rejected",
			"invalid_command",
			null,
			"Run imm-kernel intent author [<path>] [--local] (--from <file> | --stdin) --json.",
		),
	});
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i]!;
		if (arg === "--local") {
			local = true;
			continue;
		}
		if (arg === "--stdin") {
			stdin = true;
			continue;
		}
		if (arg === "--json") continue;
		if (arg === "--from") {
			const next = args[i + 1];
			if (!next || next.startsWith("-")) {
				return {
					local,
					stdin,
					fromFile,
					nonFlags,
					error: reject("invalid_command", "imm-kernel intent author --from requires a file path"),
				};
			}
			if (fromFile !== null) {
				return {
					local,
					stdin,
					fromFile,
					nonFlags,
					error: reject("invalid_command", "imm-kernel intent author accepts at most one --from option"),
				};
			}
			fromFile = next;
			i += 1;
			continue;
		}
		if (arg.startsWith("--from=")) {
			const value = arg.slice("--from=".length);
			if (!value) {
				return {
					local,
					stdin,
					fromFile,
					nonFlags,
					error: reject("invalid_command", "imm-kernel intent author --from requires a non-empty file path"),
				};
			}
			if (fromFile !== null) {
				return {
					local,
					stdin,
					fromFile,
					nonFlags,
					error: reject("invalid_command", "imm-kernel intent author accepts at most one --from option"),
				};
			}
			fromFile = value;
			continue;
		}
		if (arg.startsWith("-")) {
			return {
				local,
				stdin,
				fromFile,
				nonFlags,
				error: reject("invalid_command", `unsupported intent author option: ${arg}`),
			};
		}
		nonFlags.push(arg);
	}
	return { local, stdin, fromFile, nonFlags };
}

/**
 * Canonical `imm-kernel intent author [<path>] [--local] (--stdin | --from <file>) --json`.
 * Host-neutral TaskIntent draft creation: strict parsing, verification
 * descriptor/shorthand canonicalization, and exclusive no-overwrite creation of
 * one draft (under `docs/plans/` or, with `--local`, untracked under
 * `.imm/state/intents/`). Never stages Git, enrolls, writes workflow state or
 * journal, or overwrites.
 */
export function runIntentAuthor(args: string[], root: string): KernelExecution {
	const flags = parseAuthorFlags(args);
	if (flags.error) return flags.error;
	const { local, stdin, fromFile, nonFlags } = flags;
	if (local ? nonFlags.length > 1 : nonFlags.length !== 1)
		return {
			result: errorResult(
				"invalid_command",
				local
					? "imm-kernel intent author --local accepts at most one destination path"
					: "imm-kernel intent author requires exactly one destination path",
				2,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"invalid_command",
				null,
				"Run imm-kernel intent author [<path>] [--local] (--from <file> | --stdin) --json.",
			),
		};
	if (stdin && fromFile !== null)
		return {
			result: errorResult(
				"invalid_command",
				"imm-kernel intent author --stdin and --from are mutually exclusive",
				2,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"invalid_command",
				null,
				"Pass either --from <file> or --stdin, not both.",
			),
		};
	if (!stdin && fromFile === null)
		return {
			result: errorResult(
				"stdin_required",
				"imm-kernel intent author requires --stdin or --from <file> for the bounded candidate input",
				2,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"invalid_command",
				null,
				"Run imm-kernel intent author [<path>] [--local] (--from <file> | --stdin) --json.",
			),
		};
	const pathArg = nonFlags[0];
	// Routing policy must resolve to the active kernel_task_intent route (or be
	// absent for `--local` single-task authoring; invalid policies always block).
	const policy = inspectRoutingPolicy(root);
	if (policy.policy_status === "invalid") {
		return {
			result: errorResult(
				"routing_policy_invalid",
				`routing policy is present but cannot be trusted (${policy.reason_code}); new managed authority is blocked`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"routing_policy_invalid",
				null,
				"Repair or remove the policy file; authoring requires the active kernel_task_intent route.",
			),
		};
	}
	const policyActive = policy.policy_status === "active" && policy.route === "kernel_task_intent";
	const localWithoutPolicy = local && policy.policy_status === "legacy_v3" && policy.ownership === "absent";
	if (!policyActive && !localWithoutPolicy) {
		return {
			result: errorResult(
				"intent_authoring_not_routed",
				"intent authoring requires the active kernel_task_intent routing policy",
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"routing_unavailable",
				null,
				"Activate the Git-owned managed-task routing policy before authoring.",
			),
		};
	}

	// Pending diffs may be committed; conversion stays on the explicit command.
	let layout = inspectStorageLayout(root);
	if (layout.layout === "migration_uncommitted") {
		try {
			commitPendingMigrationDiff(root);
			layout = inspectStorageLayout(root);
		} catch (error) {
			return sourceFailure("intent", error);
		}
	}
	if (layout.layout === "migration_blocked_active") {
		return {
			result: errorResult(
				"layout_migration_blocked",
				layout.reason ?? "an active old-layout owner blocks migration",
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_invalid",
				null,
				"Settle or stop the active old-layout owner with the prior runtime before authoring.",
			),
		};
	}
	if (layout.layout === "recovery_required") {
		const marker = layout.pending_marker ? ` (${layout.pending_marker})` : "";
		return {
			result: errorResult(
				"layout_recovery_required",
				layout.reason
					? `${layout.reason}; settle or recover the pending transaction marker${marker} with the runtime that wrote it before retrying`
					: `a retired transaction marker${marker} exists; settle or recover the pending transaction marker${marker} with the runtime that wrote it first`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_invalid",
				null,
				`Settle or recover the pending transaction marker${marker} with the runtime that wrote it, then retry intent author.`,
			),
		};
	}
	if (layout.layout === "migration_required") {
		// Authoring never migrates implicitly: the retired layout is converted by
		// the explicit claimless command only, so creating a draft cannot publish a
		// database or retire historical files behind the operator's back.
		return {
			result: errorResult(
				"layout_migration_required",
				`${layout.reason ?? "storage layout is not ready"}; run imm-kernel migrate --storage-layout first`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_invalid",
				null,
				"Run imm-kernel migrate --storage-layout, then retry intent author.",
			),
		};
	}
	if (layout.layout !== "ready") {
		return {
			result: errorResult(
				"layout_not_ready",
				layout.reason ?? `storage layout is ${layout.layout}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"source_invalid",
				null,
				"Resolve the reported layout condition before retrying authoring.",
			),
		};
	}

	try {
		probeKernelStore(root);
	} catch (error) {
		return sourceFailure("intent", error);
	}

	// Existing managed ownership rejects before opening the destination.
	const owner = intentActiveOwner(root);
	if (owner.kernel)
		return {
			result: errorResult(
				"kernel_owner_active",
				"an active Kernel claim already owns this workspace; authoring is blocked",
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"kernel_owner_active",
				null,
				"Route to drive instead of authoring a new draft.",
			),
		};
	if (owner.v3)
		return {
			result: errorResult(
				"v3_owner_nonterminal",
				"a nonterminal v3 Plan owns this workspace; authoring is blocked",
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"v3_owner_nonterminal",
				null,
				"Finish or terminate the active v3 Plan before authoring.",
			),
		};

	// Bounded stdin or file candidate, then authoring defaults + strict parsing.
	let candidate: string;
	try {
		candidate =
			fromFile !== null
				? readBoundedCandidateFile(root, fromFile, INTENT_MAX_BYTES)
				: readBoundedStdin(INTENT_MAX_BYTES);
	} catch (error) {
		const code = error instanceof StdinInputError ? error.code : "candidate_oversize";
		const message =
			error instanceof Error ? error.message : String(error);
		const journalReason =
			code === "candidate_oversize"
				? "input_oversize"
				: code === "invalid_command"
					? "invalid_command"
					: "input_invalid";
		return {
			result: errorResult(
				code,
				code === "candidate_oversize" && fromFile === null
					? `candidate stdin exceeds the TaskIntent bound: ${message}`
					: message,
				code === "invalid_command" ? 2 : 1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				journalReason,
				null,
				fromFile !== null
					? "Provide a readable regular TaskIntent JSON file within the TaskIntent byte bound."
					: "Pass --from <file> or pipe a non-empty TaskIntent JSON payload via stdin.",
			),
		};
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch (error) {
		return {
			result: errorResult(
				"candidate_invalid",
				`candidate is not valid JSON: ${error instanceof Error ? error.message : error}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"input_invalid",
				null,
				"Submit a complete task_intent/v1 JSON candidate.",
			),
		};
	}
	// Apply authoring defaults (`owner: "user"`, `revision: 1`) when omitted
	// during authoring only; `parseTaskIntentV1` stays strict for persisted files.
	let normalizedCandidate: unknown = parsed;
	if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
		const record = parsed as Record<string, unknown>;
		const withDefaults: Record<string, unknown> = {
			...record,
			...(!Object.hasOwn(record, "owner") || record.owner === undefined ? { owner: "user" } : {}),
			...(!Object.hasOwn(record, "revision") || record.revision === undefined ? { revision: 1 } : {}),
		};
		if (Array.isArray(withDefaults.acceptance)) {
			const expandedAcceptance: unknown[] = [];
			for (const item of withDefaults.acceptance as unknown[]) {
				if (item !== null && typeof item === "object" && !Array.isArray(item) && Object.hasOwn(item, "verification")) {
					const itemObj = item as Record<string, unknown>;
					try {
						const canonical = canonicalDescriptorBytes(expandVerificationShorthand(itemObj.verification));
						expandedAcceptance.push({ ...itemObj, verification: canonical });
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						if (message.includes("verification_shorthand_unsafe")) {
							return {
								result: errorResult("verification_shorthand_unsafe", message, 1),
								journal: journalFor(
									"intent",
									null,
									"rejected",
									"intent_invalid",
									null,
									"Use an argv array, a metacharacter-free command string, or a canonical verification_descriptor/v2 JSON object.",
								),
							};
						}
						return {
							result: errorResult(
								"intent_invalid",
								`candidate acceptance verification failed strict verification_descriptor/v2 parsing: ${message}`,
								1,
							),
							journal: journalFor(
								"intent",
								null,
								"rejected",
								"intent_invalid",
								null,
								"Fix the reported verification_descriptor/v2 violations and retry.",
							),
						};
					}
				} else {
					expandedAcceptance.push(item);
				}
			}
			normalizedCandidate = { ...withDefaults, acceptance: expandedAcceptance };
		} else {
			normalizedCandidate = withDefaults;
		}
	}

	let intent: ReturnType<typeof parseTaskIntentV1>;
	try {
		intent = parseProjectTaskIntent(root, normalizedCandidate);
	} catch (error) {
		return {
			result: errorResult(
				"intent_invalid",
				`candidate failed strict task_intent/v1 parsing: ${error instanceof Error ? error.message : error}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"intent_invalid",
				null,
				"Fix the reported task_intent/v1 violations and retry.",
			),
		};
	}

	let scopeFailure: string | null;
	try { scopeFailure = scopeEstimateFailure(root, intent); }
	catch (error) { return sourceFailure("intent", error); }
	if (scopeFailure) return {
		result: errorResult("scope_estimate_too_wide", scopeFailure, 1),
		journal: journalFor("intent", null, "rejected", "intent_invalid", null, scopeFailure),
	};

	// Task/path identity: destination must be docs/plans/<task-id>.intent.json
	// or, with `--local`, .imm/state/intents/<task-id>.intent.json.
	let sidecarPath: string;
	try {
		sidecarPath = local ? localIntentSidecarPath(intent.task_id) : intentSidecarPath(intent.task_id);
	} catch (error) {
		return {
			result: errorResult(
				"task_id_invalid",
				`task id is invalid: ${error instanceof Error ? error.message : error}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"intent_invalid",
				null,
				"Use a task id matching the sidecar naming convention.",
			),
		};
	}
	const canonicalRoot = resolve(root);
	if (pathArg !== undefined) {
		const targetArg = resolve(canonicalRoot, pathArg);
		if (!targetArg.startsWith(canonicalRoot + "/")) {
			return {
				result: errorResult("destination_invalid", "destination escapes the project root", 1),
				journal: journalFor(
					"intent",
					null,
					"rejected",
					"destination_invalid",
					null,
					"The intent destination must stay inside the project.",
				),
			};
		}
		if (pathArg !== sidecarPath && targetArg !== resolve(canonicalRoot, sidecarPath)) {
			return {
				result: errorResult(
					"task_path_mismatch",
					`destination must be ${sidecarPath} for task ${intent.task_id}`,
					1,
				),
				journal: journalFor(
					"intent",
					null,
					"rejected",
					"task_path_mismatch",
					null,
					"Author the intent to its canonical sidecar path.",
				),
			};
		}
	}

	// Canonicalize every acceptance verification string through the shared parser.
	let canonicalAcceptance: Array<{
		id: string;
		assertion: string;
		verification: string;
	}>;
	try {
		canonicalAcceptance = intent.acceptance.map((item) => ({
			id: item.id,
			assertion: item.assertion,
			verification: canonicalDescriptorBytes(
				parseVerificationDescriptor(item.verification),
			),
		}));
	} catch (error) {
		return {
			result: errorResult(
				"intent_invalid",
				`candidate acceptance verification failed strict verification_descriptor/v2 parsing: ${error instanceof Error ? error.message : error}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"intent_invalid",
				null,
				"Fix the reported verification_descriptor/v2 violations and retry.",
			),
		};
	}
	const canonicalIntent = {
		contract: intent.contract,
		task_id: intent.task_id,
		owner: intent.owner,
		goal: intent.goal,
		acceptance: canonicalAcceptance,
		scope_hint: intent.scope_hint,
		...(intent.scope_size_reason === undefined ? {} : { scope_size_reason: intent.scope_size_reason }),
		risk: intent.risk,
		revision: intent.revision,
	};
	const canonicalBytes = `${JSON.stringify(canonicalIntent, null, 2)}\n`;
	const contentHash = canonicalIntentHash(canonicalIntent);

	// Exclusive no-overwrite creation of exactly one regular file.
	const destination = resolve(canonicalRoot, sidecarPath);
	if (!destination.startsWith(canonicalRoot + "/"))
		return {
			result: errorResult("destination_invalid", "destination escapes the project root", 1),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"destination_invalid",
				null,
				"The intent destination must stay inside the project.",
			),
		};
	if (local) {
		for (const relDir of [".imm", ".imm/state", LOCAL_INTENTS_RELATIVE]) {
			const dirPath = resolve(canonicalRoot, relDir);
			try {
				const stat = lstatSync(dirPath);
				if (stat.isSymbolicLink() || !stat.isDirectory()) {
					return {
						result: errorResult("destination_parent_invalid", `${relDir} is not a directory`, 1),
						journal: journalFor(
							"intent",
							null,
							"rejected",
							"destination_parent_invalid",
							null,
							`The ${relDir} directory must not be a symlink or non-directory.`,
						),
					};
				}
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
					return {
						result: errorResult("destination_parent_invalid", `${relDir} is unreadable`, 1),
						journal: journalFor(
							"intent",
							null,
							"rejected",
							"destination_parent_invalid",
							null,
							`The ${relDir} directory must be readable.`,
						),
					};
				}
			}
		}
		mkdirSync(resolve(canonicalRoot, LOCAL_INTENTS_RELATIVE), { recursive: true });
	} else {
		const parent = resolve(canonicalRoot, INTENT_SIDECAR_PREFIX);
		try {
			const parentStat = lstatSync(parent);
			if (!parentStat.isDirectory())
				return {
					result: errorResult("destination_parent_invalid", "docs/plans is not a directory", 1),
					journal: journalFor(
						"intent",
						null,
						"rejected",
						"destination_parent_invalid",
						null,
						"The docs/plans directory must exist.",
					),
				};
		} catch {
			return {
				result: errorResult(
					"destination_parent_missing",
					"docs/plans does not exist; parent creation is never implicit",
					1,
				),
				journal: journalFor(
					"intent",
					null,
					"rejected",
					"destination_parent_missing",
					null,
					"Create docs/plans explicitly before authoring.",
				),
			};
		}
	}
	let fd: number;
	try {
		fd = openSync(
			destination,
			fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
			0o644,
		);
	} catch (error) {
		const code = (error as { code?: string }).code;
		const reason =
			code === "EEXIST"
				? "destination already exists; no-overwrite authoring never replaces it"
				: code === "ENOENT"
					? "destination parent does not exist"
					: `destination cannot be created: ${error instanceof Error ? error.message : error}`;
		return {
			result: errorResult("destination_exists", reason, 1),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"destination_exists",
				null,
				"Remove or rename the existing file; drafts are never overwritten.",
			),
		};
	}
	try {
		writeFileSync(fd, canonicalBytes, "utf8");
	} catch (error) {
		closeSync(fd);
		return {
			result: errorResult(
				"destination_write_failed",
				`draft write failed: ${error instanceof Error ? error.message : error}`,
				1,
			),
			journal: journalFor(
				"intent",
				null,
				"rejected",
				"destination_write_failed",
				null,
				"Retry authoring after fixing the destination.",
			),
		};
	}
	closeSync(fd);

	let localEnrollmentReady = false;
	if (local) {
		try {
			inspectEnrollmentGitBase(canonicalRoot);
			localEnrollmentReady = true;
		} catch {
			localEnrollmentReady = false;
		}
	}

	return {
		result: jsonResult(
			{
				contract: "assurance_kernel/intent_author/v1",
				path: sidecarPath,
				task_id: intent.task_id,
				content_hash: contentHash,
				revision: intent.revision,
				git_tracked: false,
				...(local ? { local: true } : {}),
				enrollment_ready: local ? localEnrollmentReady : false,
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

/**
 * Canonical `imm-kernel intent validate <path> --json`.
 * Zero writes: no friction journal, migration, lock, receipt, observation,
 * TaskRecord, claim, Ledger, Git index, or session write. Returns a stable
 * bounded projection.
 */
/**
 * Read-only: compare the `scope_hint` of two or more TaskIntents of one
 * Initiative and report every overlapping entry pair plus the start waves the
 * Batch Plan would use. Optional `--blocked-by a=b,c` edges order the waves the
 * way the Initiative's dependencies do. Writes nothing.
 */
export function runIntentOverlap(args: string[], root: string): KernelExecution {
	const usage = "Run imm-kernel intent overlap <path> <path>... [--blocked-by <task-id>=<task-id>,...] --json.";
	const reject = (message: string): KernelExecution => ({
		result: errorResult("invalid_command", message, 2),
		journal: journalFor("intent", null, "rejected", "invalid_command", null, usage),
	});
	const paths: string[] = [];
	const blockedBy = new Map<string, string[]>();
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index]!;
		if (arg === "--json") continue;
		if (arg === "--blocked-by") {
			const edge = args[++index] ?? "";
			const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)=([A-Za-z0-9._,-]+)$/.exec(edge);
			if (!match) return reject(`invalid --blocked-by edge: ${edge}`);
			blockedBy.set(match[1]!, match[2]!.split(",").filter(Boolean));
			continue;
		}
		if (arg.startsWith("-")) return reject(`unsupported intent overlap option: ${arg}`);
		paths.push(arg);
	}
	if (paths.length < 2) return reject("imm-kernel intent overlap requires at least two paths");
	const children: Array<{ task_id: string; blocked_by: string[]; scope_hint: string[] }> = [];
	for (const path of paths) {
		let intent: { task_id?: unknown; scope_hint?: unknown };
		try {
			intent = JSON.parse(readFileSync(resolve(root, path), "utf8"));
		} catch (error) {
			return { result: errorResult("source_invalid", `cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`, 1), journal: journalFor("intent", null, "rejected", "source_read_failed", null, usage) };
		}
		if (typeof intent.task_id !== "string" || !Array.isArray(intent.scope_hint) || intent.scope_hint.some((entry) => typeof entry !== "string"))
			return { result: errorResult("source_invalid", `${path} has no task_id and string scope_hint`, 1), journal: journalFor("intent", null, "rejected", "source_invalid", null, usage) };
		children.push({ task_id: intent.task_id, blocked_by: [], scope_hint: intent.scope_hint as string[] });
	}
	const known = new Set(children.map((child) => child.task_id));
	for (const child of children) child.blocked_by = (blockedBy.get(child.task_id) ?? []).filter((id) => known.has(id));
	let report: ReturnType<typeof projectScopeOverlap>;
	try {
		report = projectScopeOverlap(children);
	} catch (error) {
		return reject(error instanceof Error ? error.message : String(error));
	}
	return { result: jsonResult(report, 0), journal: journalFor("intent", null, "ok", "command_ok", null, null) };
}
