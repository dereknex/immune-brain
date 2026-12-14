import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const read = (path: string): string => readFileSync(resolve(ROOT, path), "utf8");

const BASELINE = read("plugins/immune-brain/BASELINE.md");
// IMMUNE.md was folded into AGENTS.md (v12 S4, V12-S4-A3).
const ROOT_AGENTS = read("AGENTS.md");
const README = read("plugins/immune-brain/README.md");
const USER_GUIDE = read("plugins/immune-brain/USER_GUIDE.md");
const PLANNER_SKILL = read("plugins/immune-brain/dist/draw-up.md");
const QUALITY_GATE = read("docs/reference/planning-quality-gate.md");
const PACKAGED_QUALITY_GATE = read(
  "plugins/immune-brain/dist/docs/reference/planning-quality-gate.md",
);
const BENCHMARK = JSON.parse(read("tests/fixtures/immune-brain-benchmark.json"));

function expectAll(text: string, fragments: string[]): void {
  for (const fragment of fragments) expect(text).toContain(fragment);
}

describe("Skill-explicit workflow routing contract", () => {
  it("keeps ordinary mutations host-native until an Immune Skill is explicit", () => {
    expectAll(BASELINE, [
      "Ordinary host input stays host-native",
      "new Managed workflow starts only from explicit",
      "Continue an existing Managed owner",
      "draw-up",
      "drive",
    ]);
    // v12 S4 (V12-S4-*): clarify folded into draw-up; explicit entry is draw-up/drive only.
    const baseline = BASELINE.replace(/\s+/g, " ");
    expect(baseline).toContain("A new Managed workflow starts only from explicit `draw-up` or `drive` Skill entry");
    expect(BASELINE).not.toContain("explicit `clarify`");
    expect(BASELINE).not.toContain("Repository-mutating requests use Managed Path by default");
  });

  it("keeps host-native work out of workflow authority", () => {
    expectAll(BASELINE, [
      "Ordinary host input stays host-native",
      "Do not inspect or mutate Immune-Brain state",
      "This path creates no Spec, Plan, TaskIntent, TaskRecord, State Ledger",
    ]);
    expect(BASELINE).not.toContain("Repository-mutating requests use Managed Path by default");
  });

  it("retains authoritative evidence and privilege confirmation boundaries", () => {
    expectAll(BASELINE, [
      "Record reproducible evidence before reporting closure",
      "enrolled TaskIntent acceptance and `scope_hint`",
      "Collect missing in-scope evidence",
      "routes scope changes to `draw-up`",
    ]);
    expectAll(BASELINE, [
      "Record reproducible evidence before reporting closure",
      "Require exact host confirmation only for",
      "publish, release, deployment, or remote-system mutation",
      "credential, secret, permission, or access-control changes",
    ]);
  });

  it("aligns project constitutions and packaged consumers", () => {
    expectAll(ROOT_AGENTS, [
      "Skill-explicit Managed Path",
      "显式 Immune-Brain Skill",
      "literal-user Enrollment",
      "draw-up",
      "drive",
    ]);
    for (const retired of [
      "start_unattended_batch",
      "retire_stale_batch",
      "lane_offers",
      "imm-run-batch",
      "imm_loop_action",
    ]) {
      expect(ROOT_AGENTS).not.toContain(retired);
    }
    const readme = README.replace(/\s+/g, " ");
    expect(readme).toContain("Managed Path starts only from explicit `draw-up` or `drive` entry; ordinary host input and the eight standalone Skills stay host-native and are not classified by natural-language routing.");
    expect(readme).toContain("`draw-up` also starts on the user's request for a Spec, Plan, TaskIntent, or inline requirement clarification, by slash command or in natural language; `drive` starts only from a literal-user entry");
    expect(readme).toContain("The package exposes ten Skills: two Managed Path entries (`draw-up` and `drive`) and eight standalone host-native tools (`clarify`, `fix-pr`, `review-changes`, `prune-docs`, `slim`, `prune-tests`, `design-review`, and `propose-issue`).");
    expect(readme).toContain("lives separately under `examples/standalone-skills/` outside the runtime package");
    expect(readme).not.toContain("explicit `clarify`");
    expectAll(USER_GUIDE, ["Skill-explicit Managed Path", "普通 host input 保持 host-native"]);
    expectAll(PLANNER_SKILL, ["never invokes the native Enrollment gate", "only that gate grants execution authority", "first step\nof a literal-user `drive` entry"]);
    const planner = PLANNER_SKILL.replace(/\s+/g, " ");
    expect(planner).toContain("starts on the user's request for a Spec, Plan, or TaskIntent for a repository change, by slash command or in natural language");
    expect(planner).toContain("`drive` starts only from a literal-user entry");
    expect(planner).not.toContain("is entered explicitly by the user");
    expect(planner).not.toContain("does not invoke this Skill through natural-language routing");
    expect(planner).not.toContain("ordinary host input does not invoke it through natural-language routing");
    expect(PLANNER_SKILL).not.toContain("Planner may request the native Enrollment gate");
    expect(PLANNER_SKILL).not.toContain("never enrolls a task");
    expectAll(QUALITY_GATE, ["explicit Immune-Brain Skill entry starts Managed planning", "literal-user Enrollment remains the authority boundary"]);
    expect(PACKAGED_QUALITY_GATE).toBe(QUALITY_GATE);
  });

  it("records the Skill self-entry change and the accepted Pi gap in ADR 0020", () => {
    const adr = read("docs/adr/0020-planner-and-brainstorm-skill-self-entry.md").replace(/\s+/g, " ");
    expect(adr).toContain("partly supersedes ADR 0019");
    expect(adr).toContain("## Accepted gap: Pi");
    expect(adr).toContain("Pi cannot observe a model reading a Skill file");
  });

  it("keeps the user guide on current Kernel authority instead of retired v3 operations", () => {
    expectAll(USER_GUIDE, [
      "`.imm/state/tasks/<task-id>.json`",
      "TaskIntent 与 TaskRecord 是独立 authority",
      "v3 mutating commands 已退出生产路径",
      "v4 不自动迁移",
      "advance_assurance",
      "request_authorization",
    ]);
    for (const retiredClaim of [
      "执行 `imm-migrate --json` 会先在 `.imm/migrations/` 创建内容寻址备份",
      "写状态的命令会在首次修改前自动执行同一迁移",
      "所有决策历史保存在 State Ledger 中",
      "代码变更和 UI 变更会自动触发对应的审查流程",
      "`drive` 是最省心的入口",
    ]) {
      expect(USER_GUIDE).not.toContain(retiredClaim);
    }
  });

  it("benchmarks host-native mutations, explicit Managed boundaries, and weak matches", () => {
    const ids = BENCHMARK.scenarios.map((scenario: { id: string }) => scenario.id);
    expect(ids).toContain("host-native-mutation");
    expect(ids).toContain("explicit-managed-boundary");
    expect(ids).toContain("plugin-boundary");

    const mutation = BENCHMARK.scenarios.find(
      (scenario: { id: string }) => scenario.id === "host-native-mutation",
    );
    const managed = BENCHMARK.scenarios.find(
      (scenario: { id: string }) => scenario.id === "explicit-managed-boundary",
    );
    expect([mutation.userInput, ...mutation.successChecklist].join("\n")).toContain(
      "stays host-native",
    );
    expect([mutation.userInput, ...mutation.successChecklist].join("\n")).toContain(
      "does not create or inspect Immune-Brain workflow state",
    );
    expect([managed.userInput, ...managed.successChecklist].join("\n")).toContain(
      "explicit `draw-up`",
    );
    expect([managed.userInput, ...managed.successChecklist].join("\n")).toContain(
      "public runtime contract",
    );
    expect([managed.userInput, ...managed.successChecklist].join("\n")).toContain(
      "Managed",
    );
  });
});
