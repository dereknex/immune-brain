# Spec: In-Place Terminal Audit Settlement, Post-Settlement Publish Gate, and Review/Planning Ergonomics

- **Task ID**: `settlement-audit-and-drive-ergonomics`
- **Design risk**: `High` — Modifies single-task terminal settlement Git integration (`workflow_autocommit.ts`), cross-host run-continuation state machine (`run_continuation.ts`, `run_continuation_session.ts`), `verification_descriptor/v2` parser diagnostics (`verification_descriptor.ts`), canonical and mirrored workflow/reviewer contracts (`BASELINE.md`, `drive.md`, `draw-up.md`, `code-review.md` / `authority-review/SKILL.md`), derived Claude/Antigravity bundles, and amends ADR 0024.
- **Design views**: Architecture layers, Service/component interfaces, Data flow, State transitions, Temporal sequence
- **Diagram decision**: required
- **Diagram reason**: Clarifies the end-to-end temporal sequence and state transitions across Herdr review/verification session slot observation (`ready` -> `running` -> `returned`), terminal audit export + settle commit/staging, and the post-settlement native publish confirmation gate.
- **Output language**: English (repository default per Output Language Gate; user-facing conversation replies follow `AGENTS.md` Chinese default).
- **Threat model and supported environment**: Single-machine local developer workstation running interactive Hosts (`claude-code`, `antigravity`, `pi`) over a trusted local Git repository (`Git >= 2.29`, UTF-8 paths, macOS/Linux) and Herdr supervised sessions. Adversarial external inputs are out of scope beyond bounded TaskIntent `verification_descriptor/v2` JSON inputs (enforced at 512 UTF-8 bytes per `argv` token and 64 tokens), symlink/traversal guards in `commitWorkflowPaths` / `stageSettledAuditPaths`, and non-authoritative session slot files under `.imm/state/sessions/`.

---

## Outcome and Slice Summary

- **Executable slice**: Single cohesive slice `settlement-audit-and-drive-ergonomics` (`risk: material`, `revision: 1`).
- **Closable result**:
  1. Settling a task `done` under `git_integration: "auto"` commits both the task's verified scoped changes and the run's exact exported `.imm/audit/<task-id>/<run-id>/{task-record.json,terminal-proof.json}` pair in one `imm(<task-id>): settled delivery` commit (or commits that exact audit pair alone when scoped changes were already committed with matching `diff_hash`), leaving zero untracked `.imm/audit/` files; settling `done` under `git_integration: "manual"` stages those two audit files without creating a commit; ADR 0024 is amended while preserving ADR 0032 `HEAD` audit reads.
  2. When `drive` settles `done` (`claim: null`) on a non-default feature branch with uncommitted staged task delivery (`manual`), unpushed commits, or no open Pull Request, `drive` prints its terminal summary + history digest and proactively opens one current-Host confirmation prompt in the same turn naming branch, remote, pending commit scope, PR title, and linked Issue, executing optional `manual` commit -> `git push -u` -> `gh pr create` (or push-only update if an open PR already exists) upon confirmation.
  3. `run_continuation_session.ts` and `decideRunContinuation` track Herdr `review_session` and `verification_session` result slots (`ready` -> `running` while `session-await.json` is `0` bytes -> `returned` once `session-await.json` is non-empty), allowing Antigravity, Claude Code, and Pi continuation boundaries to yield `wait` during background `imm-session await` without false `"Stop hook blocked termination"` errors or timer polling, and `code-review.md` / `authority-review/SKILL.md` explicitly permit multi-path read-only `git --no-pager diff <base_head> <review_commit> -- <paths...>` within one Git command.
  4. `dist/draw-up.md` links `[docs/reference/planning-quality-gate.md](docs/reference/planning-quality-gate.md)` so packaged installs resolve `dist/docs/reference/planning-quality-gate.md` without `ENOENT`, documents the `512`-byte per-`argv` token and `64`-token bounds, and `verification_descriptor.ts` reports offending `argv[<index>]`, actual UTF-8 byte length, and `(max 512 bytes)` when rejecting oversized or invalid `argv` entries.
- **Remaining gap**: `none` (delivers 100% of the confirmed Brainstorm outcome in one TaskIntent).

---

## Lifecycle & State Diagram

```mermaid
flowchart LR
    R1["Herdr Review/Verification Slot (ready)"] -->|"imm-session await creates 0B session-await.json"| R2["Background Await (running: Stop yields wait)"]
    R2 -->|"result.json written and await exits (>0B session-await.json)"| R3["Verdict Ready (returned: nudge submit)"]
    R3 -->|"submit_review / submit_verification settles done"| S1["Kernel Settlement (storage.ts exports .imm/audit/<task>/<run>/)"]
    S1 -->|"withSettleCommit: auto"| G1["1 Commit: scoped changes + audit pair"]
    S1 -->|"withSettleCommit: manual"| G2["git add -- audit pair (staged, no commit)"]
    G1 --> P1["drive Terminal Summary + Single Host Publish Confirmation"]
    G2 --> P1
    P1 -->|"User confirms on non-default branch"| P2["Optional manual commit -> git push -u -> gh pr create"]
```

