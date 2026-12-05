import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, cpSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { authorityReviewSkillDrift, buildClaudePlugin, checkClaudePlugin, generateAuthorityReviewSkill, readonlyRoleDefinitionDrift, reviewerDefinitionDrift } from "../scripts/build-claude-plugin";
import {
	INTERNAL_ROLE_PROMPTS,
	STATIC_REVIEW_RULES,
	currentReviewContractHash,
} from "../plugins/immune-brain/runtime/role_prompt_bridge";
import {
	CLAUDE_READONLY_ROLE_AGENTS,
	CLAUDE_READONLY_ROLES,
	CLAUDE_READONLY_TOOLS,
	CLAUDE_HOST_PROVIDED_ROLE_AGENTS,
} from "../plugins/immune-brain/runtime/claude/role_agents";
import { buildLoopRoleDispatch, loopRoleSubagentFor } from "../plugins/immune-brain/runtime/loop_contract";
import { stampPluginManifest, validateManifests } from "../scripts/plugin_versioning";
import { MIN_CLAUDE_CODE_VERSION, probeHost } from "../plugins/immune-brain/runtime/claude/capability";
import { PLUGIN_VERSION } from "../plugins/immune-brain/runtime/plugin_version";
import { handleJsonRpc, listMcpTools } from "../plugins/immune-brain/runtime/claude/mcp_server";
import { publicSkillNames } from "./helpers/public-skills";

const ROOT = resolve(import.meta.dir, "..");
const PLUGIN_ROOT = resolve(ROOT, "plugins/immune-brain");
const REQUIRED = [
  ".claude-plugin/marketplace.json",
  "plugins/immune-brain/.claude-plugin/plugin.json",
  "plugins/immune-brain/.mcp.json",
  "plugins/immune-brain/hooks/hooks.json",
  "plugins/immune-brain/agents/immune-brain-review-verifier.md",
];
const REJECTED = [
  ".cursor-plugin",
  "plugins/immune-brain/.codex-plugin",
  "plugins/immune-brain/.cursor-plugin",
  "plugins/immune-brain/.opencode-plugin",
];
const SKILLS = publicSkillNames();

/** The marketplace plugin source must be the git-subdir form pinned to the promoted `stable` branch. */
function stablePluginSourceViolations(source: unknown): string[] {
  if (typeof source !== "object" || source === null) return ["source must be an object, not a relative path string"];
  const record = source as Record<string, unknown>;
  const violations: string[] = [];
  if (record.source !== "git-subdir") violations.push("source must be git-subdir");
  if (record.url !== "https://github.com/dereknex/immune-brain.git") violations.push("url must be the immune-brain repository");
  if (record.path !== "plugins/immune-brain") violations.push("path must be plugins/immune-brain");
  if (record.ref !== "stable") violations.push("ref must be stable");
  return violations;
}

