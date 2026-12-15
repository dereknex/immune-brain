import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(ROOT, path), "utf8");

const contract = read("plugins/immune-brain/dist/prune-tests.md");
const registry = Bun.YAML.parse(read("plugins/immune-brain/skills/registry.yaml")) as {
  skills: Array<Record<string, unknown>>;
};

// Whitespace-normalized body of one heading, up to the next heading of any level.
function section(heading: string): string {
  const start = contract.indexOf(`${heading}\n`);
  expect(start, heading).toBeGreaterThanOrEqual(0);
  const rest = contract.slice(start + heading.length);
  const end = rest.search(/\n#{1,6} /);
  return (end < 0 ? rest : rest.slice(0, end)).replace(/\s+/g, " ");
}

describe("prune-tests contract", () => {
  test("is registered as a standalone repair Skill in the packaged registry", () => {
    const entry = registry.skills.find((skill) => skill.name === "prune-tests");
    expect(entry).toBeDefined();
    expect(entry?.role).toBe("execute");
    expect(entry?.role_class).toBe("repair");
    expect(contract).toContain("name: prune-tests");
    expect(contract).toContain("standalone host-native");
  });

  test("audit stops at the manifest and mutation needs exact approval", () => {
    const invocation = section("## Invocation");
    expect(invocation).toContain("`prune-tests audit`: read-only. Produce the manifest and stop.");
    expect(invocation).toContain("no dependency installation, and no automatic commit");
    const manifest = section("### Inventory and Manifest");
    expect(manifest).toContain("literal user approves exact manifest entries");
    expect(manifest).toContain("Broad approval such as \"clean up the tests\" is insufficient");
  });

  test("preserves active Managed scope and defers document-only tests", () => {
    const boundary = section("## Authority Boundary");
    expect(boundary).toContain("`BLOCKED_ACTIVE_SCOPE`");
    expect(boundary).toContain("active acceptance descriptor's verification `argv`");
    expect(boundary).toContain("`DEFER_DOC_PRUNE`");
    expect(read("plugins/immune-brain/dist/prune-docs.md").replace(/\s+/g, " ")).toContain(
      "test structure and behavioral coverage belong to `prune-tests`",
    );
  });

  test("uses only the repository's own commands and degrades without coverage", () => {
    const manifest = section("### Inventory and Manifest");
    expect(manifest).toContain("without installing anything");
    expect(manifest).toContain("Never add a coverage tool, plugin, or configuration");
    for (const capability of ["`isolated`", "`file`", "`unavailable`"]) expect(manifest).toContain(capability);
    expect(manifest).toContain("A file already failing at baseline is `BLOCKED`");
  });

  test("deletion needs retirement proof or coverage-backed subsumption", () => {
    const manifest = section("### Inventory and Manifest");
    expect(manifest).toContain("Age, file length, test count, and intermittent failure alone never prove");
    expect(manifest).toContain("covered lines must be a superset of the removed test's covered lines");
    expect(manifest).toContain("Line coverage is necessary, not sufficient");
    expect(manifest).toContain("`UNVERIFIED` and not mutable when any of these holds");
  });

  test("mutation never weakens a live guarantee or leaves test scope", () => {
    const envelope = section("## Mutation Envelope");
    expect(envelope).toContain("Never weaken a live guarantee.");
    expect(envelope).toContain("loosen an assertion's strength");
    expect(envelope).toContain("widen a timeout");
    expect(envelope).toContain("production source");
    expect(envelope).toContain("dependencies, lockfiles, or coverage configuration");
    expect(section("### Approved Mutation")).toContain("Drift blocks that item");
  });

  test("verification preserves the pass set and blocks coverage loss", () => {
    const verify = section("## Verify and Report");
    expect(verify).toContain("The baseline pass set must be preserved");
    expect(verify).toContain("Any decrease blocks the run");
    expect(verify).toContain("This Skill does not commit.");
    expect(section("## Recovery")).toContain("`Recovery: git log -- <path>`");
  });

  test("supports unattended sandbox single-round mode under worktree lease or explicit Draft-PR declaration", () => {
    const manifest = section("### Inventory and Manifest");
    expect(manifest).toContain("delegation.unattended: true");
    expect(manifest).toContain("do NOT stop for literal-user manifest approval");
    const auditPos = manifest.indexOf("audit ->");
    const applyPos = manifest.indexOf("apply high-confidence safe entries");
    const verifyPos = manifest.indexOf("-> verify ->");
    const commitPos = manifest.indexOf("-> local commit");
    expect(auditPos).toBeGreaterThanOrEqual(0);
    expect(applyPos).toBeGreaterThan(auditPos);
    expect(verifyPos).toBeGreaterThan(applyPos);
    expect(commitPos).toBeGreaterThan(verifyPos);

    const verify = section("## Verify and Report");
    expect(verify).toContain("delegation.unattended: true");
    expect(verify).toContain("clean local commit");
    expect(verify).toContain("delegation.no_push");
    expect(verify).toContain("delegation.no_tracker");

    const unattended = section("## Unattended Sandbox Single-Round Mode");
    expect(unattended).toContain("delegation.unattended: true");
    expect(unattended).toContain("isolated-branch Draft-PR unattended mode");
    expect(read("plugins/immune-brain/skills/prune-tests/SKILL.md")).toContain("audit -> apply -> verify -> local commit");
    expect(read("plugins/immune-brain/skills/prune-tests/SKILL.md")).toContain("#unattended-sandbox-single-round-mode");
    expect(read("plugins/immune-brain-antigravity/skills/prune-tests/SKILL.md")).toContain("#unattended-sandbox-single-round-mode");
  });
});