---

## User scenarios

- `BR-SCN-01` — Mode: `automated` | Mapping: `A1`
  - **Actor**: Developer running `/immune-brain:drive` in a repository with `git_integration: "auto"`
  - **Given**: An enrolled TaskIntent on a feature branch passes QA and Review and settles `done`
  - **When**: Settlement completes in the working tree
  - **Then**: `git log -n 1 --name-only` on `HEAD` lists both the task's changed files and `.imm/audit/<task-id>/<run-id>/task-record.json` plus `terminal-proof.json` in the single `imm(<task-id>): settled delivery` commit, and `git status --short` shows no untracked `.imm/audit/` files.
- `BR-SCN-02` — Mode: `automated` | Mapping: `A1`
  - **Actor**: Developer running `/immune-brain:drive` in a repository with `git_integration: "manual"`
  - **Given**: An enrolled TaskIntent settles `done` in the working tree
  - **When**: The developer runs `git status --short` after settlement
  - **Then**: Both the task's scoped changes and `.imm/audit/<task-id>/<run-id>/task-record.json` plus `terminal-proof.json` appear staged in the index with no runtime commit created.
- `BR-SCN-03` — Mode: `manual` (`manual_reason`: Requires an interactive Host LLM turn after `drive` settlement plus live `git push -u` and `gh pr create` against a remote GitHub repository, which offline deterministic QA descriptors cannot execute; contract rules are pinned by `A4`.)
  - **Actor**: Developer finishing `/immune-brain:drive` on a non-default feature branch with no open Pull Request
  - **Given**: The task has settled `done` and printed its terminal summary
  - **When**: `drive` presents the single post-settlement confirmation naming the branch, remote, commit scope, and proposed PR details, and the developer confirms
  - **Then**: Any pending `manual` task delivery is committed, the branch is pushed to `origin` in a single push, and `gh pr create` outputs the created Pull Request URL in the same turn.
- `BR-SCN-04` — Mode: `automated` | Mapping: `A2`
  - **Actor**: Developer running `/immune-brain:drive` in Antigravity CLI for a `material` or `critical` task
  - **Given**: QA passes and `advance_assurance` returns a `review_session` whose `imm-session await` command moves to the background after 10 seconds
  - **When**: The agent ends its turn to wait for the background `imm-session await` task
  - **Then**: The turn yields without a `"Stop hook blocked termination"` error or timer-polling messages, and resumes once `imm-session await` exits.
- `BR-SCN-05` — Mode: `automated` | Mapping: `A3`, `A4`
  - **Actor**: Developer or Planner running `/immune-brain:draw-up`
  - **Given**: A candidate TaskIntent includes a verification `argv` element longer than 512 bytes, or the Planner opens the `Planning Quality Gate` reference from the installed plugin
  - **When**: `imm-kernel intent author` validates the candidate and the Planner reads the linked reference
  - **Then**: The validation error output names the offending `argv` index, its byte length, and the `512`-byte limit, and the `Planning Quality Gate` file opens without a missing-file error.

---

## Decisions

