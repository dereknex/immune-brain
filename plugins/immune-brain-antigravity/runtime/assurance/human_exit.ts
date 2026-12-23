// The one wording of the human exit (ADR 0045), attached wherever a run is refused
// so the way out is never something the user has to discover from internal state.

import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Source modules and built bundles both sit two levels below the plugin root. */
function kernelCli(): string {
	const candidate = resolve(dirname(fileURLToPath(import.meta.url)), "../../bin/imm-kernel");
	return existsSync(candidate) ? candidate : "imm-kernel";
}

export function humanExitHint(taskId: string, options?: { paused?: boolean }): string {
	if (options?.paused)
		return `to leave this run instead, run \`${kernelCli()} release ${taskId}\` in your own terminal in this workspace, or reply in this session to resume and request the native stop; either records the task as stopped and changes no code`;
	return `to leave this run instead, the user can ask for the native stop here, or run \`${kernelCli()} release ${taskId}\` in their own terminal in this workspace; either records the task as stopped and changes no code`;
}

/** Refusals the Executor cannot repair: only the user's own files or a stop resolve them. */
const USER_ONLY_REFUSAL = /^(?:baseline_dirt_modified:|enrollment baseline is unreadable$)/i;

export function needsUserToUnblock(refusal: string): boolean {
	return USER_ONLY_REFUSAL.test(refusal);
}
