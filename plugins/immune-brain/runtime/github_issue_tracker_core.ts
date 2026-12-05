import { spawn } from "node:child_process";
import { resolve } from "node:path";

export const CONTRACT = "immune_brain/github_issue_tracker_result/v1" as const;

export const PROTOCOL_MARKER = "<!-- immune-brain-tracker:v1 -->";

export const KIND_INITIATIVE_MARKER = "<!-- immune-brain:kind=initiative -->";

export const KIND_TASK_MARKER = "<!-- immune-brain:kind=task -->";

export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Public scenario identity: an upstream Brainstorm id or a Spec-local id. */
export const SCENARIO_ID_PATTERN = /^(?:BR-SCN|SCN)-[1-9][0-9]{0,8}$/;

export const MAX_GH_OUTPUT = 8 * 1024 * 1024;

export const MAX_DIAGNOSTIC = 512;

export const GH_TIMEOUT_MS = 20_000;

export const MAX_SNAPSHOT_PAGES = 100;

export const GITHUB_ISSUE_BODY_LIMIT = 65_536;

export const MAX_TERMINAL_EVENT_ID = 500;

export const MAX_TITLE_LENGTH = 80;

export const MAX_DISPLAY_SHORT_NAME = 32;

export const MAX_DISPLAY_TITLE = 60;

export const READY_FOR_AGENT_LABEL = "ready-for-agent";

export const BLOCKED_LABEL = "blocked";

export const MANAGED_ISSUE_LABELS: readonly string[] = [READY_FOR_AGENT_LABEL, BLOCKED_LABEL];

/** Single compressed Activity/Authority footer shared by Parent and Task Issues. */
export const ISSUE_FOOTER = "---\n\n_Outbound visibility only: GitHub state never authorizes or settles work — Kernel TaskIntent, TaskRecord, QA, Review, and Assurance remain the execution authority. An Open Issue only means the Task still needs attention; only a claimless terminal projection closes it (`done` → Completed, `stopped` → Not planned)._";

export type TrackerStatus =
	| "created"
	| "updated"
	| "already_current"
	| "retryable_failure"
	| "permanent_failure"
	| "ambiguous_remote_state";

export interface GithubTrackerResult {
	contract: typeof CONTRACT;
	operation: TrackerOperation["op"];
	status: TrackerStatus;
	association_found: boolean;
	issue_number?: number;
	issue_url?: string;
	node_id?: string;
	message: string;
}

export interface InitiativeSlice {
	id: string;
	goal: string;
	result?: string;
	blocked_by?: string[];
}

export interface InitiativeProjection {
	short_name?: string;
	title?: string;
	source_issue?: string;
	problem?: string;
	result?: string;
	design?: string;
	decisions?: string[];
	testing_strategy?: string;
	out_of_scope?: string[];
}

/**
 * One user scenario projected onto the Task that first makes it observable.
 * Public projection only: it never widens TaskIntent scope or authority.
 */
export interface InitiativeTaskScenario {
	id: string;
	actor: string;
	given: string;
	when: string;
	then: string;
	mode: "automated" | "manual";
	/** Canonical acceptance IDs this scenario maps to. Required for automated; optional for manual. */
	acceptance?: string[];
	/** Why a deterministic check cannot prove this scenario. Required for manual. */
	manual_reason?: string;
}

export interface InitiativePublicationInput {
	initiative_id: string;
	goal: string;
	projection: InitiativeProjection;
	tasks: Array<{
		slice_id: string;
		intent: string;
		acceptance: Array<{ id: string; summary: string }>;
		projection?: TaskProjection;
		/** Optional. Omitted or empty renders no User scenarios section for this Task. */
		scenarios?: InitiativeTaskScenario[];
	}>;
	/**
	 * Explicit amendment input: binds the caller's desired pending frontier to
	 * the exact observed remote content it was approved against, and declares
	 * read-only historical Child identities. When omitted, publication keeps
	 * today's strict default semantics (create once, never rewrite).
	 */
	amendment?: {
		parent: InitiativeAmendmentBinding;
		tasks: Array<InitiativeTaskAmendment>;
		historical: InitiativeHistoricalChild[];
	};
}

/** Identity plus expected remote title/body/state for one bound Issue. */
export interface InitiativeAmendmentBinding {
	issue_number: number;
	title: string;
	body: string;
	state: "open" | "closed";
}

export interface InitiativeTaskAmendment {
	task_id: string;
	binding?: InitiativeAmendmentBinding;
}

