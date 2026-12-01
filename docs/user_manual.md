# Immune-Brain 使用手册

Immune-Brain 是一套 Skill-explicit Managed 工作流，支持 Pi、本地交互式 Claude Code 与 Antigravity，并提供六个独立 host-native Skill。用户可发现九个 public Skills：

- `clarify`：澄清需求、约束、风险和非目标。
- `draw-up`：创建或修订 Spec、Plan 和候选 TaskIntent。
- `drive`：消费已验证的 Plan，协调执行、QA、Review、repair 和 settlement。
- `fix-pr`：直接诊断并修复一个 GitHub PR，不创建 Managed authority。
- `prune-docs`：在显式 manifest 批准后清理过期当前文档，不创建 Managed authority。
- `slim`：在显式 manifest 批准后整理 tracked agent instruction 文件，不创建 Managed authority。
- `prune-tests`：在显式 manifest 批准后合并、参数化或删除冗余测试，不弱化断言，不创建 Managed authority。
- `revisit`：从 Pi、Claude Code 与 Antigravity CLI session logs 及可选 committed audit 诊断工作流健康度与返工摩擦，不排名模型，只读不创建 Managed authority。
- `design-review`：对界面或 `DESIGN.md` 做只读 UI/UX 与 design-contract 评审，给出 `Before -> After` 修复建议，不编辑文件、不生成 `DESIGN.md`、不创建 Managed authority。
### `prune-docs`

独立处理过期当前文档的清理。它盘点仓库全部 tracked 当前文档，机械筛选候选，输出精确 manifest，用户显式批准后才执行删除或编辑。Git history 是非权威文档的唯一历史档案；它不维护 `retired`/`superseded` 文档墓地。它不创建或修改 Spec、TaskIntent、TaskRecord 或 Kernel state；不删除 active/frozen Spec、TaskIntent、TaskRecord、tombstone 或其他 `.imm` authority；已由 Managed task 拥有的文档仍通过 `drive` 继续。

### `slim`

独立整理 tracked `AGENTS.md`、`CLAUDE.md`、`GEMINI.md` 中的最小必要上下文。它盘点当前仓库根级和嵌套文件，按四项价值门槛分类，输出精确 manifest，用户显式批准后才删除冗余、改写规则或改为指向已有权威文档的指针。无法确认价值的规则保留为 `UNVERIFIED`；无法确定的冲突标记 `BLOCKED`。它不创建参考文档，不安装或校验项目级契约，不修改用户级全局文件，也不进入 Managed Path。`prune-docs` 仍只处理有证据的 stale 内容；两个 Skill 不互相调用。

### `prune-tests`

独立治理测试膨胀。它用仓库自身的测试、覆盖率和静态检查命令盘点测试并记录基线，机械筛选同构用例、重复 setup、可从权威清单派生的硬编码列表和失去保护对象的孤立测试，输出精确 manifest，用户显式批准后逐条修改。删除需要行为退休证明，或由覆盖率证明的包含关系；项目没有可用覆盖率工具时，此类条目保持 `UNVERIFIED`，只做不改变语义的合并与参数化。它不安装依赖、不弱化断言、不修改生产代码；纯文档措辞测试交给 `prune-docs`。

### `revisit`

独立诊断工作流健康度与摩擦链路，报告 sessions、turns、编辑量、工具分布与 candidate chains（不排名模型）。默认自动扫描本机存在的 Pi、Claude Code 与 Antigravity CLI 标准 session logs（可用 `--host` 指定 Host；仅传 `--root` 时按 Pi 目录读取），`--project` 按 cwd 子串限定。它不审查 diff、不写 session logs、不进入 Managed Path。

### `design-review`

独立评审界面或 `DESIGN.md` 的构图、可用性、可访问性与 design-contract 漂移。
它读取共享的 `docs/reference/` 检查清单，与内部 `ui-review` role 使用同一套标准，
但只输出只读发现和 `Before -> After` 修复建议。它不编辑文件、不生成 `DESIGN.md`、
不创建 Spec 或 TaskIntent，也不进入 Managed Path。

Executor、QA、Review、learning 和 architecture exploration 都是
`drive` 使用的内部 runtime roles/tools。Loop 内部同名 `fix-pr` role 与独立
`fix-pr` Skill 共享诊断语义，但 authority boundary 不同。Executor、Review、
PR repair 和 test repair 同时遵守 Code Quality Guard 的正确性约束；QA 只判断
记录的 acceptance evidence，不执行风格门禁。

## 路由模型

Host 只在用户显式进入 Immune Skill 时启动 Managed Path；普通 host input 保持 host-native：

- 只读、解释、review-only、Plan-only 和明确 no-modification 请求保持 host-native，不创建 workflow authority。
- 普通仓库变更不会被自然语言自动分类；用户显式进入 `clarify`、`draw-up` 或 `drive` 后才启动 Managed Path。
- 需求有重大歧义时进入 `clarify`，回答全部 `BR-Q-*` 后再进入 `draw-up`。
- 有效的 active Assurance/Kernel projection 保持权威；用户显式进入 `drive` 后恢复，不自动改写普通输入。
- `draw-up` 只产生候选计划和 TaskIntent，不自动 Enrollment。

```text
request
  -> host-native                    read-only / explanation / review-only
  -> clarify                 unresolved material ambiguity
  -> draw-up                    clear repository mutation
  -> drive                       validated Plan or active task recovery
```

显式 Skill 使用项目现有结构，并只创建当前工作需要的 artifact 及其父目录。Runtime 不安装、覆盖或校验项目级 `AGENTS.md`、`IMMUNE.md` 或 `CONTEXT.md`。

## 九个 public Skills

### `clarify`

用于需求澄清和风险暴露。它可以产生 brainstorm artifact，但不写实现代码、不激活 Plan，
也不拥有 Enrollment、Review 或 QA authority。`adversarial` 和 `roundtable` 是它的模式，
不是新的 Skill 入口。

### `draw-up`

用于定义 Scope、Spec、Plan 和 Verification。它必须先读取 routing projection，保留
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
4. Enrollment、unresolved user decision、explicit stop 与 breaking Intent revision 是当前 Host 的 literal-user native authority gates；QA 与 Review 通过后自动 settlement。authority failure 必须 fail closed，只给稳定原因和一个 same-Host recovery action，不得建议 Pi、Direct Path、跨 Host/worktree、unmanaged implementation 或自动重试。
5. Tool result 必须返回持久化 projection 和 `next_action`，中断后从 Kernel state 恢复。
6. 终态返回 `phase=done` 和 `next_action=none`；取消、失败和 settlement 不靠 promise resolution 推断。

内部 runtime 操作包括 `imm_canary_enrollment`、`imm_kernel_canary` 和必要的 Kernel CLI。它们不是 public Skills，不构成第二套用户工作流。

## 验证与发布

公共 surface 由 `skills/registry.yaml` 声明，必须与九个 `skills/*/SKILL.md`、对应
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
