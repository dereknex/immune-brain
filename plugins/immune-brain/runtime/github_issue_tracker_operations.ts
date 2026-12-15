import { readTaskIntent } from "./kernel/intent";
import { assertTrackerWriteAllowed, WorktreeDelegationFenceError } from "./kernel/worktree_delegation";
import { basename, relative, resolve, sep } from "node:path";
import { baselineHistoricalSlices, bodyLimitFailure, carrierConflict, childBody, closeParentWhenComplete, closeTerminalIssue, confirmTerminalOwnership, createInitiative, createInitiativeBody, historicalScenarioListings, initiativeDisplayNames, initiativeIssueTitle, normalizeTaskScenarios, projectionText, publicationPlan, retainHistoricalScenarioIds, taskIssueTitle, upsertTask, validateAmendmentBinding, validateOperation } from "./github_issue_tracker_bodies";
import type { AmendmentExecutionContext, PreparedPublicationTask } from "./github_issue_tracker_bodies";
import { KIND_TASK_MARKER, MAX_TERMINAL_EVENT_ID, MAX_TERMINAL_SUFFIX_BYTES, countLiteral, createGhTransport, ghFailure, identifier, marker, ownershipMarkerValue, readSubIssueNumbers, redactGithubDiagnostic, result, snapshot, taskLookup, terminalMarker, terminalSuffix } from "./github_issue_tracker_core";
import type { GhTransport, GithubInitiativePublicationResult, GithubIssue, GithubTrackerResult, InitiativeAmendmentBinding, InitiativePublicationInput, PublicationWriteState, RepositoryInfo, RepositorySnapshot, TaskProjection, TrackerOperation, TrackerStatus } from "./github_issue_tracker_core";

/**
 * Derive the approved-final content for every amendment write from the current
 * TaskIntents and the approved baseline. Historical Slice entries are extracted
 * from the Parent binding's baseline body so the final expectation is fixed
 * before any mutation, never derived from post-write remote state.
 */
export function approvedAmendmentContent(
	root: string,
	repository: RepositoryInfo,
	parentIssue: GithubIssue,
	prepared: ReturnType<typeof preflightPublication>,
	amendment: ReturnType<typeof validateAmendment>,
): AmendmentExecutionContext | string {
	const parent = validateOperation({
		op: "create-initiative",
		initiative_id: prepared.initiative.initiative_id,
		goal: prepared.initiative.goal,
		projection: prepared.initiative.projection,
		slices: prepared.order.map((operation) => ({
			id: operation.slice_id,
			goal: operation.goal,
			result: operation.projection?.result,
			blocked_by: operation.projection?.blocked_by,
		})),
	}) as Extract<TrackerOperation, { op: "create-initiative" }>;
	const historicalScenarios = historicalScenarioListings([...amendment.historical.values()].map((binding) => ({ body: binding.body })));
	if (typeof historicalScenarios === "string") return historicalScenarios;
	parent.scenarios = [
		...historicalScenarios.map((scenario) => ({
			slice_id: scenario.slice_id,
			id: scenario.id,
			mode: scenario.mode,
			when: scenario.when,
			then: scenario.then,
			...(typeof scenario.manual_reason === "string" ? { manual_reason: scenario.manual_reason } : {}),
		})),
		...prepared.order.flatMap((operation) =>
			(operation.scenarios ?? []).map((scenario) => ({
				slice_id: operation.slice_id,
				id: scenario.id,
				mode: scenario.mode,
				when: scenario.when,
				then: scenario.then,
			}))),
	];
	const historicalSliceIds: Set<string> = new Set();
	for (const child of amendment.historical.values()) {
		const sliceId = ownershipMarkerValue(child.body, "slice-id");
		if (!sliceId) throw new Error("historical amendment binding must carry a slice-id marker");
		if (historicalSliceIds.has(sliceId)) throw new Error(`duplicate historical slice-id: ${sliceId}`);
		historicalSliceIds.add(sliceId);
	}
	const amendedSliceIds = new Set(parent.slices.map((slice) => slice.id));
	for (const sliceId of amendedSliceIds) {
		if (historicalSliceIds.has(sliceId))
			return `pending Task Slice ${sliceId} collides with a historical Task Slice of the same id; Slice identities must be unique across historical and pending Children`;
	}
	const boundSliceIds = new Set(
		parent.slices
			.filter((slice) => prepared.order.some((operation) => operation.slice_id === slice.id && amendment.tasks.get(operation.task_id) !== undefined))
			.map((slice) => slice.id),
	);
	const historicalSlices = baselineHistoricalSlices(amendment.parent.body, amendedSliceIds, boundSliceIds);
	if (typeof historicalSlices === "string") return historicalSlices;
	const sourceStub = {
		repository,
		issues: [parentIssue],
	};
	void sourceStub;
	// The approved final Parent body fixes the Slices checklist, so every Child
	// title is numbered from the Initiative order rather than from this batch.
	const parentBody = createInitiativeBody(sourceStub.repository, { ...parent, scenarios: parent.scenarios }, historicalSlices);
	const oversizedParent = bodyLimitFailure("create-initiative", parentBody);
	if (oversizedParent) return `${oversizedParent.status}: ${oversizedParent.message}`;
	const pendingContent = new Map<string, { title: string; body: string }>();
	for (const operation of prepared.order) {
		const body = childBody(repository, operation, parentIssue);
		const oversized = bodyLimitFailure("upsert-task", body, MAX_TERMINAL_SUFFIX_BYTES);
		if (oversized) return `${oversized.status}: ${oversized.message}`;
		pendingContent.set(operation.task_id, {
			title: taskIssueTitle(operation),
			body,
		});
	}
	return {
		pendingContent,
		parent: {
			title: initiativeIssueTitle(parent.initiative_id, parent.projection),
			body: parentBody,
		},
		historicalSlices,
	};
}