function withPackageFixture<T>(run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "claude-package-"));
  try {
    cpSync(join(ROOT, "package.json"), join(root, "package.json"));
    cpSync(PLUGIN_ROOT, join(root, "plugins/immune-brain"), { recursive: true });
    const antigravityManifest = "plugins/immune-brain-antigravity/.antigravity-plugin/plugin.json";
    mkdirSync(dirname(join(root, antigravityManifest)), { recursive: true });
    cpSync(join(ROOT, antigravityManifest), join(root, antigravityManifest));
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function packageInputs() {
  const files = spawnSync("git", ["ls-files", "-z", "--", "package.json", "plugins/immune-brain"], { cwd: ROOT, encoding: "utf8" });
  expect(files.status).toBe(0);
  const index = spawnSync("git", ["rev-parse", "--git-path", "index"], { cwd: ROOT, encoding: "utf8" });
  expect(index.status).toBe(0);
  const paths = files.stdout.split("\0").filter(Boolean);
  expect(paths.length).toBeGreaterThan(0);
  return [...paths, index.stdout.trim()].map(path => {
    const file = resolve(ROOT, path);
    if (!existsSync(file)) return [path, "missing", "missing"];
    return [path, statSync(file, { bigint: true }).mtimeNs.toString(), createHash("sha256").update(readFileSync(file)).digest("hex")];
  });
}

/**
 * Claude CLI 2.1.336+ adds a strict-mode warning that claude.ai's plugin
 * directory refuses files under `bin/`, while stating that Claude Code loads
 * them. This package targets Claude Code, so that single warning is tolerated
 * only when it is the sole strict warning and a non-strict validate passes;
 * any other warning or error still fails.
 */
function onlyBinPublishingWarning(output: string): boolean {
  const count = /⚠ Found (\d+) warnings?:/.exec(output);
  if (count?.[1] !== "1" || !output.includes("claude.ai refuses a plugin with files in its bin/ folder")) return false;
  const lenient = spawnSync("claude", ["plugin", "validate", PLUGIN_ROOT], { encoding: "utf8", timeout: 20000 });
  return !lenient.error && lenient.status === 0;
}

describe("claude host package", () => {
  it("ships one versioned Pi+Claude allowlist and rejects undeclared hosts", () => {
    const version = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8")).version;
    const plugin = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, ".claude-plugin/plugin.json"), "utf8"));
    expect(plugin.version).toBe(version);
    expect(validateManifests(ROOT).files).toEqual([
      "package.json",
      "plugins/immune-brain/.claude-plugin/plugin.json",
      "plugins/immune-brain-antigravity/.antigravity-plugin/plugin.json",
      "plugins/immune-brain/runtime/plugin_version.ts",
    ]);
    const missing = mkdtempSync(join(tmpdir(), "missing-plugin-"));
    try {
      writeFileSync(join(missing, "package.json"), JSON.stringify({ version: "0.0.1" }) + "\n");
      expect(() => validateManifests(missing)).toThrow(/plugin.json/);
      expect(() => stampPluginManifest(missing)).toThrow(/plugin.json/);
    } finally {
      rmSync(missing, { recursive: true, force: true });
    }
    for (const path of REQUIRED) expect({ path, exists: existsSync(resolve(ROOT, path)) }).toEqual({ path, exists: true });
    for (const path of REJECTED) expect({ path, exists: existsSync(resolve(ROOT, path)) }).toEqual({ path, exists: false });
    const mcp = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, ".mcp.json"), "utf8"));
    expect(mcp.mcpServers["immune-brain"].args[0]).toBe("${CLAUDE_PLUGIN_ROOT}/dist/claude/mcp-server.mjs");
    expect(mcp.mcpServers["immune-brain"].command).toBe("${CLAUDE_PLUGIN_ROOT}/bin/imm-node");
    expect(existsSync(resolve(PLUGIN_ROOT, "bin/imm-node"))).toBe(true);
    for (const skill of SKILLS) {
      expect(existsSync(resolve(PLUGIN_ROOT, `skills/${skill}/SKILL.md`))).toBe(true);
      expect(existsSync(resolve(PLUGIN_ROOT, `dist/${skill}.md`))).toBe(true);
    }
  });

  it("hooks.json routes the phase entry gate's tools through PreToolUse", () => {
    const manifest = JSON.parse(readFileSync(resolve(PLUGIN_ROOT, "hooks/hooks.json"), "utf8")) as {
      hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]>;
    };
    const HOOK = '"${CLAUDE_PLUGIN_ROOT}/bin/imm-node" "${CLAUDE_PLUGIN_ROOT}/dist/claude/mcp-server.mjs" --hook';
    // Claude Code matches a tool name against the whole matcher pattern.
    const routed = (tool: string) =>
      manifest.hooks.PreToolUse.some(
        (entry) =>
          entry.matcher !== undefined &&
          new RegExp(`^(?:${entry.matcher})$`).test(tool) &&
          entry.hooks.some((hook) => hook.type === "command" && hook.command === HOOK),
      );
    for (const tool of [
      "Skill",
      "mcp__plugin_immune-brain_immune-brain__enroll",
      "Agent",
      "mcp__plugin_immune-brain_immune-brain__status",
      "mcp__plugin_immune-brain_immune-brain__advance_assurance",
    ]) expect({ tool, routed: routed(tool) }).toEqual({ tool, routed: true });
    for (const tool of [
      "mcp__other__enroll",
      // The Lane edit guard retired with the batch (retire-unattended-batch), so file edits are not routed.
      "Edit",
      "Write",
      "Bash",
    ]) expect({ tool, routed: routed(tool) }).toEqual({ tool, routed: false });
    // The entry itself is recorded from every literal prompt.
    expect(manifest.hooks.UserPromptSubmit.some((entry) => entry.matcher === undefined && entry.hooks.some((hook) => hook.command === HOOK))).toBe(true);
  });

  it("checked-in mcp-server.mjs matches a fresh generate", () => {
    checkClaudePlugin(ROOT);
  });

  it("builds a self-contained Node stdio server and answers initialize", () => {
    const before = packageInputs();
    withPackageFixture(root => {
      const built = buildClaudePlugin(root);
      expect(existsSync(built.out)).toBe(true);
      const source = readFileSync(built.out, "utf8");
      expect(source).not.toContain("CLAUDE_PLUGIN_ROOT}/../");
      expect(source).not.toContain("Content-Length");
      const body = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } },
      });
      const child = spawnSync("node", [built.out], {
        cwd: root,
        encoding: "utf8",
        input: `${body}\n`,
        timeout: 5000,
      });
      expect(child.error).toBeUndefined();
      expect(child.stdout).toContain("claude-code");
      expect(child.stdout).toContain("tools");

      // Rejects malformed JSON with -32700 Parse error
      const parseErr = spawnSync("node", [built.out], {
        cwd: root,
        encoding: "utf8",
        input: "not json\n",
        timeout: 5000,
      });
      expect(parseErr.stdout).toContain("-32700");

      // Rejects non-object JSON with -32600 Invalid Request
      const nonObj = spawnSync("node", [built.out], {
        cwd: root,
        encoding: "utf8",
        input: "null\n42\n",
        timeout: 5000,
      });
      expect(nonObj.stdout).toContain("-32600");

      // Rejects missing or wrong jsonrpc version
      const wrongRpc = spawnSync("node", [built.out], {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify({ id: 1, method: "tools/list" }) + "\n" + JSON.stringify({ jsonrpc: "1.0", id: 2, method: "tools/list" }) + "\n",
        timeout: 5000,
      });
      expect(wrongRpc.stdout).toContain("-32600");

      // Rejects invalid id types (e.g. object or boolean)
      const invalidId = spawnSync("node", [built.out], {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify({ jsonrpc: "2.0", id: { bad: true }, method: "tools/list" }) + "\n",
        timeout: 5000,
      });
      expect(invalidId.stdout).toContain("-32600");

      // Rejects notification-form tools/call (no id)
      const notifyCall = spawnSync("node", [built.out], {
        cwd: root,
        encoding: "utf8",
        input: JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "status" } }) + "\n",
        timeout: 5000,
      });
      expect(notifyCall.stdout).toContain("-32600");
    });
    expect(packageInputs()).toEqual(before);
  });
  it.each([
    "plugins/immune-brain/agents/immune-brain-review-verifier.md",
    "plugins/immune-brain/dist/claude/mcp-server.mjs",
  ])("preserves %s drift before and after an independent build", output => {
    const before = packageInputs();
    withPackageFixture(drifted => {
      const file = join(drifted, output);
      const drift = `drift\n${readFileSync(file, "utf8")}`;
      writeFileSync(file, drift);
      expect(() => checkClaudePlugin(drifted)).toThrow(/drifted/);
      withPackageFixture(independent => buildClaudePlugin(independent));
      expect(() => checkClaudePlugin(drifted)).toThrow(/drifted/);
      expect(readFileSync(file, "utf8")).toBe(drift);
    });
    expect(packageInputs()).toEqual(before);
  });

  it.each([false, true])("cleans its disposable package tree when callback throws: %s", fail => {
    let fixture = "";
    const run = () => withPackageFixture(root => {
      fixture = root;
      expect(existsSync(join(root, "package.json"))).toBe(true);
      if (fail) throw new Error("fixture failure control");
    });
    if (fail) expect(run).toThrow("fixture failure control");
    else run();
    expect(fixture).not.toBe("");
    expect(existsSync(fixture)).toBe(false);
    expect(existsSync(join(ROOT, "package.json"))).toBe(true);
  });

  it("keeps Pi package installation and lists privileged MCP tools", async () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    expect(manifest.pi).toEqual({
      skills: ["./plugins/immune-brain/skills"],
      extensions: ["./plugins/immune-brain/.pi-extension"],
    });
    expect(manifest.files).toContain(".claude-plugin");
    expect(manifest.files).toContain("plugins/immune-brain/.pi-extension");
    expect(manifest.files).toContain("plugins/immune-brain/runtime/claude");
    expect(manifest.files).toContain("plugins/immune-brain/runtime/plugin_version.ts");
    expect(manifest.scripts["changeset:version"]).toContain("build-claude-plugin.ts");
    expect(manifest.scripts["changeset:publish"]).toBe("bun run verify:release && changeset publish --tag next");
    expect(listMcpTools().map((tool) => tool.name)).toEqual([
      "status",
      "advance_assurance",
      "submit_review",
      "submit_verification",
      "enroll",
      "request_authorization",
      "revise_intent",
      "approve_breaking_intent_revision",
      "stop",
      "repair_authority_state",
      "resolve_finding",
      "refute_finding",
      // Spec review-receipt-mcp-submission D4: appended after every pre-existing Tool.
      "submit_session_result",
    ]);
    const tools = listMcpTools();
    const revise = tools.find((tool) => tool.name === "revise_intent")!;
    const approveRev = tools.find((tool) => tool.name === "approve_breaking_intent_revision")!;
    const submitRev = tools.find((tool) => tool.name === "submit_review")!;
    const advance = tools.find((tool) => tool.name === "advance_assurance")!;
    const enroll = tools.find((tool) => tool.name === "enroll")!;
    const statusTool = tools.find((tool) => tool.name === "status")!;
    expect((revise.inputSchema.properties.next_intent as { required: string[]; properties: Record<string, unknown> }).required).toContain("acceptance");
    expect(Object.keys((revise.inputSchema.properties.next_intent as { properties: Record<string, unknown> }).properties)).toContain("scope_hint");
    expect((approveRev.inputSchema.properties.next_intent as { required: string[] }).required).toContain("revision");
    expect((submitRev.inputSchema.properties.verdict as { required: string[]; properties: Record<string, unknown> }).required).toContain("decision");
    expect(Object.keys((submitRev.inputSchema.properties.verdict as { properties: Record<string, unknown> }).properties)).toContain("findings");
    expect(statusTool.inputSchema.required).toEqual([]);
    expect(enroll.inputSchema.required).toEqual([]);
    expect(advance.description.toLowerCase()).toContain("stage");
    expect(enroll.description.toLowerCase()).not.toContain("stage");
    const init = await handleJsonRpc({ jsonrpc: "2.0", id: 1, method: "initialize" });
    expect(init?.result).toMatchObject({
      serverInfo: {
        name: "claude-code",
        version: PLUGIN_VERSION,
        minimumHostVersion: MIN_CLAUDE_CODE_VERSION,
      },
    });
  });

  it("fails closed on unsupported Claude versions and native Windows", () => {
    expect(probeHost({ CLAUDE_CODE_VERSION: "2.1.235" }).ok).toBe(false);
    // Prerelease builds never satisfy the stable minimum: numeric-only
    // comparison must not accept 2.1.236-alpha as 2.1.236.
    expect(probeHost({ CLAUDE_CODE_VERSION: "2.1.236-alpha" }).ok).toBe(false);
    expect(probeHost({ CLAUDE_CODE_VERSION: "2.1.236+build.1" }).ok).toBe(false);
    expect(probeHost({ CLAUDE_CODE_VERSION: MIN_CLAUDE_CODE_VERSION }, "win32").ok).toBe(false);
    expect(probeHost({ CLAUDE_CODE_VERSION: MIN_CLAUDE_CODE_VERSION }, "linux").ok).toBe(true);
    expect(probeHost({ CLAUDE_CODE_VERSION: MIN_CLAUDE_CODE_VERSION }, "darwin").ok).toBe(true);
  });

  it("optionally validates the plugin with the installed Claude CLI", () => {
    const claude = spawnSync("claude", ["plugin", "validate", "--strict", PLUGIN_ROOT], { encoding: "utf8", timeout: 20000 });
    if (claude.error) {
      // Only an explicitly missing CLI makes the optional validation
      // skippable; timeouts and other launch failures must fail the run.
      // Node sets errno `code`; Bun reports ENOENT via the message and
      // leaves status undefined instead of null.
      const err = claude.error as NodeJS.ErrnoException;
      const missing = err.code === "ENOENT" || /Executable not found|ENOENT/.test(err.message);
      if (missing) return;
      throw claude.error;
    }
    if (claude.status === 127) return;
    if (claude.status !== 0 && !onlyBinPublishingWarning(`${claude.stdout}${claude.stderr}`)) {
      throw new Error(`claude plugin validate failed: ${claude.stderr || claude.stdout}`);
    }
  });

  it("the marketplace installs the plugin from the stable branch through git-subdir", () => {
    const marketplace = JSON.parse(readFileSync(resolve(ROOT, ".claude-plugin/marketplace.json"), "utf8"));
    const entry = marketplace.plugins.find((plugin: { name: string }) => plugin.name === "immune-brain");
    expect(stablePluginSourceViolations(entry.source)).toEqual([]);
    expect(entry.source).toEqual({
      source: "git-subdir",
      url: "https://github.com/dereknex/immune-brain.git",
      path: "plugins/immune-brain",
      ref: "stable",
    });
  });

  it("the stable source contract rejects a relative path and a git-subdir source without ref", () => {
    expect(stablePluginSourceViolations("./plugins/immune-brain")).not.toEqual([]);
    expect(
      stablePluginSourceViolations({ source: "git-subdir", url: "https://github.com/dereknex/immune-brain.git", path: "plugins/immune-brain" }),
    ).toContain("ref must be stable");
    expect(
      stablePluginSourceViolations({ source: "git-subdir", url: "https://github.com/dereknex/immune-brain.git", path: "plugins/immune-brain", ref: "main" }),
    ).toContain("ref must be stable");
  });

  it("npm pack includes the Claude plugin and keeps Pi files", () => {
    const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], { cwd: ROOT, encoding: "utf8" });
    expect(result.status).toBe(0);
    const files = JSON.parse(result.stdout)[0].files.map((file: { path: string }) => file.path);
    for (const required of [
      "package.json",
      "plugins/immune-brain/.pi-extension/imm-canary-work.ts",
      ".claude-plugin/marketplace.json",
      "plugins/immune-brain/.claude-plugin/plugin.json",
      "plugins/immune-brain/.mcp.json",
      "plugins/immune-brain/runtime/claude/mcp_server.ts",
      "plugins/immune-brain/skills/drive/SKILL.md",
    ]) expect(files).toContain(required);
    expect(files.some((path: string) => path.startsWith("tests/"))).toBe(false);
    expect(files.some((path: string) => path.startsWith(".cursor-plugin/"))).toBe(false);
    expect(files.filter((path: string) => /imm-loop|loop_daemon|decision_model|loop_interactions/.test(path))).toEqual([]);
  });

  it("the authority-review role prompt states the inspected_paths requirement and its read-before-claim rule", () => {
    const reviewer = readFileSync(resolve(PLUGIN_ROOT, "runtime/prompts/authority-review.md"), "utf8").replace(/\s+/g, " ");
    expect(reviewer).toContain("A pass verdict's approval must carry `inspected_paths`");
    expect(reviewer).toContain("A path may be listed only after its diff was read");
    expect(reviewer).toContain("deleted paths included");
    expect(reviewer).toContain("lists a path outside the change set");
    expect(reviewer).toContain("duplicates a path");
  });

  it("carries the agreed-seam coverage rule into the packaged authority-review prompt", () => {
    const definition = readFileSync(resolve(PLUGIN_ROOT, "runtime/prompts/authority-review.md"), "utf8");
    const rolePrompt = readFileSync(resolve(PLUGIN_ROOT, "runtime/prompts/code-review.md"), "utf8").trim();
    const flat = (text: string) => text.replace(/\s+/g, " ");

    expect(flat(rolePrompt)).toContain("names an agreed seam");
    // The skill is one composition of the role prompt, so the seam rule reaches
    // the CLI reviewer without being restated by hand.
    expect(flat(definition)).toContain("names an agreed seam");
  });

  it("carries the automated-scenario Then coverage rule into the packaged authority-review prompt", () => {
    const definition = readFileSync(resolve(PLUGIN_ROOT, "runtime/prompts/authority-review.md"), "utf8");
    const flat = (text: string) => text.replace(/\s+/g, " ");

    expect(flat(definition)).toContain(
      "check that the delivered tests at that acceptance's agreed seam assert the scenario's `Then`",
    );
    expect(flat(definition)).toContain(
      "A `manual` scenario, and an acceptance with no mapped scenario, produce no such finding",
    );
    // The skill is one composition of the role prompt, so this rule reaches the
    // CLI reviewer without being restated by hand.
  });

  it("ships one generated native definition per read-only Claude role", () => {
    // Exactly the three roles the acceptance names: a set equality, so adding a
    // fourth definition or dropping one fails here rather than shipping a
    // definition nothing dispatches.
    expect([...CLAUDE_READONLY_ROLES].sort()).toEqual(["advisory-reviewer", "qa", "ui-review"]);

    const WRITE_TOOLS = ["Agent", "Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", "Task", "SendMessage"];
    for (const role of CLAUDE_READONLY_ROLES) {
      const spec = CLAUDE_READONLY_ROLE_AGENTS[role];
      const path = resolve(ROOT, spec.definition);
      expect({ role, exists: existsSync(path) }).toEqual({ role, exists: true });
      const source = readFileSync(path, "utf8");

      // The body comes from the role prompt the runtime dispatches on Pi, so a
      // definition cannot state a boundary the role prompt does not.
      expect(source).toContain(readFileSync(resolve(ROOT, spec.prompt), "utf8").trim());

      const match = /^---\n([\s\S]*?)\n---\n/.exec(source);
      expect({ role, frontmatter: match !== null }).toEqual({ role, frontmatter: true });
      const frontmatter = match![1];
      const toolsLine = /^tools:[^\n]*$/m.exec(frontmatter);
      const tools = (toolsLine?.[0] ?? "").slice("tools:".length).split(",").map((t) => t.trim()).filter((t) => t.length > 0).sort();
      expect({ role, tools }).toEqual({ role, tools: [...CLAUDE_READONLY_TOOLS].sort() });
      for (const denied of WRITE_TOOLS) expect({ role, denied }).toEqual({ role, denied: tools.includes(denied) ? `${denied} is not denied` : denied });

      // Plugin agents ignore these keys, so declaring one would read as an
      // enforced boundary the Host never applies.
      for (const ignored of ["hooks", "mcpServers", "permissionMode"])
        expect({ role, ignored }).toEqual({ role, ignored: new RegExp(`^${ignored}:`, "m").test(frontmatter) ? `${ignored} is declared` : ignored });

      // The declared boundary of a role that ships a definition is read-only, so
      // no definition can widen what the role prompt already forbids.
      const policy = INTERNAL_ROLE_PROMPTS[role].tool_policy;
      expect({ role, policy }).toEqual({ role, policy: ["no tools", "read-only tools"].includes(policy) ? policy : `${policy} is not read-only` });
    }

    // `arch-explorer` is architecture discovery: the Host's own read-only
    // research agent, and shipping a second definition would fork that boundary.
    expect(Object.keys(CLAUDE_HOST_PROVIDED_ROLE_AGENTS)).toEqual(["arch-explorer"]);
    expect(existsSync(resolve(ROOT, "plugins/immune-brain/agents/immune-brain-arch-explorer.md"))).toBe(false);
  });

  it("the build check fails when a committed read-only definition differs from the generated one", () => {
    expect(readonlyRoleDefinitionDrift(ROOT)).toBeNull();

    const root = mkdtempSync(join(tmpdir(), "readonly-drift-"));
    try {
      const spec = CLAUDE_READONLY_ROLE_AGENTS.qa;
      mkdirSync(join(root, "plugins/immune-brain/runtime/prompts"), { recursive: true });
      mkdirSync(join(root, "plugins/immune-brain/agents"), { recursive: true });
      // The drift check walks every mapped role, so the temp root needs all of
      // their prompt sources and committed definitions, not just the mutated one.
      for (const mapped of Object.values(CLAUDE_READONLY_ROLE_AGENTS)) {
        writeFileSync(join(root, mapped.prompt), readFileSync(resolve(ROOT, mapped.prompt), "utf8"));
        writeFileSync(join(root, mapped.definition), readFileSync(resolve(ROOT, mapped.definition), "utf8"));
      }

      // A hand-widened boundary: one shell tool added to a role that declares none.
      const committed = readFileSync(resolve(ROOT, spec.definition), "utf8");
      writeFileSync(join(root, spec.definition), committed.replace("tools: Read, Grep, Glob", "tools: Read, Grep, Glob, Bash"));
      expect(readonlyRoleDefinitionDrift(root)).toContain("drifted from a fresh generate");

      // And a hand-added instruction the role prompt does not carry.
      writeFileSync(join(root, spec.definition), `${committed}Hand-added instruction.\n`);
      expect(readonlyRoleDefinitionDrift(root)).toContain("drifted from a fresh generate");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves the Pi role mapping and dispatch envelope unchanged", () => {
    // The native definitions add a Claude dispatch route; they do not move the
    // Pi one. `loopRoleSubagentFor` is the Pi mapping and stays as it was.
    expect(loopRoleSubagentFor("code-review")).toBe("Review");
    expect(loopRoleSubagentFor("arch-explorer")).toBe("Explore");
    for (const role of ["qa", "ui-review", "advisory-reviewer", "executor", "test-fixer", "fix-pr", "compounder"] as const)
      expect(loopRoleSubagentFor(role)).toBe("general-purpose");

    const dispatch = buildLoopRoleDispatch({ role: "advisory-reviewer", context: { task_id: "package-task", target_id: "t1" } });
    expect(dispatch.call).toMatchObject({
      subagent_type: "general-purpose",
      inherit_context: false,
      isolated: true,
      run_in_background: false,
    });
    expect(dispatch.call.prompt).toContain("internal role: advisory-reviewer");
    expect(dispatch.call.prompt).toContain("tool_policy: no tools");
    // The Pi boundary stays prompt text: the envelope carries no agent name.
    expect(dispatch.call.prompt).not.toContain("immune-brain:immune-brain-advisory-reviewer");
  });

  it("does not fork the public Skill contracts", () => {
    // The batch, Lane and Herdr companion `drive-batch.md` retired with the
    // batch (retire-unattended-batch), so every packaged contract is a Skill.
    const companions: string[] = [];
    // BASELINE.md is the shared guard document every Skill loads; it is not a Skill.
    const dist = readdirSync(resolve(PLUGIN_ROOT, "dist")).filter((name) => name.endsWith(".md") && name !== "BASELINE.md");
    expect(dist.sort()).toEqual([...SKILLS.map((name) => `${name}.md`), ...companions].sort());
    const runSkill = readFileSync(resolve(PLUGIN_ROOT, "skills/drive/SKILL.md"), "utf8");
    for (const name of companions) expect(runSkill).toContain(`dist/${name}`);
  });
});

