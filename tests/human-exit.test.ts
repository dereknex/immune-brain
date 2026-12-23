// ADR 0045: the user can always leave a run. Every stop entry settles in every
// workspace scene; the Pi entry runs the same scenes in pi-canary-work-extension.test.ts.

import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AntigravityRuntime } from "../plugins/immune-brain/runtime/antigravity/kernel_ports";
import { needsUserToUnblock } from "../plugins/immune-brain/runtime/assurance/human_exit";
import { readStopTarget, stopRun } from "../plugins/immune-brain/runtime/assurance/run_exit";
import { ClaudeRuntime } from "../plugins/immune-brain/runtime/claude/kernel_ports";
import { createMcpRuntime, handleJsonRpc } from "../plugins/immune-brain/runtime/claude/mcp_server";
import { runKernelReleaseCommand, type ReleaseTerminal } from "../plugins/immune-brain/runtime/commands/kernel_command";
import { readBackendClaim } from "../plugins/immune-brain/runtime/kernel/backend_claim";
import { readCommittedRecord, readTaskRecordRaw } from "../plugins/immune-brain/runtime/kernel/storage";
import { readRunRowByTask, updateRunRecord, withKernelTransaction } from "../plugins/immune-brain/runtime/kernel/sqlite_store";
import { detectSelfGrantCommand, evaluateReleaseOrigin } from "../plugins/immune-brain/runtime/kernel/worktree_delegation";
import { runKernelCli } from "../plugins/immune-brain/runtime/v4_runtime";
import { EXIT_TASK, HUMAN_EXIT_SCENES, humanExitRoot, sceneGit } from "./helpers/human-exit-scenes";

setDefaultTimeout(60_000);

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
async function enrolled(): Promise<string> {
	const root = await humanExitRoot();
	roots.push(root);
	return root;
}

const USER_ORIGIN = { inProcessAgent: null, agentEnvVars: [], ancestors: [] } as unknown as ReturnType<ReleaseTerminal["origin"]>;
const terminal = (answer: string | (() => string), overrides: Partial<ReleaseTerminal> = {}): ReleaseTerminal => ({
	interactive: true,
	ask: async () => (typeof answer === "string" ? answer : answer()),
	origin: () => USER_ORIGIN,
	...overrides,
});
const meta = { sessionId: "s", toolCallId: "stop", taskId: EXIT_TASK };
const accept = async () => ({ decision: "accept" as const, requestId: "nested-stop" });

const ENTRIES: Record<string, (root: string) => Promise<unknown>> = {
	"Claude stop": (root) => new ClaudeRuntime({ cwd: root, env: { CLAUDE_CODE_VERSION: "2.1.236" }, interactive: true, requestConfirmation: accept })
		.authorize(EXIT_TASK, "stop", meta, {}),
	"Antigravity stop": (root) => new AntigravityRuntime({ cwd: root, env: { ANTIGRAVITY_VERSION: "0.2.0" }, interactive: true, requestConfirmation: accept })
		.authorize(EXIT_TASK, "stop", meta, {}),
	"opt-in external stop": async (root) => {
		const result = await runKernelCli(["approve", EXIT_TASK, "--stop", "user exit", "--json"], root);
		if (result.returncode !== 0) throw new Error(result.stdout + result.stderr);
	},
	"terminal release": async (root) => {
		const result = await runKernelReleaseCommand([EXIT_TASK], root, terminal(EXIT_TASK));
		if (result.returncode !== 0) throw new Error(result.stdout + result.stderr);
	},
};

describe("every stop entry settles in every workspace scene", () => {
	for (const [entry, stop] of Object.entries(ENTRIES)) for (const scene of HUMAN_EXIT_SCENES)
		test(`${entry}: ${scene.name}`, async () => {
			const root = await enrolled();
			scene.arrange(root);
			const head = sceneGit(root, "rev-parse", "HEAD");
			const indexBefore = sceneGit(root, "diff", "--cached", "--name-status");
			const code = () => ["src/task.ts", "outside.ts"].map((path) => readFileSync(join(root, path), "utf8"));
			const before = code();
			await stop(root);
			expect(readBackendClaim(root)).toBeNull();
			const settled = readCommittedRecord(root, EXIT_TASK)!.record;
			expect(settled.lifecycle).toBe("stopped");
			const detail = settled.history.at(-1)!.reason;
			if (scene.recorded) expect(detail).toMatch(scene.recorded);
			else expect(detail).not.toContain("workspace_exception");
			expect(sceneGit(root, "rev-parse", "HEAD")).toBe(head);
			expect(sceneGit(root, "diff", "--cached", "--name-status")).toBe(indexBefore);
			expect(code()).toEqual(before);
		});
});

