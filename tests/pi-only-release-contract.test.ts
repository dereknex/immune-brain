import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { loadManifestVersions, validateManifests } from "../scripts/plugin_versioning";
import { packagedPhaseSkill, recognizePhaseEntry, NO_LOCAL_NAMES } from "../plugins/immune-brain/runtime/assurance/phase_entry";

const ROOT = resolve(import.meta.dir, "..");

describe("Pi-only release contract", () => {
  it("uses package.json as the sole version authority", () => {
    const versions = loadManifestVersions(ROOT);
    expect(Object.keys(versions)).toEqual([
      "package.json",
      "plugins/immune-brain/.claude-plugin/plugin.json",
      "plugins/immune-brain-antigravity/.antigravity-plugin/plugin.json",
      "plugins/immune-brain/runtime/plugin_version.ts",
    ]);
    expect(validateManifests(ROOT)).toMatchObject({
      package: "@immune-brain/agent-skills",
      files: [
        "package.json",
        "plugins/immune-brain/.claude-plugin/plugin.json",
        "plugins/immune-brain-antigravity/.antigravity-plugin/plugin.json",
        "plugins/immune-brain/runtime/plugin_version.ts",
      ],
      valid: true,
    });
  });

  it("packs only the direct manifest package boundary", () => {
    const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    const [pack] = JSON.parse(result.stdout);
    const files = pack.files.map((file: { path: string }) => file.path);
    for (const required of [
      "package.json",
      "README.md",
      "plugins/immune-brain/.pi-extension/imm-canary-work.ts",
      "plugins/immune-brain/skills/drive/SKILL.md",
      "plugins/immune-brain/runtime/plugin_version.ts",
      "plugins/immune-brain/runtime/kernel/completion.ts",
      ".claude-plugin/marketplace.json",
    ]) expect(files).toContain(required);
    for (const prefix of [
      "tests/",
      "docs/",
      "examples/",
      "scripts/",
      "public-release/",
      ".agents/",
      ".cursor-plugin/",
      ".codex-plugin/",
      ".opencode-plugin/",
    ]) expect(files.some((path: string) => path.startsWith(prefix))).toBe(false);
  });

  it("ships 10 packaged skills (2 Managed + 8 standalone), keeps authority-review in runtime/prompts, excludes clarify from phase_entry, and keeps revisit in examples/standalone-skills", () => {
    const skillDirs = (rel: string) =>
      readdirSync(resolve(ROOT, rel), { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort();
    const expectedSkills = [
      "clarify",
      "design-review",
      "draw-up",
      "drive",
      "fix-pr",
      "propose-issue",
      "prune-docs",
      "prune-tests",
      "review-changes",
      "slim",
    ];
    expect(skillDirs("plugins/immune-brain/skills")).toEqual(expectedSkills);
    expect(skillDirs("skills")).toEqual(expectedSkills);
    expect(existsSync(resolve(ROOT, "plugins/immune-brain/runtime/prompts/authority-review.md"))).toBe(true);
    expect(existsSync(resolve(ROOT, "plugins/immune-brain/dist/role-prompts/authority-review.md"))).toBe(true);
    expect(existsSync(resolve(ROOT, "plugins/immune-brain/skills/authority-review"))).toBe(false);

    const drawUpDist = readFileSync(resolve(ROOT, "plugins/immune-brain/dist/draw-up.md"), "utf8");
    expect(drawUpDist).toContain("proportionate inline clarification");
    expect(drawUpDist).not.toMatch(/returns?\s+to\s+`?clarify`?/i);

    expect(packagedPhaseSkill("clarify")).toBeNull();
    expect(recognizePhaseEntry("/clarify", NO_LOCAL_NAMES, "pi")).toBeNull();
    expect(readFileSync(resolve(ROOT, "plugins/immune-brain/runtime/config/migrate.ts"), "utf8")).toContain('"clarify"');

    const revisitPath = resolve(ROOT, "examples/standalone-skills/revisit/SKILL.md");
    expect(existsSync(revisitPath)).toBe(true);
    const body = readFileSync(revisitPath, "utf8");
    expect(body).not.toContain("BASELINE.md");
    expect(body).not.toContain("../../dist/");
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    expect(manifest.files).not.toContain("examples");
  });

  it("root package files omit development and historical source trees", () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    expect(manifest.files).not.toContain("docs");
    for (const path of ["CONTEXT.md", "HANDOFF.md", "AGENTS.md", "IMMUNE.md"])
      expect(manifest.files).not.toContain(path);
    expect(manifest.files).toContain("plugins/immune-brain/.pi-extension");
    expect(manifest.files).toContain("plugins/immune-brain/skills");
  });

  it("publishes to the next dist-tag only and leaves latest to the promote workflow", () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    expect(manifest.scripts["changeset:publish"]).toMatch(/changeset publish --tag next$/);
    expect(manifest.scripts.release).toBe("bun run changeset:publish");

    const release = readFileSync(resolve(ROOT, ".github/workflows/release.yml"), "utf8");
    expect(release).toContain("publish: bun run changeset:publish");
    expect(release).not.toMatch(/dist-tag/);
    expect(release).not.toMatch(/--tag\s+latest/);
    expect(release).not.toMatch(/npm\s+publish/);

    const promote = readFileSync(resolve(ROOT, ".github/workflows/promote.yml"), "utf8");
    expect(promote).toContain("workflow_dispatch:");
    expect(promote).toContain("environment: release");
    expect(promote).toContain("bun scripts/release-promote.ts");
    expect(promote).toContain("id-token: write");
    expect(promote).toContain("checks: read");
    expect(promote).toContain("token: ${{ secrets.STABLE_PUSH_TOKEN || github.token }}");
    expect(promote).toContain("GH_TOKEN: ${{ github.token }}");
    expect(promote).toContain("npm install -g npm@11");
    expect(promote).not.toContain("registry-url:");
    expect(promote).not.toContain("NODE_AUTH_TOKEN");
    expect(promote).not.toContain("NPM_TOKEN");
  });

  it("uses Changesets as the only version and publish entrypoint", () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf8"));
    expect(existsSync(resolve(ROOT, "scripts/plugin_release.ts"))).toBe(false);
    expect(manifest.scripts["changeset:version"]).toBe(
      "changeset version && bun scripts/build-claude-plugin.ts && bun scripts/build-antigravity-plugin.ts && bun scripts/plugin_versioning.ts validate",
    );
    expect(manifest.scripts["changeset:publish"]).toBe(
      "bun run verify:release && changeset publish --tag next",
    );

    const bump = spawnSync("bun", ["scripts/plugin_versioning.ts", "bump", "patch"], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(bump.status).toBe(2);
    expect(bump.stderr).toContain("{stamp | validate");
  });
});