export interface InitiativeHistoricalChild {
	task_id: string;
	binding: InitiativeAmendmentBinding;
}

/**
 * How much remote effect the caller may believe, stated explicitly instead of
 * inferred from the status code.
 *
 * `confirmed` means every step settled and was read back. `uncertain` means the
 * caller may not assume zero writes: the call must re-read exact ownership,
 * topology and intent-hash state before replaying the same approved manifest.
 * The layer never claims "zero writes" itself, because a status code cannot
 * prove the absence of a remote effect; only the transport's own call record
 * can, and a caller that needs that decides from its own readback.
 */
export type PublicationWriteState = "confirmed" | "uncertain";

export interface GithubInitiativePublicationResult {
	contract: "immune_brain/github_initiative_publication/v1";
	operation: "publish-initiative";
	status: TrackerStatus;
	initiative?: GithubTrackerResult;
	tasks: Array<{
		task_id: string;
		slice_id: string;
		status: TrackerStatus;
		issue_number?: number;
		issue_url?: string;
		node_id?: string;
	}>;
	/** Truthful effect reporting for the whole batch. */
	write_state: PublicationWriteState;
	/** Task ids whose step is confirmed written and read back. */
	confirmed_steps: string[];
	/** Task ids whose step is not yet confirmed. */
	pending_steps: string[];
	execution?: {
		recommended_first_task_id: string;
		recommended_first_issue_number: number;
		order: string[];
		issue_order: number[];
		parallel_groups: string[][];
		parallel_issue_groups: number[][];
	};
	message: string;
}

export interface GithubInitiativeObservation {
	contract: "immune_brain/github_initiative_observation/v1";
	initiative_id: string;
	issue_number: number;
	tasks: Array<{
		task_id: string;
		slice_id: string;
		issue_number: number;
		blocked_by: string[];
	}>;
}

export interface TaskProjection {
	short_name?: string;
	title?: string;
	slice_ordinal?: number;
	result?: string;
	current_behavior?: string;
	desired_behavior?: string;
	key_interfaces?: string[];
	verification?: string;
	blocked_by?: string[];
	out_of_scope?: string[];
	agent_handoff?: string;
}

export type TrackerOperation =
	| {
		op: "create-initiative";
		initiative_id: string;
		goal: string;
		slices: InitiativeSlice[];
		projection?: InitiativeProjection;
		/** Derived Parent listing. Absent or empty renders no User scenarios section. */
		scenarios?: Array<{
			slice_id: string;
			id: string;
			mode: "automated" | "manual";
			when: string;
			then: string;
			manual_reason?: string;
		}>;
	}
	| {
		op: "upsert-task";
		initiative_id: string;
		task_id: string;
		slice_id: string;
		goal: string;
		risk: "routine" | "material" | "critical";
		acceptance: Array<{ id: string; summary: string }>;
		projection?: TaskProjection;
		/** The canonical TaskIntent content hash this Task was prepared from. */
		intent_hash?: string;
		/** Public scenarios owned by this Task. Absent renders no User scenarios section. */
		scenarios?: InitiativeTaskScenario[];
	}
	| {
		op: "mark-terminal";
		task_id: string;
		phase: "done" | "stopped";
		terminal_event_id: string;
	};

export interface GhExecution {
	exit_code: number;
	stdout: string;
	stderr: string;
	timed_out: boolean;
	output_exceeded: boolean;
}

export interface GhTransport {
	run(args: string[], options?: { cwd?: string; stdin?: string; signal?: { readonly aborted: boolean } }): Promise<GhExecution>;
}

/**
 * External cancellation for a multi-step operation. There is no cumulative
 * deadline: one publication call is a finite step sequence that stops at its
 * first failed call, and each call keeps its own per-call timeout. Only the
 * caller's abort signal is forwarded to every call.
 */
export interface OperationCancellation {
	/** Optional external cancellation signal (user cancel / host abort). */
	signal?: { readonly aborted: boolean };
}

export interface RepositoryInfo {
	id: number;
	name_with_owner: string;
}

export interface GithubIssue {
	id: number;
	number: number;
	url: string;
	title: string;
	body: string;
	state: "open" | "closed";
	state_reason: string | null;
	labels: string[];
}

export interface RepositorySnapshot {
	repository: RepositoryInfo;
	issues: GithubIssue[];
}

export interface FoundIssue {
	kind: "found";
	issue: GithubIssue;
}