export async function markChildTerminal(
	root: string,
	gh: GhTransport,
	operation: Extract<TrackerOperation, { op: "mark-terminal" }>,
	source: RepositorySnapshot,
): Promise<GithubTrackerResult> {
	const lookup = (issues: GithubIssue[]) => taskLookup(issues, source.repository.id, operation.task_id);
	const found = lookup(source.issues);
	if (found.kind === "missing") return result(operation.op, "already_current", "Task has no opted-in tracker association");
	if (found.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", found.message);
	const issue = found.issue;
	const ownership = await confirmTerminalOwnership(root, gh, operation.op, source, issue);
	if (!("owned" in ownership)) return ownership;
	const existingEvent = issueTerminalEventId(issue.body);
	const redelivery = operation.phase === "done" && issue.state === "closed" && issue.state_reason === "not_planned";
	if (existingEvent === "multiple" || existingEvent === "malformed"
		|| (existingEvent !== null && existingEvent !== operation.terminal_event_id && !redelivery))
		return result(operation.op, "ambiguous_remote_state", "terminal Issue conflicts with authoritative settlement", issue);
	const desiredReason = operation.phase === "done" ? "completed" : "not_planned";
	if (existingEvent === operation.terminal_event_id) {
		if (issue.state === "closed" && !redelivery)
			return issue.state_reason === desiredReason
				? result(operation.op, "already_current", "terminal Task Issue is current", issue)
				: result(operation.op, "ambiguous_remote_state", "closed Issue reason conflicts with authoritative settlement", issue);
		return closeTerminalIssue(root, gh, operation, source, issue, lookup);
	}
	if (issue.state === "closed" && existingEvent === null)
		return result(operation.op, "ambiguous_remote_state", "a manually closed nonterminal Task Issue is preserved and never reopened automatically", issue);
	const body = existingEvent === null ? issue.body : issue.body.slice(0, -terminalSuffix(existingEvent).length);
	const updated = `${body.trimEnd()}${terminalSuffix(operation.terminal_event_id)}`;
	const oversized = bodyLimitFailure(operation.op, updated);
	if (oversized) return oversized;
	const edited = await gh.run([
		"issue", "edit", String(issue.number), "--repo", source.repository.name_with_owner,
		"--body-file", "-",
	], { cwd: root, stdin: updated });
	if (edited.exit_code !== 0 || edited.output_exceeded)
		return ghFailure(operation.op, edited, "terminal marker publication failed");
	const refreshed = await snapshot(root, gh, operation.op);
	if ("contract" in refreshed) return refreshed;
	const reread = lookup(refreshed.issues);
	if (reread.kind === "ambiguous") return result(operation.op, "ambiguous_remote_state", reread.message);
	if (reread.kind === "missing" || countLiteral(reread.issue.body, terminalMarker(operation.terminal_event_id)) !== 1)
		return result(operation.op, "retryable_failure", "terminal marker publication could not be confirmed");
	const refreshedOwnership = await confirmTerminalOwnership(root, gh, operation.op, refreshed, reread.issue);
	if (!("owned" in refreshedOwnership)) return refreshedOwnership;
	return closeTerminalIssue(root, gh, operation, refreshed, reread.issue, lookup);
}

export async function markTerminal(
	root: string,
	gh: GhTransport,
	operation: Extract<TrackerOperation, { op: "mark-terminal" }>,
	source: RepositorySnapshot,
): Promise<GithubTrackerResult> {
	const terminal = await markChildTerminal(root, gh, operation, source);
	if (operation.phase !== "done" || (terminal.status !== "updated" && terminal.status !== "already_current") || !terminal.association_found)
		return terminal;
	return closeParentWhenComplete(root, gh, operation, source, terminal);
}

export async function runGithubTrackerOperation(
	root: string,
	input: TrackerOperation,
	gh: GhTransport = createGhTransport(),
): Promise<GithubTrackerResult> {
	let operation: TrackerOperation;
	try {
		operation = validateOperation(input);
	} catch (error) {
		return result(input.op, "permanent_failure", error instanceof Error ? error.message : String(error));
	}
	const absoluteRoot = resolve(root);
	try {
		assertTrackerWriteAllowed(absoluteRoot);
	} catch (error) {
		const message = error instanceof WorktreeDelegationFenceError
			? `${error.code}: ${error.message}`
			: `delegation_read_failed: ${error instanceof Error ? error.message : String(error)}`;
		return result(operation.op, "permanent_failure", message);
	}
	if (operation.op !== "mark-terminal") {
		const conflict = carrierConflict(absoluteRoot, operation.op, operation.initiative_id);
		if (conflict) return conflict;
	}
	const source = await snapshot(absoluteRoot, gh, operation.op);
	if ("contract" in source) return source;
	switch (operation.op) {
		case "create-initiative": return createInitiative(absoluteRoot, gh, operation, source);
		case "upsert-task": return upsertTask(absoluteRoot, gh, operation, source);
		case "mark-terminal": return markTerminal(absoluteRoot, gh, operation, source);
	}
}

/**
 * The publication result builder. `plannedTaskIds` is the operation's complete
 * step set, known before the first remote write; every Task that is not
 * confirmed is a pending step, so a Parent failure, an early Child failure, or
 * a post-plan validation refusal still reports every unfinished Task instead of
 * an empty list.
 */
export function publicationResultWithPlan(
	plannedTaskIds: readonly string[],
	status: TrackerStatus,
	message: string,
	initiative?: GithubTrackerResult,
	tasks: GithubInitiativePublicationResult["tasks"] = [],
	execution?: GithubInitiativePublicationResult["execution"],
): GithubInitiativePublicationResult {
	const settledTaskSteps = tasks.filter((task) => isSuccessfulTrackerStatus(task.status));
	const confirmedIds = new Set(settledTaskSteps.map((task) => task.task_id));
	const planned = plannedTaskIds.length > 0 ? plannedTaskIds : tasks.map((task) => task.task_id);
	const pendingSteps = planned.filter((taskId) => !confirmedIds.has(taskId));
	// Truthful effect reporting: a caller must be able to tell a confirmed, read
	// back write from an outcome it may not treat as zero writes. A failure says
	// nothing about how much already landed, so its write state is `uncertain`,
	// never `confirmed` and never "zero writes".
	const writeState: PublicationWriteState = status === "created" || status === "updated" || status === "already_current"
		? "confirmed"
		: "uncertain";
	// A failure never proves zero writes, so that fact is always stated. The
	// replay *action* is offered only when replaying could actually work: a
	// permanent_failure needs its own specific fix first, so its own message stays
	// the single action instead of being joined by a replay suggestion.
	const uncertainty = writeState === "confirmed"
		? ""
		: "This failure does not prove zero writes; earlier steps may already have landed. ";
	// One action for the whole retryable class, so a failure that reaches this
	// builder without the transport-level attribution still gets exactly one
	// corrective action instead of none. Permanent failures keep their own.
	const recovery = status === "retryable_failure"
		? "Re-read the exact ownership, Sub-issue topology and intent hashes, then replay the same approved manifest. "
		: "";
	// A permanent_failure needs its own specific repair, and its own message is
	// that single action; nothing generic is layered on top of it.
	return {
		contract: "immune_brain/github_initiative_publication/v1",
		operation: "publish-initiative",
		status,
		...(initiative ? { initiative } : {}),
		tasks,
		write_state: writeState,
		confirmed_steps: settledTaskSteps.map((task) => task.task_id),
		pending_steps: pendingSteps,
		...(execution ? { execution } : {}),
		message: `${uncertainty}${recovery}${redactGithubDiagnostic(message)}`,
	};
}

export function preflightPublication(root: string, input: InitiativePublicationInput): {
	initiative: Extract<TrackerOperation, { op: "create-initiative" }>;
	order: Array<Extract<TrackerOperation, { op: "upsert-task" }>>;
	parallel_groups: string[][];
	intent_bindings: Map<string, Pick<PreparedPublicationTask, "intent_path" | "intent_content_hash">>;
	foreign_dependers: Map<string, string[]>;
} {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("publication must be an object");
	if (!Array.isArray(input.tasks) || input.tasks.length < (input.amendment ? 1 : 2))
		throw new Error("a complete Initiative publication requires at least two Tasks");
	if (!input.projection || typeof input.projection !== "object" || Array.isArray(input.projection))
		throw new Error("publication projection must be an object");
	for (const field of ["problem", "result", "design"] as const) {
		if (input.projection[field] === undefined)
			throw new Error(`a complete Initiative publication requires projection.${field}`);
	}
	// The Initiative display names are validated once here, before any Task
	// projection is stamped with them, so a missing or oversized display name
	// fails the batch closed with zero remote writes.
	const initiativeShortName = initiativeDisplayNames(input.projection).shortName;
	const seenScenarioIds = new Set<string>();
	if (input.amendment) {
		const historicalBindings = (input.amendment.historical ?? []).map((child) => (child as { binding?: { body?: unknown } }).binding ?? {});
		const historicalScenarioError = retainHistoricalScenarioIds(historicalBindings, seenScenarioIds);
		if (historicalScenarioError) throw new Error(historicalScenarioError);
	}
	const publications = input.tasks.map((task, index) => {
		if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error(`tasks[${index}] must be an object`);
		if (typeof task.intent !== "string") throw new Error(`tasks[${index}].intent must be a string`);
		return taskPublication(root, input.initiative_id, task.slice_id, task.intent, task.acceptance, task.projection, task.scenarios, index + 1, initiativeShortName, seenScenarioIds);
	});
	const historicalIds = new Set<string>();
	if (input.amendment) {
		if (!Array.isArray(input.amendment.historical)) throw new Error("amendment.historical must be an array");
		for (const child of input.amendment.historical) historicalIds.add(identifier(child.task_id, "amendment.historical task_id"));
	}
	const operations = publications.map((publication) => publication.operation);
	const taskIds = new Set<string>();
	const sliceIds = new Set<string>();
	for (const operation of operations) {
		if (taskIds.has(operation.task_id)) throw new Error(`duplicate Task id: ${operation.task_id}`);
		if (sliceIds.has(operation.slice_id)) throw new Error(`duplicate Slice id: ${operation.slice_id}`);
		taskIds.add(operation.task_id);
		sliceIds.add(operation.slice_id);
	}
	const foreignDependers = new Map<string, string[]>();
	for (const operation of operations) {
		for (const blocker of operation.projection?.blocked_by ?? []) {
			if (!taskIds.has(blocker) && !historicalIds.has(blocker)) {
				if (input.amendment === undefined)
					throw new Error(`Task ${operation.task_id} depends on ${blocker}, which is outside the complete Initiative batch`);
				foreignDependers.set(blocker, [...(foreignDependers.get(blocker) ?? []), operation.task_id]);
			}
		}
	}
	const foreignIds = new Set(foreignDependers.keys());
	const plan = input.amendment === undefined
		? publicationPlan(operations)
		: publicationPlan(operations, new Set([...historicalIds, ...foreignIds]));
	const initiative = validateOperation({
		op: "create-initiative",
		initiative_id: input.initiative_id,
		goal: input.goal,
		projection: input.projection,
		slices: operations.map((operation) => ({
			id: operation.slice_id,
			goal: operation.goal,
			result: operation.projection?.result,
			blocked_by: operation.projection?.blocked_by,
		})),
	}) as Extract<TrackerOperation, { op: "create-initiative" }>;
	initiative.scenarios = operations.flatMap((operation) =>
		(operation.scenarios ?? []).map((scenario) => ({
			slice_id: operation.slice_id,
			id: scenario.id,
			mode: scenario.mode,
			when: scenario.when,
			then: scenario.then,
		})),
	);
	const intentBindings = new Map(publications.map((publication) => [publication.operation.task_id, {
		intent_path: publication.intent_path,
		intent_content_hash: publication.intent_content_hash,
	}]));
	return { initiative, ...plan, intent_bindings: intentBindings, foreign_dependers: foreignDependers };
}

export function validateAmendment(input: InitiativePublicationInput): {
	parent: InitiativeAmendmentBinding;
	tasks: Map<string, InitiativeAmendmentBinding | undefined>;
	historical: Map<string, InitiativeAmendmentBinding>;
} {
	const amendment = input.amendment!;
	const parent = validateAmendmentBinding(amendment.parent, "amendment.parent");
	if (parent.state !== "open") throw new Error("amendment.parent must be an open Issue");
	const tasks = new Map<string, InitiativeAmendmentBinding | undefined>();
	const historical = new Map<string, InitiativeAmendmentBinding>();
	if (!Array.isArray(amendment.tasks)) throw new Error("amendment.tasks must be an array");
	for (const [index, task] of amendment.tasks.entries()) {
		if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error(`amendment.tasks[${index}] must be an object`);
		const taskId = identifier((task as { task_id: unknown }).task_id, `amendment.tasks[${index}].task_id`);
		if (tasks.has(taskId) || historical.has(taskId)) throw new Error(`duplicate amendment Task id: ${taskId}`);
		const binding = (task as { binding: unknown }).binding as InitiativeAmendmentBinding | undefined;
		if (binding !== undefined && binding.state !== "open")
			throw new Error(`amendment.tasks[${index}].binding.state must be "open" for pending Children`);
		tasks.set(taskId, binding === undefined ? undefined : validateAmendmentBinding(binding, `amendment.tasks[${index}].binding`));
	}
	if (!Array.isArray(amendment.historical)) throw new Error("amendment.historical must be an array");
	for (const [index, child] of amendment.historical.entries()) {
		if (!child || typeof child !== "object" || Array.isArray(child)) throw new Error(`amendment.historical[${index}] must be an object`);
		const raw = child as { task_id: unknown; binding: unknown };
		const taskId = identifier(raw.task_id, `amendment.historical[${index}].task_id`);
		if (tasks.has(taskId) || historical.has(taskId)) throw new Error(`duplicate amendment Task id: ${taskId}`);
		historical.set(taskId, validateAmendmentBinding(raw.binding, `amendment.historical[${index}].binding`));
	}
	return { parent, tasks, historical };
}

/** Compare a bound Issue's observed remote identity/content against the approved baseline. */
export function amendmentBindingDrift(binding: InitiativeAmendmentBinding, actual: GithubIssue, label: string): string | null {
	if (binding.issue_number !== actual.number) return `${label} is bound to Issue #${binding.issue_number} but observed Issue #${actual.number}`;
	if (binding.state !== actual.state) return `${label} is bound as ${binding.state} but observed as ${actual.state}`;
	if (binding.title !== actual.title || binding.body !== actual.body) return `${label} remote content does not match the approved baseline`;
	return null;
}

/** Split observed Sub-issues into bound pending vs bound historical, verifying complete membership. */
export function classifyObservedChildren(
	source: RepositorySnapshot,
	initiativeId: string,
	pendingBindings: Map<string, InitiativeAmendmentBinding | undefined>,
	historicalBindings: Map<string, InitiativeAmendmentBinding>,
): Map<string, GithubIssue> | string {
	const observed = new Map<string, GithubIssue>();
	for (const issue of source.issues) {
		if (issue.body.includes(marker("initiative-id", initiativeId)) && issue.body.includes(KIND_TASK_MARKER)) {
			const taskId = ownershipMarkerValue(issue.body, "task-id");
			if (!taskId) return `Issue #${issue.number} has missing or duplicate task-id ownership markers`;
			if (observed.has(taskId)) return `duplicate Task Issue identity: ${taskId}`;
			observed.set(taskId, issue);
		}
	}
	const pendingIds = new Set(pendingBindings.keys());
	const historicalIds = new Set(historicalBindings.keys());
	for (const [taskId, issue] of observed) {
		if (issue.state === "closed" && pendingIds.has(taskId))
			return `pending Task ${taskId} (Issue #${issue.number}) is closed; the amendment cannot treat closed work as pending`;
		if (issue.state === "closed" && !historicalIds.has(taskId))
			return `closed Child ${taskId} (Issue #${issue.number}) must be declared as historical`;
		if (pendingIds.has(taskId)) continue;
		if (historicalIds.has(taskId)) {
			const binding = historicalBindings.get(taskId)!;
			const drift = amendmentBindingDrift(binding, issue, `historical Task ${taskId}`);
			if (drift) return drift;
			continue;
		}
		return `observed Child ${taskId} (Issue #${issue.number}) is neither approved pending nor declared historical; the amendment must declare the complete membership`;
	}
	return observed;
}

export async function validateAmendmentTopology(
	root: string,
	gh: GhTransport,
	source: RepositorySnapshot,
	initiativeId: string,
	parentIssue: GithubIssue,
	pendingBindings: Map<string, InitiativeAmendmentBinding | undefined>,
	historicalBindings: Map<string, InitiativeAmendmentBinding>,
	foreignDependers: Map<string, string[]>,
	approvedFinal: {
		pendingContent: Map<string, { title: string; body: string }>;
		parent: { title: string; body: string };
		historicalSlices: string[];
	},
	order: Array<Extract<TrackerOperation, { op: "upsert-task" }>>,
): Promise<Map<string, GithubIssue> | GithubTrackerResult> {
	const classified = classifyObservedChildren(source, initiativeId, pendingBindings, historicalBindings);
	if (typeof classified === "string") return result("create-initiative", "ambiguous_remote_state", classified, parentIssue);
	const bound = classified;
	const pendingIds = new Set(pendingBindings.keys());
	const historicalIds = new Set(historicalBindings.keys());
	const attached = await readSubIssueNumbers(root, gh, "create-initiative", source.repository, parentIssue.number);
	if (!Array.isArray(attached)) return attached;
	const attachedNumbers = new Set(attached);
	for (const [taskId, binding] of historicalBindings) {
		const issue = bound.get(taskId);
		if (!issue) return result("create-initiative", "ambiguous_remote_state", `historical Task ${taskId} is not observable`, parentIssue);
		if (binding.issue_number !== issue.number)
			return result("create-initiative", "ambiguous_remote_state", `historical Task ${taskId} is bound to Issue #${binding.issue_number} but observed Issue #${issue.number}`, issue);
		// Historical Children carry the same repository/protocol/marker-uniqueness
		// ownership guarantees as pending Children: a full taskLookup must resolve
		// the exact bound Issue, or the amendment fails closed before any write.
		const owned = taskLookup(source.issues, source.repository.id, taskId);
		if (owned.kind !== "found" || owned.issue.number !== issue.number)
			return result("create-initiative", "ambiguous_remote_state", owned.kind === "found" ? `historical Task ${taskId} resolves to Issue #${owned.issue.number}, not the bound Issue #${issue.number}` : `historical Task ${taskId} ownership failed: ${owned.kind === "ambiguous" ? owned.message : "not observable"}`, issue);
		if (!attachedNumbers.has(issue.number))
			return result("create-initiative", "ambiguous_remote_state", `historical Task ${taskId} (Issue #${issue.number}) is not attached to the Parent`, issue);
		const ownership = await confirmTerminalOwnership(root, gh, "create-initiative", source, issue);
		if (!("owned" in ownership)) return ownership;
	}
	for (const [taskId, binding] of pendingBindings) {
		const issue = bound.get(taskId);
		// Terminal evidence is validated before any mutation, including exact-baseline
		// matches: a lone marker, truncated suffix, or multiple markers in a bound
		// or resumable Child is malformed evidence (Kernel-only boundary), never
		// synthesizable content.
		if (issue) {
			const suffixEvent = issueTerminalEventId(issue.body);
			if (suffixEvent === "multiple")
				return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} has multiple terminal markers`, issue);
			if (suffixEvent === "malformed")
				return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} carries a malformed terminal marker (marker without its exact canonical suffix)`, issue);
		}
		if (binding === undefined) {
			// Unbound new Child: either it must not exist yet (fresh creation), or it
			// may already be the exact approved-final creation from a prior partial
			// write of this same batch (resumable creation) — anything else fails closed.
			// Resolve the task_id repo-wide regardless of whether the issue was found
			// under this Initiative: an unbound Task whose id is already owned by
			// another Initiative (or ambiguous repo-wide) must be rejected here,
			// before any Parent or preceding Child rewrite — not later in upsertTask.
			const ownedNew = taskLookup(source.issues, source.repository.id, taskId);
			if (ownedNew.kind !== "missing") {
				if (ownedNew.kind === "found") {
					if (issue && ownedNew.issue.number === issue.number) {
						const approved = approvedFinal.pendingContent.get(taskId)!;
						// An open Child left by a failed terminal close carries a terminal suffix;
						// the suffix is validated terminal evidence, not baseline drift.
						const resumable = issue.state === "open"
							&& approved !== undefined
							&& carriesApprovedContent(issue.title, issue.body, approved);
						if (!resumable)
							return result("create-initiative", "ambiguous_remote_state", `new pending Task ${taskId} is unbound but Issue #${issue.number} already exists with divergent content; bind it to amend`, issue);
					} else {
						return result("create-initiative", "ambiguous_remote_state", `new pending Task ${taskId} is unbound but task_id is already owned by Issue #${ownedNew.issue.number}; bind it to amend`, ownedNew.issue);
					}
				} else {
					return result("create-initiative", "ambiguous_remote_state", `new pending Task ${taskId} ownership failed: ${ownedNew.kind === "ambiguous" ? ownedNew.message : "not observable"}`, parentIssue);
				}
			}
			continue;
		}
		if (!issue) return result("create-initiative", "ambiguous_remote_state", `bound pending Task ${taskId} is not observable`, parentIssue);
		if (binding.issue_number !== issue.number)
			return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} is bound to Issue #${binding.issue_number} but observed Issue #${issue.number}`, issue);
		if (issue.state !== "open")
			return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} (Issue #${issue.number}) is closed and cannot be amended`, issue);
		// Repository-wide ownership resolution must hold for pending Children too,
		// before any Parent rewrite: a missing repo/protocol marker or a duplicate
		// task-id in another Initiative fails closed here, not later in upsertTask.
		const ownedPending = taskLookup(source.issues, source.repository.id, taskId);
		if (ownedPending.kind !== "found" || ownedPending.issue.number !== issue.number)
			return result("create-initiative", "ambiguous_remote_state", ownedPending.kind === "found" ? `pending Task ${taskId} resolves to Issue #${ownedPending.issue.number}, not the observed Issue #${issue.number}` : `pending Task ${taskId} ownership failed: ${ownedPending.kind === "ambiguous" ? ownedPending.message : "not observable"}`, issue);
		// The observed Child's Slice identity must match the operation's requested
		// slice before any write: a bound Child observed under another Task's slice
		// (e.g. a historical slice) is immutable ownership, never a rewrite target.
		const requestedSlice = order.find((operation) => operation.task_id === taskId)?.slice_id;
		const observedSlice = ownershipMarkerValue(issue.body, "slice-id");
		if (requestedSlice !== undefined && observedSlice !== null && observedSlice !== requestedSlice)
			return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} (Issue #${issue.number}) carries slice-id=${observedSlice}, which does not match its requested Slice ${requestedSlice}`, issue);
		const approved = approvedFinal.pendingContent.get(taskId)!;
		const matchesBaseline = binding.title === issue.title
			&& carriesApprovedContent(issue.title, issue.body, binding);
		const matchesApprovedFinal = approved && carriesApprovedContent(issue.title, issue.body, approved);
		// Attachment is required only for the baseline observation; an unattached
		// Child that already carries exact approved-final content (a prior partial
		// write) re-attaches during the upsert instead of failing closed.
		const carriesApprovedFinal = matchesApprovedFinal && issue.state === "open";
		if (!attachedNumbers.has(issue.number) && !carriesApprovedFinal)
			return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} (Issue #${issue.number}) is not attached to the Parent`, issue);
		if (!matchesBaseline && !matchesApprovedFinal)
			return result("create-initiative", "ambiguous_remote_state", `pending Task ${taskId} remote content does not match the approved baseline or already-applied approved content`, issue);
		if (!carriesApprovedFinal) {
			// Ownership demands native Sub-issue attachment; an unattached Child that
			// already carries exact approved-final content (a prior partial write) skips
			// the attachment check here and is re-attached during the upsert instead.
			const ownership = await confirmTerminalOwnership(root, gh, "create-initiative", source, issue);
			if (!("owned" in ownership)) return ownership;
		}
	}
	for (const number of attachedNumbers) {
		const issue = source.issues.find((candidate) => candidate.number === number);
		const taskId = issue ? ownershipMarkerValue(issue.body, "task-id") : null;
		if (!taskId || (!pendingIds.has(taskId) && !historicalIds.has(taskId)))
			return result("create-initiative", "ambiguous_remote_state", `Parent Sub-issue #${number} is not part of the declared amendment membership`, parentIssue);
	}
	for (const [blockerId, dependers] of foreignDependers) {
		const issue = [...bound.values()].find((candidate) => ownershipMarkerValue(candidate.body, "task-id") === blockerId)
			?? source.issues.find((candidate) => ownershipMarkerValue(candidate.body, "task-id") === blockerId);
		if (!issue)
			return result("create-initiative", "ambiguous_remote_state", `Task ${dependers.join(", ")} depends on ${blockerId}, which is not part of the declared amendment membership`, parentIssue);
		if (!attachedNumbers.has(issue.number))
			return result("create-initiative", "ambiguous_remote_state", `blocking Task ${blockerId} (Issue #${issue.number}) is not attached to the Parent`, issue);
	}
	return bound;
}

