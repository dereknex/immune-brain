import { observeSettledParentCompletion } from "./assurance/parent_completion";
import { readTaskIntent } from "./kernel/intent";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { GITHUB_ISSUE_BODY_LIMIT, ISSUE_FOOTER, KIND_INITIATIVE_MARKER, KIND_TASK_MARKER, MAX_DISPLAY_SHORT_NAME, MAX_DISPLAY_TITLE, MAX_TERMINAL_SUFFIX_BYTES, PROTOCOL_MARKER, SCENARIO_ID_PATTERN, attachSubIssue, confirmAttachment, countLiteral, desiredTaskLabels, ghFailure, identifier, initiativeLookup, issueTitle, labelAvailabilityFailure, labelMutationArgs, marker, ownedTaskLookup, ownershipMarkerValue, parseIssues, publicText, publishedIntentMismatch, readBlockedByIds, result, sameTrackedBody, sliceCount, snapshot, taskLookup, terminalEvent, terminalMarker } from "./github_issue_tracker_core";
import type { GhTransport, GithubIssue, GithubTrackerResult, InitiativeAmendmentBinding, InitiativeProjection, InitiativeTaskScenario, IssueLookup, RepositoryInfo, RepositorySnapshot, TaskProjection, TrackerOperation, TrackerStatus } from "./github_issue_tracker_core";

/**
 * A Planner-supplied display name for an Issue title. Display names are the
 * only title source: the full goal/result prose stays in the body, and a
 * missing or oversized display name fails closed instead of being truncated.
 */
export function displayName(value: unknown, name: string, max: number): string {
	if (typeof value !== "string" || !value.trim())
		throw new Error(`${name} is required: publish a bounded display name instead of the full goal text`);
	// Brackets are rejected on the raw value: redaction later introduces its own
	// bracketed marker, which must never be mistaken for caller-supplied syntax.
	if (/[[\]]/.test(value)) throw new Error(`${name} must not contain square brackets`);
	return projectionText(value, name, max);
}

export function initiativeDisplayNames(projection: InitiativeProjection | undefined): { shortName: string } {
	const missing = (["short_name", "title"] as const).filter((field) => projection?.[field] === undefined);
	if (missing.length)
		throw new Error(`Initiative projection requires display names; missing ${missing.map((field) => `projection.${field}`).join(", ")}`);
	return { shortName: displayName(projection?.short_name, "projection.short_name", MAX_DISPLAY_SHORT_NAME) };
}

export function initiativeIssueTitle(initiativeId: string, projection: InitiativeProjection | undefined): string {
	const { shortName } = initiativeDisplayNames(projection);
	const title = displayName(projection?.title, "projection.title", MAX_DISPLAY_TITLE);
	return issueTitle(`[${shortName}] ${title}`);
}

export function taskDisplayNames(operation: Extract<TrackerOperation, { op: "upsert-task" }>): { shortName: string; title: string; ordinal: number } {
	const projection = operation.projection;
	if (projection?.short_name === undefined || projection.title === undefined || projection.slice_ordinal === undefined)
		throw new Error(`Task ${operation.task_id} requires projection.short_name, projection.title, and projection.slice_ordinal display names`);
	return {
		shortName: displayName(projection.short_name, "projection.short_name", MAX_DISPLAY_SHORT_NAME),
		title: displayName(projection.title, "projection.title", MAX_DISPLAY_TITLE),
		ordinal: projection.slice_ordinal,
	};
}

export function taskIssueTitle(operation: Extract<TrackerOperation, { op: "upsert-task" }>): string {
	const { shortName, title } = taskDisplayNames(operation);
	return issueTitle(`[${shortName}] ${operation.slice_id} ${title}`);
}

export async function confirmBlockedBy(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	repository: RepositoryInfo,
	childNumber: number,
	blockers: GithubIssue[],
): Promise<GithubTrackerResult | { complete: boolean }> {
	const ids = await readBlockedByIds(root, gh, operation, repository, childNumber);
	if (!Array.isArray(ids)) return ids;
	const expected = blockers.map((blocker) => blocker.id);
	if (ids.some((id) => !expected.includes(id)))
		return result(operation, "ambiguous_remote_state", `Issue #${childNumber} has unrequested native blocked_by relations`);
	return { complete: ids.length === expected.length && expected.every((id) => ids.includes(id)) };
}

export async function attachBlockedBy(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	repository: RepositoryInfo,
	childNumber: number,
	blockers: GithubIssue[],
): Promise<GithubTrackerResult | { complete: true }> {
	const existing = await readBlockedByIds(root, gh, operation, repository, childNumber);
	if (!Array.isArray(existing)) return existing;
	for (const blocker of blockers) {
		if (existing.includes(blocker.id)) continue;
		const mutation = await gh.run([
			"api", "-F", `issue_id=${blocker.id}`,
			`repos/${repository.name_with_owner}/issues/${childNumber}/dependencies/blocked_by`,
		], { cwd: root });
		if (mutation.exit_code !== 0 || mutation.output_exceeded) return ghFailure(operation, mutation, `native blocked_by attachment failed for Issue #${blocker.number}`);
		existing.push(blocker.id);
	}
	const confirmed = await confirmBlockedBy(root, gh, operation, repository, childNumber, blockers);
	if ("complete" in confirmed) return confirmed.complete ? { complete: true } : result(operation, "retryable_failure", "native blocked_by relations did not converge");
	return confirmed;
}

export function carrierConflict(root: string, operation: TrackerOperation["op"], initiativeId: string): GithubTrackerResult | null {
	if (!existsSync(resolve(root, "docs", "initiatives", `${initiativeId}.md`))) return null;
	return result(
		operation,
		"permanent_failure",
		`Initiative carrier conflict: docs/initiatives/${initiativeId}.md already owns this slug locally; remove the duplicate carrier before using the GitHub projection`,
	);
}

export function listText(values: string[] | undefined, fallback: string): string {
	return values?.length ? values.map((value) => `- ${value}`).join("\n") : fallback;
}

/**
 * Child section after Acceptance criteria. Empty input returns "" so a Task
 * without scenarios, and a publication with none at all, stays byte-identical.
 */
export function childScenarioSection(scenarios: InitiativeTaskScenario[] | undefined): string {
	if (!scenarios?.length) return "";
	const items = scenarios.map((scenario) => {
		const mapped = scenario.acceptance?.length ? scenario.acceptance.map((id) => `\`${id}\``).join(", ") : "none";
		const visible = `Actor: ${scenario.actor}. Given: ${scenario.given}. When: ${scenario.when}. Then: ${scenario.then}.`;
		if (scenario.mode === "manual")
			return `- [ ] \`${scenario.id}\` (manual, ${mapped}): ${visible} Reason: ${scenario.manual_reason}.`;
		return `- \`${scenario.id}\` (automated, ${mapped}): ${visible}`;
	});
	return `\n## User scenarios\n\n${items.join("\n")}\n`;
}

