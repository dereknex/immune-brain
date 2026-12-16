# Immune-Brain 用户指南

## 简介

Immune-Brain 是一套 **Skill-explicit Managed Path** 的 Pi 与 Claude Code 工作流。

普通 host input 保持 host-native，不执行自然语言 Managed 路由。只有显式进入 `draw-up` 或 `drive` 才启动新的 Managed workflow；已有 Assurance owner 始终通过 `drive` 恢复。

核心目标有两个：

- 高风险任务保留明确的 authority、证据和恢复边界。
- 普通任务不因文件数量、测试数量或常规返工承担 Plan、QA、Review 和流程弹窗开销。

## Public Skill surface

用户可发现的包内 Skill 有十个：两个 Managed Path 入口（`draw-up`、`drive`）与八个独立 host-native 工具（`clarify`、`fix-pr`、`review-changes`、`prune-docs`、`slim`、`prune-tests`、`design-review`、`propose-issue`）；仅用于会话证据复盘的 `revisit` 保留在 `examples/standalone-skills/`，不随运行包发布。
执行、QA、Review、repair 和 learning 都由 `drive` 与 runtime
内部 roles/tools 完成；它们没有独立的 public Skill 或兼容 alias。八个独立工具均保持 host-native，不进入 Managed Path。
`executor`、`code-review`、`fix-pr` 和 `test-fixer` 使用 Code Quality Guard 的正确性约束；
QA 仍只消费验收 evidence，不执行 Clean Code 风格门禁。

## 路由模型

### Managed Path：显式 Skill 入口

Host 不再按自然语言请求自动选择 Managed phase。用户显式调用 public Skill 后，Skill 负责进入对应 workflow；active Assurance projection 保持权威，但不会自动改写普通输入。

1. 已有 Assurance projection、TaskIntent、TaskRecord 或 reviewer follow-up：保持现有 owner，用户显式进入 `drive` 后继续。
2. 普通 host input：保持 host-native，不扫描 `.imm`，不创建 task authority。
3. 显式 `draw-up`：内联澄清实质歧义并创建候选 Spec/TaskIntent。
4. 显式 `drive`：消费已验证 Plan 或恢复 active task；literal-user Enrollment 由当前 Host 的原生 gate 承担。
5. Fast-Track 只压缩 Managed Path，不绕过 TaskIntent scope、Enrollment、QA、Review、authorization 或 completion。

显式 Skill 直接使用项目现有结构，并只创建当前 Spec、TaskIntent 或执行结果需要的目录和文件；不会安装、覆盖或校验项目级 `AGENTS.md` 或 `CONTEXT.md` 契约。

### Host-native Path：非变更请求

普通 host agent 可以解释、检查和 review，而不创建 Spec、Plan、TaskIntent、TaskRecord、State Ledger、QA、mandatory Review、HANDOFF 或 Compounder state。

## 用户确认边界

只为会产生特权或不可逆外部效果的 exact operation 请求 host confirmation：

- release、deployment、remote/external write；
- secret、credential、permission 变更；
- destructive deletion、irreversible mutation、Git history rewrite；
- authority discard、task stop、breaking intent revision、risk/policy override。

普通本地编辑、本地验证、host-native rework、scoped diff review 和完成报告不需要流程确认。Managed 的 evidence、QA、Review 与 completion authority 由 Kernel contract 决定。

## 快速上手

### 1. 显式进入 Skill

用户显式调用 `draw-up` 或 `drive`。普通 host input
不会扫描 `.imm`、不会安装项目契约，也不会因为包含 mutation 词而自动改写为 Skill 调用。

### 2. 继续当前 owner

- 只读、解释、review-only、Plan-only、明确 no-modification：host-native，不 Enrollment；
- 有实质歧义或清晰的新 mutation：`draw-up`；
- 已有 Assurance owner：`drive`。

### 3. 执行非变更请求

Host agent 直接完成 explanation、inspection 或 review，不创建 workflow authority。

### 4. 执行 Managed Kernel 工作

新的 Managed 任务使用一个 Git-tracked TaskIntent 与一个 worktree-local TaskRecord：

