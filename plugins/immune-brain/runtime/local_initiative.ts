// Reads the Local Initiative carrier, `docs/initiatives/<slug>.md`, into the
// same Task list the GitHub carrier yields, so an unattended batch can be
// projected without any GitHub operation. Read-only: this parses a human-owned
// file and grants, records, and repairs nothing.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { observeGithubInitiative, type GhTransport, type GithubInitiativeObservation } from "./github_issue_tracker";
import { readTaskTombstone } from "./kernel/backend_claim";
import { INTENT_SIDECAR_RELATIVE_PREFIX, readTaskIntent } from "./kernel/intent";
import { applyScopeRiskFloor, readRiskFloor } from "./kernel/risk_floor";
import { inspectSpecBinding } from "./kernel/spec_binding";
import { readTaskRecordRaw } from "./kernel/storage";

export interface LocalInitiativeObservation {
	contract: "immune_brain/local_initiative_observation/v1";
	initiative_id: string;
	path: string;
	tasks: Array<{
		task_id: string;
		slice_id: string;
		blocked_by: string[];
	}>;
}

export interface InitiativeTaskNode {
	task_id: string;
	slice_id: string;
	blocked_by: string[];
	issue_number?: number;
}

export type InitiativeCarrierObservation = LocalInitiativeObservation | GithubInitiativeObservation;

export type InitiativeObservationReader = (
	root: string,
	initiativeId: string,
) => Promise<InitiativeCarrierObservation>;

export interface SerialInitiativeQueueItem {
	task_id: string;
	slice_id: string;
	blocked_by: string[];
	risk: "routine" | "material" | "critical";
	intent_path: string;
	intent_revision: number;
	intent_content_hash: string;
}

export interface SerialInitiativeSliceStatus {
	task_id: string;
	slice_id: string;
	blocked_by: string[];
	status: "already_settled" | "ready" | "critical_stop" | "already_owned" | "stopped" | "invalid_intent" | "blocked";
	reason: string | null;
	risk: "routine" | "material" | "critical" | null;
	intent_path: string | null;
	intent_revision: number | null;
	intent_content_hash: string | null;
}

export interface SerialInitiativePlan {
	contract: "immune_brain/serial_initiative_plan/v1";
	initiative_id: string;
	carrier: "local" | "github";
	ordered: SerialInitiativeSliceStatus[];
	queue: SerialInitiativeQueueItem[];
	halted_at: {
		task_id: string;
		slice_id: string;
		status: SerialInitiativeSliceStatus["status"];
		reason: string;
	} | null;
	plan_digest: string;
	/**
	 * Tracked-path TaskIntents (`docs/plans/<task-id>.intent.json`) of Slices this run
	 * reaches (the queue and its first non-critical stop) that Git does not track.
	 * Enrollment requires each to be tracked, so a non-empty list refuses the serial
	 * run before its upfront confirmation. Slices past a stop boundary are never listed.
	 */
	untracked_intents: { task_id: string; path: string }[];
}

