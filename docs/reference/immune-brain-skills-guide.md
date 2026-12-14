# Immune-Brain public Skills 与内部 roles 指南

Immune-Brain 的 shipped public Skill surface 固定为十个入口：两个 Managed Path Skill 与八个 host-native 独立工具（工作流健康回顾 `revisit` 作为独立示例保存在 `examples/standalone-skills/revisit/`，不随插件打包）：

| Public Skill | 责任 | 下一步 |
| --- | --- | --- |
| `clarify` | 独立澄清需求、范围、假设和风险；`roundtable`/`adversarial` 是内部模式 | `draw-up` |
| `draw-up` | 创建或修订 Spec、Plan 和候选 TaskIntent（含内联轻量澄清）；不自动 Enrollment | `drive` |
| `drive` | 消费 validated Plan，协调执行、QA、Review、repair、learning 和恢复 | Kernel Tool / Planner / terminal |
| `fix-pr` | 独立 host-native PR repair；不进入 Managed Path | GitHub PR / host-native |
| `review-changes` | 独立 host-native 改动评审（GitHub PR、本地未提交改动或修订区间）、三门阻塞核验；仅 PR 目标自动发送 `gh pr review` 反馈；不修改工作区或分支，不进入 Managed Path | GitHub PR / 本地 Git / host-native |
| `prune-docs` | 独立 host-native 文档清理；显式 manifest 批准后执行；不进入 Managed Path | host-native |
| `slim` | 独立 host-native agent instruction 整理；显式 manifest 批准后执行；不进入 Managed Path | host-native |
| `prune-tests` | 独立 host-native 测试套件瘦身；显式 manifest 批准后执行；不进入 Managed Path | host-native |
| `design-review` | 独立 host-native 只读 UI/UX 与 design-contract 评审；不编辑文件、不生成 `DESIGN.md`；不进入 Managed Path | host-native |
| `propose-issue` | 独立 host-native GitHub Issue 提议：检索已有 Issues 查重、将模糊讨论收敛为清晰目标、不做具体设计与实现，确认后通过 `gh issue create` 创建；不进入 Managed Path | GitHub Issue / host-native |

旧的 Executor、QA、Review、repair、explorer、advisory、Compounder 和 Init entry
不再是可发现的 Skill。它们分别是 `drive` 的内部 role、runtime capability 或 TUI/Tool
操作；没有 alias、feature flag 或第二个 public surface。

## 协作拓扑

Managed native authority failure 必须 fail closed，只报告稳定原因和一个 same-Host recovery action；不得建议切换 Pi、Direct Path、其他 Host/worktree、unmanaged implementation 或自动重试。

```mermaid
graph TD
    User([用户请求]) --> Route{请求分类}
    Route -->|只读/解释/review-only| Host[Host-native]
    Route -->|重大歧义| Brainstorm[clarify]
    Route -->|清晰仓库变更| Planner[draw-up]
    Brainstorm --> Planner
    Planner --> Loop[drive]
    Loop --> Executor[internal executor]
    Loop --> QA[internal qa]
    Loop --> Review[internal code-review/ui-review]
    Loop --> Repair[internal test-fixer/fix-pr]
    Loop --> Learn[internal compounder]
    Loop --> Kernel[imm_kernel_canary]
    Review -->|scope expansion| Planner
```

## Public Skill 合同

### `clarify`

只在问题仍有 material ambiguity 时使用。它负责把假设、决策、风险和非目标整理成
`BR-*` 清单，并在所有 `BR-Q-*` 得到回答前阻止 Planner 继续。它不修改实现、不激活
workflow authority，也不替代 Planner 或 Loop。

### `draw-up`

Planner 是清晰仓库变更的默认规划阶段。它读取 routing projection，写入 Spec/Plan，
声明 Scope、Result、Verification、风险和 rollback 约束。Plan-only 输出保持
non-authoritative；Enrollment 由 literal user 和当前 Host 的原生 gate 拥有。

### `drive`

`drive` 是唯一的执行协调 public Skill。它通过 Kernel Assurance 操作与 `role_prompt_bridge.ts`
提供的内部角色契约协调各边界，并保持每个 boundary 的 authority：

- `executor`：当前 enrolled TaskIntent acceptance 与 `scope_hint` 的最小实现。
- `test-fixer` / `fix-pr`：显式委派的测试和 PR repair。
- `qa`：只消费 evidence，返回 pass/rework/replan。
- `code-review` / `ui-review`：只读 review；Stable Review Gate identifiers 为
  `imm-code-review` 和 `imm-ui-review`，这些是 gate IDs，不是 public Skill。