| ID | Source | Decision |
| --- | --- | --- |
| `D1` | `BR-REQ-01` | Under `git_integration: "auto"`, `commitSettledDelivery` includes the settled `done` run's exact non-ignored exported audit pair (`.imm/audit/<task-id>/<run-id>/task-record.json` and `.imm/audit/<task-id>/<run-id>/terminal-proof.json`, or legacy flat pair when `runId === null`) alongside `identity.changed_paths` in the single `imm(<task-id>): settled delivery` commit; if scoped changes were already committed with matching `diff_hash`, it commits the dirty audit pair alone; post-settlement scope drift (`unstaged_scope_paths.length > 0` or `diff_hash !== settled`) still skips committing anything; ADR 0024 gains an `Amendment: in-place terminal audit pair` section while preserving ADR 0032. |
| `D2` | `BR-REQ-02` | Under `git_integration: "manual"` (and unset default), `withSettleCommit` writes no commit and returns the completion payload without a `settle_commit` field, while staging (`git add --`) only the settled `done` run's exact non-ignored exported audit pair when scoped identity still matches `settled` with no unstaged scope drift; Git-ignored paths and symlinked parent components are never force-added. |
| `D3` | `BR-REQ-03` | `dist/drive.md` and `BASELINE.md` specify that after printing the terminal `done` summary and history digest on a non-default branch (`branch !== "main" && branch !== "master"`, non-detached) when pending staged task delivery (`manual`), unpushed commits, or no open PR exists, `drive` proactively presents one current-Host confirmation prompt naming exact branch, remote, pending commit scope, PR title, and linked Issue (`Fixes #<n>` when evidenced), executing optional scoped+audit `manual` commit -> `git push -u origin <branch>` -> `gh pr create` (or push-only update if an open PR already exists) only after explicit user confirmation; never silent push/PR, never direct push to `main`/`master`, never `--force` or `--amend`, and no new `config.json` keys. |
| `D4` | `BR-REQ-04` | `ContinuationMetadata` in `run_continuation_session.ts` tracks `review_session_output: string | null` and `review_operation: "review" | "verification" | null` from `advance_assurance` (`review_ready` `review_session.output_path`) and `submit_review` / `advance_assurance` (`verification_ready` `verification_session.output_path`). At a `stop` boundary while `next_obligation === "run_review"`, slot inspection derives effective `review` state when `review_session_output` is set and its slot directory exists: `!exists(session-await.json) && !exists(output_path)` -> `"ready"` (blocks premature stop with create+await guidance); `exists(session-await.json) && size(session-await.json) === 0` -> `"running"` (`decideRunContinuation` sets `wait = true`, returning `{ kind: "none" }` with zero Stop block, zero `stop_blocks` increment, and zero `unchanged_observations` increment); `size(session-await.json) > 0` (or `exists(output_path)` when `session-await.json` is absent) -> `"returned"` (nudges `submit_review` or `submit_verification` matching `review_operation`). `submit_review` (`review_incomplete_retry`, `completed`, `rework`) and `submit_verification` clear or transition the tracked slot cleanly. |
| `D5` | `BR-REQ-05` | `runtime/prompts/code-review.md` (propagated to `dist/role-prompts/code-review.md` via `sync-dist-docs.ts` and `skills/authority-review/SKILL.md` via `build-claude-plugin.ts`) clarifies that `"Run one Git command at a time"` permits passing multiple changed paths (or reading a bounded full diff) in a single read-only `git --no-pager diff <base_head> <review_commit> -- <path1> <path2> ...` call so 5–15 file reviews complete well within turn budget while keeping `-C`, pipes, redirection, and live worktree reads prohibited. |
| `D6` | `BR-REQ-06` | `dist/draw-up.md` changes bare `` `docs/reference/planning-quality-gate.md` `` to `[docs/reference/planning-quality-gate.md](docs/reference/planning-quality-gate.md)` (which keeps the substring `docs/reference/planning-quality-gate.md` while resolving relative to `dist/draw-up.md` to `dist/docs/reference/planning-quality-gate.md` in installed plugins) and states the `512`-byte per-`argv` token and `64`-token limits under `Verification Descriptor Discipline`; `verification_descriptor.ts` keeps prefix `"verification argv must contain bounded literal strings"` and appends `: argv[<i>] is not a string`, `: argv[<i>] contains control characters`, or `: argv[<i>] is <actual> bytes (max 512 bytes)`. |
| `D7` | `BR-DEC-03` | Retain all four workflow-ergonomics workstreams in one `material` TaskIntent (`settlement-audit-and-drive-ergonomics`) with `scope_size_reason` because only `D1`–`D3` touch a primary delivery/confirmation boundary while `D4`–`D6` are read-only continuation, reviewer prompt, and parser diagnostic improvements that share the same derived Claude and Antigravity plugin bundles. |

---

## Discovery Evidence

