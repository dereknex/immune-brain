import { localSkillExists, readAliasFile } from "../runtime/assurance/alias_file";
import type { ConfirmationReferenceSource } from "../runtime/assurance/host_port";
import { admitPhaseOperation, applyPrompt, type LocalNames, NO_PHASE_ENTRY, type PhaseAdmission, type PhaseEntryState, recognizePhaseEntry } from "../runtime/assurance/phase_entry";
import { runDeterministicQa } from "../runtime/assurance/qa";
import { buildAssuranceSnapshot } from "../runtime/assurance/verdict_authority";
import { NativeAuthorityError, type NativeConfirmationInput, type NativeConfirmationPort, type NativeConfirmationResult } from "../runtime/host-core/interaction";
import { type AssuranceProjectionResult, parseReworkChoice, projectAssurance, reworkExitLines } from "../runtime/kernel/assurance_projection";
import { parseProjectTaskIntent, readTaskIntent, type ReadTaskIntentResult, withNextScope } from "../runtime/kernel/intent";
import type { BundleIdentityWatch } from "../runtime/plugin_source_skew";
import { readTaskRecordRaw } from "../runtime/kernel/storage";
import type { TaskIntentV1, TaskRecord } from "../runtime/kernel/types";
import { taskDeliveryIdentity } from "../runtime/workspace_scope";
import type { AssuranceProgressionPorts, HostContext } from "./pi-canary-assurance-progression";
import { notifyOnce, presentTaskRail, requestAuthorityDialog, type UiContext } from "./pi-canary-interaction";
import type { InvocationToken } from "./pi-canary-invocations";
import { PiRuntime } from "./pi-host-runtime";
import { resolveUxLanguage, uxText } from "./ux-language";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Host-native UI language; see ux-language.ts. Resolved once per process. */
export const UX_LANG = resolveUxLanguage();

export type AuthorizeOperation =
	| "approve-breaking-intent-revision"
	| "resolve-user-decision"
	| "authorize-review-retry"
	| "authorize-rework"
	| "stop";

export interface CanaryWorkExtensionDependencies {
	buildAssurance?: typeof buildAssuranceSnapshot;
	runQa?: typeof runDeterministicQa;
	advanceBeforeProjection?: () => Promise<void>;
	qaBeforeProjection?: () => Promise<void>;
	qaBeforeAuthorityCommit?: () => Promise<void>;
	qaOnAuthorityCommit?: () => void;
	qaAfterAuthorityCommit?: () => Promise<void>;
	authorizationBeforeRecordRead?: () => Promise<void>;
	authorizationAfterSidecarStage?: () => Promise<void>;
	qaJobTimeoutMs?: number;
	reviewJobTimeoutMs?: number;
	reviewSoftDeadlineMs?: number;
	reviewPreparationTimeoutMs?: number;
	reviewSpawnTimeoutMs?: number;
	bundleIdentity?: BundleIdentityWatch;
}

/**
 * The exact ports object the Pi Assurance progression runs on.
 *
 * This lived as an inline literal inside the anonymous default export, so no
 * test could ever obtain what production wires; every host adapter defect that
 * reached a published plugin lived in this object. Exporting the factory lets
 * the dual-host conformance suite drive the real thing.
 */
export function createPiAssuranceProgressionPorts(
	dependencies: CanaryWorkExtensionDependencies = {},
): AssuranceProgressionPorts {
	return {
		confirmationReference: piConfirmationReference,
		onReworkApplied: (ctx, taskId, count) => notifyHost(ctx, `rework-parked:${taskId}`, `rework applied: review parked for replan with ${count} finding(s)`, "warning"),
		projectTask: (root, taskId) => projectAssuranceForTask(root, taskId),
		readTaskRecord: async (root, taskId) => readTaskRecordRaw(root, taskId),
		readTaskIntent: async (root, taskId) => readTaskIntentForRecord(root, taskId),
		runQa: (snapshot, descriptors, options) =>
			(dependencies.runQa ?? runDeterministicQa)(snapshot, descriptors, options),
		applyOrdinaryOperation: async (ctx, input) => {
			const runtime = await getSharedPiProgression();
			return runtime.executeOrdinary(ctx, input);
		},
		advanceBeforeProjection: dependencies.advanceBeforeProjection,
		qaBeforeProjection: dependencies.qaBeforeProjection,
		qaBeforeAuthorityCommit: dependencies.qaBeforeAuthorityCommit,
		qaOnAuthorityCommit: dependencies.qaOnAuthorityCommit,
		qaAfterAuthorityCommit: dependencies.qaAfterAuthorityCommit,
		qaJobTimeoutMs: dependencies.qaJobTimeoutMs,
		...(dependencies.buildAssurance ? { authorityOverrides: { buildAssurance: dependencies.buildAssurance } } : {}),
	} satisfies AssuranceProgressionPorts;
}

