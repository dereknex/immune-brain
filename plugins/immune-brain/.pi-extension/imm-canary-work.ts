

// The Pi adapter imports the host-neutral runtime modules statically, exactly
// as the Claude adapter does; the retired dynamic-import isolation layer is
// gone. The adapter-owned logic that used to live behind it (the
// record-aware intent read, the tracker terminal wrapper, the shared batch
// progression accessors) is defined below, next to the machinery it uses.
import { activeTaskNotice } from "../runtime/assurance/active_task_notice";
import { projectTaskStatus, type StatusProjectionResult } from "../runtime/assurance/coordinator";
import { recognizePhaseEntry } from "../runtime/assurance/phase_entry";
import { deriveAuthorizationOperation } from "../runtime/authorization_operation";
import { resolveConfig } from "../runtime/config/layered_config";
import { readGitIntegrationPreference } from "../runtime/git_integration_preference";
import { NativeAuthorityError } from "../runtime/host-core/interaction";
import { readBackendClaim } from "../runtime/kernel/backend_claim";
import { RISK_FLOOR_DECLARATION_PATH } from "../runtime/kernel/risk_floor";
import { readCommittedRecord, readTaskRecordRaw, withKernelStoreLockForTask } from "../runtime/kernel/storage";
import { normalizeSettlementDisclosure } from "../runtime/kernel/validation";
import {
	detectBlockedPushCommand,
	detectSelfGrantCommand,
	extractShellCommandsFromToolArgs,
	hasActiveWorktreeDelegation,
	markInSessionAgentHostProcess,
	WorktreeDelegationFenceError,
} from "../runtime/kernel/worktree_delegation";
import { migrateLegacyLayout } from "../runtime/kernel/storage_layout_migration";
import { inspectStorageLayout, listLocalCandidateIntents, statusLayoutPreflight } from "../runtime/kernel/storage_paths";
import { pluginSourceSkewWarning, watchBundleIdentity, type BundleIdentityWatch } from "../runtime/plugin_source_skew";
import { PLUGIN_VERSION } from "../runtime/plugin_version";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderCanaryCall, renderCanaryResult } from "./pi-canary-assurance";
import { PiReviewHost } from "./pi-canary-assurance-progression";
import { clearTerminalTaskRailOnInput, notifyOnce, presentTaskOverviewOverlay, presentTaskRail, presentTaskRailResult, resetInteractionPresentation, USER_ATTENTION_EVENT, type UserAttentionEventV1 } from "./pi-canary-interaction";
import type { InvocationToken } from "./pi-canary-invocations";
import { PiRuntime, type ToolMeta } from "./pi-host-runtime";
import { registerPiRunContinuation } from "./pi-run-continuation";
import { announceSkippedCopy, claimProcess, copySource } from "./single-copy";
import { uxText } from "./ux-language";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { GLOBAL_PI_PROGRESSION_KEY, UX_LANG, createPiAssuranceProgressionPorts, createPiNativeConfirmation, piEntryToken, piLocalNames, piPhaseEntries, piRunEntryRefusal, piSessionId, projectAssuranceForTask, recordPiPhaseInput, revokePiPhaseEntry, type ActiveAuthorizeCall, type AuthorizeOperation, type CanaryWorkExtensionDependencies } from "./imm-canary-work-core";
import { buildTaskOverview, enrichAssuranceResult, failCanaryTool, reconcileRefsQuietly, recoveryActionForAssuranceFailure, requestedScope, throwIfCanaryToolFailure, toCanaryOperation, toolResult } from "./imm-canary-work-support";
import type { DerivedAuthorizationOperation } from "../runtime/authorization_operation";
import { reviewReworkFindings } from "../runtime/assurance/coordinator";
import { buildReviewPrompt, classifyReviewWorkload, deriveQaJobTimeoutMs, parseAssuranceVerdict, QA_JOB_TIMEOUT_SECONDS, REVIEW_DISPATCH_TIMEOUT_MS, REVIEW_PREPARATION_TIMEOUT_MS, REVIEW_TIMING_PROFILES, REVIEW_VERDICT_VALIDATION_TIMEOUT_MS, snapshotDigest } from "./pi-canary-assurance-progression";
export { advancePiTask, createPiAssuranceProgressionPorts, createPiNativeConfirmation, diffSnapshotOf, getSharedPiProgression, piEntryToken, piRunEntryRefusal, projectAssuranceForTask, readTaskIntentForRecord, recordPiPhaseInput, revokePiPhaseEntry } from "./imm-canary-work-core";
export type { ActiveAuthorizeCall, AuthorizeOperation, CanaryWorkExtensionDependencies, PiConfirmationHooks } from "./imm-canary-work-core";
export { buildUserDecisionOperation, recordCancelledUserDecision, toCanaryOperation } from "./imm-canary-work-support";

export { buildSnapshot, ensureReviewRevision as ensureTaskReviewRevision } from "../runtime/assurance/verdict_authority";

export type { SnapshotDescriptorInput } from "../runtime/assurance/verdict_authority";

const TASK_INTENT_SCHEMA = Type.Object({
	contract: Type.Literal("assurance_kernel/task_intent/v1"),
	task_id: Type.String(),
	goal: Type.String(),
	acceptance: Type.Array(
		Type.Object({
			id: Type.String(),
			assertion: Type.String(),
			verification: Type.String(),
		}),
	),
	scope_hint: Type.Array(Type.String()),
	risk: Type.Union([
		Type.Literal("routine"),
		Type.Literal("material"),
		Type.Literal("critical"),
	]),
	revision: Type.Number(),
	owner: Type.Literal("user"),
});

export type { AssuranceRole } from "./pi-canary-assurance";

const PI_EXTENSION_FILE = fileURLToPath(import.meta.url);
const PI_EXTENSION_DIR = dirname(PI_EXTENSION_FILE);
const PI_STALE_BUNDLE_RECOVERY =
	"reload or restart Pi (/reload or restart the Pi session) so it loads the current immune-brain extension, then retry in the current Host";

/**
 * Watch both the loaded Pi extension entry and the shared runtime build proxy
 * so updating either `.pi-extension/` or `runtime/` marks the loaded extension
 * stale until Pi reloads.
 */