1. `draw-up` 定义目标、acceptance、risk 与 canonical scope envelope；后续任何 scope 扩展都是 breaking revision，需要重新 enrollment。
2. canonical `imm-kernel intent author/validate` 生成并验证 TaskIntent；`enrollment_ready=true` 表示 descriptor 结构、Git ownership 与 TaskIntent 约束满足 Enrollment 条件。
3. Parent 通过当前 Host 的 zero-write `status` 完成 preflight（单任务传 `task_id`、`/drive <Initiative>` 传 `initiative_slug` 以检测 `enrollment_blockers`，已有已校验 TaskIntent 时跳过冗余 pre-enrollment 探索），再通过 `enroll`（传入 `task_id` 或 `/drive <Initiative>` 的 `initiative_slug`）在当前 worktree 内原地完成 Enrollment，不创建 Lane worktree 或 Executor tab。对非冲突工作区基线，目标 `TaskIntent` 与绑定 `Spec` 作为规划产物豁免（`planningPaths`），范围（`scope_hint`）之外的 pre-existing staged/unstaged 文件（含 Initiative 规划草稿）保持不动且不阻塞 Enrollment；仅当 dirty 路径与目标 `scope_hint`、索引既有冲突或同路径覆盖发生重叠时，才以 `workspace_not_clean` 拒绝且不写入任何状态。原生 gate 显示绑定后的 TaskIntent identity，而在三端统一的 `/drive <Initiative>` entry-authorized 串行模式下，活动入口直接授权包括 `routine`、`material` 与 `critical` 在内的就绪 Slice，无前置/二次弹窗或 `critical_slice` 中断。Enrollment 只校验 TaskIntent、Git ownership、scope、workspace claim 与最终 authority 原子提交前提，acceptance descriptors 只在后置 QA 执行。Escape/host cancellation 是唯一的 pre-commit cancellation path；commit owner 建立后 settlement 不可取消。
4. Agent 在当前 owner 和当前用户选择的 worktree 内连续实现，并用 `git add -- <exact task paths>` 显式声明 task-owned `HEAD -> index` snapshot；禁止在 dirty worktree 使用 bulk staging。
5. `advance_assurance` 冻结 planning artifacts，并由 host deterministic QA 在当前 worktree 运行 acceptance descriptors；Kernel 在一个 mutation 内写入 QA attestation 与全部 acceptance results。timeout、输出上限、取消和进程树终止仍 fail closed。
6. `routine` 在 QA 后完成；`material` 与 `critical` 追加单一 host native Review（优先使用单步 `review_session.run_command` 并在后台等待结束，不设冗余 `schedule` 轮询定时器），`submit_review` 与 `submit_verification` 消费有效回执后自动停止受管会话并标记 `session_stopped: true`（仅当返回回退 `stop_command` 时才手动停止，失败会话保持开启以便排查），Review 通过后自动完成；结算响应已报告 `completed` 时不重复调用 `status`。
7. completion predicate 满足后，Kernel 将 `lifecycle` 转为 `done` 并释放 owner。

只有 Kernel projection 暴露唯一可授权操作时，Parent 才调用 `request_authorization`：解决未决用户决策、处理 replan boundary，或确认 `authorize_review_retry`。后者只为已耗尽两次 `incomplete` 的冻结 snapshot 追加一次 Review，不清历史、不重跑有效 QA、不批准 Review。新契约必须不同于已知旧契约；旧历史没有契约哈希时，原生确认须明确提示无法验证这一变化。取消不写入，授权不可跨 snapshot 复用。显式 stop 与 breaking Intent revision 使用各自的单次 current-Host native authority gate；QA、Review 和 normal completion 不经过该入口。任何 Managed native authority failure 都必须 fail closed，只返回稳定原因和一个当前 Host 恢复动作；不得建议切换 Pi、Direct Path、其他 Host/worktree、unmanaged implementation 或自动重试。

Immune-Brain 不创建、切换或删除 Git worktree。需要文件系统隔离时，用户应在启动 Pi 或 Enrollment 前自行创建并进入 worktree；主工作区仍可直接使用。由于 TaskRecord 与 workspace claim 是 worktree-local，任务结算前必须保留该 worktree。

Managed freshness、QA、Review、authorization 与 completion 都绑定同一个 TaskRecord scope envelope 和 index-backed digest。范围外 unstaged、untracked 或 staged paths 不会进入 task snapshot，也不会使 evidence stale；范围内 unstaged/untracked bytes、index mutation、unsupported object mode、path ambiguity 或 `HEAD` 变化均在 authority write 或 Review spawn 前 fail closed。Review current bytes 由已捕获的 Git blob OID 提供，不依赖 immutable bundle 之外的 live worktree bytes。

