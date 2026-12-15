import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { assertTrackerWriteAllowed, WorktreeDelegationFenceError } from "./kernel/worktree_delegation";
import { bodyLimitFailure, carrierConflict, childBody, createInitiativeBody, initiativeIssueTitle, publicationBatchDrift, publicationIntentDrift, taskIssueTitle } from "./github_issue_tracker_bodies";
import type { AmendmentExecutionContext } from "./github_issue_tracker_bodies";
import { CONTRACT, MAX_TERMINAL_SUFFIX_BYTES, createGhTransport, desiredTaskLabels, ghFailure, initiativeLookup, labelAvailabilityFailure, labelMutationArgs, ownedTaskLookup, readBlockedByIds, readSubIssueNumbers, redactGithubDiagnostic, result, sameTrackedBody, snapshot, taskLookup, terminalSuffix } from "./github_issue_tracker_core";
import type { GhTransport, GithubInitiativePublicationResult, GithubIssue, GithubTrackerResult, InitiativePublicationInput, OperationCancellation, RepositorySnapshot, TrackerOperation, TrackerStatus } from "./github_issue_tracker_core";
import { addBlockedByDirect, approvedAmendmentContent, attachChildDirect, carriesApprovedContent, isSuccessfulTrackerStatus, issueTerminalEventId, parseCreatedIssueNumber, preflightPublication, publicationResultWithPlan, resolveIssueId, validateAmendment, validateAmendmentTopology } from "./github_issue_tracker_operations";

/**
 * Direct publication: S1 of docs/specs/tracker-direct-publication.spec.md.
 *
 * Mirrors the `to-spec`/`to-tickets` write flow. One start-of-run read of the
 * repository identity and the Issue listing (plus the label list, resolved by
 * the caller), then one create per absent Issue in dependency order, one native
 * Sub-issue attach per Child, and one `blocked_by` write per dependency edge --
 * every Issue number and id taken from its create response. Nothing is re-read
 * after a write, so a half-landed batch is recovered by rerunning the same
 * approved manifest: the next start listing adopts whatever landed and only the
 * missing relations are written. The reads that are not the start listing -- the
 * Parent's native Sub-issue list, each adopted Child's `blocked_by` set, and one
 * id resolution per created Issue -- are targeted at Issues the batch itself
 * owns and all happen before the relation write they inform.
 */