export interface MissingIssue {
	kind: "missing";
}

export interface AmbiguousIssue {
	kind: "ambiguous";
	message: string;
}

export type IssueLookup = FoundIssue | MissingIssue | AmbiguousIssue;

export function countLiteral(value: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let index = 0;
	while ((index = value.indexOf(needle, index)) !== -1) {
		count += 1;
		index += needle.length;
	}
	return count;
}

export function marker(name: "repo-id" | "initiative-id" | "task-id" | "slice-id" | "intent-hash" | "scenarios", value: string | number): string {
	return `<!-- immune-brain:${name}=${value} -->`;
}

export function terminalMarker(eventId: string): string {
	return `<!-- immune-brain:terminal-event=${eventId} -->`;
}

export function terminalSuffix(eventId: string): string {
	return `\n\n${terminalMarker(eventId)}\nTerminal event: \`${eventId}\`\n`;
}

export const MAX_TERMINAL_SUFFIX_BYTES = Buffer.byteLength(terminalSuffix("x".repeat(MAX_TERMINAL_EVENT_ID)), "utf8");

export function terminalEvent(value: unknown): string {
	if (typeof value !== "string" || !/^[A-Za-z0-9._:-]{1,500}$/.test(value))
		throw new Error("terminal_event_id must be a bounded opaque Kernel event id");
	if (/(?:gh[pousr]_|github_pat_)/i.test(value)) throw new Error("terminal_event_id must not contain a token-like value");
	// The suffix parser reports failures through the string sentinels "multiple"
	// and "malformed"; an event id equal to either sentinel would make valid
	// terminal evidence indistinguishable from a parser failure. Reject at the
	// validation boundary so no published marker can ever collide.
	if (value === "multiple" || value === "malformed")
		throw new Error(`terminal_event_id must not be the reserved parser sentinel: ${value}`);
	return value;
}

export function redactSecrets(value: string): string {
	return value
		.replace(/\bgh[pousr]_[A-Za-z0-9_]+\b/g, "[REDACTED_GITHUB_TOKEN]")
		.replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED_GITHUB_TOKEN]")
		.replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
		.replace(/\b(?:token|secret|password)\s*[=:]\s*\S+/gi, "credential=[REDACTED]");
}

export function publicText(value: unknown, name: string, max = 2_000): string {
	if (typeof value !== "string") throw new Error(`${name} must be a string`);
	const text = value.trim();
	if (!text || text.length > max || text.includes("\0"))
		throw new Error(`${name} must contain 1-${max} safe characters`);
	return redactSecrets(text).replaceAll("<!--", "&lt;!--").replaceAll("-->", "--&gt;");
}

export function identifier(value: unknown, name: string): string {
	if (typeof value !== "string" || !ID_PATTERN.test(value))
		throw new Error(`${name} must match ${ID_PATTERN}`);
	if (/^(?:gh[pousr]_|github_pat_)/i.test(value)) throw new Error(`${name} must not contain a token-like value`);
	return value;
}

export function titleText(value: string): string {
	return redactSecrets(value).replace(/\s+/g, " ");
}

export function issueTitle(value: string): string {
	const title = titleText(value);
	if (title.length > MAX_TITLE_LENGTH)
		throw new Error(`GitHub Issue title must not exceed ${MAX_TITLE_LENGTH} characters: shorten the Planner display names`);
	return title;
}

/** Labels a published Task Issue must carry; the Parent carries none of them. */
export function desiredTaskLabels(operation: Extract<TrackerOperation, { op: "upsert-task" }>): string[] {
	return (operation.projection?.blocked_by ?? []).length
		? [READY_FOR_AGENT_LABEL, BLOCKED_LABEL]
		: [READY_FOR_AGENT_LABEL];
}

/** Converge managed labels from the observed set: add what is desired, remove only managed labels that are not. */
export function labelMutationArgs(observed: string[], desired: string[]): string[] {
	const args: string[] = [];
	for (const label of desired) if (!observed.includes(label)) args.push("--add-label", label);
	for (const label of MANAGED_ISSUE_LABELS)
		if (observed.includes(label) && !desired.includes(label)) args.push("--remove-label", label);
	return args;
}

