# Immune-Brain 使用手册

Immune-Brain 是一套 Skill-explicit Managed 工作流，支持 Pi、本地交互式 Claude Code 与 Antigravity。插件随包发布十个 public Skills（两个 Managed Path 入口 + 八个独立 host-native 工具）：

- `draw-up`：创建或修订 Spec、Plan 和候选 TaskIntent，并在其中内联完成实质歧义澄清。
- `drive`：消费已验证的 Plan，协调执行、QA、Review、repair 和 settlement。
- `clarify`：独立做需求澄清、对抗/圆桌 framing 或显式穷尽访谈，不进入 Managed Path。
- `fix-pr`：直接诊断并修复一个 GitHub PR，不创建 Managed authority。
- `review-changes`：对单个 GitHub PR、本地未提交改动或一个修订区间执行多视角评审与三门阻塞核验；仅 PR 目标默认自动通过 `gh pr review` 发送 review feedback（不修改工作区、分支或 Managed authority）。
- `prune-docs`：只读审计并按精确 manifest 清理过时文档，不创建 Managed authority。
- `slim`：只读审计并按精确 manifest 精简 tracked `AGENTS.md`/`CLAUDE.md`/`GEMINI.md`。
- `prune-tests`：只读审计并按精确 manifest 合并或清理冗余测试，不弱化断言。
- `design-review`：只读评审 UI/UX 与 `DESIGN.md` 设计契约，不改文件、不生成 `DESIGN.md`。
- `propose-issue`：基于讨论先检索已有 GitHub Issues 查重，将模糊需求收敛为目标级 Issue 提议（不做具体技术设计与代码实现），经确认后创建 Issue。

另有面向 Immune-Brain 会话日志与审计诊断的独立指南 `revisit` 放在 `examples/standalone-skills/revisit/`（不随插件包发布，需要时复制到 Host 的 Skill 目录使用）。

## 随包独立工具与独立示例 Skills

### `clarify`

独立做需求澄清和风险暴露，可产生 brainstorm artifact，但不写实现代码、不激活 Plan，也不拥有 Enrollment、Review 或 QA authority。Managed 工作中的实质歧义由 `draw-up` 内联澄清，不需要先进入 `clarify`。

### `prune-docs`

独立处理过期当前文档的清理。它盘点仓库全部 tracked 当前文档，机械筛选候选，输出精确 manifest，用户显式批准后才执行删除或编辑。Git history 是非权威文档的唯一历史档案；它不维护 `retired`/`superseded` 文档墓地。它不创建或修改 Spec、TaskIntent、TaskRecord 或 Kernel state；不删除 active/frozen Spec、TaskIntent、TaskRecord、tombstone 或其他 `.imm` authority；已由 Managed task 拥有的文档仍通过 `drive` 继续。

### `slim`