/**
 * Extract a single validated terminal suffix from an Issue body, or null.
 * A marker only counts as terminal evidence when the body ends with the exact
 * canonical suffix for that event id (marker + evidence line + bounded id):
 * a lone marker or truncated suffix is malformed evidence, not a suffix.
 */
export function issueTerminalEventId(body: string): string | null | "multiple" | "malformed" {
	const suffixMatch = [...body.matchAll(/<!-- immune-brain:terminal-event=([A-Za-z0-9._:-]+) -->/g)];
	if (suffixMatch.length === 0) return null;
	if (suffixMatch.length > 1) return "multiple";
	const eventId = suffixMatch[0][1];
	if (eventId.length > MAX_TERMINAL_EVENT_ID || !body.endsWith(terminalSuffix(eventId)))
		return "malformed";
	return eventId;
}

/**
 * Strip one validated terminal suffix from an Issue body, returning the
 * suffix-free bytes. Returns null when the body carries no terminal suffix;
 * callers treat a "multiple" result as fail-closed before calling.
 */
/** Extract a validated terminal suffix from raw body bytes, or null. */
export function stripTerminalSuffixFromBytes(body: string | undefined): string | null | "multiple" | "malformed" {
	if (body === undefined) return null;
	const eventId = issueTerminalEventId(body);
	if (eventId === null || eventId === "multiple" || eventId === "malformed") return eventId;
	const suffix = terminalSuffix(eventId);
	if (!body.endsWith(suffix)) return null;
	return body.slice(0, body.length - suffix.length);
}

