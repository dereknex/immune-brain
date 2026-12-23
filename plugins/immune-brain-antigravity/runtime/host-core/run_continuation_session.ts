// Run continuation session state and shared boundary limits (Spec
// docs/specs/host-neutral-adapter-core.spec.md D9, docs/specs/tri-host-capability-alignment.spec.md D6, D7).
// The state machine owns session metadata files, one-use tool-call correlation,
// pause, the native failure counter and binding migration; an adapter parses
// its Host payload into typed events and renders the outcome.
//
// Interface: `RunContinuationHost` (cache directory name, host display name,
// and the Host's ADR 0025 phase-entry ports), `readSessionToolCall`,
// `applyRunContinuationEvent`.
// Invariants: every continuation decision re-reads the Kernel; a private file
// past `MAX_METADATA_BYTES` carries no metadata; a correlation recorded for one
// workspace never answers another; a settled run or a lost bound identity spends its
// token, while every other pause only suspends the run until the user replies in the
// same session (Spec docs/specs/workflow-friction-simplification.spec.md D1.1).
// Side Effects: writes and removes private session files under the cache directory.
// Verification: `bun test tests/claude-run-continuation.test.ts` and
// `bun test tests/antigravity-assurance-conformance.test.ts -t 'Run Continuation Hook'`.