独立整理 tracked `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 中的最小必要上下文。它盘点当前仓库根级和嵌套文件，按四项价值门槛分类，输出精确 manifest，用户显式批准后才删除冗余、改写规则或改为指向已有权威文档的指针。无法确认价值的规则保留为 `UNVERIFIED`；可由 lint、类型检查、测试或 hook 强制但尚无检查的规则标为 `ENFORCEABLE_CANDIDATE`，原文保留，并在报告的 `Enforceable candidates` 一节列出建议的检查方式与归属位置，由后续 Managed 任务落实检查，之后按已强制执行的规则处理原文，并保留必要的恢复步骤；无法确定的冲突标记 `BLOCKED`。它不创建参考文档，不安装或校验项目级契约，不修改用户级全局文件，也不进入 Managed Path。`prune-docs` 仍只处理有证据的 stale 内容；两个 Skill 不互相调用。

### `prune-tests`

独立治理测试膨胀。它用仓库自身的测试、覆盖率和静态检查命令盘点测试并记录基线，机械筛选同构用例、重复 setup、可从权威清单派生的硬编码列表和失去保护对象的孤立测试，输出精确 manifest，用户显式批准后逐条修改。删除需要行为退休证明，或由覆盖率证明的包含关系；项目没有可用覆盖率工具时，此类条目保持 `UNVERIFIED`，只做不改变语义的合并与参数化。它不安装依赖、不弱化断言、不修改生产代码；纯文档措辞测试交给 `prune-docs`。

### `review-changes`

独立评审单个改动目标：GitHub PR、本地未提交改动（已暂存 + 未暂存 + 未跟踪文件，开始时记录 `HEAD` 与 diff 哈希作为快照），或一个修订区间（单个 commit 即 `<sha>^..<sha>`）。它不修改工作区、索引、stash、refs 或本地/远端分支。显式指定的目标优先；未指定时若工作区有改动且分支有 PR，先询问而不默认选 PR。它先解析目标与文件构成、剔除生成产物，再按需分发只读子代理从 Spec 与 Standards 双轴排查，并对每项阻塞结论自己读 diff 并过 Reachability / Attribution / Prove-the-absence 三道门验真后输出报告（包括被反驳的误报结论）；Spec 轴的意图来源随目标而定（PR body 与关联 Issue、commit message、或用户说明的意图），没有来源时报告标为未检查。仅 PR 目标默认在报告完成后自动执行 `gh pr review` 发送 review feedback（他人 PR 存在已核验阻塞项用 `--request-changes`，仅建议、无阻塞或自己的 PR 用 `--comment`），除非用户明确要求仅本地评审；其他目标只输出本地报告。

### `revisit`（`examples/standalone-skills/revisit/`，不随包发布）

独立诊断工作流健康度与摩擦链路，报告 sessions、turns、编辑量、工具分布与 candidate chains（不排名模型）。默认自动扫描本机存在的 Pi、Claude Code 与 Antigravity CLI 标准 session logs（可用 `--host` 指定 Host；仅传 `--root` 时按 Pi 目录读取），`--project` 按 cwd 子串限定。它不审查 diff、不写 session logs、不进入 Managed Path。

### `design-review`

独立评审界面或 `DESIGN.md` 的构图、可用性、可访问性与 design-contract 漂移。
它读取共享的 `docs/reference/` 检查清单，与内部 `ui-review` role 使用同一套标准，
但只输出只读发现和 `Before -> After` 修复建议。它不编辑文件、不生成 `DESIGN.md`、
不创建 Spec 或 TaskIntent，也不进入 Managed Path。

### `propose-issue`

独立把前期讨论或模糊需求整理为目标级 GitHub Issue 提议。它先定位目标仓库并检索 open/closed Issues 查重（撞车已有单即停并给出原单链接，相关单仅引用边界），随后围绕问题、可观测目标与实质非目标做轻量澄清（不做任何技术设计或实现方案），在用户明确确认预览后的标题、标签与正文后再通过 `gh issue create --body-file` 创建 Issue，不修改仓库文件也不进入 Managed Path。

Executor、QA、Review、learning 和 architecture exploration 都是
`drive` 使用的内部 runtime roles/tools。Loop 内部同名 `fix-pr` role 与独立
`fix-pr` Skill 共享诊断语义，但 authority boundary 不同。Executor、Review、
PR repair 和 test repair 同时遵守 Code Quality Guard 的正确性约束；QA 只判断
记录的 acceptance evidence，不执行风格门禁。

## 路由模型

Host 只在用户显式进入 Immune Skill 时启动 Managed Path；普通 host input 保持 host-native：

- 只读、解释、review-only、Plan-only 和明确 no-modification 请求保持 host-native，不创建 workflow authority。
- 普通仓库变更不会被自然语言自动分类；用户显式进入 `draw-up` 或 `drive` 后才启动 Managed Path。
- 需求有重大歧义时由 `draw-up` 在候选 Spec / TaskIntent 中内联澄清，未回复的澄清只阻断依赖它的计划承诺。
- 有效的 active Assurance/Kernel projection 保持权威；用户显式进入 `drive` 后恢复，不自动改写普通输入。
- `draw-up` 只产生候选计划和 TaskIntent，不自动 Enrollment。

```text
request
  -> host-native                    read-only / explanation / review-only
  -> draw-up                    repository mutation (inline clarification of material ambiguity)
  -> drive                       validated Plan or active task recovery
