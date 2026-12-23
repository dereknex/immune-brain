// A `stop` is the literal user's way out of a run, so nothing in the workspace may
// veto it (ADR 0045). This module looks at the same facts QA and Review refuse on
// and turns every problem into audit text instead of an exception.

import { taskDeliveryIdentity } from "../workspace_scope";
import { asTaskDiffSnapshot } from "./completion";
import { readTaskIntent } from "./intent";
import { readRiskFloor } from "./risk_floor";
import { assertValidSpecBinding, boundSpecPath, readBoundActiveSpec } from "./spec_binding";
import { inspectStorageLayout } from "./storage_paths";
import type { TaskRecord } from "./types";

/** Recorded when the workspace diff could not be derived at stop time. */
export const UNOBSERVED_DIFF_HASH = `sha256:${"0".repeat(64)}`;

const MAX_EXCEPTION_LENGTH = 400;

export interface StopObservation {
	diff_hash: string;
	/** One line per workspace fact that would have refused QA or Review. */
	exceptions: string[];
}

export type StopDiffProvider = (root: string, record: TaskRecord) => string | { diff_hash: string; changed_paths?: readonly string[] };

/** Never throws: an unreadable fact is itself the observation. */
export function observeStopWorkspace(root: string, record: TaskRecord, diffProvider: StopDiffProvider = taskDeliveryIdentity): StopObservation {
	const exceptions: string[] = [];
	const attempt = <T>(label: string, read: () => T): T | null => {
		try {
			return read();
		} catch (error) {
			const message = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
			exceptions.push(`${label}: ${message.slice(0, MAX_EXCEPTION_LENGTH)}`);
			return null;
		}
	};
	const diffHash = attempt("diff", () => asTaskDiffSnapshot(diffProvider(root, record)).diff_hash);
	attempt("intent", () => {
		const read = readTaskIntent(root, record.task_id, record.intent_ref.path, record.intent_snapshot);
		if (read.content_hash !== record.intent_ref.content_hash) throw new Error("sidecar no longer matches the enrolled TaskIntent");
	});
	attempt("spec", () => {
		assertValidSpecBinding(record.intent_snapshot);
		const path = boundSpecPath(record.intent_snapshot);
		if (path && record.artifact_state !== "frozen" && !readBoundActiveSpec(root, record.intent_snapshot))
			throw new Error(`source_missing: ${path}`);
	});
	attempt("risk_floor", () => {
		const floor = readRiskFloor(root);
		if (floor.invalid) throw new Error(floor.invalid);
	});
	attempt("storage", () => {
		const layout = inspectStorageLayout(root);
		if (layout.layout !== "ready") throw new Error(layout.reason ?? `storage layout is ${layout.layout}`);
	});
	return { diff_hash: diffHash ?? UNOBSERVED_DIFF_HASH, exceptions };
}
