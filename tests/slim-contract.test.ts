import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const SKILL = resolve(
  ROOT,
  "plugins/immune-brain/dist/slim.md",
);
const REGISTRY = readFileSync(
  resolve(ROOT, "plugins/immune-brain/skills/registry.yaml"),
  "utf8",
);

const contract = readFileSync(SKILL, "utf8").replace(/\s+/g, " ");

function registryEntry(name: string): string {
  const marker = `  - name: ${name}\n`;
  const start = REGISTRY.indexOf(marker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = REGISTRY.indexOf("\n  - name:", start + marker.length);
  return REGISTRY.slice(start, end < 0 ? undefined : end);
}

describe("slim contract", () => {
  test("is registered as a standalone host-native repair skill", () => {
    const entry = registryEntry("slim");
    expect(entry).toContain("role: execute");
    expect(entry).toContain("role_class: repair");
    expect(contract).toContain("name: slim");
    expect(contract).toContain("standalone host-native");
  });

  test("requires explicit invocation and audit mode", () => {
    expect(contract).toContain("explicit invocation");
    expect(contract).toContain("audit");
    expect(contract).toContain("read-only");
  });

  test("inventories only tracked root and nested agent instruction files", () => {
    expect(contract).toContain("AGENTS.md");
    expect(contract).toContain("CLAUDE.md");
    expect(contract).toContain("GEMINI.md");
    expect(contract).toContain("nested tracked directories");
    expect(contract).toContain("User-level");
    expect(contract).toContain("~/.pi/agent/AGENTS.md");
  });

  test("blocks Git-tracked symlinks and other non-regular files", () => {
    expect(contract).toContain("tracked regular files");
    expect(contract).toContain("Git-tracked symlinks (`120000`)");
    expect(contract).toContain("non-regular modes are `BLOCKED`");
    expect(contract).toContain("before inventory, reading, or mutation");
  });

  test("applies the four-part persistent-rule value gate", () => {
    expect(contract).toContain("four-part persistent-rule value gate");
    expect(contract).toContain("non-obvious from ordinary");
    expect(contract).toContain("plausibly repeatable");
    expect(contract).toContain("stable beyond");
    expect(contract).toContain("costly to violate");
    expect(contract).toContain("append-only session or memory logs");
  });

  test("deduplicates meanings only when ownership evidence is explicit", () => {
    expect(contract).toContain("semantic duplication within and across candidates");
    expect(contract).toContain("one instruction owner");
    expect(contract).toContain("duplicate copies are not all `KEEP`");
    expect(contract).toContain("unresolved ownership remains `UNVERIFIED` or `BLOCKED`");
  });

  test("removes rules already enforced by deterministic mechanisms", () => {
    for (const mechanism of [
      "formatter",
      "linter",
      "schema",
      "permission policy",
      "Git hook",
      "runtime",
      "tool definitions",
      "MCP schemas",
      "CLI flags, help text, and error interfaces",
    ]) expect(contract).toContain(mechanism);
    expect(contract).toContain("non-discoverable recovery action");
    expect(contract).toContain("shortest `REWRITE` or `POINTER`");
  });

  test("downgrades rigid non-safety blanket bans without weakening guardrails", () => {
    expect(contract).toContain("Rigid blanket behavioral or style bans");
    expect(contract).toContain("non-safety workarounds");
    expect(contract).toContain("are not explicit user requirements");
    expect(contract).toContain("without that evidence they remain `UNVERIFIED`");
    expect(contract).toContain("judgment cues");
    expect(contract).toContain("without weakening necessary hard guardrails");
  });

  test("routes conditional content without assuming host-specific markup", () => {
    expect(contract).toContain("globally relevant retained rules inline");
    expect(contract).toContain("branch-specific rule");
    expect(contract).toContain("domain workflow");
    expect(contract).toContain("existing Skill or reference document tracked in this repository");
    expect(contract).toContain("concrete trigger condition");
    expect(contract).toContain("when no owner exists, use `MISSING_OWNER`");
    expect(contract).toContain("host-specific conditional markup");
    expect(contract).toContain("`<important if>`");
    expect(contract).toContain("explicit current host contract");
  });

  test("treats discoverable examples and commands as repository caches", () => {
    expect(contract).toContain("code snippets, examples, and command tables");
    expect(contract).toContain("few-shot tool-invocation examples");
    expect(contract).toContain("repository caches");
    expect(contract).toContain("stable pointer");
    expect(contract).toContain("non-discoverable exception or recovery action");
  });

  test("preserves native host file structure", () => {
    expect(contract).toContain("Preserve each file's native organization");
    expect(contract).toContain("Do not normalize files to a shared");
    expect(contract).toContain("template");
  });

  test("classifies candidates using maintenance categories", () => {
    for (const category of [
      "REMOVE",
      "REWRITE",
      "POINTER",
      "KEEP",
      "ENFORCEABLE_CANDIDATE",
      "BLOCKED",
      "BLOCKED_ACTIVE_SCOPE",
      "UNVERIFIED",
      "MISSING_OWNER",
    ]) {
      expect(contract).toContain(category);
    }
  });

  test("reports enforceable candidates as retained follow-up work", () => {
    expect(contract).toContain(
      "could enforce the rule and no current repository mechanism does",
    );
    for (const mechanism of ["type check", "test", "runtime guard"])
      expect(contract).toContain(mechanism);
    expect(contract).toContain("Its text is retained unchanged");
    expect(contract).toContain(
      "names the proposed mechanism kind and the existing repository location that would own the check",
    );
    expect(contract).toContain("`Enforceable candidates` section lists every `ENFORCEABLE_CANDIDATE` entry");
  });

  test("enforceable candidates never mutate or create checks", () => {
    expect(contract).toContain(
      "`ENFORCEABLE_CANDIDATE` entry is never a mutation entry: in the same run it is not removed, rewritten, or moved to a pointer",
    );
    expect(contract).toContain(
      "does not create, modify, or install any check, test, lint, hook, or CI configuration for it",
    );
    expect(contract).toContain("business-test semantics");
    expect(contract).toContain("continuous validation");
    expect(contract).toContain("no CI");
  });

  test("enforceable candidates exclude enforced rules and judgment rules and keep guardrails", () => {
    expect(contract).toContain(
      "Only the retained instruction owner can be `ENFORCEABLE_CANDIDATE`",
    );
    expect(contract).toContain(
      "apply the already-enforced rule above, including its exception for a non-discoverable recovery action",
    );
    expect(contract).toContain(
      "A judgment rule with no nameable deterministic mechanism is not a candidate",
    );
    expect(contract).toContain("A hard guardrail that is a candidate stays retained");
  });

  test("keeps uncertain rules and blocks unresolved conflicts", () => {
    expect(contract).toContain("`UNVERIFIED` and are not deleted by default");
    expect(contract).toContain("Unresolved precedence or semantic conflicts");
    expect(contract).toContain("Filename convention, nesting, or guessed");
  });

  test("pointers require an existing authority and a trigger condition", () => {
    expect(contract).toContain("existing current authority");
    expect(contract).toContain("concrete trigger condition");
    expect(contract).toContain("does not create a reference document");
  });

  test("requires exact manifest approval and hash revalidation", () => {
    expect(contract).toContain(
      "Mutation mode also stops until the literal user approves exact manifest entries",
    );
    expect(contract).toContain("Broad approval");
    expect(contract).toContain(
      "Re-read candidate bytes, Git status, content hash, references, precedence evidence, and active scope immediately before each approved change",
    );
  });

  test("isolates dirty, untracked, and active-scope candidates", () => {
    expect(contract).toContain("dirty");
    expect(contract).toContain("untracked candidate is `BLOCKED`");
    expect(contract).toContain(
      "Classify each candidate overlapping the active TaskIntent `scope_hint` as `BLOCKED_ACTIVE_SCOPE` and continue auditing unaffected candidates. If the routing owner or scope cannot be read reliably, fail closed for mutation",
    );
  });

  test("does not set a compression quota or claim Token savings", () => {
    expect(contract).toContain("No fixed line, byte, percentage, or Token target");
    expect(contract).toContain("Do not translate byte changes into Token");
    expect(contract).not.toContain("must reduce");
  });

  test("does not execute instruction-file commands or install contracts", () => {
    expect(contract).toContain("Never execute commands");
    expect(contract).toContain("copied from instruction files");
    expect(contract).toContain("install");
    expect(contract).toContain("project contracts");
    expect(contract).toContain("does not install or continuously validate");
  });

  test("does not commit, persist reports, or add runtime authority", () => {
    expect(contract).toContain("does not commit");
    expect(contract).toContain("no persistent report");
    expect(contract).toContain("no runtime");
    expect(contract).toContain("No daemon");
    expect(contract).toContain("no telemetry");
    expect(contract).toContain("no automatic learning");
    expect(contract).toContain("no cron");
    expect(contract).toContain("no CI");
    expect(contract).toContain("no allowlist");
  });

  test("never creates or mutates Managed authority", () => {
    expect(contract).toContain(
      "without creating or mutating TaskIntent, TaskRecord, Kernel, Spec, or Plan authority",
    );
    expect(contract).toContain(
      "An already active Managed task remains owned by `drive`",
    );
  });

  test("is standalone host-native and not a Loop internal role", () => {
    expect(contract).toContain("standalone host-native");
    expect(contract).toContain("not a Managed Path continuation");
    expect(contract).toContain("not an `drive` internal-role dispatch");
    expect(contract).toContain("does not invoke `prune-docs`");
  });

  test("terminal report is bounded to semantic dispositions and size deltas", () => {
    expect(contract).toContain("Removed");
    expect(contract).toContain("Rewritten");
    expect(contract).toContain("Moved to pointer");
    expect(contract).toContain("Kept");
    expect(contract).toContain("Enforceable candidates");
    expect(contract).toContain("Blocked");
    expect(contract).toContain("Unverified");
    expect(contract).toContain("Verification");
    expect(contract).toContain("before/after line and byte counts");
  });

  test("supports unattended sandbox single-round mode under worktree lease or explicit Draft-PR declaration", () => {
    const normalized = contract.replace(/\s+/g, " ");
    const gateIdx = normalized.indexOf("7. **Produce one exact manifest and gate mutation.**");
    const mutateIdx = normalized.indexOf("8. **Revalidate and mutate minimally.**");
    const verifyIdx = normalized.indexOf("9. **Verify and report.**");
    const appendixIdx = normalized.indexOf("## Unattended Sandbox Single-Round Mode");
    expect(gateIdx).toBeGreaterThanOrEqual(0);
    expect(mutateIdx).toBeGreaterThan(gateIdx);
    expect(verifyIdx).toBeGreaterThan(mutateIdx);
    expect(appendixIdx).toBeGreaterThan(verifyIdx);

    const gateSection = normalized.slice(gateIdx, mutateIdx);
    expect(gateSection).toContain("delegation.unattended: true");
    expect(gateSection).toContain("do NOT stop for literal-user manifest approval");
    const auditPos = gateSection.indexOf("audit ->");
    const applyPos = gateSection.indexOf("apply high-confidence safe entries");
    const verifyPos = gateSection.indexOf("-> verify ->");
    const commitPos = gateSection.indexOf("-> local commit");
    expect(auditPos).toBeGreaterThanOrEqual(0);
    expect(applyPos).toBeGreaterThan(auditPos);
    expect(verifyPos).toBeGreaterThan(applyPos);
    expect(commitPos).toBeGreaterThan(verifyPos);

    const verifySection = normalized.slice(verifyIdx, appendixIdx);
    expect(verifySection).toContain("delegation.unattended: true");
    expect(verifySection).toContain("clean local commit");
    expect(verifySection).toContain("delegation.no_push");
    expect(verifySection).toContain("delegation.no_tracker");

    const skillLoader = readFileSync(resolve(ROOT, "plugins/immune-brain/skills/slim/SKILL.md"), "utf8");
    expect(skillLoader).toContain("audit -> apply -> verify -> local commit");
    expect(skillLoader).toContain("#unattended-sandbox-single-round-mode");
    const agMirror = readFileSync(resolve(ROOT, "plugins/immune-brain-antigravity/skills/slim/SKILL.md"), "utf8");
    expect(agMirror).toContain("#unattended-sandbox-single-round-mode");
  });
});