export async function publishInitiativeDirect(
	root: string,
	gh: GhTransport,
	prepared: ReturnType<typeof preflightPublication>,
	initial: RepositorySnapshot,
): Promise<GithubInitiativePublicationResult> {
	const plannedTaskIds = prepared.order.map((operation) => operation.task_id);
	const initiativeId = prepared.initiative.initiative_id;
	const repository = initial.repository;
	const desiredParentTitle = initiativeIssueTitle(initiativeId, prepared.initiative.projection);
	const desiredParentBody = createInitiativeBody(repository, prepared.initiative);
	let initiativeResult: GithubTrackerResult | undefined;
	const taskResults: GithubInitiativePublicationResult["tasks"] = [];
	const failed = (failure: GithubTrackerResult): GithubInitiativePublicationResult =>
		publicationResultWithPlan(plannedTaskIds, failure.status, failure.message, initiativeResult, taskResults);

	const parentLookup = initiativeLookup(initial.issues, repository.id, initiativeId);
	if (parentLookup.kind === "ambiguous")
		return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", parentLookup.message);
	const existingParent = parentLookup.kind === "found" ? parentLookup.issue : null;
	// A closed Parent is start-of-run drift: it is state the listing already
	// reveals, so it fails closed here rather than being adopted as current.
	if (existingParent && existingParent.state !== "open")
		return publicationResultWithPlan(
			plannedTaskIds,
			"ambiguous_remote_state",
			"Initiative Parent is no longer open",
			result("create-initiative", "ambiguous_remote_state", "Initiative Parent is no longer open", existingParent),
		);
	// Whole-batch validation before the first write: every already-published
	// Child of this batch must still be the one this Intent approves, including
	// its published Intent identity. This runs before the Parent content check
	// because the Parent body embeds the Child goal prose, so a stale Intent must
	// be reported as the identity mismatch it is, not as Parent drift.
	const batchDrift = publicationBatchDrift(
		initial,
		initiativeId,
		prepared.order as Extract<TrackerOperation, { op: "upsert-task" }>[],
	);
	if (batchDrift) return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", batchDrift);
	// The Parent is never rewritten: an existing Parent that no longer carries
	// the exact approved bytes is a permanent, caller-fixable drift.
	if (existingParent && (existingParent.title !== desiredParentTitle || existingParent.body !== desiredParentBody))
		return publicationResultWithPlan(
			plannedTaskIds,
			"permanent_failure",
			"Initiative Issue already exists and the tracker never rewrites it; edit the GitHub source directly for later planning changes",
			result("create-initiative", "permanent_failure", "Initiative Issue already exists and the tracker never rewrites it", existingParent),
		);

	const existingChildren = new Map<string, GithubIssue>();
	for (const operation of prepared.order) {
		const owned = ownedTaskLookup(initial.issues, repository.id, operation.task_id, initiativeId, operation.slice_id);
		if (owned.kind === "ambiguous")
			return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", owned.message);
		if (owned.kind === "found") existingChildren.set(operation.task_id, owned.issue);
	}
	// An owned Child whose Parent is gone cannot be adopted under a new Parent:
	// the Child still carries the old Parent link, so recreating the Parent would
	// silently re-home it. This is caller-fixable remote drift, not a create path.
	if (!existingParent && existingChildren.size > 0)
		return publicationResultWithPlan(
			plannedTaskIds,
			"ambiguous_remote_state",
			"an owned Child of this Initiative exists but its Parent Issue is missing; the tracker never recreates a Parent over its existing Children",
		);
	// A closed Child is start-of-run drift for the same reason as a closed Parent.
	for (const operation of prepared.order) {
		const issue = existingChildren.get(operation.task_id);
		if (issue && issue.state !== "open")
			return publicationResultWithPlan(
				plannedTaskIds,
				"ambiguous_remote_state",
				`Task ${operation.task_id} is no longer open`,
				result("upsert-task", "ambiguous_remote_state", `Task ${operation.task_id} is no longer open`, issue),
			);
	}
	if (existingParent) {
		for (const operation of prepared.order) {
			const issue = existingChildren.get(operation.task_id);
			if (!issue) continue;
			const title = taskIssueTitle(operation);
			const body = childBody(repository, operation, existingParent);
			if (issue.title !== title || !sameTrackedBody(issue.body, body))
				return publicationResultWithPlan(
					plannedTaskIds,
					"ambiguous_remote_state",
					`Task ${operation.task_id} published content no longer matches the approved Intent publication`,
					result("upsert-task", "ambiguous_remote_state", `Task ${operation.task_id} published content drifted`, issue),
				);
		}
	}

	// The only reads besides the start listing; all before the first write. They
	// exist to find MISSING relations. A relation that is already present but not
	// approved by this Intent is drift the listing makes visible, so it fails
	// closed here instead of being reported as already_current.
	const attachedNumbers: number[] = [];
	if (existingParent) {
		const attached = await readSubIssueNumbers(root, gh, "upsert-task", repository, existingParent.number);
		if (!Array.isArray(attached))
			return publicationResultWithPlan(plannedTaskIds, attached.status, attached.message);
		if (new Set(attached).size !== attached.length)
			return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", "the Initiative Parent lists the same Sub-issue more than once");
		const ownedNumbers = new Set([...existingChildren.values()].map((issue) => issue.number));
		if (attached.some((number) => !ownedNumbers.has(number)))
			return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", "the Initiative Parent carries Sub-issues this batch does not own");
		attachedNumbers.push(...attached);
	}
	const existingBlockerIds = new Map<string, number[]>();
	for (const operation of prepared.order) {
		const issue = existingChildren.get(operation.task_id);
		if (!issue) continue;
		const ids = await readBlockedByIds(root, gh, "upsert-task", repository, issue.number);
		if (!Array.isArray(ids))
			return publicationResultWithPlan(plannedTaskIds, ids.status, ids.message);
		const approved = new Set<number>();
		for (const blockerId of operation.projection?.blocked_by ?? []) {
			const blocker = taskLookup(initial.issues, repository.id, blockerId);
			if (blocker.kind === "found") approved.add(blocker.issue.id);
		}
		if (ids.some((id) => !approved.has(id)))
			return publicationResultWithPlan(
				plannedTaskIds,
				"ambiguous_remote_state",
				`Task ${operation.task_id} carries native blocked_by relations this Intent does not approve`,
			);
		existingBlockerIds.set(operation.task_id, ids);
	}
	const beforeParentWrite = publicationIntentDrift(root, prepared.intent_bindings);
	if (beforeParentWrite)
		return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", beforeParentWrite);

	let parentNumber: number;
	if (existingParent) {
		parentNumber = existingParent.number;
		const labelArgs = labelMutationArgs(existingParent.labels, []);
		if (labelArgs.length === 0) {
			initiativeResult = result("create-initiative", "already_current", "Initiative Issue already carries the requested initial source", existingParent);
		} else {
			const edited = await gh.run(
				["issue", "edit", String(parentNumber), "--repo", repository.name_with_owner, ...labelArgs],
				{ cwd: root },
			);
			if (edited.exit_code !== 0 || edited.output_exceeded)
				return failed(ghFailure("create-initiative", edited, "Initiative Parent label convergence failed"));
			initiativeResult = result(
				"create-initiative",
				"updated",
				"Initiative Issue managed labels converged",
				{ ...existingParent, labels: [] },
			);
		}
	} else {
		const created = await gh.run(
			["issue", "create", "--repo", repository.name_with_owner, "--title", desiredParentTitle, "--body-file", "-"],
			{ cwd: root, stdin: desiredParentBody },
		);
		if (created.exit_code !== 0 || created.output_exceeded)
			return failed(ghFailure("create-initiative", created, "Initiative Issue creation failed"));
		const number = parseCreatedIssueNumber(created.stdout);
		if (number === null)
			return publicationResultWithPlan(plannedTaskIds, "retryable_failure", "Initiative creation could not be confirmed", initiativeResult, taskResults);
		parentNumber = number;
		initiativeResult = {
			contract: CONTRACT,
			operation: "create-initiative",
			status: "created",
			association_found: true,
			issue_number: number,
			issue_url: created.stdout.trim(),
			message: "Initiative Issue created as the single GitHub source",
		};
	}
	const parentReference: GithubIssue = existingParent ?? {
		id: 0,
		number: parentNumber,
		url: initiativeResult.issue_url ?? `https://github.com/${repository.name_with_owner}/issues/${parentNumber}`,
		title: desiredParentTitle,
		body: desiredParentBody,
		state: "open",
		state_reason: null,
		labels: [],
	};
	const numberByTask = new Map<string, number>();
	const numberByTaskId = new Map<string, number>();
	const blockerNumber = (blockerId: string): number | undefined =>
		numberByTask.get(blockerId) ?? existingChildren.get(blockerId)?.number;

	for (const operation of prepared.order) {
		const intentDrift = publicationIntentDrift(root, prepared.intent_bindings, [operation.task_id]);
		if (intentDrift) return failed(result("upsert-task", "ambiguous_remote_state", intentDrift));
		const blockers: Array<{ taskId: string; number: number; id: number | undefined }> = [];
		for (const blockerId of operation.projection?.blocked_by ?? []) {
			if (blockerId === operation.task_id)
				return failed(result("upsert-task", "ambiguous_remote_state", "a Task cannot block itself"));
			const number = blockerNumber(blockerId);
			if (number === undefined)
				return failed(result("upsert-task", "permanent_failure", `blocking Task ${blockerId} has not been published`));
			blockers.push({ taskId: blockerId, number, id: numberByTaskId.get(blockerId) ?? existingChildren.get(blockerId)?.id });
		}
		const existing = existingChildren.get(operation.task_id);
		if (existing) {
			let mutated = false;
			const labelArgs = labelMutationArgs(existing.labels, desiredTaskLabels(operation));
			if (labelArgs.length) {
				const edited = await gh.run(
					["issue", "edit", String(existing.number), "--repo", repository.name_with_owner, ...labelArgs],
					{ cwd: root },
				);
				if (edited.exit_code !== 0 || edited.output_exceeded)
					return failed(ghFailure("upsert-task", edited, `Task Issue #${existing.number} label convergence failed`));
				mutated = true;
			}
			if (!attachedNumbers.includes(existing.number)) {
				const attach = await attachChildDirect(root, gh, repository, parentNumber, existing.id, existing.number);
				if ("contract" in attach) return failed(attach);
				attachedNumbers.push(existing.number);
				mutated = true;
			}
			const currentIds = existingBlockerIds.get(operation.task_id) ?? [];
			for (const blocker of blockers) {
				if (blocker.id !== undefined && currentIds.includes(blocker.id)) continue;
				const added = await addBlockedByDirect(root, gh, repository, existing.number, blocker.id, blocker.number);
				if ("contract" in added) return failed(added);
				mutated = true;
			}
			taskResults.push({
				task_id: operation.task_id,
				slice_id: operation.slice_id,
				status: mutated ? "updated" : "already_current",
				issue_number: existing.number,
				issue_url: existing.url,
				node_id: String(existing.id),
			});
			continue;
		}
		const title = taskIssueTitle(operation);
		const body = childBody(repository, operation, parentReference);
		const created = await gh.run(
			[
				"issue", "create", "--repo", repository.name_with_owner,
				"--title", title,
				"--body-file", "-",
				...desiredTaskLabels(operation).flatMap((label) => ["--label", label]),
			],
			{ cwd: root, stdin: body },
		);
		if (created.exit_code !== 0 || created.output_exceeded)
			return failed(ghFailure("upsert-task", created, "Task Issue creation failed"));
		const number = parseCreatedIssueNumber(created.stdout);
		if (number === null)
			return publicationResultWithPlan(plannedTaskIds, "retryable_failure", "Task creation could not be confirmed", initiativeResult, taskResults);
		const id = await resolveIssueId(root, gh, repository, number);
		if (typeof id !== "number") return failed(id);
		const attach = await attachChildDirect(root, gh, repository, parentNumber, id, number);
		if ("contract" in attach) return failed(attach);
		for (const blocker of blockers) {
			const added = await addBlockedByDirect(root, gh, repository, number, blocker.id, blocker.number);
			if ("contract" in added) return failed(added);
		}
		numberByTask.set(operation.task_id, number);
		numberByTaskId.set(operation.task_id, id);
		taskResults.push({
			task_id: operation.task_id,
			slice_id: operation.slice_id,
			status: "created",
			issue_number: number,
			issue_url: created.stdout.trim(),
		});
	}

	const finalIntentDrift = publicationIntentDrift(root, prepared.intent_bindings);
	if (finalIntentDrift) return failed(result("upsert-task", "ambiguous_remote_state", finalIntentDrift));
	const statuses = [initiativeResult.status, ...taskResults.map((task) => task.status)];
	const status: TrackerStatus = statuses.every((item) => item === "created")
		? "created"
		: statuses.every((item) => item === "already_current") ? "already_current" : "updated";
	const issueNumber = (taskId: string): number => numberByTask.get(taskId) ?? existingChildren.get(taskId)!.number;
	const firstTaskId = prepared.order[0].task_id;
	return publicationResultWithPlan(plannedTaskIds, status, "complete Initiative Parent, Children, and dependency graph published", initiativeResult, taskResults, {
		recommended_first_task_id: firstTaskId,
		recommended_first_issue_number: issueNumber(firstTaskId),
		order: prepared.order.map((operation) => operation.task_id),
		issue_order: prepared.order.map((operation) => issueNumber(operation.task_id)),
		parallel_groups: prepared.parallel_groups,
		parallel_issue_groups: prepared.parallel_groups.map((group) => group.map(issueNumber)),
	});
}