- `arch-explorer` / `advisory-reviewer`：只读探索、lens evidence 和 decision criteria。
- `compounder`：任务 closure、assurance 和 required reviews 完成后才捕获 reusable Learning。

这些 role prompt 的 canonical bytes 位于 `plugins/immune-brain/runtime/prompts/`，
packaged bytes 位于 `plugins/immune-brain/dist/role-prompts/`。Role bridge 直接读取
这些内部 prompt，不扫描 `skills/`，因此 public Skill registry 不会重新暴露内部 role。
Code Quality Guard 的详细维护者规范位于
`docs/reference/code-quality-guard.md`，并同步到 packaged `dist/docs/reference/`；
它约束 Executor、Review 和 repair 的正确性判断，不改变 QA authority，也不把风格偏好变成自动 rework。
分层规则（Dependency Rule、Port 切片、mapping 收敛、模块文档格式）位于
`docs/reference/layering-rules.md`，同样同步到 packaged `dist/docs/reference/`；它约束 Planner 的切片与依赖方向声明和 Executor 的实现顺序，仅在目标仓库声明了分层时适用，执行强制仍由 `tests/runtime-layering-boundary.test.ts` 负责。

## Project integration

Managed Path uses the project's existing structure. Explicit Skills create only
the artifacts and parent directories needed for the current request; runtime does
not install or validate project-wide instruction files.

Pi runtime 的 public loader 应发现十个 Skill，其中两个 Managed Path 入口（`draw-up`、`drive`）与八个
host-native 独立 Skill（`clarify`、`fix-pr`、`review-changes`、`prune-docs`、`slim`、`prune-tests`、`design-review` 和 `propose-issue`）。Canary Enrollment、Kernel evidence、
Review authorization 和 terminal settlement 通过当前 Host 的 foreground Tools/native gates 完成：

- `imm_canary_enrollment`：准备、rehearsal、literal-user confirmation、revalidation、commit。
- `imm_kernel_canary`：evidence、assurance、Review authorization 和 completion。
- `imm-code-review` / `imm-ui-review`：Review Gate identifiers，实际 dispatch 由 Loop role bridge 负责。

Canary Work 和 Work 不再是用户工作流入口。相关 extension/tool source 仅作为 runtime
实现保留，用户继续工作时进入 `drive`。

## Naming checklist

新 skill 名必须通过五项检查（#318，2026-10-28 采纳）：

1. 不是 Claude Code 内置命令（例如 `/plan`、`/run`、`/review`）。
2. 不是 Pi 内置命令（例如 `/plan`）。
3. 不与 mattpocock/skills、pstack 或 EGM 中已有的 skill 名重名。
4. 不与本插件的其他 skill 重名。
5. 不与本地 local user skill or command 重名：同名的用户或项目 command 会被当作 alias 解析，同名的用户或项目 skill 会让裸名入口不签发运行令牌（Pi 上 `skill:` 前缀同样不签发），只剩 Claude Code 上的 `/immune-brain:<name>` 可用。

Managed 主链路与常规独立 Skill 使用动词（`clarify → draw-up → drive`），不设兼容 alias。

## Surface 与验证

`plugins/immune-brain/skills/registry.yaml`、`dist/registry.yaml`、各公开 `SKILL.md`、
对应 `dist/<skill>.md` 和 package manifest 必须保持一致。未注册的旧 `dist/*.md`
entry files、旧 Skill directories 和兼容 aliases 必须不存在。

新 skill 立约定（2026-10-27 采纳，源自 google/elephant-goldfish-model 每个 skill
配 `TEST.md` 与 `test_scenarios.yaml`）：新 skill 随附行为场景——(双轮/多轮提示、
期望行为、禁止行为）写成的场景文件，与 contract 测试并行在 CI 里跑；示例场景
文件待后续补（与 E4 drift tooling 同批排期），约定本身先行。

建议验证：

```bash
bun scripts/sync-dist-docs.ts --check
bun test plugins/immune-brain/tests/skill-registry-consistency.test.ts
bun test tests/role-prompt-bridge.test.ts tests/loop-execution-routing.test.ts
```

## Output 与 authority

Public Skill 文档的输出保持 terse：结论、关键 evidence、Next Action。Internal roles
不得写 Plan、Spec、workflow state 或 QA closure，除非它们的明确 authority contract
允许该写入；Parent/Loop 负责合并 advisory 结果并触发下一个 boundary。
