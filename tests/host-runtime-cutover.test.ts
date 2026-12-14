import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = resolve(REPO_ROOT, "plugins/immune-brain");
const TS_RUNTIME = resolve(PLUGIN_ROOT, "runtime/v4_runtime.ts");
const PI_FACING_CONTRACTS = [
	"README.md",
	"docs/user_manual.md",
	"plugins/immune-brain/dist/drive.md",
];

/** Production host runtime paths that must not contain python3 startup. */
const PRODUCTION_PATHS = [
	"plugins/immune-brain/runtime/v4_runtime.ts",
	"mise.toml",
];

const BIN_DIR = resolve(PLUGIN_ROOT, "bin");

describe("host runtime cutover", () => {
	it("production paths do not contain python3 runtime startup references", () => {
		const violations: string[] = [];
		for (const rel of PRODUCTION_PATHS) {
			const content = readFileSync(resolve(REPO_ROOT, rel), "utf-8");
			// Match python3 as a command invocation, not inside strings/comments about Python reference
			if (/["']python3["']|\bpython3\s+\S*immune_brain_runtime/.test(content)) {
				violations.push(rel);
			}
		}
		expect(violations).toEqual([]);
	});

	it("bin wrappers use bun and the TypeScript runtime, not python3", () => {
		const wrappers = readdirSync(BIN_DIR).filter(
			(f) => f.startsWith("imm-") && f !== "imm-pr-diag",
		);
		expect(wrappers.length).toBeGreaterThan(0);
		for (const w of wrappers) {
			const content = readFileSync(resolve(BIN_DIR, w), "utf-8");
			if (w === "imm-node") {
				expect(content).toContain("find_node");
				expect(content).toContain('exec "$NODE_BIN"');
				expect(content).not.toContain("runtime/v4_runtime.ts");
				expect(content).not.toMatch(/\bpython3\b/);
				continue;
			}
			expect(content).toMatch(/exec (?:"\$BUN_BIN"|bun)\s/);
			expect(content).toContain("runtime/v4_runtime.ts");
			expect(content).not.toMatch(/\bpython3\b/);
		}
	});

	it("retired MCP launcher remains absent while the Claude plugin stdio server is the Host adapter", () => {
		expect(existsSync(resolve(PLUGIN_ROOT, "runtime/mcp-launcher.ts"))).toBe(false);
		expect(existsSync(resolve(PLUGIN_ROOT, ".mcp.json"))).toBe(true);
		expect(existsSync(resolve(PLUGIN_ROOT, "runtime/claude/mcp_server.ts"))).toBe(true);
	});

	it("list-commands returns the single imm-kernel CLI command manifest", () => {
		const result = spawnSync("bun", [TS_RUNTIME, "list-commands", "--json"], {
			encoding: "utf-8",
			cwd: REPO_ROOT,
		});
		expect(result.status).toBe(0);
		const commands = JSON.parse(result.stdout).commands;
		expect(commands.map((command: any) => command.name)).toEqual(["imm-kernel"]);
		const kernel = commands.find(
			(command: any) => command.name === "imm-kernel",
		);
		expect(kernel).toMatchObject({ json_output: true });
		expect(kernel.description).toContain("Kernel");
		expect(JSON.stringify(commands)).not.toContain("tools/list");
		expect(JSON.stringify(commands)).not.toContain("mcpServers");
	});

	it("bin imm-kernel routing-status runs via the v4 runtime and retired imm-plan is absent", () => {
		expect(existsSync(resolve(BIN_DIR, "imm-plan"))).toBe(false);
		const wrapper = resolve(BIN_DIR, "imm-kernel");
		const result = spawnSync(wrapper, ["routing-status", "--json"], {
			encoding: "utf-8",
			cwd: REPO_ROOT,
		});
		expect(result.status).toBe(0);
		const json = JSON.parse(result.stdout);
		expect(json).toHaveProperty("policy_status");
		expect(json).toHaveProperty("ownership");
	});

	it("retired command names are absent and fall through to the generic unknown-command response", () => {
		const retired = [
			"imm-work",
			"imm-review",
			"imm-autowork",
			"imm-heal",
			"imm-migrate",
			"imm-finish",
			"imm-check-child-output",
			"imm-retire-stale-wrapper",
			"imm-retired",
		];
		for (const name of retired)
			expect(existsSync(resolve(BIN_DIR, name))).toBe(false);
		const result = spawnSync("bun", [TS_RUNTIME, "cli", "imm-work", "status", "--json"], {
			encoding: "utf-8",
			cwd: REPO_ROOT,
		});
		expect(result.status).toBe(2);
		expect(result.stderr).toContain("Unknown Immune-Brain v4 command: imm-work");
	});

	it("documents host runtime and Pi package installation without leaking unavailable task tools", () => {
		const offenders: string[] = [];
		for (const rel of PI_FACING_CONTRACTS) {
			const content = readFileSync(resolve(REPO_ROOT, rel), "utf-8");
			if (/TaskUpdate|TaskCreate/.test(content)) offenders.push(rel);
		}
		expect(offenders).toEqual([]);

		const readme = readFileSync(resolve(REPO_ROOT, "README.md"), "utf-8");
		expect(readme).toContain("Pi, Claude Code, and Antigravity (`plugins/immune-brain-antigravity/`) are the supported hosts");
		expect(readme).toContain(
			"Pi discovers Skills and extensions from `package.json`",
		);
		expect(readme).toContain("No extra server config is needed");
		expect(readme).toContain("plugins/immune-brain/bin/imm-kernel");
	});

	it("documents Pi advisory dispatch through foreground Agent calls", () => {
		const protocolPaths = [
			"docs/reference/subagent-dispatch-protocol.md",
			"plugins/immune-brain/dist/docs/reference/subagent-dispatch-protocol.md",
		];
		for (const rel of protocolPaths) {
			const content = readFileSync(resolve(REPO_ROOT, rel), "utf-8");
			expect(content).toContain("## Pi Agent Invocation");
			expect(content).toContain('subagent_type: "general-purpose"');
			expect(content).toContain("run_in_background: false");
			expect(content).toContain("direct terminal result");
			expect(content).toContain("one child at a time");
			expect(content).toContain("has no `readonly` parameter");
			expect(content).toContain("structured verdict");
			expect(content).toContain('standalone code review (`review-changes`) uses `subagent_type: "Review"`');
			expect(content).toContain("`PI_VERIFIER_AGENT`");
			expect(content).not.toContain('Kernel findings verification uses `subagent_type: "Review"`');
		}

		const config = readFileSync(
			resolve(REPO_ROOT, "docs/reference/immune-brain-config.md"),
			"utf-8",
		);
		expect(config).toContain("Pi `Agent`");
	});
});