export async function repositoryLabels(root: string, gh: GhTransport, repository: RepositoryInfo): Promise<string[] | GithubTrackerResult> {
	const execution = await gh.run(
		["label", "list", "--repo", repository.name_with_owner, "--json", "name", "--limit", "1000"],
		{ cwd: root },
	);
	if (execution.exit_code !== 0 || execution.output_exceeded)
		return ghFailure("upsert-task", execution, "cannot query repository labels");
	try {
		const parsed = JSON.parse(execution.stdout) as unknown;
		if (!Array.isArray(parsed)) throw new Error("gh returned malformed label list");
		return parsed
			.map((item) => (item as { name?: unknown })?.name)
			.filter((name): name is string => typeof name === "string");
	} catch (error) {
		return result("upsert-task", "permanent_failure", error instanceof Error ? error.message : String(error));
	}
}

/**
 * Labels are never created by the tracker: a repository missing a required
 * label fails closed before any Issue mutation, naming the exact label.
 */
export async function labelAvailabilityFailure(
	root: string,
	gh: GhTransport,
	repository: RepositoryInfo,
	required: string[],
): Promise<GithubTrackerResult | null> {
	if (!required.length) return null;
	const labels = await repositoryLabels(root, gh, repository);
	if (!Array.isArray(labels)) return labels;
	const missing = required.filter((label) => !labels.includes(label));
	return missing.length
		? result("upsert-task", "permanent_failure", `repository labels missing: ${missing.join(", ")}; create them before publishing so Task Issues carry publication state`)
		: null;
}

export function redactGithubDiagnostic(value: string): string {
	return redactSecrets(value)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, MAX_DIAGNOSTIC);
}

export function result(
	operation: TrackerOperation["op"],
	status: TrackerStatus,
	message: string,
	issue?: GithubIssue,
): GithubTrackerResult {
	return {
		contract: CONTRACT,
		operation,
		status,
		association_found: issue !== undefined,
		...(issue ? { issue_number: issue.number, issue_url: issue.url, node_id: String(issue.id) } : {}),
		message: redactGithubDiagnostic(message),
	};
}

export function ghFailure(
	operation: TrackerOperation["op"],
	execution: GhExecution,
	message: string,
): GithubTrackerResult {
	const retryable = execution.timed_out
		|| /timeout|timed out|network|connection|temporar|rate limit|502|503|504/i.test(execution.stderr);
	// A transport failure is the one class where re-reading the approved state and
	// replaying the same manifest is the correct recovery, so that action is
	// attached here, at the origin. Any other failure keeps its own message as
	// the single action; nothing generic is layered on top of it.
	return result(
		operation,
		retryable ? "retryable_failure" : "permanent_failure",
		`${message}: ${execution.output_exceeded ? "gh output limit exceeded" : execution.stderr || `gh exited ${execution.exit_code}`}`,
	);
}

export function createGhTransport(binary = "gh"): GhTransport {
	return {
		run(args, options = {}) {
			return new Promise((complete) => {
				let stdout: Buffer = Buffer.alloc(0);
				let stderr: Buffer = Buffer.alloc(0);
				// A cancelled operation never starts another remote call.
				if (options.signal?.aborted) {
					complete({
						exit_code: 1,
						stdout: "",
						stderr: "operation cancelled by the caller",
						timed_out: true,
						output_exceeded: false,
					});
					return;
				}
				const remaining = GH_TIMEOUT_MS;
				let timedOut = false;
				let outputExceeded = false;
				let timer: ReturnType<typeof setTimeout> | undefined;
				let settled = false;
				const finish = (exitCode: number, spawnError = ""): void => {
					if (settled) return;
					settled = true;
					if (timer) clearTimeout(timer);
					complete({
						exit_code: exitCode,
						stdout: stdout.toString("utf8"),
						stderr: `${stderr.toString("utf8")}${spawnError}`,
						timed_out: timedOut,
						output_exceeded: outputExceeded,
					});
				};
				let child: ReturnType<typeof spawn>;
				try {
					child = spawn(binary, args, {
						cwd: options.cwd,
						stdio: ["pipe", "pipe", "pipe"],
						env: process.env,
					});
				} catch (error) {
					finish(1, error instanceof Error ? error.message : String(error));
					return;
				}
				const append = (current: Buffer, chunk: Uint8Array): Buffer => {
					const available = Math.max(0, MAX_GH_OUTPUT - stdout.length - stderr.length);
					if (chunk.length > available) {
						outputExceeded = true;
						child.kill("SIGKILL");
					}
					return available > 0 ? Buffer.concat([current, chunk.subarray(0, available)]) : current;
				};
				const { stdout: childOut, stderr: childErr, stdin: childIn } = child;
				if (!childOut || !childErr || !childIn) {
					finish(1, "gh was spawned without the stdio pipes this reader requires");
					return;
				}
				childOut.on("data", (chunk: Uint8Array) => { stdout = append(stdout, chunk); });
				childErr.on("data", (chunk: Uint8Array) => { stderr = append(stderr, chunk); });
				child.once("error", (error) => { finish(1, error.message); });
				childIn.once("error", (error) => { finish(1, error.message); });
				timer = setTimeout(() => {
					timedOut = true;
					child.kill("SIGKILL");
				}, remaining);
				child.once("close", (code) => { finish(code ?? 1); });
				try {
					childIn.end(options.stdin ?? "");
				} catch (error) {
					finish(1, error instanceof Error ? error.message : String(error));
				}
			});
		},
	};
}