/**
 * Suffix-aware content equality: an Issue (or raw baseline body) whose bytes
 * match the approved bytes exactly, or whose suffix-stripped bytes match the
 * approved (suffix-free) bytes, counts as carrying the approved content. A
 * validated terminal suffix is terminal evidence, not content drift. Multiple
 * terminal markers always fail closed.
 */
export function carriesApprovedContent(title: string, body: string, approved: { title: string; body: string }): boolean {
	if (title !== approved.title) return false;
	if (body === approved.body) return true;
	const stripped = stripTerminalSuffixFromBytes(body);
	return typeof stripped === "string" && stripped.trimEnd() === approved.body.trimEnd();
}

/**
 * The Issue number at the end of a `gh issue create` response URL, or null.
 * Creation takes its number from the create response: no read-back follows a
 * write, so a response that cannot be parsed leaves the outcome uncertain
 * rather than asking the repository what landed.
 */
export function parseCreatedIssueNumber(stdout: string): number | null {
	const match = stdout.trim().match(/\/issues\/(\d+)\/?$/);
	if (!match) return null;
	const number = Number(match[1]);
	return Number.isSafeInteger(number) && number > 0 ? number : null;
}

/**
 * Resolve one Issue's database id. Assumption A1 fallback: `gh issue create`
 * returns only the Issue URL, so the id the relation endpoints require is read
 * once per created Issue immediately after its create. The id is never
 * re-resolved for an Issue the start listing already carries.
 */