- `plugins/immune-brain/runtime/assurance/workflow_autocommit.ts:171-285` — `commitWorkflowPaths`, `commitSettledDelivery`, and `withSettleCommit` currently commit only `identity.changed_paths` under `auto` and return untouched under `manual`.
- `plugins/immune-brain/runtime/kernel/storage.ts:1153-1230` & `plugins/immune-brain/runtime/kernel/storage_paths.ts:153-191` — `exportTerminalAudit` writes `.imm/audit/<task-id>/<run-id>/{task-record.json,terminal-proof.json}`, and `readSettledTaskEvidence` resolves `runId` (non-null for run-scoped layout, `null` for legacy flat layout).
- `plugins/immune-brain/runtime/kernel/enrollment.ts:54-57,232-236` & `plugins/immune-brain/runtime/workspace_scope.ts:793-817` — `singleTaskEnrollmentDirt` blocks subsequent Enrollment with `workspace_not_clean` when untracked `.imm/audit/<task-id>/` files remain in the checkout.
- `plugins/immune-brain/runtime/host-core/runtime.ts:538-552` & `plugins/immune-brain/runtime/host-core/mcp_runtime.ts:228-238` — Host completion boundary wraps `advance`, `submitReview`, and `submitVerification` with `withSettleCommit` and `withCompletionDelivery`.
- `plugins/immune-brain/runtime/assurance/cli_review.ts:360-470` — `prepareReview` and `prepareVerification` allocate `.imm/state/sessions/{review|verify}-<id>/`, populate `review_session.output_path` / `verification_session.output_path`, and set `await_command` writing `session-await.json` in that slot directory.
- `plugins/immune-brain/runtime/assurance/run_continuation.ts:72-132`, `plugins/immune-brain/runtime/host-core/run_continuation_session.ts:193-329`, `plugins/immune-brain/runtime/antigravity/run_continuation.ts:284-330`, `plugins/immune-brain/runtime/claude/run_continuation.ts:76-129`, `plugins/immune-brain/.pi-extension/pi-run-continuation.ts:180-325` — Shared continuation state machine currently inspects only `agent_params.prompt`, leaving Herdr `review_session` / `verification_session` in `unobserved` and triggering false `Stop` hook blocks during background `imm-session await`.
- `plugins/immune-brain/runtime/verification_descriptor.ts:6-14,63-87` — `VERIFICATION_DESCRIPTOR_BOUNDS.max_arg_token_bytes = 512` and `max_arg_tokens = 64`; `command()` throws generic `"verification argv must contain bounded literal strings"` without naming index or byte length.
- `plugins/immune-brain/runtime/prompts/code-review.md`, `scripts/build-claude-plugin.ts:48-66`, `scripts/dist-sync-manifest.ts:30-79`, `docs/agents/derived-files.json:4-243` — Source-to-derived generation chain for `authority-review/SKILL.md`, `dist/role-prompts/code-review.md`, `dist/claude/mcp-server.mjs`, and `plugins/immune-brain-antigravity/**`.
- `docs/adr/0024-git-integration-preference.md:45-82`, `docs/adr/0025-run-entry-decision-hosting.md:54-56`, `docs/adr/0032-revisit-reads-committed-audit.md:15-18`, `docs/adr/0043-loop-daemon-freeze-and-extraction.md:47` — Settled delivery commit rules, remote push/PR confirmation boundary, and `HEAD`-based audit reader contract.
- `tests/workflow-autocommit.test.ts:343-446`, `tests/e2e/single-task.e2e.ts:109-127`, `tests/workflow-effect-boundaries.test.ts:180-234`, `tests/technical-design-conformance-contract.test.ts:214-246`, `tests/claude-host-package.test.ts:493-512` — Existing unit, contract, packaging, and E2E test seams.

---

## Technical Design

### 1. Architecture layers
- **Layer responsibilities & dependency direction**: `Kernel (storage.ts, storage_paths.ts)` <- `Assurance (workflow_autocommit.ts, run_continuation.ts, verification_descriptor.ts)` <- `Host-Core (run_continuation_session.ts, runtime.ts, mcp_runtime.ts)` <- `Adapters (antigravity/run_continuation.ts, claude/run_continuation.ts, .pi-extension/pi-run-continuation.ts)` <- `Packaged contracts & CLI/Bundles`.
- **Ownership & prohibited coupling**: `Kernel` imports nothing from `Assurance`, `Host-Core`, or `Adapters`; `Assurance` imports nothing from `Host-Core` or `Adapters`; Host adapters share continuation slot projection strictly through `host-core/run_continuation_session.ts` with zero cross-adapter imports (enforced by `tests/runtime-layering-boundary.test.ts`).

### 2. Service/component interfaces
- `settledRunAuditPaths(root: string, taskId: string, evidence: SettledTaskEvidence): string[]` and `stageSettledAuditPaths(projectRoot: string, taskId: string, signal?: AbortSignal): string[]` in `plugins/immune-brain/runtime/assurance/workflow_autocommit.ts`:
  - **Inputs**: `projectRoot`, `taskId`, `SettledTaskEvidence`, optional `AbortSignal`.
  - **Outputs**: `string[]` of existing repository-relative audit files (`.imm/audit/<task-id>/<run-id>/task-record.json` and `terminal-proof.json` when `evidence.runId` is non-null, or `.imm/audit/<task-id>/{task-record.json,terminal-proof.json}` when `evidence.runId === null`). `stageSettledAuditPaths` runs `git add -- <non-ignored audit paths>` in `manual` mode only when scoped identity still matches `settled` with no `unstaged_scope_paths`.
  - **Errors & compatibility**: Ignored paths (`git check-ignore`) and symlinked parents (`assertListedPath`) are skipped/refused without undoing Kernel settlement; `SettleCommitResult` and `withSettleCommit` return shape under `manual` remain unchanged (`{ state: "completed", ... }` without `settle_commit`).