export function parseRepository(raw: string): RepositoryInfo {
	const value = JSON.parse(raw) as { id?: unknown; full_name?: unknown };
	if (!Number.isSafeInteger(value.id) || typeof value.full_name !== "string" || !value.full_name.includes("/"))
		throw new Error("gh returned malformed repository identity");
	return { id: value.id as number, name_with_owner: value.full_name };
}

export function parseIssues(raw: string): GithubIssue[] {
	const parsed = JSON.parse(raw) as unknown;
	const pages = Array.isArray(parsed) && parsed.every(Array.isArray) ? parsed.flat() : parsed;
	if (!Array.isArray(pages)) throw new Error("gh returned malformed Issue list");
	return pages
		.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && !("pull_request" in (item as object)))
		.map((item) => {
			if (
				!Number.isSafeInteger(item.id)
				|| !Number.isSafeInteger(item.number)
				|| typeof item.html_url !== "string"
				|| typeof item.title !== "string"
				|| (typeof item.body !== "string" && item.body !== null)
				|| (item.state !== "open" && item.state !== "closed")
			) throw new Error("gh returned a malformed Issue");
			return {
				id: item.id as number,
				number: item.number as number,
				url: item.html_url,
				title: item.title,
				body: typeof item.body === "string" ? item.body : "",
				state: item.state,
				state_reason: typeof item.state_reason === "string" ? item.state_reason.toLowerCase() : null,
				labels: Array.isArray(item.labels)
					? item.labels
						.map((label) => (typeof label === "string" ? label : (label as { name?: unknown })?.name))
						.filter((name): name is string => typeof name === "string")
					: [],
			};
		});
}

export function parseSubIssueNumbers(raw: string): number[] {
	const parsed = JSON.parse(raw) as unknown;
	const pages = Array.isArray(parsed) && parsed.every(Array.isArray) ? parsed.flat() : parsed;
	if (!Array.isArray(pages)) throw new Error("gh returned malformed Sub-issue list");
	return pages.map((item, index) => {
		const number = (item as { number?: unknown })?.number;
		if (typeof number !== "number" || !Number.isSafeInteger(number)) throw new Error(`gh returned a malformed Sub-issue entry at ${index}`);
		return number;
	});
}

export async function snapshot(root: string, gh: GhTransport, operation: TrackerOperation["op"]): Promise<RepositorySnapshot | GithubTrackerResult> {
	const repositoryExecution = await gh.run(["api", "repos/{owner}/{repo}"], { cwd: root });
	if (repositoryExecution.exit_code !== 0 || repositoryExecution.output_exceeded)
		return ghFailure(operation, repositoryExecution, "cannot resolve GitHub repository");
	let repository: RepositoryInfo;
	try {
		repository = parseRepository(repositoryExecution.stdout);
	} catch (error) {
		return result(operation, "permanent_failure", error instanceof Error ? error.message : String(error));
	}
	// ponytail: paginated fetch avoids single 1MiB slurp blob; 100 issues/page * 8MiB handles 65KB bodies without hitting limit
	const issues: GithubIssue[] = [];
	for (let page = 1; page <= MAX_SNAPSHOT_PAGES; page += 1) {
		const issuesExecution = await gh.run(
			["api", `repos/${repository.name_with_owner}/issues?state=all&per_page=100&page=${page}`],
			{ cwd: root },
		);
		if (issuesExecution.exit_code !== 0 || issuesExecution.output_exceeded)
			return ghFailure(operation, issuesExecution, "cannot query GitHub Issues");
		let raw: unknown;
		try {
			raw = JSON.parse(issuesExecution.stdout);
		} catch (error) {
			return result(operation, "permanent_failure", error instanceof Error ? error.message : String(error));
		}
		if (!Array.isArray(raw)) return result(operation, "permanent_failure", "gh returned malformed Issue list");
		const pageCount = raw.length;
		try {
			issues.push(...parseIssues(issuesExecution.stdout));
		} catch (error) {
			return result(operation, "permanent_failure", error instanceof Error ? error.message : String(error));
		}
		if (pageCount < 100) break;
		if (page === MAX_SNAPSHOT_PAGES)
			return result(operation, "permanent_failure", "too many GitHub Issues to snapshot");
	}
	return { repository, issues };
}