function defaultPiBundleIdentity(): BundleIdentityWatch {
	const bundled = resolve(PI_EXTENSION_DIR, "../dist/claude/mcp-server.mjs");
	const runtimeProxy = existsSync(bundled) ? bundled : resolve(PI_EXTENSION_DIR, "../runtime/plugin_version.ts");
	const paths = [...new Set([PI_EXTENSION_FILE, runtimeProxy])];
	const watchers = paths.map((path) => watchBundleIdentity(path));
	let staleWatcher: BundleIdentityWatch | null = null;
	return {
		get path() {
			return (staleWatcher ?? watchers[0])!.path;
		},
		get sha256() {
			return (staleWatcher ?? watchers[0])!.sha256;
		},
		stale() {
			if (staleWatcher) return true;
			for (const watcher of watchers) {
				if (watcher.stale()) {
					staleWatcher = watcher;
					return true;
				}
			}
			return false;
		},
	};
}

function defaultKernelCliPath(): string | null {
	const candidate = resolve(PI_EXTENSION_DIR, "../bin/imm-kernel");
	return existsSync(candidate) ? candidate : null;
}

function deduplicateStatusWarnings<T extends { code?: string; message?: string; paths?: unknown }>(warnings: readonly T[]): T[] {
	const seen = new Set<string>();
	const out: T[] = [];
	for (const warning of warnings) {
		const key = `${String(warning.code ?? "")}:${String(warning.message ?? "")}:${JSON.stringify(warning.paths ?? [])}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(warning);
	}
	return out;
}

export default function (
	pi: ExtensionAPI,
	dependencies: CanaryWorkExtensionDependencies = {},
) {
	// A second copy of the plugin in this process registers nothing (C-1).
	const claim = claimProcess(copySource(import.meta.url));
	if (!claim.active) { announceSkippedCopy(pi as never, claim); return; }
	markInSessionAgentHostProcess("pi_extension");
	const bundle = dependencies.bundleIdentity ?? defaultPiBundleIdentity();
	const kernelCliPath = defaultKernelCliPath();
	const staleBundleMessage = () =>
		`this Pi extension started from ${bundle.path}, which changed on disk after startup; it still runs the old plugin build (${PLUGIN_VERSION})`;
	// One progression per extension load, published for the batch gate to reuse.
	// Reusing whatever instance a previous load left behind would leak another
	// session's Review reservations into this one, so the load always replaces it.
	const ports = createPiAssuranceProgressionPorts(dependencies);
	const runtime = new PiRuntime({
		cwd: process.cwd(),
		ports,
		...(ports.authorityOverrides ? { authorityOverrides: ports.authorityOverrides } : {}),
	});
	(globalThis as any)[GLOBAL_PI_PROGRESSION_KEY] = runtime;
	const activeAuthorizeCalls = new Map<string, ActiveAuthorizeCall>();
	runtime.bindNativeConfirmation(createPiNativeConfirmation(pi, () => railContext, {
		resolveCall: (toolCallId) => (toolCallId ? activeAuthorizeCalls.get(toolCallId) : undefined),
		isSessionValid: (startGen, invocation) =>
			runtime.coordinator.sessionActiveValue()
			&& (startGen === undefined || runtime.coordinator.sessionGenerationValue() === startGen)
			&& (!invocation || runtime.coordinator.invocationState(invocation) === "open"),
		onAfterSidecarStage: async () => {
			await dependencies.authorizationAfterSidecarStage?.();
		},
	}));

	let railContext: ExtensionContext | undefined;
	const refreshTaskRail = async (ctx: ExtensionContext) => {
		try {
			const claim = await readBackendClaim(ctx.cwd);
			if (!claim) return;
			const projection = await projectAssuranceForTask(ctx.cwd, claim.task_id);
			if (projection.error) {
				presentTaskRail(ctx, {
					task_id: claim.task_id,
					state: "Blocked",
					result: projection.error,
					next: uxText(UX_LANG, "Inspect authority state", "检查权限状态"),
				});
				return;
			}
			presentTaskRailResult(ctx, claim.task_id, {
				state: "status",
				operation: "status",
				task_state: projection.projection,
				result: "Authoritative Assurance projection loaded",
				next_action: projection.projection.next_obligation,
			});
		} catch (error) {
			notifyOnce(
				ctx,
				"task-rail:projection",
				`Task Rail projection failed: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
		}
	};
	const attentionEvents = pi.events as unknown as {
		on?: (name: string, listener: (event: UserAttentionEventV1) => void) => void;
	} | undefined;
	attentionEvents?.on?.(USER_ATTENTION_EVENT, (event) => {
		if (!event.active || !railContext) return;
		presentTaskRail(railContext, {
			task_id: event.task_id,
			state: "Approval required",
			result: event.label ?? "Literal-user decision required",
			next: "Complete or cancel the native authorization dialog",
		});
	});
	pi.on("input", async (event, ctx) => {
		if (event.source === "extension") return { action: "continue" } as const;
		recordPiPhaseInput(event, ctx);
		railContext = ctx;
		clearTerminalTaskRailOnInput(ctx);
		await refreshTaskRail(ctx);
		return { action: "continue" } as const;
	});

	// Validate dispatch before the receipt observer records an Agent call.
	registerPiRunContinuation(pi, {
		entry: (text, root) => recognizePhaseEntry(text, piLocalNames(root), "pi"),
		revokeEntry: revokePiPhaseEntry,
		entryState: (sessionId) => piPhaseEntries().get(sessionId) ?? null,
	});
	pi.registerCommand("imm-tasks", {
		handler: async (_args: string, ctx?: ExtensionContext) => {
			if (!ctx || ctx.mode !== "tui") return;
			try {
				const view = await buildTaskOverview(ctx.cwd);
				await presentTaskOverviewOverlay(ctx, view);
			} catch (error) {
				notifyOnce(
					ctx,
					"task-overview:command",
					`Task overview failed: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
		},
	});

	pi.on("session_start", async (_event: unknown, ctx?: ExtensionContext) => {
		runtime.coordinator.onSessionStart();
		if (!ctx) return;
		railContext = ctx;
		runtime.bindWorkspace(ctx.cwd);
		await reconcileRefsQuietly(ctx.cwd);
		if (ctx.mode !== "tui") return;
		await refreshTaskRail(ctx);
	});
	pi.on("before_agent_start", async (event: { prompt?: string; systemPrompt?: string }, ctx?: ExtensionContext) => {
		// Advisory only: an active Managed task is announced, never resumed.
		const notice = await activeTaskNotice(ctx?.cwd ?? process.cwd());
		if (!notice || typeof event.systemPrompt !== "string") return undefined;
		return { systemPrompt: `${event.systemPrompt}\n\n${notice}` };
	});
	pi.on("tool_call", (event: { toolName?: string; input?: unknown; toolCallId?: string }, ctx?: ExtensionContext) => {
		if (ctx) {
			railContext = ctx;
			runtime.bindWorkspace(ctx.cwd);
		}
		if (event.toolName !== "imm_kernel_canary") {
			const commands = extractShellCommandsFromToolArgs(event.input);
			const cwd = ctx?.cwd ?? process.cwd();
			for (const command of commands) {
				const selfGrantReason = detectSelfGrantCommand(command);
				if (selfGrantReason) return { block: true, reason: selfGrantReason };
				const pushBlockedReason = detectBlockedPushCommand(command, cwd);
				if (pushBlockedReason) return { block: true, reason: pushBlockedReason };
			}
		}
		if (event.toolName === "Agent") {
			// ADR 0017: validate a marker-targeted dispatch before binding the verifier.
			return (runtime.host as PiReviewHost).observeVerifierDispatch(event.input as Record<string, unknown> | undefined, event.toolCallId);
		}
	});
	pi.on("tool_result", (event: unknown, ctx?: ExtensionContext) => {
		if (ctx) {
			railContext = ctx;
			runtime.bindWorkspace(ctx.cwd);
		}
		const result = event as { toolName?: string; details?: Record<string, unknown>; toolCallId?: string; content?: Array<{ type?: string; text?: string }> };
		if (result.toolName === "Agent" && result.toolCallId) {
			// ADR 0017: record the verifier's own result bytes for receipt-bound submission.
			const text = Array.isArray(result.content)
				? result.content.filter((part) => typeof part?.text === "string").map((part) => part.text as string).join("\n")
				: "";
			(runtime.host as PiReviewHost).observeVerifierResult(result.toolCallId, text);
		}
	});
	pi.on("session_shutdown", async (_event: unknown, ctx?: ExtensionContext) => {
		// ADR 0025: the entry token ends with its session.
		revokePiPhaseEntry(piSessionId(ctx ?? railContext));
		resetInteractionPresentation(ctx ?? railContext);
		railContext = undefined;
		await runtime.shutdown();
	});

	pi.registerTool({
		name: "imm_kernel_canary",
		label: "Kernel canary assurance and executor operations",
		description:
			"Advance observable QA/Review orchestration, record executor facts, or request host confirmation for one enrolled Kernel canary task.",
		promptSnippet: "Kernel canary: record facts, run foreground QA, then submit one structured Review verdict without polling.",
		promptGuidelines: [
			"Only the exact enrolled canary task is routable; verify the active backend claim first via status.",
			"After implementation and focused verification, stage the scoped changes, call advance_assurance (which freezes artifacts automatically), and consume its direct terminal result; do not poll or create a detached job.",
			"When advance_assurance returns review_ready with a review_session, run its run_command once from your own shell (or create_command + await_command when resuming an existing handle), then call submit_review without a verdict to apply the receipt.",
			"When submit_review returns verification_ready with a verification_session, run its run_command once from your own shell (or create_command + await_command), then call submit_verification without a result; otherwise invoke its exact foreground Agent once, then call submit_verification.",
			"For a complete breaking revision, call approve_breaking_intent_revision with the complete next_intent directly; do not ask for chat pre-confirmation because the host opens the single native confirmation before applying it.",
			"For a proven stale authority claim, call repair_authority_state directly; the Kernel revalidates and removes only the redundant claim without user interaction.",
			"After awaiting_user, call request_authorization directly so the host opens the single native confirmation; do not ask for chat pre-confirmation or ask the user to copy or report a command.",
		],
		parameters: Type.Object({
			task_id: Type.Optional(Type.String({ pattern: "^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$" })),
			action: Type.Union([
				Type.Object({ op: Type.Literal("status"), initiative_slug: Type.Optional(Type.String()) }),
				Type.Object({
					op: Type.Literal("enroll"),
					initiative_slug: Type.Optional(Type.String()),
					intent: Type.Optional(Type.Unknown()),
				}),
				Type.Object({
					op: Type.Literal("advance_assurance"),
					settlement_disclosure: Type.Optional(Type.Array(Type.String())),
				}),
				Type.Object({ op: Type.Literal("submit_review"), verdict: Type.Optional(Type.Unknown()) }),
				Type.Object({ op: Type.Literal("submit_verification"), result: Type.Optional(Type.String()) }),
				// record_revision: an optional TaskRecord revision; a record that moved since is refused as stale.
				Type.Object({ op: Type.Literal("request_authorization"), record_revision: Type.Optional(Type.String()) }),
				Type.Object({ op: Type.Literal("request_stop"), record_revision: Type.Optional(Type.String()) }),
				Type.Object({ op: Type.Literal("repair_authority_state") }),
				Type.Object({
					op: Type.Literal("record_finding"),
					finding: Type.Object({
						id: Type.String(),
						kind: Type.Union([Type.Literal("blocking"), Type.Literal("advisory")]),
						acceptance_id: Type.Union([Type.String(), Type.Null()]),
						summary: Type.String(),
					}),
				}),
				Type.Object({ op: Type.Literal("resolve_finding"), finding_id: Type.String() }),
				Type.Object({
					op: Type.Literal("refute_finding"),
					finding_id: Type.String(),
					attestation_id: Type.String(),
				}),
				Type.Object({
					op: Type.Literal("revise_intent"),
					next_intent: TASK_INTENT_SCHEMA,
				}),
				Type.Object({
					op: Type.Literal("approve_breaking_intent_revision"),
					next_intent: TASK_INTENT_SCHEMA,
					record_revision: Type.Optional(Type.String()),
				}),
				Type.Object({ op: Type.Literal("complete") }),
			]),
		}),
		prepareArguments: prepareActionArgs,
		execute: async (toolCallId: string, params: { task_id?: string; action: { op: string; initiative_slug?: string; intent?: unknown; verdict?: unknown; result?: string; settlement_disclosure?: unknown } }, signal: AbortSignal | undefined, onUpdate: ((update: ReturnType<typeof toolResult>) => void) | undefined, ctx: ExtensionContext) => {
			const { action } = params;
			const rawTaskId = typeof params.task_id === "string" ? params.task_id.trim() : "";
			railContext = ctx;
			runtime.bindWorkspace(ctx.cwd);
			if (action.op === "status") {
				const explicitTaskId = rawTaskId;
				const initiativeSlug = typeof action.initiative_slug === "string" ? action.initiative_slug.trim() : "";
				const layoutPreflight = statusLayoutPreflight(await inspectStorageLayout(ctx.cwd));
				const localIntents = listLocalCandidateIntents(ctx.cwd);
				const bundleStale = bundle.stale();
				const activeTaskId = layoutPreflight.blocked_by || explicitTaskId ? null : runtime.resolveActiveTaskId();
				const targetTaskId = explicitTaskId || activeTaskId;
				const enrollmentBlockers = !layoutPreflight.blocked_by && (explicitTaskId || initiativeSlug)
					? await runtime.runtime.preflightEnrollmentBlockers({
							...(explicitTaskId ? { taskId: explicitTaskId } : {}),
							...(initiativeSlug ? { initiativeSlug } : {}),
						})
					: null;
				const isUnenrolledCandidate = Boolean(!layoutPreflight.blocked_by && explicitTaskId && !runtime.runtime.hasTaskRecordOrTombstone(explicitTaskId));
				const riskFloor = {
					present: existsSync(join(ctx.cwd, RISK_FLOOR_DECLARATION_PATH)),
					path: RISK_FLOOR_DECLARATION_PATH,
				};
				const loadedBundle = {
					path: bundle.path,
					sha256_prefix: bundle.sha256?.slice(0, 12) ?? null,
				};
				const staleWarning = bundleStale
					? [{
						code: "plugin_bundle_stale",
						paths: [bundle.path],
						message: `${staleBundleMessage()}; authority calls refuse until Pi reloads the current extension`,
					}]
					: [];
				const blocked = bundleStale
					? { blocked_by: "plugin_bundle_stale" as const, recovery_action: PI_STALE_BUNDLE_RECOVERY }
					: layoutPreflight.blocked_by
						? { blocked_by: layoutPreflight.blocked_by, recovery_action: layoutPreflight.recovery_action }
						: {};
				const commonExtras = {
					...(enrollmentBlockers !== null ? { enrollment_blockers: enrollmentBlockers } : {}),
					risk_floor: riskFloor,
					storage_layout: layoutPreflight.storage_layout,
					local_intents: localIntents,
					...(kernelCliPath ? { kernel_cli_path: kernelCliPath } : {}),
					loaded_bundle: loadedBundle,
					...blocked,
				};
				// Short-circuit before touching the SQLite store when storage layout is
				// blocked, no target task exists, or the explicit task is an un-enrolled candidate.
				if (layoutPreflight.blocked_by || !targetTaskId || isUnenrolledCandidate) {
					const preference = readGitIntegrationPreference(ctx.cwd);
					const config = resolveConfig(ctx.cwd);
					const skew = pluginSourceSkewWarning(ctx.cwd);
					const warnings = deduplicateStatusWarnings([
						...(skew ? [skew] : []),
						...(preference.diagnostic ? [{ code: "invalid_git_integration", paths: preference.source ? [preference.source] : [], message: preference.diagnostic }] : []),
						...config.diagnostics.filter((d) => d.severity === "error").map((d) => ({ code: "config_invalid", paths: [d.file], message: d.message })),
						...layoutPreflight.warnings,
						...staleWarning,
					]);
					const status = {
						plugin_version: PLUGIN_VERSION,
						task_id: explicitTaskId || null,
						active_task: null,
						run_id: null,
						record_revision: "",
						workspace_revision: "",
						intent_revision: 0,
						intent_content_hash: "",
						diff_hash: "",
						lifecycle: "",
						artifact_state: "",
						risk: "",
						next_obligation: "none",
						fresh_acceptance_ids: [],
						missing_acceptance_ids: [],
						stale_attestation_ids: [],
						fresh_approval_kinds: [],
						missing_approval_kinds: [],
						blocking_finding_ids: [],
						unresolved_user_decision_ids: [],
						replan_required_ids: [],
						independence_violations: [],
						open_user_decision_count: 0,
						completion_ready: false,
						authorization: { state: "none", blocked: null },
						git_integration: { mode: preference.mode, source: preference.source },
						config,
						...commonExtras,
						...(warnings.length > 0 ? { warnings } : {}),
					};
					const details = {
						state: "status",
						operation: "status",
						plugin_version: PLUGIN_VERSION,
						lifecycle: "",
						artifact_state: "",
						task_state: status,
						git_integration: status.git_integration,
						config,
						...commonExtras,
						...(warnings.length > 0 ? { warnings } : {}),
						result: blocked.blocked_by ? `blocked: ${blocked.blocked_by}` : "no active workspace task",
						next_action: blocked.recovery_action ?? "none",
					};
					return toolResult(JSON.stringify(status, null, 2), details);
				}
				presentTaskRailResult(ctx, targetTaskId, {
					state: "running",
					operation: action.op,
					result: `${action.op} started`,
					next_action: "Wait for the foreground Tool result",
				});
				const projection: StatusProjectionResult = await projectTaskStatus(ctx.cwd, targetTaskId);
				if (projection.error) {
					if (blocked.blocked_by) {
						const warnings = deduplicateStatusWarnings([
							...(projection.warnings ?? []),
							...layoutPreflight.warnings,
							...staleWarning,
						]);
						const status = {
							plugin_version: PLUGIN_VERSION,
							...(!explicitTaskId && activeTaskId ? { task_id: activeTaskId, active_task: activeTaskId } : {}),
							projection_error: projection.error,
							...(projection.git_integration ? { git_integration: projection.git_integration } : {}),
							...(projection.config ? { config: projection.config } : {}),
							...commonExtras,
							...(warnings.length > 0 ? { warnings } : {}),
						};
						const details = {
							state: "blocked",
							operation: "status",
							plugin_version: PLUGIN_VERSION,
							...commonExtras,
							...(warnings.length > 0 ? { warnings } : {}),
							result: projection.error,
							next_action: blocked.recovery_action ?? "inspect authority state",
						};
						presentTaskRailResult(ctx, targetTaskId, details);
						return toolResult(JSON.stringify(status, null, 2), details);
					}
					const nextAction = recoveryActionForAssuranceFailure(projection.error) ?? "inspect authority state";
					const details = {
						state: "blocked",
						operation: action.op,
						result: projection.error,
						next_action: nextAction,
					};
					presentTaskRailResult(ctx, targetTaskId, details);
					return failCanaryTool(targetTaskId, action.op, "blocked", "projection_unavailable", projection.error, details.next_action);
				}
				const state = projection.projection;
				const fresh = state.fresh_acceptance_ids.length;
				const total = fresh + state.missing_acceptance_ids.length;
				const blockers = state.blocking_finding_ids.length
					+ state.unresolved_user_decision_ids.length
					+ state.replan_required_ids.length;
				const warnings = deduplicateStatusWarnings([
					...(projection.warnings ?? []),
					...layoutPreflight.warnings,
					...staleWarning,
				]);
				const gitIntegration = projection.git_integration ? { git_integration: projection.git_integration } : {};
				const configEvidence = projection.config ? { config: projection.config } : {};
				const status = {
					plugin_version: PLUGIN_VERSION,
					...(!explicitTaskId && activeTaskId ? { task_id: activeTaskId, active_task: activeTaskId } : {}),
					...state,
					...gitIntegration,
					...configEvidence,
					...commonExtras,
					...(warnings.length > 0 ? { warnings } : {}),
				};
				const details = {
					state: "status",
					operation: "status",
					plugin_version: PLUGIN_VERSION,
					lifecycle: state.lifecycle,
					artifact_state: state.artifact_state,
					task_state: state,
					...gitIntegration,
					...configEvidence,
					...commonExtras,
					...(warnings.length > 0 ? { warnings } : {}),
					result: `${fresh}/${total} acceptance items fresh; ${blockers} blocker${blockers === 1 ? "" : "s"}${warnings.map((warning) => `; ${warning.message}`).join("")}`,
					next_action: blocked.recovery_action ?? state.next_obligation,
				};
				presentTaskRailResult(ctx, targetTaskId, details);
				return toolResult(JSON.stringify(status, null, 2), details);
			}
			// Stale bundle gate (aligns with MCP server): refuse every authority
			// mutation once the extension's bundle on disk changed after startup.
			if (bundle.stale()) {
				return failCanaryTool(
					rawTaskId || "(workspace)",
					action.op,
					"blocked",
					"plugin_bundle_stale",
					staleBundleMessage(),
					PI_STALE_BUNDLE_RECOVERY,
				);
			}
			// Enforce TUI boundary before any slug resolution or Kernel mutation,
			// except when worktree unattended delegation explicitly authorizes headless
			// enrollment, QA, review, and local completion operations.
			const DELEGATED_HEADLESS_OPS = new Set([
				"enroll",
				"advance_assurance",
				"submit_review",
				"submit_verification",
				"freeze_artifacts",
				"record_finding",
				"resolve_finding",
				"refute_finding",
				"revise_intent",
				"complete",
			]);
			let delegatedWorktree = false;
			if (ctx.mode !== "tui" && DELEGATED_HEADLESS_OPS.has(action.op)) {
				try {
					delegatedWorktree = hasActiveWorktreeDelegation(ctx.cwd);
				} catch (error) {
					if (error instanceof WorktreeDelegationFenceError && error.code === "delegation_integrity_invalid") {
						return failCanaryTool(rawTaskId || (action.initiative_slug?.trim() ?? ""), action.op, "blocked", error.code, error.message, "repair or re-grant the worktree delegation lease from the host");
					}
					delegatedWorktree = false;
				}
			}
			if (ctx.mode !== "tui" && !delegatedWorktree)
				return failCanaryTool(rawTaskId || (action.initiative_slug?.trim() ?? ""), action.op, "blocked", "tui_required", "Kernel mutation is TUI-only", "invoke the TUI Tool");
			let taskId = rawTaskId;
			if (!taskId && action.op === "enroll" && typeof action.initiative_slug === "string" && action.initiative_slug.trim()) {
				const slug = action.initiative_slug.trim();
				// Check storage layout before resolving the Initiative slug so a broken
				// or migration-pending layout is never masked by a resolver error.
				const preSlugInspection = await inspectStorageLayout(ctx.cwd);
				if (preSlugInspection.layout === "recovery_required") {
					const preflight = statusLayoutPreflight(preSlugInspection);
					return failCanaryTool(
						slug,
						action.op,
						"blocked",
						"layout_recovery_required",
						`Mutation blocked by storage layout (recovery_required): ${preSlugInspection.reason ?? "a retired transaction marker exists"}`,
						preflight.recovery_action ?? "settle or recover the pending retired transaction marker with the runtime that wrote it first, then retry",
					);
				}
				if (preSlugInspection.layout === "migration_required") {
					const migration = await migrateLegacyLayout(ctx.cwd);
					const summary = migration.outcome === "migrated"
						? `Legacy storage migrated (${migration.affected_paths.length} paths); commit the affected migration diff and retry ${action.op}`
						: `Mutation blocked by storage layout (${migration.outcome}): ${migration.reason ?? preSlugInspection.reason ?? ""}`;
					return failCanaryTool(slug, action.op, "blocked", "layout_migration_required", summary, "commit the migration diff and retry");
				}
				if (preSlugInspection.layout !== "ready") {
					const recovery = preSlugInspection.blocking_path
						? `${preSlugInspection.blocking_path} is Kernel-owned or a known .imm/state entry: do not move or delete it; inspect and repair that entry in place, then retry ${action.op}`
						: `resolve the reported storage layout condition, then retry ${action.op}`;
					return failCanaryTool(slug, action.op, "blocked", "layout_not_ready", `Mutation blocked by storage layout (${preSlugInspection.layout}): ${preSlugInspection.reason ?? ""}`, recovery);
				}
				try {
					taskId = await runtime.resolveInitiativeFirstTaskId(slug);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const native = error instanceof NativeAuthorityError ? error : null;
					return failCanaryTool(
						slug,
						action.op,
						"blocked",
						native?.reasonCode ?? "enrollment_refused",
						message,
						native?.recoveryAction ?? "resolve the reported condition, then enroll again",
					);
				}
			}
			if (!taskId && action.op !== "enroll") {
				taskId = runtime.resolveActiveTaskId() ?? "";
			}
			if (!taskId) {
				return failCanaryTool("", action.op, "blocked", "task_id_required", "task_id is required for this operation", "provide task_id and retry");
			}
			presentTaskRailResult(ctx, taskId, {
				state: "running",
				operation: action.op,
				result: `${action.op} started`,
				next_action: "Wait for the foreground Tool result",
			});
			// Storage-layout gate (BR-REQ-005/006): only `status` is read-only
			// and may inspect a non-ready layout. Every mutation recovers
			// Kernel transaction markers first, then runs the one-release
			// migration and STOPS until the affected diff is committed.
			// Unrecognized .imm/state entries never block a mutation; they ride along as warnings.
			const layoutWarnings: { code: string; paths: string[]; message: string }[] = [];
			if (action.op !== "request_stop") {
				try {
					// Recovery also retires a leftover derived claim/owner file whose
					// task the store already holds: that file is inert, not authority.
					await withKernelStoreLockForTask(ctx.cwd, taskId, () => undefined);
				} catch (error) {
					return failCanaryTool(taskId, action.op, "blocked", "layout_recovery_failed", `Kernel transaction recovery failed: ${error instanceof Error ? error.message : String(error)}`, "resolve the pending marker and retry");
				}
				const inspection = await inspectStorageLayout(ctx.cwd);
				if (inspection.layout === "recovery_required") {
					const preflight = statusLayoutPreflight(inspection);
					return failCanaryTool(
						taskId,
						action.op,
						"blocked",
						"layout_recovery_required",
						`Mutation blocked by storage layout (recovery_required): ${inspection.reason ?? "a retired transaction marker exists"}`,
						preflight.recovery_action ?? "settle or recover the pending retired transaction marker with the runtime that wrote it first, then retry",
					);
				}
				if (inspection.layout === "migration_required") {
					const migration = await migrateLegacyLayout(ctx.cwd);
					const summary = migration.outcome === "migrated"
						? `Legacy storage migrated (${migration.affected_paths.length} paths); commit the affected migration diff and retry ${action.op}`
						: `Mutation blocked by storage layout (${migration.outcome}): ${migration.reason ?? inspection.reason ?? ""}`;
					return failCanaryTool(taskId, action.op, "blocked", "layout_migration_required", summary, "commit the migration diff and retry");
				}
				if (inspection.layout !== "ready") {
					// The layout only blocks on Kernel-owned or known entries; never advise
					// moving or deleting them.
					const recovery = inspection.blocking_path
						? `${inspection.blocking_path} is Kernel-owned or a known .imm/state entry: do not move or delete it; inspect and repair that entry in place, then retry ${action.op}`
						: `resolve the reported storage layout condition, then retry ${action.op}`;
					return failCanaryTool(taskId, action.op, "blocked", "layout_not_ready", `Mutation blocked by storage layout (${inspection.layout}): ${inspection.reason ?? ""}`, recovery);
				}
				for (const path of inspection.unrecognized_paths ?? []) {
					layoutWarnings.push({
						code: "unrecognized_state_entry",
						paths: [path],
						message: `${path} is not recognized Kernel state; it was left in place and did not block`,
					});
				}
			}
			if (action.op === "enroll") {
				let delegated = false;
				if (ctx.mode !== "tui") {
					try {
						delegated = hasActiveWorktreeDelegation(ctx.cwd);
					} catch (error) {
						const code = error instanceof WorktreeDelegationFenceError ? error.code : "delegation_read_failed";
						const message = error instanceof Error ? error.message : String(error);
						return failCanaryTool(taskId, action.op, "blocked", code, message, "repair or re-grant the worktree delegation lease from the host");
					}
				}
				if (ctx.mode !== "tui" && !delegated) return failCanaryTool(taskId, action.op, "blocked", "tui_required", "literal-user authorization is TUI-only", "invoke the TUI Tool");
				const entryRefusal = delegated ? null : piRunEntryRefusal("enroll", ctx);
				if (entryRefusal)
					return failCanaryTool(taskId, action.op, "blocked", entryRefusal.reason_code, entryRefusal.detail, entryRefusal.recovery_action);
				const effectiveSignal = signal && ctx.signal ? AbortSignal.any([signal, ctx.signal]) : signal ?? ctx.signal;
				const startGen = runtime.coordinator.sessionGenerationValue();
				activeAuthorizeCalls.set(toolCallId, { ctx, startGen });
				let enrolled: unknown;
				const entryAuthorizedSerial = !delegated && Boolean(action.initiative_slug && piEntryToken(ctx));
				try {
					onUpdate?.(
						toolResult(
							delegated
								? `Enrolling ${taskId} under active worktree delegation...`
								: entryAuthorizedSerial
									? `Enrolling ${taskId} under live /drive entry...`
									: `Awaiting native Enrollment confirmation for ${taskId}...`,
							{
								state: delegated
									? "enrolling_delegated_worktree"
									: entryAuthorizedSerial
										? "enrolling_entry_authorized"
										: "awaiting_native_confirmation",
								operation: action.op,
								task_id: taskId,
							},
						),
					);
					enrolled = await runtime.enroll(taskId, {
						sessionId: piSessionId(ctx),
						toolCallId,
						workspace: ctx.cwd,
						taskId,
						...(action.initiative_slug ? { initiativeSlug: action.initiative_slug } : {}),
						...(action.intent !== undefined ? { inlineIntent: action.intent } : {}),
						interactive: !delegated,
						signal: effectiveSignal,
						...(piEntryToken(ctx) ? { entryToken: piEntryToken(ctx)! } : {}),
					});
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const native = error instanceof NativeAuthorityError ? error : null;
					return failCanaryTool(taskId, action.op, "blocked", native?.reasonCode ?? "enrollment_refused", message, native?.recoveryAction ?? "resolve the reported condition, then enroll again");
				} finally {
					activeAuthorizeCalls.delete(toolCallId);
				}
				// Outside the try: a halted serial Initiative is reported with its own
				// recovery, not rewrapped as a generic enrollment failure.
				if ((enrolled as { state?: unknown }).state === "halted") {
					const halted = enrolled as { halt_reason?: string | null; detail?: string | null };
					const haltReason = halted.halt_reason ?? "serial_initiative_halted";
					const recovery = haltReason === "enrollment_refused"
						? "git add or commit the listed TaskIntents, then enroll again"
						: "resolve the reported halt condition, then enroll again";
					return failCanaryTool(taskId, action.op, "blocked", haltReason, halted.detail ?? `serial Initiative halted: ${haltReason}`, recovery);
				}
				const result = { ...(enrolled as Record<string, unknown>), operation: action.op, result: `Enrolled ${taskId} in this workspace`, next_action: "implement in this workspace, then advance_assurance" };
				presentTaskRailResult(ctx, taskId, result);
				return toolResult(JSON.stringify(result, null, 2), result);
			}
			if (action.op === "repair_authority_state") {
				if (ctx.mode !== "tui") return failCanaryTool(taskId, action.op, "blocked", "tui_required", "imm_kernel_canary mutation is TUI-only", "invoke the TUI Tool");
				const meta: ToolMeta = {
					sessionId: piSessionId(ctx),
					toolCallId,
					workspace: ctx.cwd,
					taskId,
					interactive: ctx.mode === "tui",
					signal,
				};
				try {
					const repaired = await runtime.authorize(taskId, "repair_authority_state", meta);
					const result = {
						state: "recovered_retry",
						operation: action.op,
						authority: repaired,
						result: `Stale authority claim repaired for ${taskId}`,
						next_action: "retry the blocked managed request once",
					};
					return toolResult(JSON.stringify(result, null, 2), result);
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					const blocked = {
						state: "authority_conflict",
						operation: action.op,
						result: message,
						next_action: "inspect authority state",
					};
					presentTaskRailResult(ctx, taskId, blocked);
					return failCanaryTool(taskId, action.op, "authority_conflict", "authority_repair_failed", message, blocked.next_action);
				}
			}
			if (action.op === "advance_assurance" || action.op === "request_stop" || action.op === "request_authorization" || action.op === "submit_review" || action.op === "submit_verification" || action.op === "approve_breaking_intent_revision") {
				const isAuthorizeOp = action.op === "request_stop" || action.op === "request_authorization" || action.op === "approve_breaking_intent_revision";
				if (isAuthorizeOp && ctx.mode !== "tui")
					return failCanaryTool(taskId, action.op, "blocked", "tui_required", "literal-user authorization is TUI-only", "invoke the TUI Tool");
				if (isAuthorizeOp && runtime.coordinator.active(taskId)?.state === "running") {
					return failCanaryTool(taskId, action.op, "blocked", "authority_failed", "assurance operation is already running", "wait for the active assurance operation to finish");
				}
				let derivedOperation: AuthorizeOperation | undefined;
				if (action.op === "request_authorization") {
					if (runtime.coordinator.isInvocationOpen(taskId)) {
						return failCanaryTool(
							taskId,
							action.op,
							"blocked",
							"authority_failed",
							`task ${taskId} already has an open invocation; concurrent assure/authorize is rejected`,
							"inspect authority state",
						);
					}
					const authorityRoot = ctx.cwd;
					const projection = await projectAssuranceForTask(authorityRoot, taskId);
					if (projection.error || !projection.claim) {
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", projection.error ?? "no active backend claim", "inspect authority state");
					}
					await dependencies.authorizationBeforeRecordRead?.();
					const read = await readTaskRecordRaw(authorityRoot, taskId);
					if (!read.record) {
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", `task ${taskId} has no TaskRecord v3`, "inspect authority state");
					}
					if (read.revision !== projection.projection.record_revision) {
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", "TaskRecord changed while deriving authorization operation", "inspect authority state");
					}
					const derived = deriveAuthorizationOperation({ readiness: projection.projection.authorization });
					if ("blocked" in derived) {
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", derived.blocked, "inspect authority state");
					}
					derivedOperation = derived.operation;
				}
				const effectiveSignal = signal && ctx.signal
					? AbortSignal.any([signal, ctx.signal])
					: signal ?? ctx.signal;
				const meta: ToolMeta = {
					sessionId: piSessionId(ctx),
					toolCallId,
					workspace: ctx.cwd,
					taskId,
					interactive: ctx.mode === "tui",
					signal: effectiveSignal,
				};
				let preStopLifecycle: string | undefined;
				const stopAuthorityRoot = ctx.cwd;
				if (action.op === "request_stop") {
					try {
						preStopLifecycle = readTaskRecordRaw(stopAuthorityRoot, taskId).record?.lifecycle;
					} catch {}
				}
				const startGen = runtime.coordinator.sessionGenerationValue();
				let invocation: InvocationToken | undefined;
				if (isAuthorizeOp) {
					try {
						invocation = runtime.coordinator.openInvocation(taskId);
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", message, "inspect authority state");
					}
					activeAuthorizeCalls.set(toolCallId, { ctx, invocation, startGen, derivedOperation });
				}
				const reportedOperation = action.op === "request_stop"
					? "stop"
					: action.op === "approve_breaking_intent_revision"
						? "approve-breaking-intent-revision"
						: derivedOperation ?? action.op;
				let result: unknown;
				try {
					if (action.op === "advance_assurance") {
						const settlementDisclosure = action.settlement_disclosure !== undefined
							? normalizeSettlementDisclosure(action.settlement_disclosure)
							: undefined;
						result = await runtime.advance(taskId, effectiveSignal, meta, (update: any) => {
							onUpdate?.(update);
							presentTaskRailResult(ctx, taskId, update.details as Record<string, unknown> | undefined);
						}, settlementDisclosure);
					} else if (action.op === "submit_review") {
						result = await runtime.submitReview(taskId, action.verdict, meta);
					} else if (action.op === "submit_verification") {
						result = await runtime.submitVerification(taskId, action.result, meta);
					} else if (action.op === "approve_breaking_intent_revision") {
						result = await runtime.authorize(taskId, "approve_breaking_intent_revision", meta, {
							next_intent: (action as { next_intent?: unknown }).next_intent,
							record_revision: (action as { record_revision?: string }).record_revision,
						});
					} else if (action.op === "request_stop") {
						result = await runtime.authorize(taskId, "stop", meta, {
							record_revision: (action as { record_revision?: string }).record_revision,
						});
						runtime.coordinator.releaseStoppedReview(taskId);
					} else {
						result = await runtime.authorize(taskId, "request_authorization", meta, {
							record_revision: (action as { record_revision?: string }).record_revision,
						});
					}
				} catch (error) {
					if (error instanceof NativeAuthorityError && error.reasonCode === "user_cancelled") {
						result = {
							state: "cancelled",
							operation: reportedOperation,
							reason: error.message,
						};
					} else if (
						action.op === "approve_breaking_intent_revision" &&
						error instanceof NativeAuthorityError &&
						error.reasonCode === "workspace_changed" &&
						error.message.includes("workspace changed after native confirmation")
					) {
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", "staged next-state diff changed after native confirmation", "inspect authority state");
					} else if (action.op === "request_stop" && preStopLifecycle && preStopLifecycle !== "stopped") {
						// The store alone says whether the stop committed; a projection would also judge the workspace.
						let settled: string | undefined;
						try {
							settled = readCommittedRecord(stopAuthorityRoot, taskId)?.record.lifecycle;
						} catch {}
						if (settled === "stopped") {
							runtime.coordinator.releaseStoppedReview(taskId);
							result = {
								state: "applied",
								operation: "stop",
								lifecycle: "stopped",
								follow_up_warnings: [error instanceof Error ? error.message : String(error)],
							};
						} else {
							const message = error instanceof Error ? error.message : String(error);
							return failCanaryTool(taskId, action.op, "blocked", "authority_failed", message, "inspect authority state");
						}
					} else {
						const message = error instanceof Error ? error.message : String(error);
						return failCanaryTool(taskId, action.op, "blocked", "authority_failed", message, "inspect authority state");
					}
				} finally {
					activeAuthorizeCalls.delete(toolCallId);
					if (invocation) runtime.coordinator.closeInvocation(invocation);
				}
				if (result && typeof result === "object" && "record" in result) {
					const resObj = result as Record<string, unknown>;
					result = {
						...resObj,
						state: "applied",
						operation: reportedOperation,
						lifecycle: (resObj.record as any)?.lifecycle,
					};
				} else if (result && typeof result === "object" && (result as Record<string, unknown>).state === "replan_selected") {
					result = {
						...(result as Record<string, unknown>),
						operation: reportedOperation,
					};
				}
				const assured = await enrichAssuranceResult(ctx, taskId, result as unknown as Record<string, unknown>);
				const enriched = layoutWarnings.length > 0
					? { ...assured, warnings: [...(Array.isArray(assured.warnings) ? assured.warnings : []), ...layoutWarnings] }
					: assured;
				presentTaskRailResult(ctx, taskId, enriched);
				throwIfCanaryToolFailure(taskId, action.op, enriched);
				return toolResult(JSON.stringify(enriched, null, 2), enriched);
			}
			const requested = requestedScope(action as { op: string; next_intent?: unknown });
			const projection: StatusProjectionResult = await projectAssuranceForTask(ctx.cwd, taskId, requested);
			if (projection.error) {
				const nextAction = recoveryActionForAssuranceFailure(projection.error) ?? "inspect authority state";
				const details = {
					state: "blocked",
					operation: action.op,
					result: projection.error,
					next_action: nextAction,
				};
				presentTaskRailResult(ctx, taskId, details);
				return failCanaryTool(taskId, action.op, "blocked", "projection_unavailable", projection.error, details.next_action);
			}
			const claim = projection.claim;
			if (!claim || claim.task_id !== taskId) {
				return failCanaryTool(taskId, action.op, "blocked", "claim_missing", `no active backend claim for ${taskId}`, "inspect authority state");
			}
			try {
				const result = (await runtime.executeOrdinary({ cwd: ctx.cwd }, {
					taskId,
					operation: toCanaryOperation(action, "executor") as { op: string; actor_id: string },
				})) as unknown as { revision: string; record: { lifecycle: string; artifact_state: string } };
				const updated = await projectAssuranceForTask(ctx.cwd, taskId);
				const taskState = updated.error
					? { lifecycle: result.record.lifecycle, artifact_state: result.record.artifact_state }
					: updated.projection;
				const nextAction = updated.error ? "inspect authority state" : updated.projection.next_obligation;
				const details = {
					state: "recorded",
					operation: action.op,
					lifecycle: result.record.lifecycle,
					artifact_state: result.record.artifact_state,
					task_state: taskState,
					result: "Kernel executor fact recorded",
					next_action: nextAction,
				};
				await reconcileRefsQuietly(ctx.cwd);
				presentTaskRailResult(ctx, taskId, details);
				return toolResult(
					JSON.stringify(
						{ revision: result.revision, lifecycle: result.record.lifecycle, artifact_state: result.record.artifact_state, task_state: taskState, next_action: nextAction },
						null,
						2,
					),
					details,
				);
			} catch (error) {
				return failCanaryTool(taskId, action.op, "failed", "mutation_failed", error instanceof Error ? error.message : String(error), "correct the reported failure and retry");
			}
		},
		renderCall(args, theme) {
			return renderCanaryCall(args, theme);
		},
		renderResult(result, _options, theme) {
			return renderCanaryResult(
				result as Parameters<typeof renderCanaryResult>[0],
				theme,
			);
		},
	});
}

// The derivation is shared with the Claude adapter so it cannot drift between
// Hosts; this module re-exports it for its existing callers and tests.
export { deriveAuthorizationOperation, type DerivedAuthorizationOperation };

/**
 * Pre-validation compatibility recovery for providers that encode the
 * object-valued Tool `action` as a JSON string (observed with
 * `hyper/qwen3.8-flash`: `{ "action": "{\"op\":\"status\"}" }`).
 *
 * Only the top-level `action` field is parsed, and only when it parses to a
 * non-null, non-array object. Native object input, invalid JSON, arrays,
 * `null`, primitives, and every other shape are returned unchanged so the
 * strict TypeBox schemas remain the authoritative boundary. Nested string
 * fields (`context`, `next_intent`, `finding`) are deliberately never
 * touched; this helper does not validate schemas, mutate inputs, or throw.
 *
 * Temporary compatibility layer owned by GitHub Issue #14
 * (github.com/dereknex/immune-brain/issues/14): remove after two consecutive
 * Pi or Hyper adapter upgrade cycles pass a live nested-object Tool-call
 * probe at least 30 days apart.
 */
/**
 * Pre-schema normalizer: some hosts deliver `action` as a JSON string. The Pi
 * runtime validates the returned value against the Tool schema immediately
 * after this shim, so the parameter type is the schema's, not a claim this
 * function makes about unvalidated input.
 */
function prepareActionArgs<Params>(args: unknown): Params {
	if (args === null || typeof args !== "object" || Array.isArray(args)) return args as Params;
	const input = args as Record<string, unknown>;
	if (typeof input.action !== "string") return input as Params;
	try {
		const parsed: unknown = JSON.parse(input.action);
		if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed))
			return { ...input, action: parsed } as Params;
	} catch {
		// Unchanged input keeps the normal host schema error authoritative.
	}
	return input as Params;
}

// Re-exported pure lifecycle helpers and types (single source of truth in the
// progression module; the extension keeps its historical export surface).
export {
	PiRuntime,
	buildReviewPrompt,
	classifyReviewWorkload,
	deriveQaJobTimeoutMs,
	parseAssuranceVerdict,
	reviewReworkFindings,
	snapshotDigest,
	QA_JOB_TIMEOUT_SECONDS,
	REVIEW_DISPATCH_TIMEOUT_MS,
	REVIEW_PREPARATION_TIMEOUT_MS,
	REVIEW_TIMING_PROFILES,
	REVIEW_VERDICT_VALIDATION_TIMEOUT_MS,
};

export type {
	AssuranceAdvanceResult,
	AssuranceProgressionPorts,
	AssuranceSubmitReviewResult,
	AssuranceVerdict,
	QaVerificationProgress,
	SnapshotDescriptor,
} from "./pi-canary-assurance-progression";
