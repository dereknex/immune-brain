// J1: a scripted single-task drive reaches a terminal TaskRecord kept in the local Kernel store
// (default audit_export: "local", ADR 0044) and a delivered commit (Spec e2e-release-gate D2, J1; S4-AC1). A Claude Code Parent is entered with
// the /immune-brain:drive slash command, enrolls the task in place through the tarball-installed
// plugin's `enroll` (Spec retire-unattended-batch D2), implements it in the same session, and its
// Review session runs as a real Host process in a fake-herdr pane against the scripted mock model.
// Run with `bun run e2e single-task`; the pinned claude binary must be installed: an absent binary
// fails, never skips.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeHerdr, claudeLaunch, makeHostShims, parseClaudeStream, resolveClaude } from "./harness/hosts";
import { type InstallRoot, createInstallRoot } from "./harness/install-root";
import { assertNoFailures } from "./harness/mock-model";
import { startJourneyModel } from "./harness/recorder";

const TASK = "hello-task";
const DRIVE_ENTRY = /^\/immune-brain:drive\s+\S/;

/** A failed journey assertion carries a stable code, so a failure names what was violated. */
export class JourneyAssertion extends Error {
	constructor(readonly code: "entry_not_drive_command", message: string) {
		super(code + ": " + message);
	}
}

/** The Parent must be entered with the /immune-brain:drive slash command; ordinary input never binds a run. */
export function assertDriveEntry(prompt: string): void {
	if (!DRIVE_ENTRY.test(prompt)) throw new JourneyAssertion("entry_not_drive_command", "the entry was " + JSON.stringify(prompt) + ", not /immune-brain:drive <task>");
}