describe("authority-review prompt", () => {
	it("ships the generated body without a contract stamp or mismatch line", () => {
		const generated = generateAuthorityReviewSkill(ROOT);
		expect(readFileSync(resolve(PLUGIN_ROOT, "runtime/prompts/authority-review.md"), "utf8")).toBe(generated);
		expect(generated).not.toContain(currentReviewContractHash());
		expect(generated).not.toContain("Review contract hash:");
		expect(generated).not.toContain("REVIEW_CONTRACT_MISMATCH");
		expect(authorityReviewSkillDrift(ROOT)).toBeNull();
	});

	it("a packaged copy that dropped one static rule fails the generated comparison", () => {
		withPackageFixture((root) => {
			const prompt = resolve(root, "plugins/immune-brain/runtime/prompts/authority-review.md");
			const committed = readFileSync(prompt, "utf8");
			expect(committed).toContain(STATIC_REVIEW_RULES[0]);
			writeFileSync(prompt, committed.replace(STATIC_REVIEW_RULES[0], ""));
			expect(authorityReviewSkillDrift(root)).toContain("drifted from a fresh generate");
		});
	});
});

// Spec review-cli-stage D11: the packaged plugin ships the CLI reviewer's skill
// and the verifier agent. A set equality proves the retired agent definition is
// gone without naming it, so the assertion cannot outlive the retirement.
describe("retired reviewer agent", () => {
	const SHIPPED_AGENTS = [
		"immune-brain-advisory-reviewer.md",
		"immune-brain-qa.md",
		"immune-brain-review-verifier.md",
		"immune-brain-ui-review.md",
	];

	it("ships the authority-review role prompt and only the shipped agent definitions", () => {
		expect(existsSync(resolve(PLUGIN_ROOT, "runtime/prompts/authority-review.md"))).toBe(true);
		expect(existsSync(resolve(PLUGIN_ROOT, "skills/authority-review/SKILL.md"))).toBe(false);
		expect(existsSync(resolve(PLUGIN_ROOT, "agents/immune-brain-review-verifier.md"))).toBe(true);
		expect(readdirSync(resolve(PLUGIN_ROOT, "agents")).sort()).toEqual(SHIPPED_AGENTS);
		expect(reviewerDefinitionDrift(ROOT)).toBeNull();
	});

	it("permits multi-path read-only git diff in authority-review while prohibiting -C, pipes, and redirection", () => {
		const skill = readFileSync(resolve(PLUGIN_ROOT, "runtime/prompts/authority-review.md"), "utf8").replace(/\s+/g, " ");
		expect(skill).toContain("git --no-pager diff <base_head> <review_commit> -- <path1> <path2>");
		expect(skill).toContain("with no `-C`, no pipes and no redirection");
	});
});