export const GLOBAL_PI_PROGRESSION_KEY = Symbol.for("immune_brain.pi_assurance_progression");

/**
 * The shared session progression the batch adapter advances children through.
 * The work extension publishes the instance at load; this accessor is the
 * lazy fallback that builds one from the production ports when no extension
 * factory has run (tests, direct batch drives). Both paths publish under the
 * same global key, so a batch Review reservation and the session's
 * submit_review always share one progression instance.
 */
export async function getSharedPiProgression(): Promise<PiRuntime> {
	let runtime = (globalThis as any)[GLOBAL_PI_PROGRESSION_KEY] as PiRuntime | undefined;
	if (!runtime) {
		runtime = new PiRuntime({ cwd: process.cwd(), ports: { ...createPiAssuranceProgressionPorts() } });
		(globalThis as any)[GLOBAL_PI_PROGRESSION_KEY] = runtime;
	}
	return runtime;
}

/**
 * Advance one task through the shared session progression and translate the
 * progression result into the batch runner's advance report shape.
 */
export async function advancePiTask(root: string, taskId: string): Promise<any> {
	const runtime = await getSharedPiProgression();
	runtime.bindWorkspace(root);
	const result = await runtime.advance(taskId);
	const facts = { diagnostics: (result as any).diagnostics, environment_failure: (result as any).environment_failure, recovery: (result as any).recovery };
	if (result.state === "completed") return { state: "completed", ...facts };
	if (result.state === "stopped") return { state: "stopped", ...facts };
	if (result.state === "rework") return { state: "rework", operation: (result as any).operation, summary: (result as any).summary, ...facts };
	if (result.state === "review_ready") return { state: "review_ready", operation_id: (result as any).operation_id, agent_params: (result as any).agent_params, review_session: (result as any).review_session, review_profile: (result as any).review_profile, ...facts };
	if (result.state === "review_preparation_failed") return { state: result.state, operation: (result as any).operation, operation_id: (result as any).operation_id, reason: (result as any).reason, code: (result as any).code, recovery_action: (result as any).recovery_action, ...facts };
	if (result.state === "blocked") return { state: "blocked", reason: (result as any).reason, ...facts };
	return { state: "failed", reason: (result as { reason?: string }).reason ?? "advance failed", ...facts };
}

export const GLOBAL_PI_PHASE_ENTRY_KEY = Symbol.for("immune_brain.pi_phase_entry");

export type PhaseEntryContext = { cwd?: string; sessionManager?: { getSessionId?: () => unknown } } | undefined;

// Pi loads each extension file as its own module graph, so the entry state
// lives under a global key that every copy of this module shares. It is
// process memory: a resumed session starts without an entry and refuses.
export function piPhaseEntries(): Map<string, PhaseEntryState> {
	const holder = globalThis as unknown as Record<symbol, Map<string, PhaseEntryState> | undefined>;
	return holder[GLOBAL_PI_PHASE_ENTRY_KEY] ??= new Map();
}

export function piSessionId(ctx: PhaseEntryContext): string {
	try {
		const id = ctx?.sessionManager?.getSessionId?.();
		return typeof id === "string" ? id : "";
	} catch {
		return "";
	}
}