## 当前 authority 与存储

新的 Managed 生产路径使用 Assurance Kernel v4：

- `docs/plans/*.intent.json`：Git-tracked TaskIntent，保存目标、acceptance、scope hint、risk 与 revision；
- `.imm/state/tasks/<task-id>.json`：worktree-local TaskRecord v4（当前生产 authority），以 `lifecycle`、`artifact_state`、`attestations`、`findings` 与 `history` 保存唯一 durable workflow state；v3 记录只读保留、仅作 drain，新 enrollment 一律写 v4；
- `.imm/state/workspace.json`：当前 worktree 的 Managed ownership（`.imm/state/` 整体为 Git-ignored 运行态，terminal evidence 归 `.imm/audit/<task-id>/` tracked 存储）；
- Kernel content-hash CAS、锁与 transaction marker：保证 mutation 失败关闭并可恢复。

TaskIntent 与 TaskRecord 是独立 authority。对话 memory、session ID、HANDOFF 文本或 reviewer 自报结果都不能替代 Kernel record。

### Legacy v3 边界

v3 mutating commands 已退出生产路径。历史 v3 State Ledger 只能通过显式 read-only legacy audit 读取；v4 不自动迁移，也不会在首次写入时隐式升级旧状态。仍有 nonterminal v3 owner 的项目必须使用先前 runtime 完成 drain 或明确终止，之后才能进入 v4。

## 工作流入口

| 入口 | 用途 |
| --- | --- |
| `draw-up` | 内联澄清歧义并为仓库变更创建或修订候选 Spec/TaskIntent；不自动 Enrollment |
| `drive` | 消费已验证计划并协调执行、QA、Review、repair 与 settlement；不绕过 Planner 或 authority gate |
| `fix-pr` | 直接修复 GitHub PR 阻塞项（host-native，不修改 Managed authority） |

### Internal runtime operations

The following are runtime tools or TUI operations, not public Skills:

| 入口 | 用途 |
| --- | --- |
| `imm_kernel_canary` | Parent 调用的 artifact freeze、assurance、authorization 与 completion Tool |



## Managed 角色边界

| 角色 | 负责 | 不负责 |
| --- | --- | --- |
| Planner | 定义 Managed Spec/TaskIntent | 实现代码、QA closure |
| Executor/host agent | 在当前 owner 范围内实现并运行 focused verification | 改写 authority、手写 acceptance evidence、给自己签发 QA/Review approval |
| Deterministic QA | 执行 acceptance descriptors 并原子写入 host-attested QA attestation | 编辑实现、接受 stale attestation |
| Native Reviewer | 对锁定 snapshot 提供 advisory verdict | 直接写 Kernel authority、修改文件 |
| Host authorization | 展示 exact operation 并绑定 literal-user confirmation | 推断或扩大用户批准内容 |
| Compounder | 对已闭合工作按需沉淀可复用知识 | 阻塞普通 host-native completion、处理未闭合工作 |

并行只用于无状态只读工作，例如仓库探索、独立 advisory review 或测试 probe。Task mutation、QA decision、review authority 与 owner transition 保持串行。

Legacy v3 mutation entrypoints are retired and are not new-task operation paths。
历史兼容 alias 也不再作为 public Skill；需要执行、Review 或 learning 时，统一由
`drive` 通过内部 runtime role dispatch 完成。

## 配置

Immune-Brain 不维护独立的本机 TOML 配置或模型路由层。回复语言、bounded advisory subagent 授权与 Planner Initiative carrier 等偏好由 Pi 注入的全局或项目 `AGENTS.md` 指令提供；当前请求中的 literal-user 指令优先。Agent 默认继承当前 Pi session model，只有 host-native `Agent` 调用可以显式选择另一个 Pi 已配置模型。

详见 [`dist/docs/reference/immune-brain-config.md`](dist/docs/reference/immune-brain-config.md)。

## 适用边界

适合：

- 普通本地工程任务：仓库变更自动进入 Managed；只读请求保持 host-native 实现与验证体验；
- 高风险、公共契约、持久化、并发或多 owner 任务：Managed 提供明确 authority 和恢复边界；
- 需要审计 provenance、snapshot-bound approval 和可复现证据的长期项目。

不进入 workflow 的情况：

- generic chat；
- 与仓库工程结果无关的纯创意请求；
- 用户没有要求持久化或工程交付的临时讨论。