/**
 * Direct amendment: S2 of docs/specs/tracker-direct-publication.spec.md.
 *
 * The approved baseline is verified once at the start, against the start listing
 * plus Issue-scoped reads (the Parent's Sub-issue list and each adopted Child's
 * `blocked_by` set). Then the Parent is edited at most once, each pending brief is
 * edited at most once, absent pending Children are created as in S1, and each
 * pending Child's `blocked_by` set is converged to the approved set from the
 * start read. Nothing is re-read after a write and no closing recheck runs, so a
 * baseline drift that appears after the start listing is not detected in this
 * run; it surfaces at the start of the next run.
 */
export async function publishAmendmentDirect(
	root: string,
	gh: GhTransport,
	prepared: ReturnType<typeof preflightPublication>,
	initial: RepositorySnapshot,
	amendment: ReturnType<typeof validateAmendment>,
	context: AmendmentExecutionContext,
): Promise<GithubInitiativePublicationResult> {
	const plannedTaskIds = prepared.order.map((operation) => operation.task_id);
	const initiativeId = prepared.initiative.initiative_id;
	const repository = initial.repository;
	const taskResults: GithubInitiativePublicationResult["tasks"] = [];
	// The confirmed Parent result, when it exists, must survive a later Child or
	// relation failure: a step whose response was already received is not lost just
	// because a later step failed. Set once the Parent write has been confirmed.
	let confirmedParent: GithubTrackerResult | undefined;
	const failed = (failure: GithubTrackerResult): GithubInitiativePublicationResult =>
		publicationResultWithPlan(plannedTaskIds, failure.status, failure.message, confirmedParent, taskResults);

	const parentLookup = initiativeLookup(initial.issues, repository.id, initiativeId);
	if (parentLookup.kind !== "found")
		return publicationResultWithPlan(plannedTaskIds, "permanent_failure", "an amendment requires the Initiative Parent to already exist");
	const parentIssue = parentLookup.issue;

	// Baseline verification, once, before any write: membership, bound identity,
	// baseline-or-approved-final content, native attachment and terminal ownership.
	const topology = await validateAmendmentTopology(
		root, gh, initial, initiativeId, parentIssue,
		amendment.tasks, amendment.historical,
		prepared.foreign_dependers,
		{ pendingContent: context.pendingContent, parent: context.parent, historicalSlices: context.historicalSlices },
		prepared.order,
	);
	if (!("get" in topology)) return failed(topology);
	const bound = topology;

	// The only reads besides the start listing; all before the first write. They
	// exist to find MISSING relations, so an unapproved relation already present
	// fails closed here instead of being reported as already_current.
	const attached = await readSubIssueNumbers(root, gh, "upsert-task", repository, parentIssue.number);
	if (!Array.isArray(attached)) return failed(attached);
	if (new Set(attached).size !== attached.length)
		return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", "the Initiative Parent lists the same Sub-issue more than once");
	const attachedNumbers = new Set(attached);
	const blockerIdsByTask = new Map<string, number[]>();
	for (const operation of prepared.order) {
		const issue = bound.get(operation.task_id);
		if (!issue) continue;
		const ids = await readBlockedByIds(root, gh, "upsert-task", repository, issue.number);
		if (!Array.isArray(ids)) return failed(ids);
		// The approved set is the convergence target, so an unapproved edge present at
		// start is simply removed by the same run; it is state this run owns, not drift.
		blockerIdsByTask.set(operation.task_id, ids);
	}
	const beforeWrite = publicationIntentDrift(root, prepared.intent_bindings);
	if (beforeWrite) return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", beforeWrite);

	// One Parent edit at most, and only when the approved bytes or labels differ.
	const parentNeedsEdit = parentIssue.title !== context.parent.title
		|| parentIssue.body !== context.parent.body
		|| labelMutationArgs(parentIssue.labels, []).length > 0;
	let parentResult: GithubTrackerResult;
	if (!parentNeedsEdit) {
		parentResult = result("create-initiative", "already_current", "Initiative Issue already carries the requested amended content", parentIssue);
	} else {
		const edited = await gh.run(
			[
				"issue", "edit", String(parentIssue.number), "--repo", repository.name_with_owner,
				"--title", context.parent.title,
				"--body-file", "-",
				...labelMutationArgs(parentIssue.labels, []),
			],
			{ cwd: root, stdin: context.parent.body },
		);
		if (edited.exit_code !== 0 || edited.output_exceeded)
			return failed(ghFailure("create-initiative", edited, "Initiative amendment edit failed"));
		parentResult = result("create-initiative", "updated", "Initiative Issue updated with approved amendment content", {
			...parentIssue,
			title: context.parent.title,
			body: context.parent.body,
			labels: [],
		});
	}
	confirmedParent = parentResult;

	const numberByTask = new Map<string, number>();
	const idByTask = new Map<string, number>();
	const blockerRef = (blockerId: string): { number: number; id: number } | undefined => {
		const number = numberByTask.get(blockerId) ?? bound.get(blockerId)?.number;
		if (number === undefined) return undefined;
		const observedBlocker = taskLookup(initial.issues, repository.id, blockerId);
		const id = idByTask.get(blockerId) ?? bound.get(blockerId)?.id
			?? (observedBlocker.kind === "found" ? observedBlocker.issue.id : undefined);
		if (id === undefined || !Number.isSafeInteger(id)) return undefined;
		return { number, id };
	};

	for (const operation of prepared.order) {
		const intentDrift = publicationIntentDrift(root, prepared.intent_bindings, [operation.task_id]);
		if (intentDrift) return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", intentDrift, parentResult, taskResults);
		const approved = context.pendingContent.get(operation.task_id);
		if (!approved) return failed(result("upsert-task", "permanent_failure", `pending Task ${operation.task_id} has no approved amendment content`));
		const desiredBlockers: Array<{ number: number; id: number }> = [];
		for (const blockerId of operation.projection?.blocked_by ?? []) {
			if (blockerId === operation.task_id)
				return failed(result("upsert-task", "ambiguous_remote_state", "a Task cannot block itself"));
			const resolved = blockerRef(blockerId);
			if (!resolved)
				return failed(result("upsert-task", "permanent_failure", `blocking Task ${blockerId} has not been published`));
			desiredBlockers.push(resolved);
		}

		const observed = bound.get(operation.task_id);
		let number: number;
		let id: number;
		// Content/label mutation decides the reported status; relation convergence
		// alone leaves an already-current pending brief as already_current.
		let contentMutated = false;
		if (observed) {
			number = observed.number;
			id = observed.id;
		} else {
			// Absent pending Child: one create, number from the create response and id
			// resolved once for the relation endpoints (Assumption A1).
			const created = await gh.run(
				[
					"issue", "create", "--repo", repository.name_with_owner,
					"--title", approved.title,
					"--body-file", "-",
					...desiredTaskLabels(operation).flatMap((label) => ["--label", label]),
				],
				{ cwd: root, stdin: approved.body },
			);
			if (created.exit_code !== 0 || created.output_exceeded)
				return failed(ghFailure("upsert-task", created, `Task Issue creation failed for ${operation.task_id}`));
			const parsed = parseCreatedIssueNumber(created.stdout);
			if (parsed === null)
				return publicationResultWithPlan(plannedTaskIds, "retryable_failure", `Task ${operation.task_id} creation could not be confirmed`, parentResult, taskResults);
			number = parsed;
			const resolvedId = await resolveIssueId(root, gh, repository, number);
			if (typeof resolvedId !== "number") return failed(resolvedId);
			id = resolvedId;
		}

		if (!attachedNumbers.has(number)) {
			const attach = await attachChildDirect(root, gh, repository, parentIssue.number, id, number);
			if ("contract" in attach) return failed(attach);
			attachedNumbers.add(number);
		}

		if (observed) {
			// One edit at most, and only when the approved content or labels differ. A
			// validated terminal suffix observed in the start listing is terminal
			// evidence, so it is preserved by the rewrite instead of being dropped.
			const suffixEvent = issueTerminalEventId(observed.body);
			if (suffixEvent === "multiple")
				return failed(result("upsert-task", "ambiguous_remote_state", `pending Task ${operation.task_id} has multiple terminal markers`, observed));
			if (suffixEvent === "malformed")
				return failed(result("upsert-task", "ambiguous_remote_state", `pending Task ${operation.task_id} carries a malformed terminal marker (marker without its exact canonical suffix)`, observed));
			const writeBody = suffixEvent !== null ? `${approved.body.trimEnd()}${terminalSuffix(suffixEvent)}` : approved.body;
			const labelArgs = labelMutationArgs(observed.labels, desiredTaskLabels(operation));
			if (!carriesApprovedContent(observed.title, observed.body, approved) || labelArgs.length) {
				const edited = await gh.run(
					[
						"issue", "edit", String(number), "--repo", repository.name_with_owner,
						"--title", approved.title,
						"--body-file", "-",
						...labelArgs,
					],
					{ cwd: root, stdin: writeBody },
				);
				if (edited.exit_code !== 0 || edited.output_exceeded)
					return failed(ghFailure("upsert-task", edited, `pending Task Issue #${number} update failed`));
				contentMutated = true;
			}
		}

		// Converge the approved dependency set from the start read: no read follows
		// the relation writes, and only the missing or unapproved edges are touched.
		const current = blockerIdsByTask.get(operation.task_id) ?? [];
		const expected = desiredBlockers.map((blocker) => blocker.id);
		for (const removedId of current.filter((currentId) => !expected.includes(currentId))) {
			const mutation = await gh.run(
				["api", "--method", "DELETE", `repos/${repository.name_with_owner}/issues/${number}/dependencies/blocked_by/${removedId}`],
				{ cwd: root },
			);
			if (mutation.exit_code !== 0 || mutation.output_exceeded)
				return failed(ghFailure("upsert-task", mutation, `native blocked_by removal failed for Issue #${number}`));
		}
		for (const blocker of desiredBlockers.filter((candidate) => !current.includes(candidate.id))) {
			const added = await addBlockedByDirect(root, gh, repository, number, blocker.id, blocker.number);
			if ("contract" in added) return failed(added);
		}

		numberByTask.set(operation.task_id, number);
		idByTask.set(operation.task_id, id);
		taskResults.push({
			task_id: operation.task_id,
			slice_id: operation.slice_id,
			status: !observed ? "created" : contentMutated ? "updated" : "already_current",
			issue_number: number,
			issue_url: observed?.url ?? `https://github.com/${repository.name_with_owner}/issues/${number}`,
		});
	}

	const finalIntentDrift = publicationIntentDrift(root, prepared.intent_bindings);
	if (finalIntentDrift) return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", finalIntentDrift, parentResult, taskResults);
	const statuses = [parentResult.status, ...taskResults.map((task) => task.status)];
	const status: TrackerStatus = statuses.every((item) => item === "created")
		? "created"
		: statuses.every((item) => item === "already_current") ? "already_current" : "updated";
	const issueNumber = (taskId: string): number => numberByTask.get(taskId) ?? bound.get(taskId)!.number;
	const firstTaskId = prepared.order[0].task_id;
	return publicationResultWithPlan(plannedTaskIds, status, "complete Initiative Parent, Children, and dependency graph published", parentResult, taskResults, {
		recommended_first_task_id: firstTaskId,
		recommended_first_issue_number: issueNumber(firstTaskId),
		order: prepared.order.map((operation) => operation.task_id),
		issue_order: prepared.order.map((operation) => issueNumber(operation.task_id)),
		parallel_groups: prepared.parallel_groups,
		parallel_issue_groups: prepared.parallel_groups.map((group) => group.map(issueNumber)),
	});
}