export async function resolveIssueId(
	root: string,
	gh: GhTransport,
	repository: RepositoryInfo,
	number: number,
): Promise<GithubTrackerResult | number> {
	const read = await gh.run(
		["api", "--jq", ".id", `repos/${repository.name_with_owner}/issues/${number}`],
		{ cwd: root },
	);
	if (read.exit_code !== 0 || read.output_exceeded)
		return ghFailure("upsert-task", read, `cannot resolve the database id of Issue #${number}`);
	const id = Number(read.stdout.trim());
	return Number.isSafeInteger(id) && id > 0
		? id
		: result("upsert-task", "retryable_failure", `Issue #${number} identity could not be resolved`);
}

/** Attach one Child as a native Sub-issue of the Parent. */
export async function attachChildDirect(
	root: string,
	gh: GhTransport,
	repository: RepositoryInfo,
	parentNumber: number,
	childId: number,
	childNumber: number,
): Promise<GithubTrackerResult | { attached: true }> {
	const mutation = await gh.run(
		["api", "-F", `sub_issue_id=${childId}`, `repos/${repository.name_with_owner}/issues/${parentNumber}/sub_issues`],
		{ cwd: root },
	);
	if (mutation.exit_code !== 0 || mutation.output_exceeded)
		return ghFailure("upsert-task", mutation, `native Sub-issue attachment failed for Issue #${childNumber}`);
	return { attached: true };
}