- `TaskContinuationObservation` (`plugins/immune-brain/runtime/assurance/run_continuation.ts`) & `ContinuationMetadata` (`plugins/immune-brain/runtime/host-core/run_continuation_session.ts`):
  - `TaskContinuationObservation` adds optional `review_operation?: "review" | "verification"` alongside `review: ReviewContinuationState`.
  - `ContinuationMetadata` adds nullable `review_session_output: string | null` and `review_operation: "review" | "verification" | null`. When reading persisted metadata from older sessions that omit these fields, `readMetadata` defaults both to `null` (never throwing `"invalid continuation metadata"`).
- `parseVerificationDescriptor` (`plugins/immune-brain/runtime/verification_descriptor.ts`):
  - Signature and `VerificationDescriptorError` class remain identical; `argv` validation keeps `"verification argv must contain bounded literal strings"` as prefix and appends exact index, byte count, and `(max 512 bytes)` bound detail.

### 3. Data flow
- **Settlement flow**: `SQLite commit + exportTerminalAudit (.imm/audit/<task>/<run>/{task-record.json,terminal-proof.json})` -> `HostRuntime` `withSettleCommit` -> `readGitIntegrationPreference`:
  - Under `auto`: `identity.changed_paths` + `settledRunAuditPaths` -> `commitWorkflowPaths(..., subject: "imm(<task-id>): settled delivery")` -> `withCompletionDelivery`.
  - Under `manual`: `stageSettledAuditPaths` validates `identity` matches `settled` and no `unstaged_scope_paths`, excludes Git-ignored files via `git check-ignore`, validates safe paths via `assertListedPath`, and executes `git add -- <audit paths>` -> `withCompletionDelivery`.
- **Continuation slot flow**: `advance_assurance` / `submit_review` / `submit_verification` JSON response -> `applyRunContinuationEvent(tool_result)` stores `review_session_output` (`review_session.output_path` or `verification_session.output_path`) & `review_operation` -> `Stop` hook / `agent_before_settle` inspects `join(dirname(review_session_output), "session-await.json")` and `review_session_output` -> projects effective `review` state (`"ready" | "running" | "returned"`) and `review_operation` into `decideRunContinuation`.

### 4. State transitions
- **Continuation `review` states** (when `next_obligation === "run_review"` and `review_session_output !== null`):
  - `unobserved` -> `ready`: `advance_assurance` returns `review_ready` with `review_session.output_path` (or `submit_review` returns `verification_ready` with `verification_session.output_path`).
  - `ready` -> `running`: `session-await.json` exists in slot dir with `size === 0` (`imm-session await | tee session-await.json` started and still running). `decideRunContinuation` returns `{ action: "wait", ... }` (no Stop block, `stop_blocks` unchanged, `unchanged_observations` unchanged).
  - `running` -> `returned`: `session-await.json` has `size > 0` or `output_path` (`result.json`) exists. `decideRunContinuation` returns `{ action: "continue", next_action: "Call submit_review..." | "Call submit_verification..." }`.
  - `ready | running | returned` -> `unobserved | rejected`: `submit_review` or `submit_verification` clears `review_session_output` / `review_operation` on terminal settlement, rework, or `review_incomplete_retry`, or records `rejected` + `recovery_action` on recoverable failure. If slot directory was already cleaned up externally while `review_session_output !== null`, fall back safely to `unobserved` (`Call advance_assurance to recover or prepare...`).
- **Settlement Git states**:
  - `done` (`diff_hash === settled`, `unstaged_scope_paths.length === 0`) + `auto` -> single commit containing dirty `identity.changed_paths` ∪ dirty non-ignored `auditPair`.
  - `done` (`diff_hash === settled`, `unstaged_scope_paths.length === 0`) + `manual` -> non-ignored `auditPair` staged in Git index; `HEAD` unchanged.
  - `done` + post-settlement scope drift -> neither scoped drift nor audit files committed/staged (`reason: "...changed after settlement..."`).

### 5. Temporal sequence
1. `advance_assurance` returns `review_ready` with `review_session` -> Host records `review_session_output` and `review_operation: "review"`.
2. Parent executes `imm-session create` then `imm-session await ... | tee .../session-await.json` (`tee` creates 0-byte `session-await.json`; command backgrounds after 10s).
3. Parent ends its turn -> Host `Stop` hook / `agent_before_settle` observes 0-byte `session-await.json` -> `decideRunContinuation` returns `wait` -> turn yields cleanly without Stop block or timer polling.
4. Reviewer writes `result.json`, `imm-session await` flushes `session-await.json` (>0 bytes) and exits -> reactive wakeup delivers completion -> Parent calls `submit_review`.
5. On `pass`, Kernel commits terminal `done` state and `exportTerminalAudit` writes `.imm/audit/<task-id>/<run-id>/{task-record.json,terminal-proof.json}`.
6. `withSettleCommit` commits (`auto`) or stages (`manual`) the exact audit pair alongside scoped delivery; Parent runs `imm-session stop`, prints terminal summary + `history[]` digest.
7. On non-default feature branch (`!== main/master`, non-detached) with pending `manual` changes, unpushed commits, or no open PR, `drive` opens one current-Host confirmation gate naming branch, remote, commit scope, PR title, and linked Issue -> on confirmation, executes optional commit -> `git push -u origin <branch>` -> `gh pr create` (or push-only update if an open PR already exists) in the same turn.