/**
 * Parent listing after Testing strategy, derived from the Tasks. One plain
 * bullet per scenario; no checkboxes. Empty input returns "".
 */
export function parentScenarioSection(scenarios: Array<{ slice_id: string; id: string; mode: "automated" | "manual"; actor?: string; given?: string; when: string; then: string; manual_reason?: string }> | undefined): string {
	if (!scenarios?.length) return "";
	const items = scenarios.map((scenario) => {
		const prefix = scenario.actor && scenario.given ? `Actor: ${scenario.actor}. Given: ${scenario.given}. ` : "";
		const reason = scenario.manual_reason ? ` Reason: ${scenario.manual_reason}.` : "";
		return `- \`${scenario.id}\` (Slice \`${scenario.slice_id}\`, ${scenario.mode}): ${prefix}When: ${scenario.when}. Then: ${scenario.then}.${reason}`;
	});
	return `\n## User scenarios\n\n${items.join("\n")}\n`;
}

export type HistoricalScenarioListing = InitiativeTaskScenario & { slice_id: string };

/**
 * Read the Parent listings already published by historical Children. Their
 * Child bytes stay untouched, but an amendment must keep those listings and
 * reserve their IDs before it rebuilds the Parent or accepts pending input.
 */
export function historicalScenarioListings(children: Iterable<{ body?: unknown }>): HistoricalScenarioListing[] | string {
	const listings: HistoricalScenarioListing[] = [];
	for (const child of children) {
		if (typeof child.body !== "string") continue;
		const sliceId = ownershipMarkerValue(child.body, "slice-id");
		if (!sliceId) continue;
		const markerStarts = [...child.body.matchAll(/<!-- immune-brain:scenarios=/g)].length;
		if (markerStarts > 1) return `historical Slice ${sliceId} has duplicate scenarios markers`;
		const encoded = ownershipMarkerValue(child.body, "scenarios");
		if (encoded === null) {
			if (markerStarts === 0) continue;
			return `historical Slice ${sliceId} has a malformed scenarios marker`;
		}
		const malformed = `historical Slice ${sliceId} has a malformed scenarios marker`;
		let decoded: unknown;
		try { decoded = JSON.parse(decodeURIComponent(encoded)); }
		catch { return malformed; }
		let scenarios: InitiativeTaskScenario[] | undefined;
		try { scenarios = normalizeTaskScenarios(decoded, `historical Slice ${sliceId}`, undefined, new Set()); }
		catch { return malformed; }
		// The marker is the only source of historical scenarios, so it must hold
		// exactly what the publish path writes for these values: the same
		// validator, re-encoded byte for byte. Anything else is an unamendable
		// Child, and the batch is rejected before any remote write.
		if (scenarios === undefined || encodeURIComponent(JSON.stringify(scenarios)) !== encoded) return malformed;
		for (const scenario of scenarios) listings.push({ ...scenario, slice_id: sliceId });
	}
	return listings;
}

export function retainHistoricalScenarioIds(children: Iterable<{ body?: unknown }>, seenScenarioIds = new Set<string>()): string | null {
	const listings = historicalScenarioListings(children);
	if (typeof listings === "string") return listings;
	for (const listing of listings) {
		if (seenScenarioIds.has(listing.id)) return `historical Slice ${listing.slice_id} repeats scenario id ${listing.id}`;
		seenScenarioIds.add(listing.id);
	}
	return null;
}

/**
 * Reject the whole batch, before any remote write, when a scenario is malformed
 * or names an acceptance ID its TaskIntent lacks. Text uses the same public
 * projection rules as every other projected field. When `acceptanceIds` is
 * omitted the TaskIntent-bound existence check is skipped, which is what the
 * historical read-back needs: a published marker already passed it once.
 */