/** Create one native `blocked_by` edge; the blocker id is already known. */
export async function addBlockedByDirect(
	root: string,
	gh: GhTransport,
	repository: RepositoryInfo,
	childNumber: number,
	blockerId: number | undefined,
	blockerNumber: number,
): Promise<GithubTrackerResult | { complete: true }> {
	const resolved = blockerId ?? await resolveIssueId(root, gh, repository, blockerNumber);
	if (typeof resolved !== "number") return resolved;
	const mutation = await gh.run(
		["api", "-F", `issue_id=${resolved}`, `repos/${repository.name_with_owner}/issues/${childNumber}/dependencies/blocked_by`],
		{ cwd: root },
	);
	if (mutation.exit_code !== 0 || mutation.output_exceeded)
		return ghFailure("upsert-task", mutation, `native blocked_by attachment failed for Issue #${childNumber}`);
	return { complete: true };
}

export function isSuccessfulTrackerStatus(status: TrackerStatus): boolean {
	return status === "created" || status === "updated" || status === "already_current";
}

export function taskPublication(
	root: string,
	initiativeId: string,
	sliceId: string,
	intentPath: string,
	acceptance: unknown,
	projection: TaskProjection | undefined,
	scenarios: unknown,
	ordinal: number,
	initiativeShortName: string,
	seenScenarioIds: Set<string>,
): PreparedPublicationTask {
	const absoluteRoot = resolve(root);
	const absolutePath = resolve(absoluteRoot, intentPath);
	const rel = relative(absoluteRoot, absolutePath);
	if (!rel || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error("TaskIntent path escapes the repository");
	const filename = basename(rel);
	if (!filename.endsWith(".intent.json")) throw new Error("TaskIntent path must name a canonical sidecar");
	const taskId = identifier(filename.slice(0, -".intent.json".length), "task_id");
	const read = readTaskIntent(absoluteRoot, taskId);
	if (read.intent_ref.path !== rel) throw new Error("TaskIntent path must match its canonical sidecar path");
	const intent = read.intent;
	if (!Array.isArray(acceptance)) throw new Error(`Task ${taskId} requires public acceptance summaries`);
	const expectedIds = new Set(intent.acceptance.map((item) => item.id));
	const publicById = new Map<string, { id: string; summary: string }>();
	acceptance.forEach((item, index) => {
		if (!item || typeof item !== "object" || Array.isArray(item))
			throw new Error(`Task ${taskId} acceptance[${index}] must be an object`);
		const raw = item as Record<string, unknown>;
		const id = identifier(raw.id, `Task ${taskId} acceptance[${index}].id`);
		if (!expectedIds.has(id)) throw new Error(`Task ${taskId} has unknown public acceptance id: ${id}`);
		if (publicById.has(id)) throw new Error(`Task ${taskId} has duplicate public acceptance id: ${id}`);
		publicById.set(id, { id, summary: projectionText(raw.summary, `Task ${taskId} acceptance[${index}].summary`, 500) });
	});
	const missingIds = [...expectedIds].filter((id) => !publicById.has(id));
	if (missingIds.length) throw new Error(`Task ${taskId} is missing public acceptance ids: ${missingIds.join(", ")}`);
	const normalizedScenarios = normalizeTaskScenarios(scenarios, taskId, expectedIds, seenScenarioIds);
	// Display names are stamped from the Initiative so every Child title carries
	// the same short name and its declared Slice position; an explicitly
	// supplied value must agree, never silently override.
	if (projection?.short_name !== undefined && projection.short_name !== initiativeShortName)
		throw new Error(`Task ${taskId} projection.short_name must match the Initiative short name`);
	if (projection?.slice_ordinal !== undefined && projection.slice_ordinal !== ordinal)
		throw new Error(`Task ${taskId} projection.slice_ordinal must match its declared Slice position ${ordinal}`);
	const stampedProjection: TaskProjection = {
		...(projection ?? {}),
		short_name: initiativeShortName,
		slice_ordinal: ordinal,
	};
	return {
		operation: validateOperation({
			op: "upsert-task",
			initiative_id: initiativeId,
			task_id: intent.task_id,
			slice_id: sliceId,
			goal: intent.goal,
			risk: intent.risk,
			acceptance: intent.acceptance.map((item) => publicById.get(item.id)!),
			projection: stampedProjection,
			intent_hash: read.content_hash,
			scenarios: normalizedScenarios,
		}) as Extract<TrackerOperation, { op: "upsert-task" }>,
		intent_path: read.intent_ref.path,
		intent_content_hash: read.content_hash,
	};
}