### 6. False-Compromise Check
`No false compromise detected`:
- *Audit tracking vs commit friction*: Resolved by committing/staging the run's exact exported `.imm/audit/<task-id>/<run-id>/` pair inside the existing single-task settlement boundary rather than weakening ADR 0032 `HEAD` audit verification or creating two commits.
- *Remote mutation confirmation vs post-settlement PR continuity*: Resolved by proactively presenting one single-turn Host confirmation gate immediately after `drive` prints its `done` summary rather than adding silent push flags or abandoning the user at a dead stop.
- *Premature Stop protection vs background `await` yielding*: Resolved by observing the slot's real `session-await.json` / `result.json` lifecycle in `host-core/run_continuation_session.ts` without introducing brittle `Bash` command-parsing hooks or disabling premature-stop protection when `await` has not started.

---

## Settlement-Design Enumeration

- **Trigger sources**:
  - `advance_assurance` (`review_ready`, `verification_ready`, `completed`), `submit_review` (`completed`, `rework`, `verification_ready`, `blocked`), `submit_verification` (`completed`, `rework`, `blocked`), `status` / `enroll`.
  - Host turn `stop` / `agent_before_settle` boundary, `prompt` (`UserPromptSubmit`), `session_end`, and reactive background task wakeup when `imm-session await` exits.
  - External slot file transitions (`session-await.json` 0-byte creation, `session-await.json` exit payload write, `result.json` write, slot cleanup) and Git working-tree / `.gitignore` state at settlement.
- **State inventory**:
  - `ContinuationMetadata.review`: `"unobserved" | "ready" | "running" | "returned" | "rejected"`, paired with `review_session_output: string | null` and `review_operation: "review" | "verification" | null`.
  - `Settlement Git outcome`: `auto` single `imm(<task-id>): settled delivery` commit (`committed: true | false`), `manual` staged audit pair (`withSettleCommit` returns unchanged result), or skipped due to post-settlement scope drift / Git hook refusal.
- **Terminal ownership**:
  - **Authoritative**: Kernel SQLite terminal `done` transaction + `exportTerminalAudit` files for `Settlement`; `commitWorkflowPaths` (with `reference-transaction` guard) for `auto` commit; `submit_review` / `submit_verification` for consuming review/verification verdicts; explicit user confirmation in the current Host for post-settlement `manual` commit, `git push`, and `gh pr create`.
  - **Non-authoritative**: `session-await.json` (0-byte vs populated), `review_session_output` file existence, Stop hook `wait` yield, background task timer ticks, and terminal prose. `session-await.json` only guides whether a Host turn yields `wait` or nudges `submit_*`; it never validates verdicts or mutates Kernel state.
- **Same-state-machine coverage**:
  - Settlement & commit/staging owners: `plugins/immune-brain/runtime/assurance/workflow_autocommit.ts`, `plugins/immune-brain/runtime/host-core/runtime.ts`, `plugins/immune-brain/runtime/host-core/mcp_runtime.ts`, `docs/adr/0024-git-integration-preference.md`, `tests/e2e/single-task.e2e.ts`.
  - Run continuation & Host adapters: `plugins/immune-brain/runtime/assurance/run_continuation.ts`, `plugins/immune-brain/runtime/host-core/run_continuation_session.ts`, `plugins/immune-brain/runtime/antigravity/run_continuation.ts`, `plugins/immune-brain/runtime/claude/run_continuation.ts`, `plugins/immune-brain/.pi-extension/pi-run-continuation.ts`.

---

## Devil's Advocate Audit