/** Prompt templates and skills in the order Pi resolves them: the user's, then the project's. */
export function piLocalNames(cwd: string): LocalNames {
	const roots = [process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"), join(cwd, ".pi")];
	return {
		alias: (name) => {
			for (const root of roots) {
				const body = readAliasFile(join(root, "prompts", `${name}.md`));
				if (body !== null) return body;
			}
			return null;
		},
		skill: (name) => roots.some((root) => localSkillExists(join(root, "skills"), name)),
	};
}

export function piWorkspace(cwd: string | undefined): string | null {
	try { return realpathSync(cwd ?? process.cwd()); } catch { return null; }
}

/**
 * One Host input: record whether this literal prompt entered a phase. A run
 * entry mints the session's entry token bound to the workspace realpath (ADR
 * 0025). Input an extension injected is never the user's and leaves the entry
 * state untouched.
 */
export function recordPiPhaseInput(event: { text?: unknown; source?: unknown }, ctx: PhaseEntryContext): void {
	if (event.source === "extension") return;
	const sessionId = piSessionId(ctx);
	if (!sessionId) return;
	const entries = piPhaseEntries();
	const text = typeof event.text === "string" ? event.text : "";
	const entry = recognizePhaseEntry(text, piLocalNames(ctx?.cwd ?? process.cwd()), "pi");
	const workspace = entry === "run" ? piWorkspace(ctx?.cwd) : null;
	entries.set(sessionId, applyPrompt(entries.get(sessionId) ?? NO_PHASE_ENTRY, entry, workspace ? { token: randomUUID(), workspace } : undefined));
}

/**
 * The session's entry and its token end: at session shutdown, a pause, or when
 * the bound run is terminal. The next authority operation needs a new literal entry.
 */
export function revokePiPhaseEntry(sessionId: string): void {
	if (sessionId) piPhaseEntries().delete(sessionId);
}

/**
 * The phase entry gate for a Pi tool, checked before any preparation or
 * authority dialog. A session without an identity refuses, and a live token
 * bound to another workspace refuses rather than falling back to a dialog.
 */
export function piRunEntryRefusal(
	operation: "enroll",
	ctx: PhaseEntryContext,
): Extract<PhaseAdmission, { ok: false }> | null {
	const sessionId = piSessionId(ctx);
	let state = sessionId ? piPhaseEntries().get(sessionId) ?? NO_PHASE_ENTRY : null;
	if (state?.token && state.workspace !== piWorkspace(ctx?.cwd)) state = NO_PHASE_ENTRY;
	const admission = admitPhaseOperation({ kind: "tool", name: operation }, state);
	return admission.ok ? null : admission;
}

/** The live entry token this session's literal run entry minted for this workspace, or null. */
export function piEntryToken(ctx: PhaseEntryContext): string | null {
	const sessionId = piSessionId(ctx);
	const state = sessionId ? piPhaseEntries().get(sessionId) : undefined;
	return state?.run_live && state.token && state.workspace === piWorkspace(ctx?.cwd) ? state.token : null;
}

export interface ActiveAuthorizeCall {
	ctx: ExtensionContext;
	invocation?: InvocationToken;
	startGen?: number;
	derivedOperation?: AuthorizeOperation;
}

export interface PiConfirmationHooks {
	resolveCall?: (toolCallId?: string) => ActiveAuthorizeCall | undefined;
	isSessionValid?: (startGen?: number, invocation?: InvocationToken) => boolean;
	onAfterSidecarStage?: () => Promise<void>;
}

export function createPiNativeConfirmation(
	pi: ExtensionAPI,
	getCtx: () => ExtensionContext | undefined,
	hooks: PiConfirmationHooks = {},
): NativeConfirmationPort {
	return async (input: NativeConfirmationInput): Promise<NativeConfirmationResult> => {
		const activeCall = hooks.resolveCall?.(input.toolCallId);
		const ctx = activeCall?.ctx ?? getCtx();
		if (!ctx || ctx.mode !== "tui") {
			throw new NativeAuthorityError("unsupported_host", "interactive MCP elicitation is unavailable");
		}
		if (input.signal?.aborted || ctx.signal?.aborted) {
			throw new NativeAuthorityError("user_cancelled", "Tool call was cancelled");
		}
		const signal = input.signal && ctx.signal
			? AbortSignal.any([input.signal, ctx.signal])
			: input.signal ?? ctx.signal;
		const runDialog = async <T>(fn: () => Promise<T>): Promise<T> => {
			try {
				return await fn();
			} catch (error) {
				const aborted = Boolean(
					input.signal?.aborted ||
					ctx.signal?.aborted ||
					(error instanceof Error && error.name === "AbortError"),
				);
				if (input.operation === "stop" && !aborted) throw error;
				throw new NativeAuthorityError("user_cancelled", "confirmation aborted");
			}
		};
		const assertConfirmStillValid = (): void => {
			if (input.signal?.aborted || ctx.signal?.aborted) {
				throw new NativeAuthorityError("user_cancelled", "Tool call was cancelled");
			}
			if (hooks.isSessionValid && !hooks.isSessionValid(activeCall?.startGen, activeCall?.invocation)) {
				throw new NativeAuthorityError("interaction_not_opened", "session changed; confirmation discarded");
			}
		};
		const requestId = randomUUID();
		const taskId = input.taskId ?? "";

		if (input.reworkExits) {
			const reworkExits = input.reworkExits;
			const opName = "authorize-rework";
			const dialogSummary = [
				`Task: ${taskId}`,
				`Decision: ${opName}`,
			].join("\n");
			const dialogDetails = [
				`Operation: ${opName}`,
				...(reworkExitLines(reworkExits)),
			].join("\n");

			presentTaskRail(ctx, {
				task_id: taskId,
				state: "Approval required",
				result: uxText(UX_LANG, `${opName} requires your confirmation`, `${opName} 需要您的确认`),
				next: uxText(UX_LANG, `Decide ${opName}`, `请决策 ${opName}`),
			});
			const attention = {
				attention_id: randomUUID(),
				task_id: taskId,
				reason: "review_authorization" as const,
				label: uxText(UX_LANG, `${opName} approval required`, `${opName} 待您批准`),
			};
			const actions = [
				{ value: "grant_rounds", label: uxText(UX_LANG, "Grant more Review rounds", "追加 Review 轮次"), description: uxText(UX_LANG, `Grant ${reworkExits.grant_rounds.min}-${reworkExits.grant_rounds.max} further rounds`, `追加 ${reworkExits.grant_rounds.min}-${reworkExits.grant_rounds.max} 轮`) },
				...(reworkExits.accept_residual_risk
					? [{ value: "accept_residual_risk", label: uxText(UX_LANG, "Accept residual risk", "接受残余风险"), description: uxText(UX_LANG, "Accept the open Review findings with a reason", "附理由接受未决 Review 发现") }]
					: []),
				{ value: "replan", label: uxText(UX_LANG, "Replan", "重新规划"), description: uxText(UX_LANG, "Revise the Intent instead", "改为修订 Intent") },
				{ value: "cancel", label: uxText(UX_LANG, "Cancel", "取消"), description: uxText(UX_LANG, "Leave managed authority unchanged", "保持托管权限状态不变") },
			];
			const selected = await runDialog(() => requestAuthorityDialog(pi, ctx, attention, {
				title: uxText(UX_LANG, `Authorize ${opName}?`, `是否批准 ${opName}？`),
				summary: dialogSummary,
				details: dialogDetails,
				signal,
				actions,
			}));
			if (selected === "grant_rounds" || selected === "accept_residual_risk" || selected === "replan") {
				const raw: Record<string, unknown> = { exit: selected };
				if (selected === "grant_rounds") {
					const text = await runDialog(() => ctx.ui.input(
						uxText(UX_LANG, `Further Review rounds (${reworkExits.grant_rounds.min}-${reworkExits.grant_rounds.max})`, `追加 Review 轮次(${reworkExits.grant_rounds.min}-${reworkExits.grant_rounds.max})`),
						String(reworkExits.grant_rounds.min),
						{ signal },
					));
					if (text !== undefined && text.trim()) raw.rounds = Number(text.trim());
					if (text === undefined) raw.exit = "cancelled";
				} else if (selected === "accept_residual_risk") {
					const text = await runDialog(() => ctx.ui.input(uxText(UX_LANG, "Reason for accepting residual risk", "接受残余风险的理由"), "", { signal }));
					if (text === undefined) raw.exit = "cancelled";
					else raw.reason = text;
				}
				const reworkChoice = raw.exit === "cancelled" ? undefined : (parseReworkChoice(reworkExits, raw) ?? undefined);
				if (reworkChoice) {
					assertConfirmStillValid();
					return { decision: "accept", requestId, reworkChoice };
				}
				if (raw.exit !== "cancelled") {
					notifyOnce(ctx, `authorization-exit:${taskId}`, `authorize ${opName}: the chosen exit was not valid; nothing applied`, "warning");
				}
			}
			return { decision: "cancel", requestId };
		}

		if (input.verifierDispute) {
			const dispute = input.verifierDispute;
			const opName = "resolve-user-decision";
			const dialogSummary = [
				`Task: ${taskId}`,
				`Decision: ${opName}`,
			].join("\n");
			const dialogDetails = [
				`Operation: ${opName}`,
				`Claim: ${dispute.claim}`,
				`Trigger: ${dispute.trigger}`,
				`Caller chain: ${dispute.caller_chain.join(" → ")}`,
				`Counter-path: ${dispute.counter_path}`,
			].join("\n");

			presentTaskRail(ctx, {
				task_id: taskId,
				state: "Approval required",
				result: uxText(UX_LANG, `${opName} requires your confirmation`, `${opName} 需要您的确认`),
				next: uxText(UX_LANG, `Decide ${opName}`, `请决策 ${opName}`),
			});
			const attention = {
				attention_id: randomUUID(),
				task_id: taskId,
				reason: "review_authorization" as const,
				label: uxText(UX_LANG, `${opName} approval required`, `${opName} 待您批准`),
			};
			const actions = [
				{ value: "accept_verifier_dispute", label: uxText(UX_LANG, "Accept finding as rework", "接受发现并返工"), description: uxText(UX_LANG, "Project the finding to the Executor", "将该发现交给执行者") },
				{ value: "dismiss_verifier_dispute", label: uxText(UX_LANG, "Dismiss and review again", "驳回并重新审查"), description: uxText(UX_LANG, "Request a fresh Review", "请求新的 Review") },
				{ value: "cancel", label: uxText(UX_LANG, "Cancel", "取消"), description: uxText(UX_LANG, "Leave managed authority unchanged", "保持托管权限状态不变") },
			];
			const selected = await runDialog(() => requestAuthorityDialog(pi, ctx, attention, {
				title: uxText(UX_LANG, `Authorize ${opName}?`, `是否批准 ${opName}？`),
				summary: dialogSummary,
				details: dialogDetails,
				signal,
				actions,
			}));
			if (selected === "accept_verifier_dispute" || selected === "dismiss_verifier_dispute") {
				assertConfirmStillValid();
				return { decision: "accept", requestId, verifierChoice: selected };
			}
			return { decision: "cancel", requestId };
		}

		if (input.operation === "approve_breaking_intent_revision") {
			const targetRoot = input.workspace ?? ctx.cwd;
			const priorRecord = await readTaskRecordRaw(targetRoot, taskId);
			const priorIntent = priorRecord.record
				? { intent: priorRecord.record.intent_snapshot, intent_ref: priorRecord.record.intent_ref }
				: await readTaskIntentForRecord(targetRoot, taskId);
			let nextIntent: TaskIntentV1 | undefined;
			try {
				const sidecar = join(targetRoot, priorIntent.intent_ref.path);
				nextIntent = parseProjectTaskIntent(targetRoot, JSON.parse(readFileSync(sidecar, "utf8")));
			} catch {}
			const intentDelta = nextIntent
				? [
						`Risk: ${priorIntent.intent.risk} -> ${nextIntent.risk}`,
						`Goal: ${priorIntent.intent.goal} -> ${nextIntent.goal}`,
						`Scope added: ${nextIntent.scope_hint.filter((path: string) => !priorIntent.intent.scope_hint.includes(path)).join(", ") || "none"}`,
						`Scope removed: ${priorIntent.intent.scope_hint.filter((path: string) => !nextIntent.scope_hint.includes(path)).join(", ") || "none"}`,
						`Acceptance added: ${nextIntent.acceptance.filter((item: { id: string }) => !priorIntent.intent.acceptance.some((prior: { id: string }) => prior.id === item.id)).map((item: { id: string }) => item.id).join(", ") || "none"}`,
						`Acceptance removed: ${priorIntent.intent.acceptance.filter((item: { id: string }) => !nextIntent.acceptance.some((next: { id: string }) => next.id === item.id)).map((item: { id: string }) => item.id).join(", ") || "none"}`,
						`Acceptance changed: ${nextIntent.acceptance.filter((item: { id: string; assertion: string; verification: string }) => { const prior = priorIntent.intent.acceptance.find((candidate: { id: string }) => candidate.id === item.id); return prior && (prior.assertion !== item.assertion || prior.verification !== item.verification); }).map((item: { id: string }) => item.id).join(", ") || "none"}`,
					]
				: [];
			const digestMatch = input.bindingDigest?.match(/^(sha256:[a-f0-9]{64})/i);
			const stagedDiff = digestMatch?.[1] ?? input.bindingDigest?.split(":")[0];
			const nextIntentHash = input.intentContentHash;
			const opName = "approve-breaking-intent-revision";
			const dialogSummary = [
				`Task: ${taskId}`,
				`Decision: ${opName}`,
				`State: Approval required`,
			].join("\n");
			const dialogDetails = [
				`Operation: ${opName}`,
				...(nextIntent ? [
					`Next Intent: rev ${nextIntent.revision} (${nextIntentHash})`,
					...intentDelta,
					`Acceptance Items: ${priorIntent.intent.acceptance.length} -> ${nextIntent.acceptance.length}`,
					`Next staged diff: ${stagedDiff}`,
				] : []),
			].join("\n");
			presentTaskRail(ctx, {
				task_id: taskId,
				state: "Approval required",
				result: uxText(UX_LANG, `${opName} requires your confirmation`, `${opName} 需要您的确认`),
				next: uxText(UX_LANG, `Decide ${opName}`, `请决策 ${opName}`),
			});
			const attention = {
				attention_id: randomUUID(),
				task_id: taskId,
				reason: "breaking_intent_revision" as const,
				label: uxText(UX_LANG, `${opName} approval required`, `${opName} 待您批准`),
			};
			const actions = [
				{ value: "authorize", label: uxText(UX_LANG, "Authorize", "批准"), description: uxText(UX_LANG, `Apply ${opName} after re-checking state`, `重新校验状态后应用 ${opName}`) },
				{ value: "cancel", label: uxText(UX_LANG, "Cancel", "取消"), description: uxText(UX_LANG, "Leave managed authority unchanged", "保持托管权限状态不变") },
			];
			const selected = await runDialog(() => requestAuthorityDialog(pi, ctx, attention, {
				title: uxText(UX_LANG, `Authorize ${opName}?`, `是否批准 ${opName}？`),
				summary: dialogSummary,
				details: dialogDetails,
				signal,
				actions,
			}));
			if (selected === "authorize" || selected === "confirm") {
				assertConfirmStillValid();
				await hooks.onAfterSidecarStage?.();
				return { decision: "accept", requestId };
			}
			return { decision: "cancel", requestId };
		}

		// Standard operations: request_authorization, stop
		const targetRoot = input.workspace ?? ctx.cwd;
		let openDecision: { id: string; summary: string } | undefined;
		if (input.operation === "request_authorization" && !input.reviewRetryNotice) {
			const { record } = await readTaskRecordRaw(targetRoot, taskId);
			const open = (record?.findings ?? []).filter(
				(finding) => finding.kind === "unresolved_user_decision" && finding.status === "open",
			);
			if (open.length === 1) openDecision = { id: open[0].id, summary: open[0].summary };
		}
		const opName = input.operation === "stop"
			? "stop"
			: activeCall?.derivedOperation ?? (input.reviewRetryNotice ? "authorize-review-retry" : openDecision ? "resolve-user-decision" : input.operation);
		presentTaskRail(ctx, {
			task_id: taskId,
			state: "Approval required",
			result: uxText(UX_LANG, `${opName} requires your confirmation`, `${opName} 需要您的确认`),
			next: uxText(UX_LANG, `Decide ${opName}`, `请决策 ${opName}`),
		});
		const attention = {
			attention_id: randomUUID(),
			task_id: taskId,
			reason: input.operation === "enroll" ? "enrollment" as const : "review_authorization" as const,
			label: uxText(UX_LANG, `${opName} approval required`, `${opName} 待您批准`),
		};
		const serialSummary = input.initiativeSerial
			? [
				`Initiative: ${input.initiativeSerial.initiativeId} (${input.initiativeSerial.carrier})`,
				`Plan digest: ${input.initiativeSerial.planDigest}`,
				`Queue (${input.initiativeSerial.queue.length}): ${input.initiativeSerial.queue.map((q) => `${q.sliceId}:${q.taskId}(${q.risk})`).join(", ")}`,
				"Mode: serial in-place on current branch with scoped commitSettledDelivery per settled Slice (no pushes)",
				...(input.initiativeSerial.haltedAt
					? [`Serial stop boundary: ${input.initiativeSerial.haltedAt.sliceId} (${input.initiativeSerial.haltedAt.taskId}) — ${input.initiativeSerial.haltedAt.reason}`]
					: []),
			]
			: [];
		const dialogSummary = [
			`Task: ${taskId}`,
			`Decision: ${opName}`,
			...(input.risk ? [`Risk: ${input.risk}`] : []),
		].join("\n");
		const dialogDetails = [
			...(input.reviewRetryNotice ? [input.reviewRetryNotice] : []),
			`Operation: ${opName}`,
			...serialSummary,
			...(openDecision ? [
				`Finding: ${openDecision.id}`,
				`Resolution: resume after literal-user decision: ${openDecision.summary}`,
			] : []),
			...(input.intentRevision ? [`Intent revision: ${input.intentRevision} (${input.intentContentHash ?? ""})`] : []),
			...(input.bindingDigest ? [`Binding digest: ${input.bindingDigest}`] : []),
			...(input.gitBaseNotice ? [input.gitBaseNotice] : []),
		].join("\n");
		const actions = [
			{ value: "authorize", label: uxText(UX_LANG, "Authorize", "批准"), description: uxText(UX_LANG, `Apply ${opName} after re-checking state`, `重新校验状态后应用 ${opName}`) },
			{ value: "cancel", label: uxText(UX_LANG, "Cancel", "取消"), description: uxText(UX_LANG, "Leave managed authority unchanged", "保持托管权限状态不变") },
		];
		const selected = await runDialog(() => requestAuthorityDialog(pi, ctx, attention, {
			title: uxText(UX_LANG, `Authorize ${opName}?`, `是否批准 ${opName}？`),
			summary: dialogSummary,
			details: dialogDetails,
			signal,
			actions,
		}));
		if (selected === "authorize" || selected === "confirm") {
			assertConfirmStillValid();
			return { decision: "accept", requestId };
		}
		return { decision: "cancel", requestId };
	};
}

/**
 * Read the TaskIntent through the TaskRecord's `intent_ref.path`.
 *
 * `freeze_artifacts` binds the sidecar in place, so a post-freeze read must
 * follow the record instead of guessing a default path; with no record yet
 * (pre-enrollment) the Kernel resolves the sidecar that exists. Same contract
 * as the Claude adapter's `readTaskIntentForRecord`.
 */
export function readTaskIntentForRecord(root: string, taskId: string): ReadTaskIntentResult {
	const record = readTaskRecordRaw(root, taskId).record;
	return readTaskIntent(root, taskId, record?.intent_ref.path, record?.intent_snapshot);
}

/**
 * The shared delivery identity selector: one function in workspace_scope.ts
 * picks the identity family per TaskRecord contract. This adapter-level alias
 * only narrows the record type for the Kernel ports that expect it; the dual-host
 * conformance seam imports it so both hosts' reportable identity is comparable.
 */
export function diffSnapshotOf(root: string, record: TaskRecord): {
	diff_hash: string;
	changed_paths: string[];
} {
	return taskDeliveryIdentity(root, record);
}

export async function projectAssuranceForTask(
	root: string,
	taskId: string,
	nextScope?: readonly string[],
): Promise<AssuranceProjectionResult> {
	// A scope revision is projected against the scope it asks for (ADR 0021, D6).
	return projectAssurance(
		root,
		taskId,
		nextScope
			? (rootDir: string, record: TaskRecord) => diffSnapshotOf(rootDir, withNextScope(record, nextScope))
			: undefined,
	);
}

/**
 * The coordinator port supplies a `HostContext`, which carries no UI. Pi hands
 * its full `ExtensionContext` through at runtime, so the notice still reaches
 * the user; a host that does not is left un-notified rather than throwing from
 * inside an authority commit, where a notification has no authority anyway.
 */
export function notifyHost(ctx: HostContext, key: string, message: string, level: "warning" | "error"): void {
	const ui = (ctx as Partial<UiContext>).ui;
	if (ui) notifyOnce({ ui }, key, message, level);
}

// The invocation registry is shared with the progression module's
// module-scoped registry (see the top-level import above); commit/cancel
// semantics are identical to the previous extension implementation.

export const piConfirmationReference: ConfirmationReferenceSource = ({ snapshot, now }) =>
	`pi-confirm-${createHash("sha256").update(`${snapshot.task_id}\0${now}\0${snapshot.intent_revision}\0${snapshot.intent_content_hash}\0${snapshot.diff_hash}`).digest("hex").slice(0, 16)}`;