```

显式 Skill 使用项目现有结构，并只创建当前工作需要的 artifact 及其父目录。Runtime 不安装、覆盖或校验项目级 `AGENTS.md` 或 `CONTEXT.md`。

## 三个 public Skills

### `draw-up`

用于定义 Scope、Spec、Plan 和 Verification，并内联澄清实质歧义。它必须先读取 routing projection，保留
Brainstorm Trace，并让每个 Step 有明确 Result、Scope 和 Verification。Planner 不直接
写入已存在的 TaskIntent，也不绕过当前 Host 的 literal-user native Enrollment。

### `drive`

是唯一的执行协调入口。它从 checkpoint 和 Kernel projection 继续工作，调用内部 roles：

| Internal role | Boundary |
| --- | --- |
| `executor` | 只修改当前 active Step 或已接受的 same-boundary follow-up |
| `test-fixer` / `fix-pr` | 只处理显式委派的测试或 PR blocker 文件 |
| `qa` | 只基于记录的 evidence 返回 pass/rework/replan |
| `code-review` / `ui-review` | 只读 Review；稳定 gate identifiers 仍为 `imm-code-review` 和 `imm-ui-review` |
| `arch-explorer` / `advisory-reviewer` | 只读探索和 advisory evidence |
| `compounder` | 只在闭环完成后写入 solution/ADR/memory learning |

这些 roles 由 `runtime/role_prompt_bridge.ts` 从 `runtime/prompts/` 或 packaged
`dist/role-prompts/` 加载，不经过 public Skill discovery。

### `fix-pr`

独立处理 GitHub PR review feedback、merge conflict 和 CI failure。它以远端 PR
metadata 和 `imm-pr-diag` 快照为真源，只修改 blocker 相关文件，验证后推送 PR branch。
它不创建或修改 Spec、TaskIntent、TaskRecord 或 Kernel state；已由 Managed task 拥有的
PR 仍通过 `drive` 继续。

## 执行边界

`drive` 保持以下边界：

1. 没有 validated Plan 时回到 `draw-up`。
2. Executor、QA、Review 和 Compounder 的职责由内部 role dispatch 提供，不能作为独立用户入口调用。
3. Scope expansion 回到 `draw-up`；不能在当前 Step 中静默扩大范围。
4. Enrollment、unresolved user decision、explicit stop 与 breaking Intent revision 是当前 Host 的 literal-user native authority gates；QA 与 Review 通过后自动 settlement。authority failure 必须 fail closed，只给稳定原因和一个 same-Host recovery action，不得建议 Pi、Direct Path、跨 Host/worktree、unmanaged implementation 或自动重试。人工退出始终可用（ADR 0045）：native stop 不受工作区状态影响；宿主不可用时，可在自己的终端运行 `imm-kernel release <task-id>`，任务只会记为 `stopped`，不改代码。
5. Tool result 必须返回持久化 projection 和 `next_action`，中断后从 Kernel state 恢复。
6. 终态返回 `phase=done` 和 `next_action=none`；取消、失败和 settlement 不靠 promise resolution 推断。

内部 runtime 操作包括 `imm_canary_enrollment`、`imm_kernel_canary` 和必要的 Kernel CLI。它们不是 public Skills，不构成第二套用户工作流。

## 验证与发布

公共 surface 由 `skills/registry.yaml` 声明，必须与三个 `skills/*/SKILL.md`、对应
`dist/<skill>.md`、package manifest 和实际 Pi loader 结果一致。未注册的旧 Skill 目录、
旧 dist entry files 和兼容 alias 不应重新加入 registry。

验证时至少运行：

```bash
bun run typecheck
bun scripts/sync-dist-docs.ts --check
bun test
bun run e2e
```

发布采用两段式流程：合并 version PR 通过 `bun run changeset:publish`（含 `verify:release`）发布到 npm `next` dist-tag；在 `immune-brain-v<version>` tag 运行 `bun run e2e:live` 生成并提交 `docs/evidence/e2e-live/<version>.json` 后，再通过 `promote` workflow / `bun run release:promote <version>` 推进 `stable` 分支与 npm `latest`。

`bun test` 中若本地明确停用了 `package.json` 的 `pi.extensions`，依赖 host extension
发现的测试会失败；恢复 shipped extension manifest 后再判断真实 package/loader 结果。