- **Rollback resilience**: Reverting the single commit for this TaskIntent restores prior `workflow_autocommit.ts`, `run_continuation_session.ts` (whose metadata reader accepts old serialized shapes without new keys), `verification_descriptor.ts`, contracts, and derived bundles with zero SQLite schema or `.imm/audit/` format migrations. If execution stops mid-way or staging is partially applied, Kernel SQLite remains authoritative and `.imm/audit/<task-id>/` staging can be cleared with `git reset HEAD -- .imm/audit/<task-id>/`.
- **Verification vanity**:
  - `A1` executes real temporary Git repositories with `seedKernelRunForTest` + `recoverKernelStoreFollowUps`, verifying `git log`/`git show --name-only` and `git status --short` for both `auto` and `manual` (plus negative controls: post-settlement scope drift skips commit/stage; already-committed scope commits audit pair alone; `.gitignore`-excluded `.imm/` does not crash or force-add; unrelated dirty/staged paths stay untouched; legacy flat `runId === null` audit path works).
  - `A2` exercises `decideRunContinuation`, `applyRunContinuationEvent`, `antigravityRunContinuationHook`, `runContinuationHookOutput`, and Pi continuation against real slot directories (`!session-await.json` -> block; `0B session-await.json` -> `wait` / no block; `>0B session-await.json` -> nudge `submit_review` / `submit_verification`; missing slot dir -> fallback; `runtime-layering-boundary.test.ts` enforces dependency direction).
  - `A3` exercises `parseVerificationDescriptor` at exact `512`-byte UTF-8 boundary (including multi-byte characters), `513`-byte rejection reporting index + byte count + `(max 512 bytes)`, `65`-token bound, non-string token, and control-character token.
  - `A4` & `A5` verify packaged contract invariants, `readFileSync` resolution of `[docs/reference/planning-quality-gate.md](docs/reference/planning-quality-gate.md)` from `plugins/immune-brain/dist/draw-up.md` and `plugins/immune-brain-antigravity/dist/draw-up.md`, multi-path `git diff` rules in `authority-review/SKILL.md` / `code-review.md`, `tsc`, `sync-dist-docs.ts --check`, `build-claude-plugin.ts --check`, and `build-antigravity-plugin.ts --check`.
- **Spec dilution detection**: All 17 upstream `BR-*` IDs map 1-to-1 to `D1`–`D7` and `A1`–`A5`; `BR-SCN-03` is declared `manual` with explicit rationale instead of faking live GitHub PR creation with a mock-only check, while `A4` verifies all contract rules in `BASELINE.md` and `dist/drive.md`.

---

## Acceptance and Verification Mapping

| ID | Source | Done looks like | Agreed seam | Scenarios | Controls (Positive / Negative / Bound) |
| --- | --- | --- | --- | --- | --- |
| `A1` | `BR-REQ-01`, `BR-REQ-02`, `BR-DEC-01` | Under `auto`, `commitSettledDelivery` commits scoped changes + exported `.imm/audit/<task-id>/<run-id>/` pair in 1 `imm(<task-id>): settled delivery` commit (or audit pair alone if scope was pre-committed) with 0 untracked audit files; under `manual`, `withSettleCommit` writes 0 commits and stages the non-ignored audit pair. | `tests/workflow-autocommit.test.ts`, `tests/enrollment-dirty-scope.test.ts` | `BR-SCN-01`, `BR-SCN-02` | Positive: `auto` single commit & `manual` staged pair; Negative: post-settlement scope drift skips commit/stage, `.gitignore` `.imm/` skipped safely without `-f`, unrelated dirty files untouched; Bound: legacy flat (`runId === null`) vs run-scoped (`runId !== null`) audit paths and subsequent `singleTaskEnrollmentDirt` clean check. |
| `A2` | `BR-REQ-04` | `run_continuation_session` + `decideRunContinuation` recognize `review_session` and `verification_session` slots across Antigravity, Claude, and Pi so `Stop` / `agent_before_settle` yields `wait` on 0-byte `session-await.json`, blocks when unstarted, and nudges `submit_review` / `submit_verification` once populated, without violating layering boundaries. | `tests/run-continuation.test.ts`, `tests/antigravity-assurance-conformance.test.ts`, `tests/claude-run-continuation.test.ts`, `tests/pi-run-continuation.test.ts`, `tests/runtime-layering-boundary.test.ts` | `BR-SCN-04` | Positive: `0B session-await.json` yields `wait` with 0 Stop blocks; Negative: missing `session-await.json` & missing `result.json` blocks premature stop, `review_incomplete_retry` resets slot; Bound: `0B` vs `>0B` `session-await.json`, missing slot dir fallback, legacy metadata without new fields, and layering boundary check. |
| `A3` | `BR-REQ-06` | `parseVerificationDescriptor` reports `argv[<i>]`, actual UTF-8 byte length, and `(max 512 bytes)` on oversized `argv` elements while preserving `"verification argv must contain bounded literal strings"` prefix and existing valid-descriptor canonicalization. | `tests/kernel-verification-descriptor.test.ts`, `tests/pi-canary-verification-descriptor.test.ts` | `BR-SCN-05` | Positive: valid descriptors canonicalize identically; Negative: 513-byte ASCII/multi-byte UTF-8 token, non-string element, control character, >64 tokens; Bound: exact `512`-byte UTF-8 token passes while `513`-byte token fails with exact byte count and index. |
| `A4` | `BR-REQ-03`, `BR-REQ-05`, `BR-REQ-06`, `BR-DEC-02`, `BR-OUT-01`, `BR-OUT-02`, `BR-OUT-03` | `BASELINE.md`, ADR 0024, `dist/drive.md`, `dist/draw-up.md`, and `code-review.md` / `authority-review/SKILL.md` carry the amended audit delivery rules, proactive single-confirmation non-default branch commit/push/PR handoff, multi-path `git diff` guidance, relative `[docs/reference/planning-quality-gate.md](docs/reference/planning-quality-gate.md)` link resolvable on disk, and 512-byte `argv` bound docs, with all synced/mirrored contracts consistent. | `tests/workflow-effect-boundaries.test.ts`, `tests/technical-design-conformance-contract.test.ts`, `tests/claude-host-package.test.ts`, `tests/dist-docs-sync-contract.test.ts`, `tests/baseline-packaging-contract.test.ts` | `BR-SCN-05` (and contract checks for `BR-SCN-03`) | Positive: relative `planning-quality-gate.md` link resolves from both `plugins/immune-brain/dist/` and `plugins/immune-brain-antigravity/dist/`, multi-path `git diff` allowed, post-settlement confirmation rules present; Negative: no auto-push on `main`/`master` or without confirmation, no `-C`/pipes/redirection in `authority-review`; Bound: 3-way `BASELINE.md` equality & `authorityReviewSkillDrift(root) === null`. |
| `A5` | `BR-DEC-03` | TypeScript typecheck and all derived documentation/Claude/Antigravity plugin generation checks pass cleanly after updates (`tests/e2e/single-task.e2e.ts` expectation aligned with single-commit audit delivery). | `bun run typecheck`, `scripts/sync-dist-docs.ts --check`, `scripts/build-claude-plugin.ts --check`, `scripts/build-antigravity-plugin.ts --check` | `BR-SCN-01`, `BR-SCN-02`, `BR-SCN-04`, `BR-SCN-05` | Positive: `tsc` and all 3 `--check` scripts exit `0`; Negative: any drift between `runtime/`, `dist/`, `skills/`, and `plugins/immune-brain-antigravity/` fails `--check` non-zero; Bound: complete derived inventory checked against `docs/agents/derived-files.json`. |