export function findIssue(issues: GithubIssue[], primary: string[], required: string[]): IssueLookup {
	const candidates = issues.filter((issue) => primary.every((needle) => issue.body.includes(needle)));
	if (candidates.length === 0) return { kind: "missing" };
	if (candidates.length !== 1)
		return { kind: "ambiguous", message: `multiple Issues contain identity marker ${primary[0]}` };
	const issue = candidates[0];
	for (const expected of [PROTOCOL_MARKER, ...required]) {
		if (countLiteral(issue.body, expected) !== 1)
			return { kind: "ambiguous", message: `Issue #${issue.number} has missing or duplicate identity markers` };
	}
	return { kind: "found", issue };
}

export function initiativeLookup(issues: GithubIssue[], repositoryId: number, initiativeId: string): IssueLookup {
	const initiative = marker("initiative-id", initiativeId);
	return findIssue(issues, [initiative, KIND_INITIATIVE_MARKER], [marker("repo-id", repositoryId), initiative]);
}

/**
 * The published Intent identity marker, when the Child carries one. `null` means
 * this Child was published before the marker existed: an upgraded tracker still
 * converges it (the marker is additive), which keeps a previously published
 * batch idempotently replayable across the upgrade. It is never invented
 * locally: the value is the canonical hash of the Intent the Child was prepared
 * from.
 */
/** Any published-identity markers on the body, in order. */
export function publishedIntentHashMarkers(body: string): string[] {
	return [...body.matchAll(/<!-- immune-brain:intent-hash=([A-Za-z0-9][A-Za-z0-9._:-]{0,127}) -->/g)].map((match) => match[1]);
}

/**
 * The published Intent identity of a Child, as three distinct states:
 *
 * - `absent`: published before the marker existed. It is a pre-upgrade
 *   publication and still converges, because the marker is additive.
 * - `bound`: exactly one well-formed marker. It must agree with the Intent
 *   being published.
 * - `ambiguous`: two or more markers. The Child states several conflicting
 *   identities, so nothing can be trusted about which Intent it came from; it
 *   fails closed rather than being read as `absent`.
 *
 * Collapsing `ambiguous` into `absent` would let a Child carry both the correct
 * and a stale hash and still pass every check, so the three states are kept
 * separate everywhere the identity is read.
 */
export type PublishedIntentIdentity =
	| { kind: "absent" }
	| { kind: "bound"; hash: string }
	| { kind: "ambiguous"; hashes: string[] };

export function publishedIntentIdentity(body: string): PublishedIntentIdentity {
	const hashes = publishedIntentHashMarkers(body);
	if (hashes.length === 0) return { kind: "absent" };
	if (hashes.length === 1) return { kind: "bound", hash: hashes[0] };
	return { kind: "ambiguous", hashes };
}

/** The identity mismatch message for one Child, or null when it is acceptable. */
export function publishedIntentMismatch(body: string, taskId: string, expected: string | undefined): string | null {
	const identity = publishedIntentIdentity(body);
	if (identity.kind === "ambiguous")
		return `published Task ${taskId} carries ${identity.hashes.length} conflicting intent-hash markers; its published Intent identity is ambiguous`;
	if (identity.kind === "absent" || expected === undefined) return null;
	if (identity.hash !== expected)
		return `published Task ${taskId} was published from a different TaskIntent revision; the published identity no longer matches the Intent being published`;
	return null;
}

/**
 * Bodies compared for drift, ignoring the optional published-identity marker.
 *
 * The identity marker is additive, so a Child published before it existed has
 * none and must still compare equal here; the identity itself is checked
 * separately, and a multiply-marked body is rejected outright rather than
 * having its markers stripped and ignored.
 */
export function sameTrackedBody(current: string, expected: string): boolean {
	return stripPublishedIntentHash(current) === stripPublishedIntentHash(expected);
}