function untrackedTaskIntentPath(root: string, taskId: string): string | null {
	const path = `${INTENT_SIDECAR_RELATIVE_PREFIX}${taskId}.intent.json`;
	// A missing tracked-path file means the intent lives elsewhere (local intent);
	// any other lstat failure is not ours to hide.
	const stat = lstatSync(resolve(root, path), { throwIfNoEntry: false });
	if (!stat?.isFile()) return null;
	try {
		execFileSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		return null;
	} catch (error) {
		if (typeof error === "object" && error !== null && (error as { status?: unknown }).status === 1) return path;
		throw error;
	}
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SLICE_HEADING = /^##\s+([^\s:]+)\s*:/;
const BLOCKED_BY = /^blocked by\s*:(.*)$/i;
const TASKS = /^tasks\s*:\s*$/i;
const BULLET = /^[-*]\s+(.*)$/;

export function localInitiativePath(initiativeSlug: string): string {
	return `docs/initiatives/${initiativeSlug}.md`;
}

/** True when the Local carrier owns this slug: a regular file, never a symlink. */
export function hasLocalInitiative(root: string, initiativeSlug: string): boolean {
	const stat = lstatSync(resolve(root, localInitiativePath(initiativeSlug)), { throwIfNoEntry: false });
	if (!stat) return false;
	if (!stat.isFile()) throw new Error(`${localInitiativePath(initiativeSlug)} must be a regular file`);
	return true;
}

function unquote(value: string): string {
	return value.trim().replace(/^`(.*)`$/, "$1");
}

/**
 * Each `## <slice-id>: <result>` section names its Task under `Tasks:` and may
 * add one `Blocked by: <task-id>, <task-id>` line. A batch child is one Slice,
 * so a section with no Task or several is refused rather than guessed at.
 */
export function observeLocalInitiative(root: string, initiativeSlug: string): LocalInitiativeObservation {
	if (!ID_PATTERN.test(initiativeSlug)) throw new Error("initiative_slug is invalid");
	const path = localInitiativePath(initiativeSlug);
	if (!hasLocalInitiative(root, initiativeSlug)) throw new Error(`Local Initiative ${path} does not exist`);
	const slices: Array<{ slice_id: string; tasks: string[]; blocked_by: string[] }> = [];
	let inTasks = false;
	let fence = false;
	for (const raw of readFileSync(resolve(root, path), "utf8").split(/\r?\n/)) {
		const line = raw.trim();
		if (line.startsWith("```")) {
			fence = !fence;
			continue;
		}
		if (fence) continue;
		const heading = SLICE_HEADING.exec(line);
		if (heading) {
			slices.push({ slice_id: heading[1]!, tasks: [], blocked_by: [] });
			inTasks = false;
			continue;
		}
		const slice = slices.at(-1);
		if (!slice) continue;
		if (TASKS.test(line)) {
			inTasks = true;
			continue;
		}
		const blocked = BLOCKED_BY.exec(line);
		if (blocked) {
			slice.blocked_by.push(...blocked[1]!.split(",").map(unquote).filter(Boolean));
			inTasks = false;
			continue;
		}
		const bullet = BULLET.exec(line);
		if (inTasks && bullet) slice.tasks.push(unquote(bullet[1]!));
		else if (line) inTasks = false;
	}
	if (!slices.length) throw new Error(`Local Initiative ${path} declares no Slice`);
	return {
		contract: "immune_brain/local_initiative_observation/v1",
		initiative_id: initiativeSlug,
		path,
		tasks: slices.map((slice) => {
			if (slice.tasks.length !== 1)
				throw new Error(`Local Initiative Slice ${slice.slice_id} must name exactly one Task to run as a batch child`);
			return { task_id: slice.tasks[0]!, slice_id: slice.slice_id, blocked_by: slice.blocked_by };
		}),
	};
}

/** Accept either `<slug>` or `docs/initiatives/<slug>.md` and return validated `<slug>`. */
export function normalizeInitiativeSlug(input: string): string {
	const stripped = input.trim().replace(/^\.\//, "");
	const slug = stripped.startsWith("docs/initiatives/") && stripped.endsWith(".md")
		? stripped.slice("docs/initiatives/".length, -".md".length)
		: stripped;
	if (!ID_PATTERN.test(slug)) throw new Error("initiative_slug is invalid");
	return slug;
}

/** Deterministic Kahn topological ordering preserving declaration order on ties; rejects cycles and unknown/duplicate IDs. */
export function resolveInitiativeTopologicalOrder(observation: InitiativeCarrierObservation): InitiativeTaskNode[] {
	if (!observation.tasks.length) throw new Error(`Initiative ${observation.initiative_id} declares no Slice`);
	const byTaskId = new Map<string, { node: InitiativeTaskNode; index: number }>();
	const seenSlices = new Set<string>();
	observation.tasks.forEach((raw, index) => {
		if (byTaskId.has(raw.task_id))
			throw new Error(`Initiative ${observation.initiative_id} has duplicate Task identity: ${raw.task_id}`);
		if (seenSlices.has(raw.slice_id))
			throw new Error(`Initiative ${observation.initiative_id} has duplicate Slice identity: ${raw.slice_id}`);
		seenSlices.add(raw.slice_id);
		const dedupedDeps: string[] = [];
		for (const dep of raw.blocked_by) {
			if (dep === raw.task_id)
				throw new Error(`Initiative ${observation.initiative_id} task ${raw.task_id} cannot depend on itself`);
			if (!dedupedDeps.includes(dep)) dedupedDeps.push(dep);
		}
		const issueNumber = "issue_number" in raw && typeof raw.issue_number === "number" ? raw.issue_number : undefined;
		byTaskId.set(raw.task_id, {
			index,
			node: {
				task_id: raw.task_id,
				slice_id: raw.slice_id,
				blocked_by: dedupedDeps,
				...(issueNumber !== undefined ? { issue_number: issueNumber } : {}),
			},
		});
	});
	const inDegree = new Map<string, number>();
	const dependents = new Map<string, string[]>();
	for (const { node } of byTaskId.values()) {
		inDegree.set(node.task_id, node.blocked_by.length);
		dependents.set(node.task_id, []);
	}
	for (const { node } of byTaskId.values()) {
		for (const dep of node.blocked_by) {
			if (!byTaskId.has(dep))
				throw new Error(`Initiative ${observation.initiative_id} task ${node.task_id} depends on unknown task ${dep}`);
			dependents.get(dep)!.push(node.task_id);
		}
	}
	const ready = [...byTaskId.values()]
		.filter(({ node }) => inDegree.get(node.task_id) === 0)
		.sort((a, b) => a.index - b.index);
	const ordered: InitiativeTaskNode[] = [];
	const visited = new Set<string>();
	while (ready.length > 0) {
		const current = ready.shift()!;
		ordered.push(current.node);
		visited.add(current.node.task_id);
		for (const nextId of dependents.get(current.node.task_id) ?? []) {
			const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
			inDegree.set(nextId, nextDeg);
			if (nextDeg === 0) ready.push(byTaskId.get(nextId)!);
		}
		ready.sort((a, b) => a.index - b.index);
	}
	if (ordered.length !== observation.tasks.length) {
		const remaining = [...byTaskId.values()]
			.filter(({ node }) => !visited.has(node.task_id))
			.sort((a, b) => a.index - b.index)
			.map(({ node }) => node.task_id);
		throw new Error(`Initiative ${observation.initiative_id} contains a dependency cycle: ${remaining.join(", ")}`);
	}
	return ordered;
}

/** Observe either the Local markdown carrier (`docs/initiatives/<slug>.md`) or the GitHub Parent Issue carrier. */
export async function observeInitiative(
	root: string,
	initiativeSlugOrPath: string,
	options?: { gh?: GhTransport },
): Promise<InitiativeCarrierObservation> {
	const slug = normalizeInitiativeSlug(initiativeSlugOrPath);
	if (hasLocalInitiative(root, slug)) return observeLocalInitiative(root, slug);
	return observeGithubInitiative(root, slug, options?.gh);
}

export interface PlanSerialInitiativeOptions {
	allowCritical?: boolean;
}

/** Plan the executable non-critical (or all ready under active delegation or live entry authorization) serial Slice queue in topological order with a deterministic plan digest. */
export function planSerialInitiativeQueue(
	root: string,
	observation: InitiativeCarrierObservation,
	options: PlanSerialInitiativeOptions = {},
): SerialInitiativePlan {
	const orderedTasks = resolveInitiativeTopologicalOrder(observation);
	const carrier: SerialInitiativePlan["carrier"] =
		observation.contract === "immune_brain/local_initiative_observation/v1" ? "local" : "github";
	const floor = readRiskFloor(root);
	const byTaskId = new Map<string, SerialInitiativeSliceStatus>();
	const ordered: SerialInitiativeSliceStatus[] = [];
	const queue: SerialInitiativeQueueItem[] = [];
	// The queue ends at the first Slice that is neither settled nor ready: the serial
	// run never passes a stop boundary, even for a later Slice that does not depend on it.
	let stopSeen = false;
	const untrackedIntents: { task_id: string; path: string }[] = [];

	for (const task of orderedTasks) {
		const tombstone = readTaskTombstone(root, task.task_id);
		const activeRecord = readTaskRecordRaw(root, task.task_id).record;
		if (tombstone && activeRecord) {
			throw new Error(`Task ${task.task_id} has conflicting settled and active state`);
		}
		let entry: SerialInitiativeSliceStatus;
		let untracked: string | null = null;
		if (tombstone?.terminal_lifecycle === "done") {
			entry = {
				task_id: task.task_id,
				slice_id: task.slice_id,
				blocked_by: task.blocked_by,
				status: "already_settled",
				reason: null,
				risk: null,
				intent_path: null,
				intent_revision: null,
				intent_content_hash: null,
			};
		} else if (tombstone?.terminal_lifecycle === "stopped") {
			entry = {
				task_id: task.task_id,
				slice_id: task.slice_id,
				blocked_by: task.blocked_by,
				status: "stopped",
				reason: "stopped",
				risk: null,
				intent_path: null,
				intent_revision: null,
				intent_content_hash: null,
			};
		} else if (activeRecord) {
			entry = {
				task_id: task.task_id,
				slice_id: task.slice_id,
				blocked_by: task.blocked_by,
				status: "already_owned",
				reason: "already_owned",
				risk: activeRecord.intent_snapshot.risk,
				intent_path: activeRecord.intent_ref.path,
				intent_revision: activeRecord.intent_snapshot.revision,
				intent_content_hash: activeRecord.intent_ref.content_hash,
			};
		} else {
			// Only a Slice this run reaches (up to and including its first stop) needs a
			// tracked TaskIntent now; one past a stop boundary is never checked.
			untracked = stopSeen ? null : untrackedTaskIntentPath(root, task.task_id);
			try {
				const read = readTaskIntent(root, task.task_id);
				const effectiveRisk = applyScopeRiskFloor(read.intent, floor).risk;
				const binding = inspectSpecBinding(read.intent);
				const blockingUpstreams = task.blocked_by.filter((id) => {
					const st = byTaskId.get(id)?.status;
					return st !== "already_settled" && st !== "ready";
				});
				if (!binding.ok) {
					entry = {
						task_id: task.task_id,
						slice_id: task.slice_id,
						blocked_by: task.blocked_by,
						status: "invalid_intent",
						reason: binding.message,
						risk: effectiveRisk,
						intent_path: read.intent_ref.path,
						intent_revision: read.intent.revision,
						intent_content_hash: read.content_hash,
					};
				} else if (blockingUpstreams.length > 0) {
					entry = {
						task_id: task.task_id,
						slice_id: task.slice_id,
						blocked_by: task.blocked_by,
						status: "blocked",
						reason: `blocked_by: ${blockingUpstreams.join(", ")}`,
						risk: effectiveRisk,
						intent_path: read.intent_ref.path,
						intent_revision: read.intent.revision,
						intent_content_hash: read.content_hash,
					};
				} else if (effectiveRisk === "critical" && !options.allowCritical) {
					entry = {
						task_id: task.task_id,
						slice_id: task.slice_id,
						blocked_by: task.blocked_by,
						status: "critical_stop",
						reason: "critical",
						risk: effectiveRisk,
						intent_path: read.intent_ref.path,
						intent_revision: read.intent.revision,
						intent_content_hash: read.content_hash,
					};
				} else {
					entry = {
						task_id: task.task_id,
						slice_id: task.slice_id,
						blocked_by: task.blocked_by,
						status: "ready",
						reason: null,
						risk: effectiveRisk,
						intent_path: read.intent_ref.path,
						intent_revision: read.intent.revision,
						intent_content_hash: read.content_hash,
					};
					if (!stopSeen) {
						queue.push({
							task_id: task.task_id,
							slice_id: task.slice_id,
							blocked_by: task.blocked_by,
							risk: effectiveRisk,
							intent_path: read.intent_ref.path,
							intent_revision: read.intent.revision,
							intent_content_hash: read.content_hash,
						});
					}
				}
			} catch (error) {
				entry = {
					task_id: task.task_id,
					slice_id: task.slice_id,
					blocked_by: task.blocked_by,
					status: "invalid_intent",
					reason: error instanceof Error ? error.message : String(error),
					risk: null,
					intent_path: null,
					intent_revision: null,
					intent_content_hash: null,
				};
			}
		}
		// A critical Slice reports its own stop first; any other reached Slice with an
		// untracked TaskIntent refuses the run before its upfront confirmation.
		if (untracked && entry.status !== "critical_stop") untrackedIntents.push({ task_id: task.task_id, path: untracked });
		byTaskId.set(task.task_id, entry);
		ordered.push(entry);
		if (entry.status !== "already_settled" && entry.status !== "ready") stopSeen = true;
	}

	const firstStop = ordered.find((item) => item.status !== "already_settled" && item.status !== "ready") ?? null;
	const halted_at = firstStop
		? {
				task_id: firstStop.task_id,
				slice_id: firstStop.slice_id,
				status: firstStop.status,
				reason: firstStop.reason ?? firstStop.status,
			}
		: null;
	const plan_digest = `sha256:${createHash("sha256")
		.update(
			JSON.stringify({
				initiative_id: observation.initiative_id,
				carrier,
				queue: queue.map((item) => ({
					task_id: item.task_id,
					slice_id: item.slice_id,
					intent_path: item.intent_path,
					intent_revision: item.intent_revision,
					intent_content_hash: item.intent_content_hash,
					risk: item.risk,
				})),
			}),
		)
		.digest("hex")}`;

	return {
		contract: "immune_brain/serial_initiative_plan/v1",
		initiative_id: observation.initiative_id,
		carrier,
		ordered,
		queue,
		halted_at,
		plan_digest,
		untracked_intents: untrackedIntents,
	};
}