export async function runGithubInitiativePublication(
	root: string,
	input: InitiativePublicationInput,
	rawGh: GhTransport = createGhTransport(),
	budget?: OperationCancellation,
): Promise<GithubInitiativePublicationResult> {
	const absoluteRoot = resolve(root);
	// One publication call is a finite remote step sequence with no cumulative
	// deadline: the caller may still supply a cancellation signal, which is
	// forwarded to every call, and each call keeps its own per-call timeout.
	const gh: GhTransport = budget?.signal === undefined
		? rawGh
		: { run: (args, options = {}) => rawGh.run(args, { ...options, signal: budget.signal }) };
	// The complete planned step set, known before the first remote write. Every
	// unconfirmed Task from this set is a pending step, so a Parent failure or an
	// early Child failure still names each unfinished Task.
	let prepared: ReturnType<typeof preflightPublication>;
	let amendment: ReturnType<typeof validateAmendment> | undefined;
	// Assigned the moment the plan exists. Every result built after that point
	// reports the same planned Task set, including the error paths.
	let plannedTaskIds: string[] = [];
	try {
		prepared = preflightPublication(absoluteRoot, input);
		plannedTaskIds = prepared.order.map((operation) => operation.task_id);
		if (input.amendment !== undefined) {
			if (prepared.order.length < 1)
				throw new Error("an amendment requires at least one pending Task");
			const validated = validateAmendment(input);
			const declared = new Set([...validated.tasks.keys(), ...validated.historical.keys()]);
			for (const operation of prepared.order) {
				if (!declared.has(operation.task_id))
					throw new Error(`amendment.tasks must declare pending Task ${operation.task_id}`);
			}
			// The pending batch must be exactly the declared amendment membership: an
			// input.tasks projection that omits a declared pending Task would pass
			// topology preflight and mutate the Parent before failing at final
			// membership, leaving the Parent without that Child's Slice line.
			const projectedIds = new Set(prepared.order.map((operation) => operation.task_id));
			for (const taskId of validated.tasks.keys()) {
				if (!projectedIds.has(taskId))
					throw new Error(`amendment.tasks declares pending Task ${taskId} but input.tasks omits its projection; the pending batch must cover every declared pending Task`);
			}
			for (const [taskId] of validated.historical) {
				if (projectedIds.has(taskId))
					throw new Error(`Task ${taskId} is declared historical but also projected in input.tasks`);
			}
			for (const [taskId, binding] of validated.historical) {
				if (binding.state === "open")
					throw new Error(`historical Task ${taskId} must be a closed Issue; open work belongs in amendment.tasks`);
			}
			amendment = validated;
		}
	} catch (error) {
		return publicationResultWithPlan(plannedTaskIds, "permanent_failure", error instanceof Error ? error.message : String(error));
	}
	const conflict = carrierConflict(absoluteRoot, "create-initiative", prepared.initiative.initiative_id);
	if (conflict) return publicationResultWithPlan(plannedTaskIds, conflict.status, conflict.message, conflict);
	try {
		assertTrackerWriteAllowed(absoluteRoot);
	} catch (error) {
		const message = error instanceof WorktreeDelegationFenceError
			? `${error.code}: ${error.message}`
			: `delegation_read_failed: ${error instanceof Error ? error.message : String(error)}`;
		return publicationResultWithPlan(plannedTaskIds, "permanent_failure", message);
	}
	const initial = await snapshot(absoluteRoot, gh, "create-initiative");
	if ("contract" in initial) return publicationResultWithPlan(plannedTaskIds, initial.status, initial.message, initial);
	const initialParent = initiativeLookup(initial.issues, initial.repository.id, prepared.initiative.initiative_id);
	if (initialParent.kind === "ambiguous") return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", initialParent.message);
	if (amendment && initialParent.kind === "missing")
		return publicationResultWithPlan(plannedTaskIds, "permanent_failure", "an amendment requires the Initiative Parent to already exist");
	// Label availability is validated before any remote mutation: the tracker
	// never creates labels, so a missing label fails the whole batch closed
	// instead of half-publishing an Initiative.
	const requiredLabels = [...new Set(prepared.order.flatMap((operation) => desiredTaskLabels(operation)))];
	const labelFailure = await labelAvailabilityFailure(absoluteRoot, gh, initial.repository, requiredLabels);
	if (labelFailure) return publicationResultWithPlan(plannedTaskIds, labelFailure.status, labelFailure.message, labelFailure);
	const parentForPreflight = initialParent.kind === "found" ? initialParent.issue : {
		id: Number.MAX_SAFE_INTEGER,
		number: Number.MAX_SAFE_INTEGER,
		url: `https://github.com/${initial.repository.name_with_owner}/issues/${Number.MAX_SAFE_INTEGER}`,
		title: "",
		body: "",
		state: "open" as const,
		state_reason: null,
		labels: [],
	};
	const parentBodyFailure = bodyLimitFailure("create-initiative", createInitiativeBody(initial.repository, prepared.initiative));
	if (parentBodyFailure) return publicationResultWithPlan(plannedTaskIds, parentBodyFailure.status, parentBodyFailure.message, parentBodyFailure);
	for (const operation of prepared.order) {
		const childFailure = bodyLimitFailure("upsert-task", childBody(initial.repository, operation, parentForPreflight), MAX_TERMINAL_SUFFIX_BYTES);
		if (childFailure) return publicationResultWithPlan(plannedTaskIds, childFailure.status, childFailure.message, childFailure);
	}
	// Ordinary publication and amendment share the direct write flow: neither
	// re-reads after a write.
	if (!amendment) return publishInitiativeDirect(absoluteRoot, gh, prepared, initial);

	if (initialParent.kind !== "found")
		return publicationResultWithPlan(plannedTaskIds, "permanent_failure", "an amendment requires the Initiative Parent to already exist");
	// Caller-controlled binding constraints (missing or duplicate historical
	// Slice markers) must surface as structured fail-closed publication results,
	// never as thrown exceptions escaping the guarded validation boundary.
	let approvedFinalParent: ReturnType<typeof approvedAmendmentContent>;
	try {
		approvedFinalParent = approvedAmendmentContent(absoluteRoot, initial.repository, initialParent.issue, prepared, amendment);
	} catch (error) {
		return publicationResultWithPlan(
			plannedTaskIds,
			"permanent_failure",
			error instanceof Error ? error.message : String(error),
		);
	}
	// Slice identity collisions are deterministic input contract violations (the
	// batch itself declares two Children with one Slice id), not remote drift.
	if (typeof approvedFinalParent === "string" && approvedFinalParent.includes("collides with a historical Task Slice"))
		return publicationResultWithPlan(plannedTaskIds, "permanent_failure", approvedFinalParent);
	if (typeof approvedFinalParent === "string") return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", approvedFinalParent);
	const { parent, pendingContent, historicalSlices } = approvedFinalParent;
	// Deterministic prerequisite completion is validated before any write: a
	// historical prerequisite already closed without state_reason "completed"
	// (e.g. not_planned) makes the batch permanently unfulfillable.
	for (const operation of prepared.order) {
		for (const blockerId of operation.projection?.blocked_by ?? []) {
			if (!amendment.historical.has(blockerId)) continue;
			const blocker = taskLookup(initial.issues, initial.repository.id, blockerId);
			if (blocker.kind === "found" && (blocker.issue.state !== "closed" || blocker.issue.state_reason !== "completed"))
				return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", `Task ${operation.task_id} depends on stopped historical prerequisite ${blockerId}`);
		}
	}
	// The approved baseline is the only accepted starting point. Every fact here
	// comes from the start listing, before any write.
	const parentBaseline = amendment.parent.body !== initialParent.issue.body || amendment.parent.title !== initialParent.issue.title;
	const parentApproved = initialParent.issue.title === parent.title && initialParent.issue.body === parent.body;
	if (parentBaseline && !parentApproved)
		return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", "amendment Parent changed since the approved amendment baseline");
	if (amendment.parent.issue_number !== initialParent.issue.number)
		return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", `amendment Parent is bound to Issue #${amendment.parent.issue_number} but observed Issue #${initialParent.issue.number}`);
	if (initialParent.issue.state !== "open")
		return publicationResultWithPlan(plannedTaskIds, "ambiguous_remote_state", "an amendment requires the Initiative Parent to remain open");
	const amendmentContextValue: AmendmentExecutionContext = {
		pendingContent,
		parent,
		historicalSlices,
	};
	return publishAmendmentDirect(absoluteRoot, gh, prepared, initial, amendment, amendmentContextValue);
}

export async function runGithubTrackerCli(
	args: string[],
	root: string,
	options: { gh?: GhTransport; stdin?: () => string } = {},
): Promise<{ stdout: string; stderr: string; returncode: number }> {
	const op = args[0];
	if (!args.includes("--json"))
		return { stdout: "", stderr: "invalid_tracker_command: --json is required\n", returncode: 2 };
	try {
		if (op !== "publish-initiative" || args.length !== 3 || args[1] !== "--stdin")
			throw new Error("use publish-initiative --stdin --json");
		const raw = JSON.parse((options.stdin ?? (() => readFileSync(0, "utf8")))()) as InitiativePublicationInput;
		const published = await runGithubInitiativePublication(root, raw, options.gh);
		return {
			stdout: `${JSON.stringify(published, null, 2)}\n`,
			stderr: "",
			returncode: isSuccessfulTrackerStatus(published.status) ? 0 : 1,
		};
	} catch (error) {
		return {
			stdout: "",
			stderr: `invalid_tracker_command: ${redactGithubDiagnostic(error instanceof Error ? error.message : String(error))}\n`,
			returncode: 2,
		};
	}
}