export function stripPublishedIntentHash(body: string): string {
	return body.replace(/<!-- immune-brain:intent-hash=[A-Za-z0-9][A-Za-z0-9._:-]{0,127} -->\n?/g, "");
}

export function ownershipMarkerValue(body: string, name: "initiative-id" | "slice-id" | "task-id" | "scenarios"): string | null {
	const pattern = name === "scenarios" ? "[A-Za-z0-9%_!*'()~.-]+" : "[A-Za-z0-9][A-Za-z0-9._-]{0,127}";
	const values = [...body.matchAll(new RegExp(`<!-- immune-brain:${name}=(${pattern}) -->`, "g"))];
	return values.length === 1 ? values[0][1] : null;
}

export function taskLookup(issues: GithubIssue[], repositoryId: number, taskId: string): IssueLookup {
	const task = marker("task-id", taskId);
	const base = findIssue(issues, [task, KIND_TASK_MARKER], [marker("repo-id", repositoryId), task]);
	if (base.kind !== "found") return base;
	for (const name of ["task-id", "initiative-id", "slice-id"] as const) {
		if (!ownershipMarkerValue(base.issue.body, name))
			return { kind: "ambiguous", message: `Issue #${base.issue.number} has missing or duplicate ${name} ownership markers` };
	}
	return base;
}

export function ownedTaskLookup(
	issues: GithubIssue[],
	repositoryId: number,
	taskId: string,
	initiativeId: string,
	sliceId: string,
): IssueLookup {
	const base = taskLookup(issues, repositoryId, taskId);
	if (base.kind !== "found") return base;
	return base.issue.body.includes(marker("initiative-id", initiativeId))
		&& base.issue.body.includes(marker("slice-id", sliceId))
		? base
		: { kind: "ambiguous", message: `Issue #${base.issue.number} belongs to another Initiative or Slice; Task ownership is immutable` };
}

export function sliceCount(parentBody: string, sliceId: string): number {
	return countLiteral(parentBody, marker("slice-id", sliceId));
}

export async function readSubIssueNumbers(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	repository: RepositoryInfo,
	parentNumber: number,
): Promise<GithubTrackerResult | number[]> {
	const listed = await gh.run(["api", "--paginate", "--slurp", `repos/${repository.name_with_owner}/issues/${parentNumber}/sub_issues?per_page=100`], { cwd: root });
	if (listed.exit_code !== 0 || listed.output_exceeded)
		return ghFailure(operation, listed, "cannot read native Sub-issue relations");
	try {
		return parseSubIssueNumbers(listed.stdout);
	} catch (error) {
		return result(operation, "permanent_failure", error instanceof Error ? error.message : String(error));
	}
}

export async function confirmAttachment(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	repository: RepositoryInfo,
	parentNumber: number,
	childNumber: number,
): Promise<GithubTrackerResult | { attached: boolean }> {
	const read = await readSubIssueNumbers(root, gh, operation, repository, parentNumber);
	if (!Array.isArray(read)) return read;
	const matches = read.filter((candidate) => candidate === childNumber).length;
	if (matches > 1) return result(operation, "ambiguous_remote_state", `Issue #${parentNumber} lists the Task Issue more than once`);
	return { attached: matches === 1 };
}

export async function attachSubIssue(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	repository: RepositoryInfo,
	parentNumber: number,
	child: GithubIssue,
): Promise<GithubTrackerResult | { attached: true }> {
	const mutation = await gh.run([
		"api",
		"-F",
		`sub_issue_id=${child.id}`,
		`repos/${repository.name_with_owner}/issues/${parentNumber}/sub_issues`,
	], { cwd: root });
	if (mutation.exit_code !== 0 || mutation.output_exceeded)
		return ghFailure(operation, mutation, "native Sub-issue attachment failed");
	const confirmed = await confirmAttachment(root, gh, operation, repository, parentNumber, child.number);
	if (!("attached" in confirmed)) return confirmed;
	return confirmed.attached
		? { attached: true }
		: result(operation, "retryable_failure", "native Sub-issue relation did not converge", child);
}

