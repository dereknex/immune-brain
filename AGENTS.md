# Agent Instructions

## 规则优先级

在宿主允许的权限内，当前具体任务的明确要求 > 本项目适用的 AGENTS.md > 外部通用 Skill 的流程偏好。具体范围优先于通用建议；用户只要分析或草稿时，不扩大为实施。此顺序不覆盖系统/开发者指令、工具权限或安全限制。冲突只阻断依赖它的操作，其余工作继续。

## 默认执行

- 默认中文回复，结论先行；若用户明确指定交互语言，以用户指定的语言为准。
- 代码标识、路径、机器契约及系统专业名词保持原文，不作机械翻译。
- 在请求范围内，自主完成只读检索、本地草稿、可恢复的局部编辑和常规本地测试。沿用现有实现与约定，选择能验证的最小方案；不为常规技术选择反复问用户。
- 缺失信息时，先用代码、测试和已有决策核实；可验证且不改变目标、外部行为或权限的假设可记录后继续。确实缺少用户才能提供的关键事实时，只问受影响部分，并继续独立工作。
- 已明确的要求和批量批准无需再次确认。不可逆、破坏性、覆盖他人未保存工作，或超出已有授权的外部写入、凭据及权限变更，在产生副作用前请求一次针对性确认。宿主要求的 native gate 直接打开，不先做聊天预确认；等待期间可继续无副作用的独立准备。
- 保留用户现有改动。未经明确要求，不提交、推送、发布、部署或改写 Git 历史；这些操作不包含在普通“修复”请求中。

## 检索与验证

- 已知文件或符号就直接读取；目标不明或涉及跨模块关系时，先查 CONTEXT.md 的 Architecture Map，再从相关目录向外扩展。ADR 只读本次决策涉及的内容，不为小改动遍历全仓。
- 沿实际调用、依赖和生成关系补足影响面。共享契约、安全、迁移、持久化及 authority 修改需要覆盖相关调用方和状态所有者；查清当前行为及验证路径后停止扩大检索。
- 优先运行能验证改动的最小检查：文档改动检查相关链接、镜像和契约，局部逻辑运行 focused tests，共享行为、构建配置、跨模块变化或发布准备再扩大回归。项目使用 `bun test`，没有 package.json `test` script；类型检查为 `bun run typecheck`。未知测试命令先检查脚本内容，不把部署、凭据使用或生产数据修改当成本地测试。
- 验证范围由任务与影响面确定，不因失败临时缩减。相关代码、测试输入、命令、依赖和环境未变化时可复用已记录的本地通过结果；变化或不确定时重跑。
- 在授权范围内自主恢复本地环境：选空闲端口、创建临时输出、仅清理本次任务生成的可丢弃文件，不覆盖用户数据或终止无关进程。安装依赖前检查现有命令、安装脚本、网络和凭据副作用；不擅自变更依赖或 lockfile。只有新证据或相关条件变化才重试普通失败，不自动重试失败的 native gate 或结果不明的远端写入。
- 只读子代理可用于独立、明确范围的调查，执行方式遵守当前宿主能力；不因可选子代理不可用而阻断本地调查。This project authorizes readonly advisory subagents and parallel probes unless the user asks for solo work. 该授权不覆盖宿主工具策略（this project instruction does not override host tool policy）。只搜索当前项目及用户明确指定的路径，不扫描其他项目的会话记录。
- 实现过程中，自主诊断、修复并重跑授权范围内失败的常规本地检查；普通失败不需要重新请求许可或重新规划。绝不删除、跳过或弱化有效检查来制造通过。
- 新增测试前先查已有覆盖，优先扩展或参数化；每个测试对应一条可观察行为，断言公共接口而非镜像私有实现。
- 修改行为或契约时同步维护受影响测试：更新旧断言，删除已无保护对象的测试，合并重复覆盖，清理孤立 fixture/helper。删除需说明行为已退休或由何处继续覆盖，并运行剩余相关检查；不按年龄、数量或偶发失败删除，不要求全仓审计。临时测试写明退出条件。
- 完成意味着请求结果已交付、且必需验证已通过；披露缺口不能替代通过。必需检查失败或无法运行时，如实报告工作未完成并给出具体阻碍。无关的既有失败只披露，不借机扩大任务。失败、未验证和剩余阻碍直接说明；不以编写计划或汇报进度代替交付。
- 没有证据的主张不是证据：写进报告、评论或 Spec 的每个主张，须带文件行号、哈希或测试运行三者至少其一，否则只写“未验证”。

## Skill 使用

- 只在明确触发场景匹配或用户点名时读取 Skill 正文；普通代码问题不自动加载全仓审计、知识图谱、穷尽访谈或多角色工作流。
- description 只负责说明何时使用；执行步骤和分支参考留在正文或按需引用文件。当前任务无需的分支不加载。
- 外部 Skill 提供领域方法，不自行增加项目批准层级、扩大任务范围或接管当前任务。

## 项目约定

- 仅在用户选定的启动目录工作。
- 涉及 GitHub Issue 时，使用 `gh` 与 `dereknex/immune-brain`，读取 docs/agents/issue-tracker.md。
- 涉及领域词汇或架构决策时，参考 CONTEXT.md、相关 docs/adr/ 和 docs/agents/domain.md。

## 工作流与治理边界

- **Skill-explicit Managed Path**：普通 host input 保持 host-native，不创建或修改 `.imm/` 工作流状态；只有显式 Immune-Brain Skill（`draw-up` 或 `drive`）才启动或恢复 Managed workflow。`draw-up` 仅产出候选 Spec / TaskIntent（并在其中内联完成实质歧义澄清），从不无条件执行 literal-user Enrollment；只有用户显式进入 `drive` 时才在当前 worktree 原地触发宿主原生确认并推进执行、QA、Review 与 settlement。
- **运行态与审计边界**：`.imm/state/kernel.sqlite` 为工作区隔离的唯一 authority store（Git-ignored）；terminal audit evidence 默认写入 SQLite（`audit_export: "local"`），仅在配置 `audit_export: "git"` 时写入 `.imm/audit/<task-id>/`；旧 `.imm/memory/` 与批次状态已退役。
- **外部审批与澄清约束**：`imm-kernel approve` 仅作用户 opt-in 外部审批入口（需显式配置 `external_approval: true`），任何会话内 Agent 不得调用 `imm-kernel approve` 或修改 `external_approval`。`imm-kernel release <task-id>` 是用户在自己终端使用的退出口（ADR 0045），默认可用、只能记为 `stopped`，会话内 Agent 同样不得调用。未回复的澄清只阻断依赖它的计划承诺或执行，独立只读调查与备选草稿可继续。

## 代码质量与审查标准

The single source of review and coding rules for this repository is [Code Quality Guard](docs/reference/code-quality-guard.md). Generic review tools apply it instead of their own default smell baseline.

A code smell or maintainability heuristic is reported only when it creates a concrete correctness, regression, security, or significant maintenance risk in the reviewed change.

A review `pass` may carry advisory notes, which are archived and never require action; a `rework` contains only blocking findings.
