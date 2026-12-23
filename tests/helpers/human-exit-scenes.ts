// ADR 0045: the workspace scenes in which every stop entry must still release the run.
// Shared by tests/human-exit.test.ts (Claude, Antigravity, CLI) and the Pi extension tests.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enrollTaskForTest } from "./kernel-enroll";

export const EXIT_TASK = "human-exit-task";
export const EXIT_INTENT = `docs/plans/${EXIT_TASK}.intent.json`;
const BASELINE = ".imm/state/enrollment-baseline.json";

export function sceneGit(root: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** An enrolled task whose Enrollment recorded one out-of-scope dirty file as baseline. */
export async function humanExitRoot(): Promise<string> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "imm-human-exit-")));
	mkdirSync(join(root, "docs/plans"), { recursive: true });
	mkdirSync(join(root, "src"), { recursive: true });
	mkdirSync(join(root, ".imm/state"), { recursive: true });
	sceneGit(root, "init", "-q");
	sceneGit(root, "config", "user.name", "Fixture");
	sceneGit(root, "config", "user.email", "fixture@example.test");
	sceneGit(root, "config", "core.hooksPath", "/dev/null");
	writeFileSync(join(root, ".gitignore"), ".imm/\n");
	writeFileSync(join(root, ".imm/config.json"), JSON.stringify({ contract: "immune_brain/project_config/v2", external_approval: true }));
	writeFileSync(join(root, "src/task.ts"), "base\n");
	writeFileSync(join(root, "outside.ts"), "base\n");
	writeFileSync(join(root, EXIT_INTENT), `${JSON.stringify({
		contract: "assurance_kernel/task_intent/v1",
		task_id: EXIT_TASK,
		owner: "user",
		goal: "Human exit fixture",
		acceptance: [{ id: "A1", assertion: "a1", verification: "v1" }],
		scope_hint: ["src"],
		risk: "routine",
		revision: 1,
	}, null, 2)}\n`);
	sceneGit(root, "add", "-A");
	sceneGit(root, "commit", "-qm", "fixture");
	writeFileSync(join(root, "outside.ts"), "dirty at enrollment\n");
	await enrollTaskForTest(root, EXIT_TASK);
	if (!existsSync(join(root, BASELINE))) throw new Error("fixture must record an enrollment baseline");
	return root;
}

export interface HumanExitScene {
	name: string;
	arrange(root: string): void;
	/** What the stop's audit entry must say; null when the workspace is healthy. */
	recorded: RegExp | null;
}

function commitOnTop(root: string): void {
	writeFileSync(join(root, "elsewhere.ts"), "landed directly\n");
	sceneGit(root, "add", "elsewhere.ts");
	sceneGit(root, "commit", "-qm", "main moved");
}

export const HUMAN_EXIT_SCENES: HumanExitScene[] = [
	{ name: "healthy workspace", arrange: () => {}, recorded: null },
	{
		name: "enrollment-time dirt was reverted",
		arrange: (root) => writeFileSync(join(root, "outside.ts"), "base\n"),
		recorded: /workspace_exception diff: .*baseline_dirt_modified/,
	},
	{
		name: "unstaged in-scope work",
		arrange: (root) => writeFileSync(join(root, "src/task.ts"), "half done\n"),
		recorded: /workspace_exception diff: /,
	},
	{
		name: "baseline file removed and HEAD moved",
		arrange: (root) => { rmSync(join(root, BASELINE)); commitOnTop(root); },
		recorded: /workspace_exception diff: /,
	},
	{
		name: "baseline file corrupt",
		arrange: (root) => writeFileSync(join(root, BASELINE), "{corrupt"),
		recorded: /workspace_exception diff: .*enrollment baseline is unreadable/,
	},
	{ name: "intent file deleted", arrange: (root) => rmSync(join(root, EXIT_INTENT)), recorded: /workspace_exception intent: / },
	{ name: "intent file malformed", arrange: (root) => writeFileSync(join(root, EXIT_INTENT), "{malformed"), recorded: /workspace_exception intent: / },
	{
		name: "enrollment base commit is gone",
		arrange: (root) => {
			sceneGit(root, "checkout", "-q", "--orphan", "rewritten");
			sceneGit(root, "commit", "-qm", "rewritten");
			for (const branch of sceneGit(root, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n"))
				if (branch !== "rewritten") sceneGit(root, "branch", "-qD", branch);
			sceneGit(root, "reflog", "expire", "--expire=now", "--all");
			sceneGit(root, "gc", "-q", "--prune=now");
		},
		recorded: /workspace_exception diff: /,
	},
	{
		name: "baseline file replaced by directory",
		arrange: (root) => { rmSync(join(root, BASELINE)); mkdirSync(join(root, BASELINE)); },
		recorded: /workspace_exception (?:diff|storage): /,
	},
	{
		name: "audit path is a symlink",
		arrange: (root) => symlinkSync("outside.ts", join(root, ".imm/audit")),
		recorded: /workspace_exception storage: .*symlink/,
	},
	{
		name: "retired transaction marker present",
		arrange: (root) => {
			mkdirSync(join(root, ".imm/state/transactions"), { recursive: true });
			writeFileSync(join(root, ".imm/state/transactions/workspace-transaction-v2.json"), "{}\n");
		},
		recorded: /workspace_exception storage: /,
	},
	{
		name: "risk floor file corrupt",
		arrange: (root) => writeFileSync(join(root, ".imm/risk-floor.json"), "{corrupt"),
		recorded: /workspace_exception risk_floor: /,
	},
];