export async function readBlockedByIds(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	repository: RepositoryInfo,
	childNumber: number,
): Promise<GithubTrackerResult | number[]> {
	const listed = await gh.run(["api", "--paginate", "--slurp", `repos/${repository.name_with_owner}/issues/${childNumber}/dependencies/blocked_by?per_page=100`], { cwd: root });
	if (listed.exit_code !== 0 || listed.output_exceeded) return ghFailure(operation, listed, "cannot read native blocked_by relations");
	try {
		const pages = JSON.parse(listed.stdout) as unknown;
		if (!Array.isArray(pages) || pages.some((page) => !Array.isArray(page))) throw new Error("gh returned malformed blocked_by pages");
		const ids = pages.flat().map((item, index) => {
			const id = (item as { id?: unknown; issue_id?: unknown })?.issue_id ?? (item as { id?: unknown })?.id;
			if (!Number.isSafeInteger(id)) throw new Error(`gh returned malformed blocked_by entry at ${index}`);
			return id as number;
		});
		if (new Set(ids).size !== ids.length) return result(operation, "ambiguous_remote_state", `Issue #${childNumber} has duplicate native blocked_by relations`);
		return ids;
	} catch (error) {
		return result(operation, "permanent_failure", error instanceof Error ? error.message : String(error));
	}
}

export async function observeGithubInitiative(
	root: string,
	initiativeId: string,
	gh: GhTransport = createGhTransport(),
): Promise<GithubInitiativeObservation> {
	const id = identifier(initiativeId, "initiative_id");
	const source = await snapshot(resolve(root), gh, "create-initiative");
	if ("contract" in source) throw new Error(source.message);
	const parent = initiativeLookup(source.issues, source.repository.id, id);
	if (parent.kind === "missing") throw new Error(`Initiative ${id} is not published`);
	if (parent.kind === "ambiguous") throw new Error(parent.message);
	const subIssueNumbers = await readSubIssueNumbers(root, gh, "create-initiative", source.repository, parent.issue.number);
	if (!Array.isArray(subIssueNumbers)) throw new Error(subIssueNumbers.message);
	if (new Set(subIssueNumbers).size !== subIssueNumbers.length)
		throw new Error(`Initiative ${id} has duplicate native Sub-issue relations`);
	const tasks = subIssueNumbers.map((issueNumber) => {
		const matches = source.issues.filter((issue) => issue.number === issueNumber);
		if (matches.length !== 1) throw new Error(`Initiative ${id} references an unreadable Sub-issue #${issueNumber}`);
		const issue = matches[0];
		const taskId = ownershipMarkerValue(issue.body, "task-id");
		const sliceId = ownershipMarkerValue(issue.body, "slice-id");
		if (!taskId || !sliceId || ownershipMarkerValue(issue.body, "initiative-id") !== id)
			throw new Error(`Sub-issue #${issueNumber} has invalid Initiative ownership markers`);
		const owned = ownedTaskLookup(source.issues, source.repository.id, taskId, id, sliceId);
		if (owned.kind !== "found" || owned.issue.number !== issueNumber)
			throw new Error(owned.kind === "ambiguous" ? owned.message : `Sub-issue #${issueNumber} has invalid Task ownership`);
		return { task_id: taskId, slice_id: sliceId, issue_number: issueNumber, issue_id: issue.id };
	});
	if (new Set(tasks.map((task) => task.task_id)).size !== tasks.length)
		throw new Error(`Initiative ${id} has duplicate Task identities`);
	if (new Set(tasks.map((task) => task.slice_id)).size !== tasks.length)
		throw new Error(`Initiative ${id} has duplicate Slice identities`);
	const taskByIssueId = new Map(tasks.map((task) => [task.issue_id, task.task_id]));
	const observed: GithubInitiativeObservation["tasks"] = [];
	for (const task of tasks.sort((left, right) => left.task_id < right.task_id ? -1 : left.task_id > right.task_id ? 1 : 0)) {
		const blockerIds = await readBlockedByIds(root, gh, "create-initiative", source.repository, task.issue_number);
		if (!Array.isArray(blockerIds)) throw new Error(blockerIds.message);
		const blockedBy = blockerIds.map((blockerId) => {
			const blocker = taskByIssueId.get(blockerId);
			if (!blocker) throw new Error(`Task ${task.task_id} depends on an Issue outside Initiative ${id}`);
			return blocker;
		}).sort();
		observed.push({
			task_id: task.task_id,
			slice_id: task.slice_id,
			issue_number: task.issue_number,
			blocked_by: blockedBy,
		});
	}
	return {
		contract: "immune_brain/github_initiative_observation/v1",
		initiative_id: id,
		issue_number: parent.issue.number,
		tasks: observed,
	};
}