describe("a stop is still the user's, for exactly the confirmed run", () => {
	test("a record that moved after confirmation is refused", async () => {
		const root = await enrolled();
		const target = readStopTarget(root, EXIT_TASK);
		withKernelTransaction(root, (db) => {
			const run = readRunRowByTask(db, EXIT_TASK)!;
			const record = JSON.parse(run.record_json);
			record.artifact_state = "frozen";
			updateRunRecord(db, run.run_id, run.revision, `${JSON.stringify(record, null, 2)}\n`, new Date().toISOString());
		});
		expect(() => stopRun(root, target, { reason: "r", actor_id: "user", confirmation_ref: "c" })).toThrow(/changed after confirmation/);
		expect(readTaskRecordRaw(root, EXIT_TASK).record?.lifecycle).toBe("active");
	});

	test("a declined native gate leaves a broken workspace's run active", async () => {
		const root = await enrolled();
		writeFileSync(join(root, "outside.ts"), "base\n");
		const runtime = new ClaudeRuntime({ cwd: root, env: { CLAUDE_CODE_VERSION: "2.1.236" }, interactive: true,
			requestConfirmation: async () => ({ decision: "deny", reason: "no" }) });
		await expect(runtime.authorize(EXIT_TASK, "stop", meta, {})).rejects.toThrow();
		expect(readTaskRecordRaw(root, EXIT_TASK).record?.lifecycle).toBe("active");
	});
});

describe("a refusal names the exit", () => {
	test("an MCP call refused by the workspace carries human_exit while the run is active, and not after", async () => {
		const root = await enrolled();
		writeFileSync(join(root, "outside.ts"), "base\n");
		const mcp = createMcpRuntime({ cwd: root, env: { CLAUDE_CODE_VERSION: "2.1.236" } });
		await handleJsonRpc({ jsonrpc: "2.0", id: 0, method: "initialize",
			params: { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code", version: "2.1.236" }, capabilities: { elicitation: {} } } }, mcp);
		const advance = () => handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "tools/call",
			params: { name: "advance_assurance", arguments: { task_id: EXIT_TASK }, _meta: { "claudecode/toolUseId": "t" } } }, mcp);
		const refused = JSON.stringify(await advance());
		expect(refused).toContain("baseline_dirt_modified");
		expect(refused).toContain("human_exit");
		expect(refused).toContain(`release ${EXIT_TASK}`);
		await ENTRIES["terminal release"](root);
		expect(JSON.stringify(await advance())).not.toContain("human_exit");
	});
});

describe("terminal release", () => {
	const refused: Array<[string, string[], ReleaseTerminal, string]> = [
		["a mistyped task id", [EXIT_TASK], terminal("yes"), "release_not_confirmed"],
		["no terminal", [EXIT_TASK], terminal(EXIT_TASK, { interactive: false }), "terminal_required"],
		["an agent session", [EXIT_TASK], terminal(EXIT_TASK, { origin: () => ({ ...USER_ORIGIN, agentEnvVars: ["CLAUDECODE"] }) }), "agent_release_refused"],
		["another task", ["other-task"], terminal("other-task"), "release_rejected"],
		["an unknown flag", [EXIT_TASK, "--yes"], terminal(EXIT_TASK), "invalid_command"],
	];
	for (const [name, args, tty, code] of refused)
		test(`refuses ${name}`, async () => {
			const root = await enrolled();
			const result = await runKernelReleaseCommand(args, root, tty);
			expect(result.returncode).not.toBe(0);
			expect(result.stdout + result.stderr).toContain(code);
			expect(readTaskRecordRaw(root, EXIT_TASK).record?.lifecycle).toBe("active");
		});

	test("needs no external_approval opt-in", async () => {
		const root = await enrolled();
		writeFileSync(join(root, ".imm/config.json"), JSON.stringify({ contract: "immune_brain/project_config/v2" }));
		expect((await runKernelReleaseCommand([EXIT_TASK, "--reason", "done by hand"], root, terminal(EXIT_TASK))).returncode).toBe(0);
		expect(readCommittedRecord(root, EXIT_TASK)!.record.history.at(-1)!.reason).toContain("done by hand");
	});

	test("an unidentified origin is not refused, and an agent's shell command is", () => {
		expect(evaluateReleaseOrigin(USER_ORIGIN).authorized).toBe(true);
		expect(detectSelfGrantCommand(`plugins/immune-brain/bin/imm-kernel release ${EXIT_TASK}`)).toContain("agent_release_refused");
	});

	test("needsUserToUnblock matches refusal codes rather than filenames", () => {
		expect(needsUserToUnblock("baseline_dirt_modified: outside.ts")).toBe(true);
		expect(needsUserToUnblock("enrollment baseline is unreadable")).toBe(true);
		expect(needsUserToUnblock("task delivery contains paths outside the authorization envelope: x/baseline_dirt_modified.ts")).toBe(false);
	});

	test("approve --stop reports audit_dir: null and follow_up_warnings when git export fails", async () => {
		const root = await enrolled();
		writeFileSync(join(root, ".imm/config.json"), JSON.stringify({
			contract: "immune_brain/project_config/v2",
			external_approval: true,
			audit_export: "git",
		}));
		writeFileSync(join(root, ".imm/audit"), "not a directory\n");
		const result = await runKernelCli(["approve", EXIT_TASK, "--stop", "operator halt", "--json"], root);
		expect(result.returncode).toBe(0);
		const json = JSON.parse(result.stdout);
		expect(json.lifecycle).toBe("stopped");
		expect(json.audit_dir).toBeNull();
		expect(json.follow_up_warnings?.join(" ")).toContain(".imm/audit");
	});
});