export function normalizeTaskScenarios(
	value: unknown,
	taskId: string,
	acceptanceIds: Set<string> | undefined,
	seenScenarioIds: Set<string>,
): InitiativeTaskScenario[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`Task ${taskId} scenarios must be an array`);
	if (value.length === 0) return undefined;
	return value.map((item, index) => {
		const name = `Task ${taskId} scenarios[${index}]`;
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${name} must be an object`);
		const raw = item as Record<string, unknown>;
		const required = ["id", "actor", "given", "when", "then", "mode"] as const;
		for (const field of required) {
			if (raw[field] === undefined) throw new Error(`${name} is missing ${field}`);
		}
		const id = typeof raw.id === "string" && SCENARIO_ID_PATTERN.test(raw.id) ? raw.id : null;
		if (!id) throw new Error(`${name} id must match BR-SCN-<n> or SCN-<n>`);
		if (seenScenarioIds.has(id)) throw new Error(`Task ${taskId} repeats scenario id ${id}`);
		seenScenarioIds.add(id);
		if (raw.mode !== "automated" && raw.mode !== "manual")
			throw new Error(`${name} mode must be automated or manual`);
		const acceptance = raw.acceptance === undefined
			? undefined
			: normalizedList(raw.acceptance, `${name}.acceptance`, 128)?.map((acceptanceId) => identifier(acceptanceId, `${name}.acceptance`));
		if (acceptance && new Set(acceptance).size !== acceptance.length)
			throw new Error(`${name} repeats an acceptance id`);
		for (const acceptanceId of acceptance ?? []) {
			if (acceptanceIds && !acceptanceIds.has(acceptanceId))
				throw new Error(`Task ${taskId} scenario ${id} names unknown acceptance id ${acceptanceId}`);
		}
		if (raw.mode === "automated" && !acceptance?.length)
			throw new Error(`Task ${taskId} scenario ${id} is automated with no acceptance id`);
		if (raw.mode === "manual" && raw.manual_reason === undefined)
			throw new Error(`Task ${taskId} scenario ${id} is manual without manual_reason`);
		const scenario: InitiativeTaskScenario = {
			id,
			actor: projectionText(raw.actor, `${name}.actor`, 500),
			given: projectionText(raw.given, `${name}.given`, 500),
			when: projectionText(raw.when, `${name}.when`, 500),
			then: projectionText(raw.then, `${name}.then`, 500),
			mode: raw.mode,
			...(acceptance ? { acceptance } : {}),
			...(raw.manual_reason === undefined ? {} : { manual_reason: projectionText(raw.manual_reason, `${name}.manual_reason`, 500) }),
		};
		// The historical read-back re-applies these rules to the stored values, so
		// each one must survive its own projection a second time. Escaping can grow
		// a value past its bound and a restricted-context acceptance ID passes the
		// pending path; either would make a published Child unamendable.
		const roundTrip: Array<[string, string]> = [
			["actor", scenario.actor],
			["given", scenario.given],
			["when", scenario.when],
			["then", scenario.then],
			...(scenario.manual_reason === undefined ? [] : [["manual_reason", scenario.manual_reason] as [string, string]]),
		];
		for (const [label, value] of roundTrip) {
			if (projectionText(value, `${name}.${label}`, 500) !== value)
				throw new Error(`${name}.${label} fails the public-projection round-trip`);
		}
		for (const acceptanceId of acceptance ?? []) {
			if (projectionText(acceptanceId, `${name}.acceptance`, 128) !== acceptanceId || identifier(acceptanceId, `${name}.acceptance`) !== acceptanceId)
				throw new Error(`${name}.acceptance fails the public-projection round-trip`);
		}
		return scenario;
	});
}

export function bodyLimitFailure(operation: TrackerOperation["op"], body: string, reserve = 0): GithubTrackerResult | null {
	return Buffer.byteLength(body, "utf8") + reserve <= GITHUB_ISSUE_BODY_LIMIT
		? null
		: result(operation, "permanent_failure", "rendered GitHub Issue body exceeds 65,536 UTF-8 bytes");
}

export function createInitiativeBody(
	repository: RepositoryInfo,
	operation: Extract<TrackerOperation, { op: "create-initiative" }>,
	historicalSlices: string[] = [],
): string {
	const projection = operation.projection ?? {};
	const provenance = projection.source_issue
		? `## Provenance\n\n- Derived from #${projection.source_issue}: the originating feature Issue for this Initiative.\n\n`
		: "";
	return `${[
		PROTOCOL_MARKER,
		KIND_INITIATIVE_MARKER,
		marker("repo-id", repository.id),
		marker("initiative-id", operation.initiative_id),
	].join("\n")}\n\n${provenance}## How to use this Issue\n\n- Edit planning prose and Slice ordering directly after creation.\n- Keep each Slice marker attached to exactly one stable Slice entry.\n- The tracker never rewrites this Parent after creation; the tracker closes it as completed once every Slice Child is completed, and never closes it otherwise.\n\n## Problem\n\n${publicText(projection.problem ?? "The Initiative addresses the bounded delivery described below.", "projection.problem")}\n\n## Result\n\n${publicText(projection.result ?? operation.goal, "projection.result")}\n\n## Initiative design\n\n${publicText(projection.design ?? "Each Child preserves the shared Initiative decisions and boundaries recorded here.", "projection.design")}\n\n## Decisions\n\n${listText(projection.decisions, "- No additional Initiative decisions recorded.")}\n\n## Testing strategy\n\n${publicText(projection.testing_strategy ?? "Each Child closes from its focused acceptance verification.", "projection.testing_strategy")}\n${parentScenarioSection(operation.scenarios)}\n## Out of scope\n\n${listText(projection.out_of_scope, "- Unrelated work outside this Initiative.")}\n\n## Slices\n\n${operation.slices.length + historicalSlices.length === 0 ? "No Slices recorded yet." : [...historicalSlices, ...operation.slices.map((slice) => `- [ ] ${marker("slice-id", slice.id)} **${slice.id}**: ${slice.result ?? slice.goal}${slice.blocked_by?.length ? ` (blocked by: ${slice.blocked_by.join(", ")})` : ""}`)].join("\n")}\n\n${ISSUE_FOOTER}\n`;
}

export async function createInitiative(
	root: string,
	gh: GhTransport,
	operation: Extract<TrackerOperation, { op: "create-initiative" }>,
	source: RepositorySnapshot,
): Promise<GithubTrackerResult> {
	const lookup = (issues: GithubIssue[]) => initiativeLookup(issues, source.repository.id, operation.initiative_id);
	const found = lookup(source.issues);
	if (found.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", found.message);
	const body = createInitiativeBody(source.repository, operation);
	const oversized = bodyLimitFailure(operation.op, body);
	if (oversized) return oversized;
	const title = initiativeIssueTitle(operation.initiative_id, operation.projection);
	if (found.kind === "missing") {
		const mutation = await gh.run([
			"issue", "create", "--repo", source.repository.name_with_owner,
			"--title", title,
			"--body-file", "-",
		], { cwd: root, stdin: body });
		const refreshed = await snapshot(root, gh, operation.op);
		if ("contract" in refreshed) return refreshed;
		const confirmed = lookup(refreshed.issues);
		if (confirmed.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", confirmed.message);
		if (confirmed.kind === "missing") {
			return mutation.exit_code !== 0 && !mutation.timed_out && !mutation.output_exceeded
				? ghFailure(operation.op, mutation, "Initiative Issue creation failed")
				: result(operation.op, "retryable_failure", "Initiative creation could not be confirmed");
		}
		return confirmed.issue.body === body && confirmed.issue.title === title
			? result(operation.op, "created", "Initiative Issue created as the single GitHub source", confirmed.issue)
			: result(operation.op, "retryable_failure", "Initiative Issue did not converge to the requested initial title and body", confirmed.issue);
	}
	if (found.issue.body === body && found.issue.title === title) {
		// A repeated complete batch is a convergence pass: managed labels the Parent
		// must not carry are repaired here, without rewriting its content.
		const labelArgs = labelMutationArgs(found.issue.labels, []);
		if (labelArgs.length) {
			const edited = await gh.run([
				"issue", "edit", String(found.issue.number), "--repo", source.repository.name_with_owner,
				...labelArgs,
			], { cwd: root });
			if (edited.exit_code !== 0 || edited.output_exceeded)
				return ghFailure(operation.op, edited, "Initiative Parent label convergence failed");
			const refreshed = await snapshot(root, gh, operation.op);
			if ("contract" in refreshed) return refreshed;
			const confirmed = lookup(refreshed.issues);
			if (confirmed.kind !== "found")
				return result(operation.op, "ambiguous_remote_state", "Initiative Parent became ambiguous after label convergence", found.issue);
			return confirmed.issue.title === title && confirmed.issue.body === body && !labelMutationArgs(confirmed.issue.labels, []).length
				? result(operation.op, "updated", "Initiative Issue managed labels converged", confirmed.issue)
				: result(operation.op, "retryable_failure", "Initiative Issue did not converge to an unlabeled Parent", confirmed.issue);
		}
		return result(operation.op, "already_current", "Initiative Issue already carries the requested initial source", found.issue);
	}
	return result(
		operation.op,
		"permanent_failure",
		"Initiative Issue already exists and the tracker never rewrites it; edit the GitHub source directly for later planning changes",
		found.issue,
	);
}

export function childBody(
	repository: RepositoryInfo,
	operation: Extract<TrackerOperation, { op: "upsert-task" }>,
	parent: GithubIssue,
): string {
	const projection = operation.projection ?? {};
	const acceptance = operation.acceptance.map((item) => `- \`${item.id}\`: ${item.summary}`).join("\n");
	return `${[
		PROTOCOL_MARKER,
		KIND_TASK_MARKER,
		marker("repo-id", repository.id),
		marker("initiative-id", operation.initiative_id),
		marker("slice-id", operation.slice_id),
		marker("task-id", operation.task_id),
		// The approved Intent identity travels with the published Child, so an
		// idempotent replay can compare against what was actually published
		// instead of against whatever bytes it happens to read this time.
		...(operation.intent_hash ? [marker("intent-hash", operation.intent_hash)] : []),
		...(operation.scenarios?.length ? [marker("scenarios", encodeURIComponent(JSON.stringify(operation.scenarios)))] : []),
	].join("\n")}\n\n## Parent\n\n| Initiative | \`${operation.initiative_id}\` |\n| Parent Issue | [#${parent.number}](${parent.url}) |\n| Slice | \`${operation.slice_id}\` |\n| Risk | \`${operation.risk}\` |\n\n## Current behavior\n\n${publicText(projection.current_behavior ?? "The current behavior is defined by the repository's existing contract.", "projection.current_behavior")}\n\n## Desired behavior\n\n${publicText(projection.desired_behavior ?? projection.result ?? operation.goal, "projection.desired_behavior")}\n\n## Key interfaces\n\n${listText(projection.key_interfaces, "- Canonical TaskIntent acceptance and Kernel lifecycle remain authoritative.")}\n\n## Acceptance criteria\n\n${acceptance}\n${childScenarioSection(operation.scenarios)}\n## Verification\n\n${publicText(projection.verification ?? "Run the focused acceptance verification declared by the TaskIntent.", "projection.verification")}\n\n## Blocked by\n\n${projection.blocked_by?.length ? projection.blocked_by.map((id) => `- \`${identifier(id, "blocked_by task_id")}\``).join("\n") : "None"}\n\n## Out of scope\n\n${listText(projection.out_of_scope, "- Scope not declared by the validated TaskIntent.")}\n\n## Agent handoff\n\n${publicText(projection.agent_handoff ?? "Implement only the bounded TaskIntent result and run the focused checks. Do not widen scope or treat GitHub as authorization.", "projection.agent_handoff")}\n\n${ISSUE_FOOTER}\n`;
}

/** Derived approved-final content and baseline-derived historical evidence for an amendment. */
export interface AmendmentExecutionContext {
	/** Approved final title/body per pending Task id. */
	pendingContent: Map<string, { title: string; body: string }>;
	/** Approved final Parent title/body. */
	parent: { title: string; body: string };
	/** Historical Slice entries derived from the approved Parent baseline. */
	historicalSlices: string[];
}

/**
 * Extract complete historical Slice entries from the approved Parent baseline.
 * Preserve continuation lines, normalizing CRLF to LF. Bound pending Tasks must
 * already exist; unbound new Tasks contribute fresh entries.
 */
export function baselineHistoricalSlices(parentBaselineBody: string, amendedSliceIds: Set<string>, boundSliceIds: Set<string>): string[] | string {
	const baseline = parentBaselineBody.split(/\r?\n/).join("\n");
	const matches = [...baseline.matchAll(/^.*?<!-- immune-brain:slice-id=([A-Za-z0-9._:-]+) -->.*$/gm)];
	const last = matches.at(-1);
	const footer = last ? baseline.indexOf(`\n\n${ISSUE_FOOTER}`, last.index + last[0].length) : -1;
	if (last && footer === -1) return "approved Parent baseline has no Parent footer after its last Slice marker";
	const entries: string[] = [];
	for (const [index, match] of matches.entries()) {
		const sliceId = match[1];
		const line = match[0];
		// A baseline line must carry exactly one Slice marker: a line mixing a
		// historical marker with a pending marker, or duplicating a marker, is
		// ambiguous remote state — greedy whole-line matching would otherwise
		// silently drop one side's marker when the Parent is rewritten.
		const markersOnLine = [...line.matchAll(/<!-- immune-brain:slice-id=([A-Za-z0-9._:-]+) -->/g)];
		if (markersOnLine.length !== 1)
			return `historical Slice ${sliceId} shares a baseline line with another Slice marker; each Slice marker must sit on its own line`;
		if (countLiteral(baseline, marker("slice-id", sliceId)) !== 1)
			return `historical Slice ${sliceId} has missing or duplicate Slice markers in the approved Parent baseline`;
		if (amendedSliceIds.has(sliceId)) continue;
		if (!ownershipMarkerValue(line, "slice-id"))
			return `historical Slice ${sliceId} has a malformed Slice marker in the approved Parent baseline`;
		const next = matches[index + 1];
		const entry = next
			? baseline.slice(match.index, next.index - 1)
			: baseline.slice(match.index, footer).replace(/\n+$/, "");
		if (/^#{1,6} /m.test(entry.slice(line.length + 1)))
			return `historical Slice ${sliceId} has a Markdown heading in its continuation`;
		entries.push(entry);
	}
	for (const sliceId of boundSliceIds) {
		if (countLiteral(parentBaselineBody, marker("slice-id", sliceId)) !== 1)
			return `approved Parent baseline does not carry exactly one Slice marker for bound pending Slice ${sliceId}`;
	}
	return entries;
}

export async function upsertTask(
	root: string,
	gh: GhTransport,
	operation: Extract<TrackerOperation, { op: "upsert-task" }>,
	source: RepositorySnapshot,
): Promise<GithubTrackerResult> {
	const labelFailure = await labelAvailabilityFailure(root, gh, source.repository, desiredTaskLabels(operation));
	if (labelFailure) return labelFailure;
	const parent = initiativeLookup(source.issues, source.repository.id, operation.initiative_id);
	if (parent.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", parent.message);
	if (parent.kind === "missing")
		return result(operation.op, "permanent_failure", "the Initiative Parent Issue must exist before publishing a Task");
	if (sliceCount(parent.issue.body, operation.slice_id) !== 1)
		return result(
			operation.op,
			"ambiguous_remote_state",
			`Parent Issue #${parent.issue.number} has missing or duplicate Slice marker ${operation.slice_id}; restore exactly one stable Slice entry in the GitHub source`,
			parent.issue,
		);
	const lookup = (issues: GithubIssue[]) => taskLookup(issues, source.repository.id, operation.task_id);
	const found = lookup(source.issues);
	if (found.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", found.message);
	const blockerIds = operation.projection?.blocked_by ?? [];
	const blockers: GithubIssue[] = [];
	for (const blockerId of blockerIds) {
		if (blockerId === operation.task_id)
			return result(operation.op, "ambiguous_remote_state", "a Task cannot block itself", parent.issue);
		const blocker = taskLookup(source.issues, source.repository.id, blockerId);
		if (blocker.kind === "missing") return result(operation.op, "permanent_failure", `blocking Task ${blockerId} has not been published`, parent.issue);
		if (blocker.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", blocker.message, parent.issue);
		const ownership = await confirmTerminalOwnership(root, gh, operation.op, source, blocker.issue);
		if (!("owned" in ownership)) return ownership;
		blockers.push(blocker.issue);
	}
	const body = childBody(source.repository, operation, parent.issue);
	const oversized = bodyLimitFailure(operation.op, body, MAX_TERMINAL_SUFFIX_BYTES);
	if (oversized) return oversized;
	const title = taskIssueTitle(operation);
	let child: GithubIssue;
	let createdChild = false;
	let labelsConverged = false;
	if (found.kind === "missing") {
		const mutation = await gh.run([
			"issue", "create", "--repo", source.repository.name_with_owner,
			"--title", title,
			"--body-file", "-",
			...desiredTaskLabels(operation).flatMap((label) => ["--label", label]),
		], { cwd: root, stdin: body });
		const refreshed = await snapshot(root, gh, operation.op);
		if ("contract" in refreshed) return refreshed;
		const created = lookup(refreshed.issues);
		if (created.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", created.message);
		if (created.kind === "missing") {
			return mutation.exit_code !== 0 && !mutation.timed_out && !mutation.output_exceeded
				? ghFailure(operation.op, mutation, "Task Issue creation failed")
				: result(operation.op, "retryable_failure", "Task creation could not be confirmed");
		}
		if (created.issue.body !== body || created.issue.title !== title)
			return result(operation.op, "retryable_failure", "Task Issue did not converge to the requested title and body", created.issue);
		child = created.issue;
		createdChild = true;
	} else {
		const owned = ownedTaskLookup(source.issues, source.repository.id, operation.task_id, operation.initiative_id, operation.slice_id);
		if (owned.kind !== "found") return result(operation.op, "ambiguous_remote_state", owned.kind === "ambiguous" ? owned.message : "Task Issue ownership changed during publication", found.issue);
		child = owned.issue;
		if (!sameTrackedBody(found.issue.body, body) || found.issue.title !== title)
			return result(operation.op, "permanent_failure", "Task Issue already exists with a different title or Agent Brief; edit the GitHub source or retry the original projection before changing native relations", found.issue);
		// The published surface records the approved Intent identity. A Child that
		// carries it must agree exactly; a Child published before the marker
		// existed has nothing to compare against and still converges.
		const intentMismatch = publishedIntentMismatch(found.issue.body, operation.task_id, operation.intent_hash);
		if (intentMismatch) return result(operation.op, "ambiguous_remote_state", intentMismatch, found.issue);
		// A repeated complete batch is a convergence pass: managed label drift is
		// repaired here without rewriting content the tracker never owns.
		const observedLabelArgs = labelMutationArgs(child.labels, desiredTaskLabels(operation));
		if (observedLabelArgs.length) {
			const edited = await gh.run([
				"issue", "edit", String(child.number), "--repo", source.repository.name_with_owner,
				...observedLabelArgs,
			], { cwd: root });
			if (edited.exit_code !== 0 || edited.output_exceeded)
				return ghFailure(operation.op, edited, `Task Issue #${child.number} label convergence failed`);
			labelsConverged = true;
		}
	}
	const attachment = await confirmAttachment(root, gh, operation.op, source.repository, parent.issue.number, child.number);
	if (!("attached" in attachment)) return attachment;
	if (!attachment.attached) {
		const attach = await attachSubIssue(root, gh, operation.op, source.repository, parent.issue.number, child);
		if (!("attached" in attach)) return attach;
	}
	const dependencies = await confirmBlockedBy(root, gh, operation.op, source.repository, child.number, blockers);
	if (!("complete" in dependencies)) return dependencies;
	if (!dependencies.complete) {
		const attached = await attachBlockedBy(root, gh, operation.op, source.repository, child.number, blockers);
		if (!("complete" in attached)) return attached;
	}
	const finalSource = await snapshot(root, gh, operation.op);
	if ("contract" in finalSource) return finalSource;
	const finalChild = ownedTaskLookup(finalSource.issues, finalSource.repository.id, operation.task_id, operation.initiative_id, operation.slice_id);
	if (finalChild.kind !== "found" || finalChild.issue.id !== child.id || finalChild.issue.title !== title || !sameTrackedBody(finalChild.issue.body, body))
		return result(operation.op, "ambiguous_remote_state", "Task Issue changed identity, title, or body during dependency publication", child);
	const finalIdentityMismatch = publishedIntentMismatch(finalChild.issue.body, operation.task_id, operation.intent_hash);
	if (finalIdentityMismatch) return result(operation.op, "ambiguous_remote_state", finalIdentityMismatch, child);
	const finalChildOwnership = await confirmTerminalOwnership(root, gh, operation.op, finalSource, finalChild.issue);
	if (!("owned" in finalChildOwnership)) return finalChildOwnership;
	child = finalChild.issue;
	for (let index = 0; index < blockerIds.length; index += 1) {
		const current = taskLookup(finalSource.issues, finalSource.repository.id, blockerIds[index]);
		if (current.kind !== "found" || current.issue.id !== blockers[index].id)
			return result(operation.op, "ambiguous_remote_state", `blocking Task ${blockerIds[index]} changed ownership during dependency publication`, child);
		const ownership = await confirmTerminalOwnership(root, gh, operation.op, finalSource, current.issue);
		if (!("owned" in ownership)) return ownership;
	}
	const finalDependencies = await confirmBlockedBy(root, gh, operation.op, finalSource.repository, child.number, blockers);
	if (!("complete" in finalDependencies)) return finalDependencies;
	if (!finalDependencies.complete)
		return result(operation.op, "ambiguous_remote_state", "native blocked_by relations changed during dependency publication", child);
	if (attachment.attached && dependencies.complete)
		return createdChild
			? result(operation.op, "created", "Task Issue created and attached with native blocking relations", child)
			: result(operation.op, labelsConverged ? "updated" : "already_current", "Task Issue, native Sub-issue relation, and blocking relations are current", child);
	return createdChild
		? result(operation.op, "created", "Task Issue created and attached as a native Sub-issue", child)
		: result(operation.op, "updated", "existing Task Issue attached as a native Sub-issue", child);
}

export async function confirmTerminalOwnership(
	root: string,
	gh: GhTransport,
	operation: TrackerOperation["op"],
	source: RepositorySnapshot,
	child: GithubIssue,
): Promise<GithubTrackerResult | { owned: true }> {
	const initiativeId = ownershipMarkerValue(child.body, "initiative-id");
	const sliceId = ownershipMarkerValue(child.body, "slice-id");
	if (!initiativeId || !sliceId)
		return result(operation, "ambiguous_remote_state", `Issue #${child.number} has invalid ownership markers`, child);
	const parent = initiativeLookup(source.issues, source.repository.id, initiativeId);
	if (parent.kind !== "found")
		return result(operation, "ambiguous_remote_state", parent.kind === "ambiguous" ? parent.message : `Issue #${child.number} has no exact Initiative Parent`, child);
	if (sliceCount(parent.issue.body, sliceId) !== 1)
		return result(operation, "ambiguous_remote_state", `Issue #${child.number} has no exact Slice in Parent #${parent.issue.number}`, child);
	const attachment = await confirmAttachment(root, gh, operation, source.repository, parent.issue.number, child.number);
	if (!("attached" in attachment)) return attachment;
	return attachment.attached
		? { owned: true }
		: result(operation, "ambiguous_remote_state", `Issue #${child.number} is not attached to its marker-bound Parent #${parent.issue.number}`, child);
}

export async function closeTerminalIssue(
	root: string,
	gh: GhTransport,
	operation: Extract<TrackerOperation, { op: "mark-terminal" }>,
	source: RepositorySnapshot,
	issue: GithubIssue,
	lookup: (issues: GithubIssue[]) => IssueLookup,
): Promise<GithubTrackerResult> {
	const desiredReason = operation.phase === "done" ? "completed" : "not_planned";
	// gh issue close does not change the reason of an already closed Issue.
	if (issue.state === "closed" && issue.state_reason === "not_planned" && operation.phase === "done") {
		const reopened = await gh.run([
			"issue", "reopen", String(issue.number), "--repo", source.repository.name_with_owner,
		], { cwd: root });
		if (reopened.exit_code !== 0 || reopened.output_exceeded)
			return ghFailure(operation.op, reopened, "terminal Issue reopen failed");
	}
	const close = await gh.run([
		"issue", "close", String(issue.number), "--repo", source.repository.name_with_owner,
		"--reason", operation.phase === "done" ? "completed" : "not planned",
	], { cwd: root });
	const refreshed = await snapshot(root, gh, operation.op);
	if ("contract" in refreshed) return refreshed;
	const found = lookup(refreshed.issues);
	if (found.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", found.message);
	if (found.kind === "missing") return result(operation.op, "retryable_failure", "terminal Issue closure could not be confirmed");
	if (countLiteral(found.issue.body, terminalMarker(operation.terminal_event_id)) !== 1)
		return result(operation.op, "ambiguous_remote_state", "terminal Issue body changed during closure", found.issue);
	if (found.issue.state === "closed" && found.issue.state_reason === desiredReason)
		return result(operation.op, "updated", "terminal Task Issue closure confirmed", found.issue);
	return close.exit_code !== 0
		? ghFailure(operation.op, close, "terminal Issue closure failed")
		: result(operation.op, "retryable_failure", "terminal Issue closure did not converge", found.issue);
}

/**
 * The Parent decision reads only Issue-scoped endpoints (the Parent and its
 * Sub-issue list), never a repository listing. A failed read or close is a
 * tracker observation whose single retry action is the same `mark-terminal`;
 * the Child's terminal closure is already confirmed and stays unchanged.
 */
export async function closeParentWhenComplete(
	root: string,
	gh: GhTransport,
	operation: Extract<TrackerOperation, { op: "mark-terminal" }>,
	source: RepositorySnapshot,
	childResult: GithubTrackerResult,
): Promise<GithubTrackerResult> {
	const child = taskLookup(source.issues, source.repository.id, operation.task_id);
	if (child.kind !== "found") return childResult;
	const initiativeId = ownershipMarkerValue(child.issue.body, "initiative-id");
	if (!initiativeId) return childResult;
	const parentLookup = initiativeLookup(source.issues, source.repository.id, initiativeId);
	if (parentLookup.kind !== "found") return childResult;
	const parentNumber = parentLookup.issue.number;
	const retry = (message: string, status: TrackerStatus = "retryable_failure") =>
		result(operation.op, status, `Parent #${parentNumber}: ${message}; the Task closure is unchanged, retry the same mark-terminal`, child.issue);
	const endpoint = `repos/${source.repository.name_with_owner}/issues/${parentNumber}`;
	const readParent = async (): Promise<GithubIssue | GithubTrackerResult> => {
		const read = await gh.run(["api", endpoint], { cwd: root });
		if (read.exit_code !== 0 || read.output_exceeded) {
			const failed = ghFailure(operation.op, read, "cannot read the Initiative Parent");
			return retry(failed.message, failed.status);
		}
		try {
			const [issue] = parseIssues(`[${read.stdout}]`);
			return issue ?? retry("gh returned a malformed Issue", "permanent_failure");
		} catch (error) {
			return retry(error instanceof Error ? error.message : String(error), "permanent_failure");
		}
	};
	const parent = await readParent();
	if ("contract" in parent) return parent;
	if (parent.state === "closed") return childResult;
	const listed = await gh.run(["api", "--paginate", "--slurp", `${endpoint}/sub_issues?per_page=100`], { cwd: root });
	if (listed.exit_code !== 0 || listed.output_exceeded) {
		const failed = ghFailure(operation.op, listed, "cannot read the Initiative Sub-issues");
		return retry(failed.message, failed.status);
	}
	let children: GithubIssue[];
	try {
		children = parseIssues(listed.stdout);
	} catch (error) {
		return retry(error instanceof Error ? error.message : String(error), "permanent_failure");
	}
	const sliceChildren = children.filter((candidate) =>
		candidate.body.includes(marker("initiative-id", initiativeId))
		&& /<!-- immune-brain:slice-id=[^>]+ -->/.test(candidate.body));
	if (sliceChildren.length === 0
		|| !sliceChildren.every((candidate) => candidate.state === "closed" && candidate.state_reason === "completed"))
		return childResult;
	const sliceIds = [...parent.body.matchAll(/<!-- immune-brain:slice-id=([^>]+) -->/g)].map(match => match[1]!);
	if (sliceIds.length !== sliceChildren.length || new Set(sliceIds).size !== sliceIds.length ||
		sliceChildren.some(candidate => !sliceIds.includes(ownershipMarkerValue(candidate.body, "slice-id") ?? "")))
		return retry("required Slice topology does not match the Parent", "ambiguous_remote_state");
	const taskIds = sliceChildren.map(candidate => ownershipMarkerValue(candidate.body, "task-id"));
	if (taskIds.some(id => !id)) return retry("required Slice has no Task identity", "ambiguous_remote_state");
	try {
		const completion = observeSettledParentCompletion(root, taskIds as string[]);
		if (!completion.complete) return result(operation.op, childResult.status,
			`${childResult.message}; Parent #${parentNumber} remains open: ${completion.reason}`, child.issue);
	} catch (error) {
		return retry(`local completion proof could not be verified: ${error instanceof Error ? error.message : String(error)}`);
	}
	const close = await gh.run(["issue", "close", String(parentNumber), "--repo", source.repository.name_with_owner, "--reason", "completed"], { cwd: root });
	const confirmed = await readParent();
	if ("contract" in confirmed) return confirmed;
	if (confirmed.state === "closed" && confirmed.state_reason === "completed")
		return result(operation.op, "updated", `${childResult.message}; Initiative Parent #${parentNumber} closed as completed`, child.issue);
	if (close.exit_code !== 0 || close.output_exceeded) {
		const failed = ghFailure(operation.op, close, "Initiative Parent closure failed");
		return retry(failed.message, failed.status);
	}
	return retry("closure did not converge");
}

export function normalizedList(value: unknown, name: string, max = 2_000): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
	return value.map((item, index) => publicText(item, `${name}[${index}]`, max));
}

export function projectionText(value: unknown, name: string, max = 2_000): string {
	const text = publicText(value, name, max);
	if (/(?:docs\/plans\/|\.intent\.json\b|internal[\s_-]+roles?|role[\s_-]+prompts?|review[\s_-]+reservations?|model[\s_-]+reservations?|prompt[\s_-]+digests?|kernel[\s_-]+runtimes?(?:[\s_-]+states?)?|runtime[\s_-]+states?|review[\s_-]+gates?|tool[\s_-]+polic(?:y|ies)|mutable[\s_-]+scopes?|scope[\s_-]+authorit(?:y|ies)|widen[\s_-]+scopes?|QA[\s_-]+settlements?|record_approval|submit_review|advance_assurance|request_authorization)/i.test(text))
		throw new Error(`${name} contains restricted authority context`);
	return text;
}

export function normalizedProjectionList(value: unknown, name: string, max = 2_000): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`${name} must be an array`);
	return value.map((item, index) => projectionText(item, `${name}[${index}]`, max));
}

export function projectionRisk(value: unknown): "routine" | "material" | "critical" {
	if (value === "routine" || value === "material" || value === "critical") return value;
	throw new Error("risk must be routine, material, or critical");
}

export function normalizeProjection(value: TaskProjection | undefined): TaskProjection | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("projection must be an object");
	const blockedBy = normalizedProjectionList(value.blocked_by, "projection.blocked_by", 128)?.map((id) => identifier(id, "projection.blocked_by task_id"));
	if (blockedBy && new Set(blockedBy).size !== blockedBy.length) throw new Error("projection.blocked_by must not contain duplicate Task IDs");
	if (value.slice_ordinal !== undefined
		&& (typeof value.slice_ordinal !== "number" || !Number.isSafeInteger(value.slice_ordinal) || value.slice_ordinal < 1 || value.slice_ordinal > 999))
		throw new Error("projection.slice_ordinal must be an integer between 1 and 999");
	return {
		short_name: value.short_name,
		title: value.title,
		slice_ordinal: value.slice_ordinal,
		result: value.result === undefined ? undefined : projectionText(value.result, "projection.result"),
		current_behavior: value.current_behavior === undefined ? undefined : projectionText(value.current_behavior, "projection.current_behavior"),
		desired_behavior: value.desired_behavior === undefined ? undefined : projectionText(value.desired_behavior, "projection.desired_behavior"),
		key_interfaces: normalizedProjectionList(value.key_interfaces, "projection.key_interfaces", 500),
		verification: value.verification === undefined ? undefined : projectionText(value.verification, "projection.verification"),
		blocked_by: blockedBy,
		out_of_scope: normalizedProjectionList(value.out_of_scope, "projection.out_of_scope", 500),
		agent_handoff: value.agent_handoff === undefined ? undefined : projectionText(value.agent_handoff, "projection.agent_handoff"),
	};
}

export function normalizeInitiativeProjection(value: InitiativeProjection | undefined): InitiativeProjection | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("projection must be an object");
	if (value.source_issue !== undefined && (typeof value.source_issue !== "string" || !/^[1-9][0-9]{0,9}$/.test(value.source_issue)))
		throw new Error("projection.source_issue must be a GitHub Issue number");
	return {
		short_name: value.short_name,
		title: value.title,
		source_issue: value.source_issue,
		problem: value.problem === undefined ? undefined : projectionText(value.problem, "projection.problem"),
		result: value.result === undefined ? undefined : projectionText(value.result, "projection.result"),
		design: value.design === undefined ? undefined : projectionText(value.design, "projection.design"),
		decisions: normalizedProjectionList(value.decisions, "projection.decisions", 500),
		testing_strategy: value.testing_strategy === undefined ? undefined : projectionText(value.testing_strategy, "projection.testing_strategy"),
		out_of_scope: normalizedProjectionList(value.out_of_scope, "projection.out_of_scope", 500),
	};
}

export function validateOperation(operation: TrackerOperation): TrackerOperation {
	if (operation.op === "create-initiative") {
		const seen = new Set<string>();
		const normalized: Extract<TrackerOperation, { op: "create-initiative" }> = {
			...operation,
			initiative_id: identifier(operation.initiative_id, "initiative_id"),
			goal: projectionText(operation.goal, "goal"),
			projection: normalizeInitiativeProjection(operation.projection),
			slices: operation.slices.map((slice, index) => {
				const id = identifier(slice.id, `slices[${index}].id`);
				if (seen.has(id)) throw new Error(`duplicate Slice id: ${id}`);
				seen.add(id);
				return {
				id,
				goal: projectionText(slice.goal, `slices[${index}].goal`, 1_000),
				result: slice.result === undefined ? undefined : projectionText(slice.result, `slices[${index}].result`, 1_000),
				blocked_by: normalizedList(slice.blocked_by, `slices[${index}].blocked_by`, 128)?.map((taskId, blockerIndex) =>
					identifier(projectionText(taskId, `slices[${index}].blocked_by[${blockerIndex}]`, 128), `slices[${index}].blocked_by task_id`)),
			};
			}),
		};
		initiativeIssueTitle(normalized.initiative_id, normalized.projection);
		return normalized;
	}
	if (operation.op === "upsert-task") {
		const normalized: Extract<TrackerOperation, { op: "upsert-task" }> = {
			...operation,
			initiative_id: identifier(operation.initiative_id, "initiative_id"),
			task_id: identifier(operation.task_id, "task_id"),
			slice_id: identifier(operation.slice_id, "slice_id"),
			risk: projectionRisk(operation.risk),
			goal: projectionText(operation.goal, "goal"),
			projection: normalizeProjection(operation.projection),
			acceptance: operation.acceptance.map((item, index) => ({
				id: identifier(item.id, `acceptance[${index}].id`),
				summary: projectionText(item.summary, `acceptance[${index}].summary`, 500),
			})),
			scenarios: operation.scenarios,
		};
		taskIssueTitle(normalized);
		return normalized;
	}
	return {
		...operation,
		task_id: identifier(operation.task_id, "task_id"),
		terminal_event_id: terminalEvent(operation.terminal_event_id),
	};
}

export interface PreparedPublicationTask {
	operation: Extract<TrackerOperation, { op: "upsert-task" }>;
	intent_path: string;
	intent_content_hash: string;
}

export function publicationPlan(operations: Array<Extract<TrackerOperation, { op: "upsert-task" }>>, satisfiedPrerequisites: Set<string> = new Set()): {
	order: Array<Extract<TrackerOperation, { op: "upsert-task" }>>;
	parallel_groups: string[][];
} {
	const remaining = new Set(operations.map((operation) => operation.task_id));
	const done = new Set<string>(satisfiedPrerequisites);
	const order: Array<Extract<TrackerOperation, { op: "upsert-task" }>> = [];
	const parallelGroups: string[][] = [];
	while (remaining.size) {
		const ready = operations.filter((operation) => remaining.has(operation.task_id)
			&& (operation.projection?.blocked_by ?? []).every((taskId) => done.has(taskId)));
		if (!ready.length) throw new Error("Initiative Task dependencies must form an acyclic graph");
		parallelGroups.push(ready.map((operation) => operation.task_id));
		for (const operation of ready) {
			remaining.delete(operation.task_id);
			done.add(operation.task_id);
			order.push(operation);
		}
	}
	return { order, parallel_groups: parallelGroups };
}

/**
 * Whole-batch validation before any recovery write.
 *
 * A repeated publication is a recovery pass: it may repair managed label drift
 * and converge pending Children. Before the first such write, every already
 * published Child of this batch must still be the one this Intent approves --
 * correct ownership markers, exactly one Slice entry in the Parent, and the
 * published Intent identity where the Child carries one. Otherwise a later
 * Child's mismatch could be discovered only after earlier Children had already
 * been written, which is exactly the partial recovery this pass must not cause.
 */
export function publicationBatchDrift(
	source: RepositorySnapshot,
	initiativeId: string,
	order: readonly Extract<TrackerOperation, { op: "upsert-task" }>[],
): string | null {
	const parent = initiativeLookup(source.issues, source.repository.id, initiativeId);
	// A missing Parent is not a batch-drift condition: creation is the normal path.
	if (parent.kind === "missing") return null;
	if (parent.kind === "ambiguous") return parent.message;
	// Narrow by construction: this check exists solely because the published
	// Intent identity is verified inside each Child's own convergence pass, so a
	// later Child's mismatch would otherwise be discovered only after an earlier
	// Child had already been repaired. Every other precondition keeps its
	// existing classification on the existing path.
	for (const operation of order) {
		const found = ownedTaskLookup(
			source.issues,
			source.repository.id,
			operation.task_id,
			initiativeId,
			operation.slice_id,
		);
		if (found.kind !== "found") continue;
		const mismatch = publishedIntentMismatch(found.issue.body, operation.task_id, operation.intent_hash);
		if (mismatch) return mismatch;
	}
	return null;
}

export function publicationIntentDrift(
	root: string,
	bindings: Map<string, Pick<PreparedPublicationTask, "intent_path" | "intent_content_hash">>,
	taskIds: Iterable<string> = bindings.keys(),
): string | null {
	for (const taskId of taskIds) {
		const expected = bindings.get(taskId);
		if (!expected) return `TaskIntent ${taskId} is missing its publication binding`;
		try {
			const current = readTaskIntent(root, taskId);
			if (current.intent_ref.path !== expected.intent_path || current.content_hash !== expected.intent_content_hash)
				return `TaskIntent ${taskId} changed during Initiative publication`;
		} catch (error) {
			return `TaskIntent ${taskId} became unreadable during Initiative publication: ${error instanceof Error ? error.message : String(error)}`;
		}
	}
	return null;
}

/** One bound Issue's expected remote identity and content. */
export function validateAmendmentBinding(binding: unknown, label: string): InitiativeAmendmentBinding {
	if (!binding || typeof binding !== "object" || Array.isArray(binding)) throw new Error(`${label} must be an object`);
	const raw = binding as Record<string, unknown>;
	if (!Number.isSafeInteger(raw.issue_number) || (raw.issue_number as number) < 1)
		throw new Error(`${label}.issue_number must be a positive integer`);
	if (raw.state !== "open" && raw.state !== "closed") throw new Error(`${label}.state must be "open" or "closed"`);
	if (typeof raw.title !== "string" || !raw.title.trim()) throw new Error(`${label}.title must be a non-empty string`);
	if (typeof raw.body !== "string") throw new Error(`${label}.body must be a string`);
	if (Buffer.byteLength(raw.body, "utf8") > GITHUB_ISSUE_BODY_LIMIT) throw new Error(`${label}.body exceeds 65,536 UTF-8 bytes`);
	return { issue_number: raw.issue_number as number, title: raw.title, body: raw.body, state: raw.state };
}