import { existsSync, lstatSync, realpathSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { projectTaskStatus } from "../assurance/coordinator";
import { readTaskRecordRaw } from "../kernel/storage";
import { bindRun, decideRunContinuation, scopedSourceDigest,
	type ReviewContinuationState, type RunContinuationState } from "../assurance/run_continuation";
import { humanExitHint } from "../assurance/human_exit";
import { digestOfReviewerBytes } from "../assurance/review_mediation";
import type { TaskRecord } from "../kernel/types";
import { taskDeliveryIdentity } from "../workspace_scope";
import { appendPrivate, cacheDir, ensurePrivateDir, ownedByUs, readPrivate, sessionHash } from "./private_file";
import { readPersistedSerialInitiative } from "./runtime_base";

const NATIVE_OPERATIONS = new Set(["enroll", "request_authorization", "approve_breaking_intent_revision", "request_stop", "stop"]);
const SUSPENDED_REVIEW_OPERATIONS = new Set(["advance_assurance", "submit_review", "submit_verification"]);
const MAX_METADATA_BYTES = 256 * 1024;
/** Spec D9: the third native-operation failure under one entry pauses; the first two leave the run live for a retry. */
const NATIVE_FAILURE_LIMIT = 3;
/** Recovery a paused native gate names: a plain reply in the same session resumes a suspended run. */
export const PAUSED_GATE_GUIDANCE = "reply in this session to resume before another native gate";

function parseJsonObjectText(text: string): Record<string, unknown> | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	const tryObject = (candidate: string): Record<string, unknown> | null => {
		try {
			const parsed = JSON.parse(candidate);
			return parsed && typeof parsed === "object" && !Array.isArray(parsed)
				? (parsed as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	};
	const direct = tryObject(trimmed);
	if (direct) return direct;
	// Antigravity/host generic tool wrappers may prepend metadata headers
	// (e.g. "Created At: ...\nDuration: 50s\n{...}") and append trailing lines.
	const lines = trimmed.split(/\r?\n/);
	const jsonLineIndex = lines.findIndex((line) => line.trimStart().startsWith("{"));
	if (jsonLineIndex >= 0) {
		const fromLine = lines.slice(jsonLineIndex).join("\n");
		const parsed = tryObject(fromLine);
		if (parsed) return parsed;
		const lastBrace = fromLine.lastIndexOf("}");
		if (lastBrace > 0) {
			const sliced = tryObject(fromLine.slice(0, lastBrace + 1));
			if (sliced) return sliced;
		}
	}
	const firstBrace = trimmed.indexOf("{");
	const lastBrace = trimmed.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		return tryObject(trimmed.slice(firstBrace, lastBrace + 1));
	}
	return null;
}

function parseJsonArrayText(text: string): unknown[] | null {
	const trimmed = text.trim();
	if (!trimmed) return null;
	const tryArray = (candidate: string): unknown[] | null => {
		try {
			const parsed = JSON.parse(candidate);
			return Array.isArray(parsed) ? parsed : null;
		} catch {
			return null;
		}
	};
	const direct = tryArray(trimmed);
	if (direct) return direct;
	const lines = trimmed.split(/\r?\n/);
	const arrayLineIndex = lines.findIndex((line) => line.trimStart().startsWith("["));
	if (arrayLineIndex >= 0) {
		const fromLine = lines.slice(arrayLineIndex).join("\n");
		const parsed = tryArray(fromLine);
		if (parsed) return parsed;
		const lastBracket = fromLine.lastIndexOf("]");
		if (lastBracket > 0) {
			const sliced = tryArray(fromLine.slice(0, lastBracket + 1));
			if (sliced) return sliced;
		}
	}
	return null;
}

const MAX_TOOL_RESPONSE_UNWRAP_DEPTH = 3;

function unwrapContentArray(items: unknown[], depth: number): Record<string, unknown> | null {
	if (depth >= MAX_TOOL_RESPONSE_UNWRAP_DEPTH) return null;
	const text = items
		.filter((item) => {
			const rec = item as { type?: unknown; text?: unknown } | null;
			return rec?.type === "text" && typeof rec?.text === "string";
		})
		.map((item) => (item as { text: string }).text)
		.join("");
	return text ? parseToolResponsePayload(text, depth + 1) : null;
}

/**
 * Shared Host tool-response parser across Antigravity, Claude Code, and Pi:
 * extracts one plain JSON object from raw objects, MCP `{ content }` wrappers,
 * text arrays, JSON strings (including stringified wrappers/arrays), or
 * metadata-prefixed tool outputs.
 */
export function parseToolResponsePayload(raw: unknown, depth = 0): Record<string, unknown> | null {
	if (depth > MAX_TOOL_RESPONSE_UNWRAP_DEPTH) return null;
	if (typeof raw === "string") {
		const lines = raw.trimStart().split(/\r?\n/);
		const firstJsonLine = lines.find((line) => {
			const s = line.trimStart();
			return s.startsWith("{") || s.startsWith("[");
		});
		if (firstJsonLine?.trimStart().startsWith("[")) {
			const arr = parseJsonArrayText(raw);
			if (arr) return unwrapContentArray(arr, depth);
		}
		const obj = parseJsonObjectText(raw);
		if (obj) {
			return Array.isArray(obj.content) ? unwrapContentArray(obj.content, depth) : obj;
		}
		const arr = parseJsonArrayText(raw);
		return arr ? unwrapContentArray(arr, depth) : null;
	}
	if (Array.isArray(raw)) {
		return unwrapContentArray(raw, depth);
	}
	if (raw && typeof raw === "object") {
		const obj = raw as Record<string, unknown>;
		if (Array.isArray(obj.content)) {
			return unwrapContentArray(obj.content, depth);
		}
		return obj;
	}
	return null;
}

interface Correlation { session_id: string; workspace: string; tool_use_id: string; operation: string; task_id: string | null }
interface ContinuationMetadata {
	state: RunContinuationState | null;
	sequence: number;
	review: ReviewContinuationState;
	reviewer_prompt: string | null;
	reviewer_call_id: string | null;
	reviewer_agent_id: string | null;
	review_session_output: string | null;
	review_operation: "review" | "verification" | null;
	recovery_action: string | null;
	paused: string | null;
	stop_blocks: number;
	native_failures: number;
}

/** What only the Host knows: its cache directory and its ADR 0025 phase entry. */
export interface RunContinuationHost {
	/** Per-Host cache directory name; no Host reads another's session files. */
	cache_name: string;
	/** Host display name for pause messages (e.g. "Claude", "Antigravity", "Pi"). */
	host_name?: string;
	/** The session's phase-entry state, or null when it cannot be read. */
	entry_state(session_id: string): { run_live?: boolean; workspace?: string | null } | null;
	/** Spend the session's entry token: a settled run or lost identity needs a new literal entry. */
	revoke_entry(session_id: string): void;
	drop_entry_log(session_id: string): void;
}

export type RunContinuationEvent =
	| { kind: "session_end" }
	| { kind: "prompt"; releases: boolean }
	/** A tool call the Host correlated with this session; the gate itself stays in the machine. */
	| { kind: "tool_call"; operation: string; tool_id: string; task_id: string | null }
	| { kind: "tool_result"; operation: string; tool_id: string; response: Record<string, unknown> | null; failed: boolean }
	/** The Host's agent tool: one foreground reviewer dispatch or its result. */
	| { kind: "reviewer"; phase: "dispatch" | "return"; call_id: string; prompt_digest: string | null; agent_id: string | null; asynchronous: boolean }
	| { kind: "reviewer_stop"; agent_id: string | null }
	/** A Host turn boundary; `boundary` is resolved only for a live bound run, so an idle session never reads it. */
	| { kind: "stop"; boundary: () => string | null; stop_hook_active: boolean };

export type RunContinuationOutcome =
	| { kind: "none" }
	| { kind: "deny"; reason: string }
	| { kind: "paused"; reason: string }
	| { kind: "continue"; label: string; next_action: string | null };

export interface RunContinuationSession {
	session_id: string;
	workspace: string;
}

const blank = (): ContinuationMetadata => ({ state: null, sequence: 0, review: "unobserved", reviewer_prompt: null,
	reviewer_call_id: null, reviewer_agent_id: null, review_session_output: null, review_operation: null, recovery_action: null,
	paused: null, stop_blocks: 0, native_failures: 0 });
const statePath = (host: Pick<RunContinuationHost, "cache_name">, sessionId: string, root: string) => join(cacheDir(root, host.cache_name), `${sessionHash(sessionId)}.continuation`);
const callPath = (host: RunContinuationHost, toolId: string, root: string) => join(cacheDir(root, host.cache_name), `${sessionHash(toolId)}.continuation-call`);
function drop(host: Pick<RunContinuationHost, "cache_name">, path: string, root: string): void {
	// Nothing to drop means no cache directory either: an idle session must leave the store untouched.
	if (!existsSync(path)) return;
	if (!ensurePrivateDir(cacheDir(root, host.cache_name))) return;
	try { const stat = lstatSync(path); if (stat.isFile() && ownedByUs(stat)) rmSync(path); } catch { /* absent */ }
}
function readLast(path: string, dir?: string): unknown {
	if (dir && existsSync(dir) && !ensurePrivateDir(dir)) throw new Error("continuation directory could not be verified");
	let stat;
	try {
		stat = lstatSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	if (!stat.isFile() || !ownedByUs(stat)) throw new Error("unsafe continuation metadata");
	// Past the bound the file holds no metadata this Host parsed: blank, not an error.
	if (stat.size > MAX_METADATA_BYTES) return null;
	const text = readPrivate(path, MAX_METADATA_BYTES);
	if (text === undefined) throw new Error("continuation metadata could not be read");
	const lines = text.trim().split("\n");
	return JSON.parse(lines.at(-1) ?? "null");
}
function readMetadata(host: Pick<RunContinuationHost, "cache_name">, sessionId: string, root: string): ContinuationMetadata {
	const value = readLast(statePath(host, sessionId, root), cacheDir(root, host.cache_name)) as ContinuationMetadata | null;
	if (!value) return blank();
	// Metadata written before the retry budget or session-slot tracking existed omits those keys.
	value.native_failures ??= 0;
	value.review_session_output ??= null;
	value.review_operation ??= null;
	if (typeof value !== "object" || !Number.isInteger(value.sequence) || value.sequence < 0 ||
		!Number.isInteger(value.stop_blocks) || value.stop_blocks < 0 ||
		!Number.isInteger(value.native_failures ?? 0) || (value.native_failures ?? 0) < 0 ||
		!["unobserved", "ready", "running", "returned", "rejected"].includes(value.review) ||
		![value.reviewer_prompt, value.reviewer_call_id, value.reviewer_agent_id, value.review_session_output, value.recovery_action, value.paused].every(v => v === null || typeof v === "string") ||
		!(value.review_operation === null || value.review_operation === "review" || value.review_operation === "verification"))
		throw new Error("invalid continuation metadata");
	if (value.state) {
		const { binding } = value.state;
		// A retired batch Parent binding carries no authority after unattended batch retirement.
		if ((binding as { kind?: unknown } | undefined)?.kind === "parent") return { ...value, state: null };
		if (!binding || binding.session_id !== sessionId || !Number.isInteger(value.state.unchanged_observations) || value.state.unchanged_observations < 0 ||
			!(value.state.progress_digest === null || typeof value.state.progress_digest === "string") ||
			!(value.state.boundary_id === null || typeof value.state.boundary_id === "string")) throw new Error("invalid bound run metadata");
		bindRun(binding);
	}
	return value;
}
export function readSessionMetadata(host: RunContinuationHost, root: string, sessionId: string): ContinuationMetadata {
	return readMetadata(host, sessionId, root);
}
function save(host: Pick<RunContinuationHost, "cache_name">, sessionId: string, root: string, value: ContinuationMetadata): void {
	const path = statePath(host, sessionId, root);
	const temporary = `${path}.${randomUUID()}`;
	if (!appendPrivate(temporary, cacheDir(root, host.cache_name), JSON.stringify(value) + "\n")) throw new Error("continuation metadata could not be written");
	try { renameSync(temporary, path); } finally { drop(host, temporary, root); }
}

/**
 * A pause suspends the run: native gates refuse until the user replies in this session.
 * Only `revoke` (a lost or terminal bound identity) spends the entry token, so the MCP
 * server itself refuses token-backed calls until a new literal entry (Spec D1.1).
 */
function pauseRun(host: RunContinuationHost, metadata: ContinuationMetadata, sessionId: string, root: string, reason: string,
		revoke = false): void {
	metadata.paused = reason;
	save(host, sessionId, root, metadata);
	if (revoke) host.revoke_entry(sessionId);
}

/** Suspends a bound run without spending its entry (a Host turn the user interrupted). */
export function suspendRun(host: Pick<RunContinuationHost, "cache_name">, root: string, sessionId: string, reason: string): void {
	const metadata = readMetadata(host, sessionId, root);
	if (!metadata.state || metadata.paused) return;
	metadata.paused = reason;
	save(host, sessionId, root, metadata);
}

/**
 * A plain user reply resumes a suspended run in the same session: the pause, the native
 * failure budget and the consecutive Stop count reset; the binding and the entry token stay.
 */
export function resumeSuspendedRun(host: Pick<RunContinuationHost, "cache_name">, root: string, sessionId: string): void {
	const metadata = readMetadata(host, sessionId, root);
	if (!metadata.paused && !metadata.native_failures && !metadata.stop_blocks) return;
	metadata.paused = null;
	metadata.native_failures = 0;
	metadata.stop_blocks = 0;
	save(host, sessionId, root, metadata);
}

async function observeNativeFailure(host: RunContinuationHost, metadata: ContinuationMetadata, correlation: Correlation, root: string, reason: string): Promise<void> {
	metadata.native_failures++;
	if (metadata.native_failures < NATIVE_FAILURE_LIMIT) { save(host, correlation.session_id, root, metadata); return; }
	pauseRun(host, metadata, correlation.session_id, root, reason);
}

function observeSessionSlot(workspace: string, outputPath: string | null): ReviewContinuationState | null {
	if (!outputPath) return null;
	let realWorkspace: string;
	let realSlotDir: string;
	try {
		realWorkspace = realpathSync(workspace);
		const resolvedOutput = isAbsolute(outputPath) ? outputPath : resolve(realWorkspace, outputPath);
		const slotDir = dirname(resolvedOutput);
		if (!lstatSync(slotDir).isDirectory()) return "unobserved";
		realSlotDir = realpathSync(slotDir);
	} catch {
		return "unobserved";
	}
	const rel = relative(realWorkspace, realSlotDir);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) return "unobserved";
	const resolvedOutput = join(realSlotDir, basename(outputPath));
	try {
		const stat = lstatSync(resolvedOutput);
		if (stat.isFile() && stat.size > 0) return "returned";
	} catch {
		// output not written yet; inspect session-await.json below
	}
	const awaitPath = join(realSlotDir, "session-await.json");
	try {
		const stat = lstatSync(awaitPath);
		if (stat.isFile()) return stat.size > 0 ? "returned" : "running";
	} catch {
		// await not started yet
	}
	return "ready";
}

function clearReviewTracking(metadata: ContinuationMetadata): void {
	metadata.review = "unobserved";
	metadata.reviewer_prompt = null;
	metadata.reviewer_call_id = null;
	metadata.reviewer_agent_id = null;
	metadata.review_session_output = null;
	metadata.review_operation = null;
	metadata.recovery_action = null;
}

function bindSessionSlot(
	metadata: ContinuationMetadata,
	outputPath: string,
	operation: "review" | "verification",
): void {
	metadata.review_session_output = outputPath;
	metadata.review_operation = operation;
	metadata.reviewer_prompt = null;
	metadata.reviewer_call_id = null;
	metadata.reviewer_agent_id = null;
	metadata.recovery_action = null;
	metadata.review = "ready";
}

/** Exact PreToolUse correlation; the transport connection ID is never a Hook session. */
export function readSessionToolCall(host: RunContinuationHost, root: string, toolId: string, operation: string, workspace: string): string | null {
	const record = readLast(callPath(host, toolId, root), cacheDir(root, host.cache_name)) as Correlation | null;
	if (!record || record.operation !== operation || record.tool_use_id !== toolId || record.workspace !== realpathSync(workspace) ||
		typeof record.session_id !== "string" || !record.session_id || !host.entry_state(record.session_id)?.run_live) return null;
	return record.session_id;
}
/** The refusal advance_assurance would hit on this workspace, or null when it would proceed. */
function observeWorkspaceRefusal(workspace: string, record: TaskRecord): string | null {
	try {
		taskDeliveryIdentity(workspace, record);
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function pausedStopReason(workspace: string, metadata: ContinuationMetadata): string {
	const taskId = metadata.state?.binding.task_id;
	if (!taskId) return metadata.paused!;
	try {
		return readTaskRecordRaw(workspace, taskId).record
			? `${metadata.paused!}; ${humanExitHint(taskId, { paused: true })}`
			: metadata.paused!;
	} catch {
		return metadata.paused!;
	}
}

/** One typed Host event. Every decision below re-reads the actual Kernel. */
export async function applyRunContinuationEvent(host: RunContinuationHost, root: string,
		session: RunContinuationSession, event: RunContinuationEvent): Promise<RunContinuationOutcome> {
	const sessionId = session.session_id;
	const { workspace } = session;
	// ADR 0025: the entry token ends with its session.
	if (event.kind === "session_end") {
		drop(host, statePath(host, sessionId, root), root);
		host.drop_entry_log(sessionId);
		return { kind: "none" };
	}
	if (event.kind === "prompt") {
		if (event.releases) drop(host, statePath(host, sessionId, root), root);
		else if (existsSync(statePath(host, sessionId, root))) resumeSuspendedRun(host, root, sessionId);
		return { kind: "none" };
	}
	if (event.kind === "tool_call") {
		const metadata = readMetadata(host, sessionId, root);
		// A suspended run keeps its entry token, so the gate itself refuses the operations that
		// move authority or Review until the user replies (Spec D1.1).
		if (metadata.paused && (NATIVE_OPERATIONS.has(event.operation) || SUSPENDED_REVIEW_OPERATIONS.has(event.operation)))
			return { kind: "deny", reason: metadata.paused };
		const entry = host.entry_state(sessionId);
		if (!entry?.run_live) return { kind: "none" };
		// A drifted shell cwd records no correlation, so its result cannot be read as this run's (D5).
		if (entry.workspace && entry.workspace !== workspace) return { kind: "none" };
		const correlation: Correlation = { session_id: sessionId, workspace, tool_use_id: event.tool_id, operation: event.operation,
			task_id: event.task_id };
		if (!appendPrivate(callPath(host, event.tool_id, root), cacheDir(root, host.cache_name), JSON.stringify(correlation) + "\n"))
			throw new Error("tool correlation could not be recorded");
		return { kind: "none" };
	}
	const metadata = readMetadata(host, sessionId, root);
	if (metadata.paused) return event.kind === "stop" ? { kind: "paused", reason: pausedStopReason(workspace, metadata) } : { kind: "none" };
	if (event.kind === "tool_result") {
		const correlated = readLast(callPath(host, event.tool_id, root), cacheDir(root, host.cache_name)) as Correlation | null;
		if (!correlated || correlated.session_id !== sessionId || correlated.workspace !== workspace || correlated.operation !== event.operation ||
			readSessionToolCall(host, root, event.tool_id, event.operation, workspace) !== sessionId) return { kind: "none" };
		drop(host, callPath(host, event.tool_id, root), root);
		if (event.failed) {
			if (NATIVE_OPERATIONS.has(event.operation)) await observeNativeFailure(host, metadata, correlated, root,
				`${event.operation} failed ${NATIVE_FAILURE_LIMIT} times under this entry; no further automatic retry`);
			else if (event.operation === "submit_review" || event.operation === "submit_verification") {
				metadata.review = "rejected";
				save(host, sessionId, root, metadata);
			}
			return { kind: "none" };
		}
		const response = event.response;
		const resolvedTaskId =
			correlated.task_id
			?? ((event.operation === "enroll" || event.operation === "status")
				&& typeof response?.task_id === "string"
				&& response.task_id.trim()
				? response.task_id.trim()
				: null);
		if (
			event.operation === "enroll"
			&& response?.state === "enrolled"
			&& resolvedTaskId
			&& metadata.state
			&& resolvedTaskId !== metadata.state.binding.task_id
		) {
			const previous = await projectTaskStatus(workspace, metadata.state.binding.task_id);
			const previousClaimReleased =
				!previous.claim
				|| previous.projection.lifecycle === "done"
				|| previous.projection.lifecycle === "stopped"
				|| (previous.claim.task_id === resolvedTaskId && !readTaskRecordRaw(workspace, metadata.state.binding.task_id).record);
			if (previousClaimReleased) {
				const enrolled = await projectTaskStatus(workspace, resolvedTaskId);
				if (!enrolled.error && enrolled.claim?.task_id === resolvedTaskId && enrolled.projection.lifecycle === "active" && enrolled.projection.run_id) {
					metadata.state = bindRun({ kind: "task", workspace, session_id: sessionId, task_id: resolvedTaskId, run_id: enrolled.projection.run_id });
					clearReviewTracking(metadata);
				}
			}
		}
		if (!metadata.state && resolvedTaskId && (event.operation === "status" || event.operation === "enroll")) {
			const status = await projectTaskStatus(workspace, resolvedTaskId);
			if (!status.error && status.claim?.task_id === resolvedTaskId && status.projection.lifecycle === "active" && status.projection.run_id)
				metadata.state = bindRun({ kind: "task", workspace, session_id: sessionId, task_id: resolvedTaskId, run_id: status.projection.run_id });
		}
		if (metadata.state && resolvedTaskId !== metadata.state.binding.task_id) return { kind: "none" };
		if (event.operation === "advance_assurance" && response?.state === "review_ready") {
			const reviewSession = response.review_session as { output_path?: unknown } | undefined;
			if (typeof reviewSession?.output_path === "string" && reviewSession.output_path) {
				bindSessionSlot(metadata, reviewSession.output_path, "review");
			} else {
				const params = response.agent_params as { prompt?: unknown } | undefined;
				if (typeof params?.prompt === "string" && digestOfReviewerBytes(params.prompt) !== metadata.reviewer_prompt) {
					metadata.reviewer_prompt = digestOfReviewerBytes(params.prompt); metadata.reviewer_call_id = null; metadata.reviewer_agent_id = null;
					metadata.review_session_output = null; metadata.review_operation = null; metadata.review = "ready";
				}
			}
		}
		if ((event.operation === "advance_assurance" || event.operation === "submit_review") && response?.state === "verification_ready") {
			const verificationSession = response.verification_session as { output_path?: unknown } | undefined;
			if (typeof verificationSession?.output_path === "string" && verificationSession.output_path) {
				bindSessionSlot(metadata, verificationSession.output_path, "verification");
			} else {
				const params = response.agent_params as { prompt?: unknown } | undefined;
				if (typeof params?.prompt === "string") {
					metadata.reviewer_prompt = digestOfReviewerBytes(params.prompt); metadata.reviewer_call_id = null; metadata.reviewer_agent_id = null;
					metadata.review_session_output = null; metadata.review_operation = "verification"; metadata.recovery_action = null; metadata.review = "ready";
				}
			}
		}
		if (["advance_assurance", "submit_review"].includes(event.operation) && response?.state === "review_incomplete") {
			pauseRun(host, metadata, sessionId, root, `review_incomplete: ${String(response.recovery_action)}`);
			return { kind: "none" };
		}
		if (event.operation === "submit_review" && response?.state !== "verification_ready") {
			if (response?.reason === "review_incomplete_retry") {
				clearReviewTracking(metadata);
			} else if (["blocked", "rejected", "failed"].includes(String(response?.state))) {
				metadata.review = "rejected";
				const recovery = response?.recovery_action ?? response?.next_action;
				metadata.recovery_action = typeof recovery === "string" ? recovery : null;
			} else {
				clearReviewTracking(metadata);
			}
		}
		if (event.operation === "submit_verification") {
			const reviewSession = response?.review_session as { output_path?: unknown } | undefined;
			if (response?.state === "review_ready" && typeof reviewSession?.output_path === "string" && reviewSession.output_path) {
				bindSessionSlot(metadata, reviewSession.output_path, "review");
			} else if (["blocked", "rejected", "failed"].includes(String(response?.state))) {
				metadata.review = "rejected";
				const recovery = response?.recovery_action ?? response?.next_action;
				metadata.recovery_action = typeof recovery === "string" ? recovery : null;
			} else {
				clearReviewTracking(metadata);
			}
		}
		if (NATIVE_OPERATIONS.has(event.operation) && ["blocked", "cancelled", "rejected", "failed"].includes(String(response?.state)))
			await observeNativeFailure(host, metadata, correlated, root, `${event.operation} did not apply ${NATIVE_FAILURE_LIMIT} times under this entry; inspect the same-Host recovery`);
		// An applied native operation restores the whole retry budget (Spec D1.2).
		else if (NATIVE_OPERATIONS.has(event.operation) && metadata.native_failures) { metadata.native_failures = 0; save(host, sessionId, root, metadata); }
		if (metadata.state) save(host, sessionId, root, metadata);
		return { kind: "none" };
	}
	if (event.kind === "reviewer" && metadata.state && metadata.reviewer_prompt) {
		if (event.phase === "dispatch" && event.call_id && event.prompt_digest !== null && event.prompt_digest === metadata.reviewer_prompt) {
			if (metadata.reviewer_call_id) { metadata.review = "rejected"; }
			else { metadata.reviewer_call_id = event.call_id; metadata.review = "running"; }
			save(host, sessionId, root, metadata);
		}
		if (event.phase === "return" && event.call_id === metadata.reviewer_call_id) {
			if (event.asynchronous) metadata.reviewer_agent_id = event.agent_id;
			else metadata.review = "returned";
			save(host, sessionId, root, metadata);
		}
		return { kind: "none" };
	}
	if (event.kind === "reviewer_stop") {
		if (metadata.reviewer_agent_id && event.agent_id === metadata.reviewer_agent_id) {
			metadata.review = "returned"; save(host, sessionId, root, metadata);
		}
		return { kind: "none" };
	}
	if (event.kind !== "stop" || !metadata.state) return { kind: "none" };
	if (!host.entry_state(sessionId)?.run_live) { drop(host, statePath(host, sessionId, root), root); return { kind: "none" }; }
	if (metadata.state.binding.workspace !== workspace) {
		drop(host, statePath(host, sessionId, root), root);
		return { kind: "paused", reason: "workspace changed; enter drive explicitly in this workspace" };
	}
	const boundary = event.boundary();
	if (!boundary) return { kind: "none" };
	metadata.sequence++;
	if (metadata.review_session_output && metadata.review !== "rejected") {
		const slotState = observeSessionSlot(workspace, metadata.review_session_output);
		if (slotState !== null) {
			metadata.review = slotState;
			if (slotState === "unobserved") {
				metadata.review_session_output = null;
				metadata.review_operation = null;
			}
		}
	}
	const taskId = metadata.state.binding.task_id;
	const status = await projectTaskStatus(workspace, taskId);
	const record = readTaskRecordRaw(workspace, taskId);
	const workspaceRefusal = record.record ? observeWorkspaceRefusal(workspace, record.record) : null;
	const observation = { kind: "task" as const, workspace, session_id: sessionId,
		...(workspaceRefusal ? { workspace_refusal: workspaceRefusal } : {}),
		boundary_id: boundary, status,
		source_digest: record.record ? scopedSourceDigest(workspace, record.record.intent_snapshot.scope_hint) : "terminal",
		review: metadata.review,
		...(metadata.review_operation ? { review_operation: metadata.review_operation } : {}),
		recovery_action: metadata.recovery_action ?? undefined };
	const decision = decideRunContinuation(metadata.state, observation);
	if (decision.action === "unbound" || decision.action === "settled") {
		if (decision.action === "settled") {
			const serial = readPersistedSerialInitiative(workspace);
			const nextSlice = serial && !serial.halted && serial.cursor < serial.queue.length
				? serial.queue[serial.cursor]
				: null;
			if (nextSlice && nextSlice.task_id !== taskId) {
				drop(host, statePath(host, sessionId, root), root);
				return {
					kind: "continue",
					label: nextSlice.task_id,
					next_action: `Slice ${taskId} settled; enroll next queued serial Initiative slice ${nextSlice.task_id} (initiative ${serial!.initiative_id}) to continue.`,
				};
			}
			// A terminal bound run spends its entry token; the next run needs a new literal entry.
			host.revoke_entry(sessionId);
		}
		drop(host, statePath(host, sessionId, root), root);
		return { kind: "none" };
	}
	if (decision.action === "wait") { metadata.state = decision.state; save(host, sessionId, root, metadata); return { kind: "none" }; }
	// Spec D12: an unchanged digest after the nudge yields the turn instead of pausing, so waiting on
	// background work never spends the entry. Later progress blocks again.
	if (decision.action === "pause" && decision.stalled) { metadata.state = decision.state; metadata.stop_blocks = 0; save(host, sessionId, root, metadata); return { kind: "none" }; }
	if (!event.stop_hook_active) metadata.stop_blocks = 0;
	metadata.state = decision.state;
	metadata.stop_blocks++;
	if (decision.action === "pause" || metadata.stop_blocks >= 7) {
		const hostName = host.host_name ?? "Claude";
		const reason = decision.action === "pause"
			? decision.reason
			: `${hostName} consecutive Stop boundary reached; reply in this session to resume`;
		pauseRun(host, metadata, sessionId, root, reason, decision.action === "pause" && decision.revoke === true);
		return { kind: "paused", reason: pausedStopReason(workspace, metadata) };
	}
	save(host, sessionId, root, metadata);
	return { kind: "continue", label: taskId, next_action: decision.next_action };
}