---

## Brainstorm Trace

| Upstream ID | Classification | Spec Mapping |
| --- | --- | --- |
| `BR-REQ-01` | Covered | `D1`, `A1`, `BR-SCN-01` |
| `BR-REQ-02` | Covered | `D2`, `A1`, `BR-SCN-02` |
| `BR-REQ-03` | Covered | `D3`, `A4`, `BR-SCN-03` |
| `BR-REQ-04` | Covered | `D4`, `A2`, `BR-SCN-04` |
| `BR-REQ-05` | Covered | `D5`, `A4` |
| `BR-REQ-06` | Covered | `D6`, `A3`, `A4`, `BR-SCN-05` |
| `BR-DEC-01` | Decisioned | `D1`, `D2`, `A1` |
| `BR-DEC-02` | Decisioned | `D3`, `A4` |
| `BR-DEC-03` | Decisioned | `D7`, `A5` |
| `BR-OUT-01` | Out of scope | `D3`, `A4`, `## Out of Scope` |
| `BR-OUT-02` | Out of scope | `D1`, `A4`, `## Out of Scope` |
| `BR-OUT-03` | Out of scope | `D3`, `A4`, `## Out of Scope` |
| `BR-SCN-01` | Scenario (`automated`) | `A1`, `A5` |
| `BR-SCN-02` | Scenario (`automated`) | `A1`, `A5` |
| `BR-SCN-03` | Scenario (`manual`) | Contract pinned in `D3` / `A4`; live remote PR walkthrough `manual` |
| `BR-SCN-04` | Scenario (`automated`) | `A2`, `A5` |
| `BR-SCN-05` | Scenario (`automated`) | `A3`, `A4`, `A5` |

---

## Out of Scope

- `BR-OUT-01`: No silent/unconfirmed `git push` or `gh pr create`, and no new `delivery_publish` or `audit_tracking` keys in `~/.config/immune-brain/config.json` or `.imm/config.json`.
- `BR-OUT-02`: Do not add `.imm/audit/` to `.gitignore` by default and do not split settled delivery and audit evidence into two separate automatic commits when both are uncommitted.
- `BR-OUT-03`: Do not allow automatic push directly to default protected branches (`main` / `master`) or Git history rewrites (`--force` / `--amend`).