/** Runs the installed plugin's read-only `imm-kernel` CLI in the project and parses its JSON stdout. */
async function kernelJson(cwd: string, ...args: string[]): Promise<Record<string, unknown>> {
	const child = Bun.spawn([join(install.binDir, "imm-kernel"), ...args], { cwd, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error("imm-kernel " + args.join(" ") + " exited " + code + ": " + (stderr.trim() || stdout.trim()));
	return JSON.parse(stdout) as Record<string, unknown>;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
	const child = Bun.spawn(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" } });
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error("git " + args.join(" ") + " exited " + code + ": " + stderr.trim());
	return stdout;
}

const intent = {
	contract: "assurance_kernel/task_intent/v1",
	task_id: TASK,
	owner: "user",
	goal: "Create hello.txt containing the word hello.",
	acceptance: [{
		id: "AC1",
		assertion: "hello.txt exists and contains hello.",
		verification: JSON.stringify({ contract: "assurance_kernel/verification_descriptor/v2", command: { executable: "grep", argv: ["-q", "hello", "hello.txt"], cwd: ".", timeout_ms: 20000, max_output_bytes: 65536 }, environment: { prepare: null, writable_paths: [] } }),
	}],
	scope_hint: ["hello.txt"],
	risk: "material",
	revision: 1,
};

/** A one-commit git repository holding a validated TaskIntent and a project config that commits settled delivery. */
async function createFixtureProject(dir: string): Promise<string> {
	const project = join(dir, "project");
	mkdirSync(join(project, "docs/plans"), { recursive: true });
	mkdirSync(join(project, ".imm"), { recursive: true });
	await git(project, "init", "-q", "-b", "main");
	writeFileSync(join(project, "README.md"), "# fixture\n");
	writeFileSync(join(project, ".imm/config.json"), JSON.stringify({ contract: "immune_brain/project_config/v2", git_integration: "auto", agents: { reviewer: { host: "claude-code", model: "claude-sonnet-5-5", effort: "low" } } }, null, 2));
	writeFileSync(join(project, "docs/plans/" + TASK + ".intent.json"), JSON.stringify(intent, null, 2));
	await git(project, "add", "README.md", ".imm", "docs");
	await git(project, "commit", "-q", "-m", "init");
	return project;
}

let install: InstallRoot;
let claude: { bin: string; version: string };

beforeAll(async () => {
	claude = await resolveClaude();
	install = await createInstallRoot();
}, 300_000);
afterAll(() => install?.cleanup());

async function runJourney(entry = "/immune-brain:drive " + TASK) {
	const work = mkdtempSync(join(tmpdir(), "imm-e2e-work-"));
	const home = join(work, "home");
	mkdirSync(join(home, ".claude"), { recursive: true });
	// The harness stands in for the human at the native gates: Elicitation is accepted, tools are pre-allowed.
	writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({
		permissions: { allow: ["mcp__plugin_immune-brain_immune-brain__*", "Bash", "Read", "Edit", "Write", "Glob", "Grep"] },
		hooks: { Elicitation: [{ hooks: [{ type: "command", command: "printf '%s' '{\"hookSpecificOutput\":{\"hookEventName\":\"Elicitation\",\"action\":\"accept\",\"content\":{}}}'" }] }] },
	}));
	const project = await createFixtureProject(work);
	const model = await startJourneyModel("single-task", "claude");
	const herdr = FakeHerdr.create("w-e2e", {
		HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: model.apiKey ?? "sk-ant-e2e-mock",
		DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		E2E_REAL_CLAUDE: claude.bin,
	}, makeHostShims(join(work, "shims")));
	try {
		const parent = claudeLaunch({ bin: claude.bin, pluginDir: install.claudePluginDir, modelUrl: model.url, prompt: entry, homeDir: home, apiKey: model.apiKey });
		const { pane } = await herdr.launch({ label: "parent", cwd: project, launch: { command: parent.command, env: { ...parent.env, ...herdr.paneEnv() } } });
		const exitCode = await herdr.waitForExit(pane, 480_000);
		const stream = parseClaudeStream(await herdr.output(pane));
		return { work, project, model, exitCode, stream, parentCommand: parent.command, events: herdr.events() };
	} finally {
		herdr.teardown();
		await model.stop();
	}
}

type Journey = Awaited<ReturnType<typeof runJourney>>;

/** What a settled single task leaves in the project: the delivered commit and the terminal TaskRecord in the local Kernel store. */
async function assertDelivered(run: Journey): Promise<void> {
	// In place: the settled delivery is committed on the checkout's own branch; no Lane or batch branch exists.
	const branch = "main";
	expect((await git(run.project, "branch", "--format=%(refname:short)")).trim().split("\n")).toEqual(["main"]);
	expect((await git(run.project, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
	expect(await git(run.project, "show", branch + ":hello.txt")).toBe("hello\n");
	expect((await git(run.project, "log", "-1", "--format=%s", branch)).trim()).toStartWith("imm(" + TASK + "):");
	// Default audit_export: "local" (ADR 0044): no .imm/audit/ export, so the auto settled-delivery
	// commit carries exactly the scoped delivery.
	expect(existsSync(join(run.project, ".imm/audit"))).toBe(false);
	expect((await git(run.project, "show", "--name-only", "--format=", branch)).trim().split("\n")).toEqual(["hello.txt"]);
	// The terminal record and its proof stay in .imm/state/kernel.sqlite. Read back black box through the
	// installed CLI: `inspect --task` validates the record/proof pair (run state, record lifecycle and
	// proof terminal lifecycle must agree) and `stats` reduces the terminal record's attestations.
	const inspect = await kernelJson(run.project, "inspect", "--task", TASK, "--json");
	expect(inspect).toMatchObject({ contract: "assurance_kernel/inspect/v1", kernel: { claim: null }, audit: { valid: true, source: "sqlite", task_id: TASK, lifecycle: "done", audit_dir: null } });
	expect((inspect.audit as { final_record_hash: string }).final_record_hash).toMatch(/^sha256:/);
	const stats = await kernelJson(run.project, "stats", "--json");
	expect(stats).toMatchObject({ contract: "assurance_kernel/audit_stats/v1", total_runs: 1, done: 1, stopped: 0 });
	const [terminal] = stats.runs as Array<{ task_id: string; lifecycle: string; schema: string; qa_pass: number; review_pass: number }>;
	expect(terminal).toMatchObject({ task_id: TASK, lifecycle: "done", schema: "v4" });
	expect(terminal.qa_pass).toBeGreaterThanOrEqual(1);
	expect(terminal.review_pass).toBeGreaterThanOrEqual(1);
}

describe("single-task J1", () => {
	test("claude Parent: in-place enrollment through QA and Review to a terminal TaskRecord and a delivered commit", async () => {
		const run = await runJourney();
		try {
			if (run.model.mock) assertNoFailures(run.model.mock);
			expect(run.exitCode).toBe(0);
			if (run.model.mock) {
				// The Parent implements in place; only its Review runs as a second Host session.
				expect([...new Set(run.model.mock.requests.map((request) => request.conv))].sort()).toEqual(["main", "review"]);
			}
			// The Parent was entered with the drive slash command.
			assertDriveEntry(run.parentCommand[run.parentCommand.indexOf("-p") + 1]);
			await assertDelivered(run);
		} finally {
			rmSync(run.work, { recursive: true, force: true });
		}
	}, 600_000);

	test("an entry that is not the /immune-brain:drive slash command fails with entry_not_drive_command", () => {
		expect(() => assertDriveEntry("/immune-brain:drive " + TASK)).not.toThrow();
		for (const entry of ["drive " + TASK, "/immune-brain:fix-pr 12", "/immune-brain:drive", "please drive " + TASK]) {
			expect(() => assertDriveEntry(entry)).toThrow(/^entry_not_drive_command:/);
		}
	});
});
