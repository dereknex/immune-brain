// Initiative journey: an entry-authorized /immune-brain:drive <Initiative> drives a serial
// Initiative through the packed plugin with zero confirmation popups, a later Slice's untracked
// TaskIntent refuses before enrollment, and a Kernel-unrecognized entry under .imm/state never
// blocks the run (Spec e2e-release-gate D2; Spec tri-host-low-friction-drive D2).
// Run with `bun run e2e initiative`. No model and no Host binary: the Parent is driven directly over
// the plugin's MCP server (the test is the Host's MCP client), as in the review journey.
// Black box: the packed plugin's MCP server, its imm-kernel bin and git only.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { baseEnv, loadHostPins } from "./harness/hosts";
import { type InstallRoot, createInstallRoot } from "./harness/install-root";
import { McpClient } from "./harness/mcp-client";

const SLUG = "e2e-initiative";
const SLICE_A = `${SLUG}-a`;
const SLICE_B = `${SLUG}-b`;
const INTENT_B = `docs/plans/${SLICE_B}.intent.json`;
const SERIAL_STATE = ".imm/state/serial-initiative.json";
const UNRECOGNIZED = ".imm/state/operator-notes.txt";

let install: InstallRoot;
beforeAll(async () => {
	install = await createInstallRoot();
}, 300_000);
afterAll(() => install?.cleanup());

interface Workspace {
	repo: string;
	env: Record<string, string>;
	git(...argv: string[]): string;
	/** The packed imm-kernel's read-only `status --json` for the workspace. */
	kernelStatus(): Record<string, any>;
	open(): Promise<McpClient>;
	cleanup(): Promise<void>;
}

/** A repository holding a two-Slice local Initiative whose Slice B TaskIntent is not yet Git-tracked. */
function workspace(): Workspace {
	const work = realpathSync(mkdtempSync(join(tmpdir(), "imm-e2e-initiative-")));
	const [repo, home, tmp] = ["repo", "home", "tmp"].map((name) => join(work, name));
	for (const dir of [repo, home, tmp]) mkdirSync(dir);
	const git = (...argv: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=e2e", "-c", "user.email=e2e@example.com", ...argv], { encoding: "utf8" });
	const verification = JSON.stringify({ contract: "assurance_kernel/verification_descriptor/v2", command: { executable: "bun", argv: ["-e", "process.exit(0)"], cwd: ".", timeout_ms: 60_000, max_output_bytes: 4096 }, environment: { prepare: null, writable_paths: [] } });
	const intent = (taskId: string, goal: string, scope: string) =>
		JSON.stringify({ contract: "assurance_kernel/task_intent/v1", task_id: taskId, owner: "user", goal, acceptance: [{ id: "A1", assertion: "A1 holds", verification }], scope_hint: [scope], risk: "routine", revision: 1 }, null, 2) + "\n";
	mkdirSync(join(repo, "docs/plans"), { recursive: true });
	mkdirSync(join(repo, "docs/initiatives"), { recursive: true });
	writeFileSync(join(repo, ".gitignore"), ".imm/state/\n");
	writeFileSync(join(repo, "a.txt"), "base-a\n");
	writeFileSync(join(repo, "b.txt"), "base-b\n");
	writeFileSync(join(repo, `docs/plans/${SLICE_A}.intent.json`), intent(SLICE_A, "Deliver Slice A", "a.txt"));
	writeFileSync(join(repo, INTENT_B), intent(SLICE_B, "Deliver Slice B", "b.txt"));
	writeFileSync(join(repo, `docs/initiatives/${SLUG}.md`), `# ${SLUG}\n\n## S1: Slice A\nTasks:\n- ${SLICE_A}\n\n## S2: Slice B\nTasks:\n- ${SLICE_B}\n`);
	git("init", "-q", "-b", "main");
	git("add", "-A");
	git("rm", "-q", "--cached", INTENT_B);
	git("commit", "-qm", "base");

	const env = { ...baseEnv(), HOME: home, TMPDIR: tmp };
	const clients: McpClient[] = [];
	let sessions = 0;
	return {
		repo,
		env,
		git,
		kernelStatus: () => JSON.parse(execFileSync(join(install.binDir, "imm-kernel"), ["status", "--json"], { cwd: repo, env, encoding: "utf8" })),
		async open() {
			const client = await new McpClient({ pluginDir: install.claudePluginDir, cwd: repo, env, session: `e2e-parent-${++sessions}`, hostVersion: loadHostPins().claude.pinned }).start();
			clients.push(client);
			// The drive entry the user types.
			await client.hook({ hook_event_name: "UserPromptSubmit", prompt: `/immune-brain:drive docs/initiatives/${SLUG}.md` });
			return client;
		},
		async cleanup() {
			await Promise.all(clients.map((client) => client.stop()));
			rmSync(work, { recursive: true, force: true });
		},
	};
}

describe("initiative", () => {
	test("an untracked later-Slice TaskIntent refuses before enrollment; once tracked, entry-authorized drive runs both Slices with zero popups past an unrecognized .imm/state entry", async () => {
		const ws = workspace();
		try {
			// 1) Slice B's TaskIntent is untracked: the run halts before any native gate, names the
			//    path to commit, and writes no claim or Initiative state.
			const first = await ws.open();
			const refused = await first.call("enroll", { initiative_slug: SLUG });
			expect(refused).toMatchObject({ state: "halted", halt_reason: "enrollment_refused", halted_task_id: SLICE_B });
			expect(String(refused.detail)).toContain(INTENT_B);
			expect(String(refused.detail)).toContain("git add or commit");
			expect(first.elicitations).toBe(0);
			expect(existsSync(join(ws.repo, SERIAL_STATE))).toBe(false);
			expect(ws.kernelStatus().kernel.claim).toBeNull();

			// 2) The user commits it and re-enters drive. A file the Kernel does not own sits in
			//    .imm/state; it is reported, never a reason to stop.
			ws.git("add", INTENT_B);
			ws.git("commit", "-qm", "track Slice B intent");
			const parent = await ws.open();
			const enrolledA = await parent.call("enroll", { initiative_slug: SLUG });
			expect(enrolledA).toMatchObject({ state: "enrolled", task_id: SLICE_A });
			expect(parent.elicitations).toBe(0);
			expect(existsSync(join(ws.repo, SERIAL_STATE))).toBe(true);
			writeFileSync(join(ws.repo, UNRECOGNIZED), "not Kernel state\n");

			const layout = ws.kernelStatus().layout;
			expect(layout.layout).toBe("ready");
			expect(layout.unrecognized_paths).toEqual([UNRECOGNIZED]);

			writeFileSync(join(ws.repo, "a.txt"), "delivered-a\n");
			ws.git("add", "a.txt");
			// The Kernel's QA scan can time out on a loaded host; its own recovery is to call again.
			let advancedA = await parent.call("advance_assurance", { task_id: SLICE_A });
			for (let attempt = 1; attempt < 3 && advancedA.state === "failed" && advancedA.environment_failure === true; attempt++) {
				advancedA = await parent.call("advance_assurance", { task_id: SLICE_A });
			}
			expect(advancedA.state).toBe("completed");

			// 3) Slice B enrolls under the same entry authorization: still zero confirmation popups.
			const enrolledB = await parent.call("enroll", { initiative_slug: SLUG });
			expect(enrolledB).toMatchObject({ state: "enrolled", task_id: SLICE_B });
			expect(parent.elicitations).toBe(0);
			expect(ws.kernelStatus().kernel.claim).toMatchObject({ task_id: SLICE_B });
		} finally {
			await ws.cleanup();
		}
	}, 600_000);
});
