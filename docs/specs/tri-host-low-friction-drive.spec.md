# Spec: Tri-Host Low-Friction Drive

- **Initiative**: `tri-host-low-friction-drive`
- **Design risk**: `High` (modifies Kernel Enrollment dirt and baseline invariants, `HostRuntime` serial Initiative authorization and ADR 0044 Decision 6, tri-host continuation/Stop state machine, and Review session lifecycle across Pi, Claude Code, and Antigravity)
- **Design views**: Architecture layers, Service/component interfaces, Data flow, State transitions, Temporal sequence
- **Diagram decision**: `required`
- **Diagram reason**: Clarifies the unified tri-host `/drive <Initiative>` entry authorization, non-conflicting staged/unstaged baseline isolation, async Stop/continuation wait boundary, and automated Review session teardown across layers.
- **Threat model and supported environment**: Single-machine local developer workstation with interactive Hosts (`pi`, `claude-code`, `antigravity`) on Git >= 2.29 UTF-8 NFC repositories (macOS/Linux, Bun runtime). Kernel authority remains fail-closed: zero-popup `/drive <Initiative>` enrollment requires a live Hook-minted literal-user `drive` entry token (`RUN_ENTRY_REQUIRED` when absent); non-conflicting baseline dirt outside `scope_hint` stays fingerprinted (index + worktree) and fails closed with `baseline_dirt_modified` if mutated; `material` and `critical` Slices continue to enforce deterministic QA and isolated Authority Review; opt-in `external_approval`, hard no-touch paths (`.imm/state/**`), and push/publication boundaries remain unchanged.

---

## Outcome and Slice Horizon

| Slice / Item | Task ID | Risk | Dependencies | Closable Result & Remaining Gap |
| --- | --- | --- | --- | --- |
| `S1` (`BR-REQ-2`, `BR-REQ-6`, `BR-DEC-2`, `BR-SCN-2`, `BR-SCN-3`) | `tri-host-nonconflicting-baseline-preflight` | `critical` | Unblocked | **Result**: Enforces non-conflicting-never-blocks Enrollment dirt and index/worktree baseline isolation (`workspace_scope.ts`, `kernel/enrollment.ts`, `workflow_autocommit.ts`), preserving pre-existing staged/unstaged/untracked paths outside `scope_hint` (including Initiative manifests and sibling `.intent.json` drafts) byte-identical in index and worktree across `commitSettledDelivery`, and adds zero-write `status` preflight conflict reporting (`enrollment_blockers`) across Pi, Claude Code, and Antigravity (`host-core/runtime_base.ts`, `host-core/mcp_runtime.ts`, `.pi-extension/imm-canary-work.ts`). **Remaining gap**: `S2` (entry-authorized serial Initiative across all risk rings), `S3` (async continuation and Review lifecycle), `S4` (contract/documentation alignment). |
| `S2` (`BR-REQ-1`, `BR-REQ-6`, `BR-DEC-1`, `BR-DEC-4`, `BR-SCN-1`) | `tri-host-serial-initiative-entry-auth` | `material` | `tri-host-nonconflicting-baseline-preflight` | **Result**: Amends `docs/adr/0044-v12-foreground-simplification.md` Decision 6; treats a live literal-user `/drive <Initiative>` entry token as complete upfront enrollment authorization for all ready topological Slices (`routine`, `material`, and `critical`) with zero secondary enrollment popups and zero `critical_slice` halts, aligned identically across Pi, Claude Code, and Antigravity (`local_initiative.ts`, `host-core/runtime.ts`, `host-core/runtime_base.ts`, `host-core/run_continuation_session.ts`, `antigravity/lane_guard.ts`, `claude/lane_guard.ts`, `.pi-extension/imm-canary-work.ts`) while preserving per-slice QA, Authority Review, and scoped local commits. **Remaining gap**: `S3` (async continuation and Review lifecycle), `S4` (contract/documentation alignment). |
| `S3` (`BR-REQ-3`, `BR-REQ-4`, `BR-REQ-6`, `BR-SCN-4`) | `tri-host-async-continuation-and-review-lifecycle` | `material` | `tri-host-serial-initiative-entry-auth` | **Result**: Fixes Antigravity Stop hook `fullyIdle === false` yielding and `PostToolUse` MCP tool-result JSON parsing for `review_session` / `verification_session` slot binding (with tri-host continuation parity tests across Antigravity, Claude Code, and Pi via `host-core/run_continuation_session.ts`); streamlines Review/Verification session dispatch with single-step `run_command` (preserving `create_command`/`await_command` compatibility) and automatic session teardown on consumed `submit_review` / `submit_verification` verdicts without `runtime/assurance/` importing `runtime/session/`. **Remaining gap**: `S4` (contract/documentation alignment). |
| `S4` (`BR-REQ-5`, `BR-REQ-6`, `BR-DEC-3`, `BR-DEC-4`; exemption: contract/documentation alignment — all user-observable runtime behaviors are owned by `S1`–`S3`) | `tri-host-drive-contract-alignment` | `material` | `tri-host-async-continuation-and-review-lifecycle` | **Result**: Updates canonical `plugins/immune-brain/BASELINE.md` (and synced copies), `plugins/immune-brain/dist/drive.md`, `plugins/immune-brain/skills/drive/SKILL.md`, `skills/drive/SKILL.md`, `plugins/immune-brain/dist/draw-up.md`, and `plugins/immune-brain/USER_GUIDE.md` to reflect `S1`–`S3` behavior and tighten preflight/async/post-settlement instructions across all three Hosts, verified by packaging and doc-sync contract tests. **Remaining gap**: none (full Initiative outcome closed). |

---

## Architecture & Lifecycle Diagram

```mermaid
flowchart LR
    U["User invokes '/drive <Initiative>' (Pi / Claude / Antigravity)"] --> G["Host Hook ('lane_guard' / Pi phase entry) mints live entryToken"]
    G --> P["Zero-write 'status' preflight ('enrollment_blockers')"]
    P -- "In-scope conflict" --> X1["Fail closed: 'workspace_not_clean'"]
    P -- "No in-scope conflict" --> B["Snapshot non-conflicting index + worktree baseline ('enrollment-baseline.json')"]
    B --> E["Zero-popup serial Enrollment ('routine' | 'material' | 'critical')"]
    E --> W["Implement + wait async background/Review ('fullyIdle: false' / 'session-await.json' -> wait)"]
    W --> Q["Deterministic QA + Isolated Authority Review ('run_command')"]
    Q --> S["'submit_review' settles verdict & auto-stops session ('session_stopped: true')"]
    S --> C["'commitSettledDelivery' commits Slice paths only (baseline index/worktree untouched)"]
    C -- "Next ready Slice" --> E
```

---

## Discovery Evidence

- **Transcript evidence (`agy cli` session `c7b5df9c-e474-4049-96f4-14590592b0e2`)**:
  - `666` total steps over `86.5m` (`5189s`) across 4 Slices (`S1`–`S4`) with zero QA/Review rework, yet requiring `8` manual user inputs and `35.2m` (`2110s`, `40.7%`) of idle user wait.
  - Step `[082]`: after `77` planning steps (`3.3m`), `enroll` failed with `workspace_not_clean [staged_outside_task]` on the Initiative's own staged `docs/initiatives/*.md` and sibling `docs/plans/*.intent.json` drafts, costing `8.4m` (`254s` planning + `255s` user wait).
  - Steps `[245..256]` and `[542..548]`: `critical_slice` halts rejected `/drive @initiative` 3 times and single-task `S2` stopped at `[447]` without resuming `S3` (contributing `30.9m` of user wait, including `21.1m` at `[447->448]`).
  - Steps `[180],[212],[393],[412],[625],[649]`: `6` Stop-hook false blocks during async builds and Review `session await` (even when `0`-byte `session-await.json` existed on disk at `[424],[653]`), driving `14` `manage_task` polls, `9` `schedule` timers, `2` extra `[plan review due]` handbacks, and compaction at `[420]`.
  - Steps `[236],[441],[442],[536],[659]`: manual post-settlement `session stop` commands, directory race `ls` error at `[441]`, and duplicate post-settlement `status` calls.
- **Code pointers**:
  - `plugins/immune-brain/runtime/workspace_scope.ts:500-523,562-610` — `classifyDirtyWorkspacePaths` refuses all `staged_outside_task`; `taskSnapshotOnce` inspects all `stagedPaths` from `baseHead`.
  - `plugins/immune-brain/runtime/kernel/enrollment.ts:62-85` — `classifySingleTaskEnrollmentDirt` exempts only `[intentPath, boundSpec]`.
  - `plugins/immune-brain/runtime/assurance/workflow_autocommit.ts:1-7,624-705` — `commitSettledDelivery` commits literal settled paths while leaving unrelated index and worktree entries intact.
  - `plugins/immune-brain/runtime/local_initiative.ts:270-360` & `plugins/immune-brain/runtime/host-core/runtime.ts:261-445,515-760` — `planSerialInitiativeQueue` enables `allowCritical` only for `delegated`; interactive `enroll({ initiative_slug })` opens a secondary gate and halts on `critical_slice`, whereas line `433` already implements `routine` zero-popup via `meta.entryToken`.
  - `plugins/immune-brain/runtime/host-core/run_continuation_session.ts:192-222,338-349,445-460` — `observeSessionSlot` relies on `review_session_output` bound at `PostToolUse`; line `450` skips auto-continuation if `nextSlice.risk === "critical"`.
  - `plugins/immune-brain/runtime/antigravity/run_continuation.ts:141-162,245-329` & `plugins/immune-brain/runtime/antigravity/lane_guard.ts:172-181,783-855` — `AntigravityStopPayload.fullyIdle` is unused in `antigravityRunContinuationHook`; `parseToolResponse` fails when MCP tool results are wrapped or prefixed with metadata headers.
  - `plugins/immune-brain/runtime/claude/lane_guard.ts`, `plugins/immune-brain/runtime/claude/run_continuation.ts`, `plugins/immune-brain/.pi-extension/imm-canary-work.ts:583,720-724`, `plugins/immune-brain/.pi-extension/pi-run-continuation.ts` — tri-host adapters sharing `host-core`.
  - `plugins/immune-brain/runtime/assurance/cli_review.ts:175,354,374-390,602-718` & `plugins/immune-brain/runtime/session/cli.ts:29-140` — `assurance/` invokes `imm-kernel session` via subprocess and never imports `runtime/session/`, enforced by `tests/runtime-layering-boundary.test.ts`.
  - `docs/adr/0044-v12-foreground-simplification.md:50-51` & `plugins/immune-brain/dist/drive.md:26-43,160-173`.

---

## Technical Design

Selected views:
- **Architecture layers**: Preserve `kernel <- assurance <- host-core <- adapter <- CLI` strictly (`tests/runtime-layering-boundary.test.ts`). Baseline dirt classification and index/worktree fingerprinting stay in `workspace_scope.ts` and `kernel/enrollment.ts`; serial Initiative entry authorization, preflight `status`, and continuation state live in `local_initiative.ts` and `host-core/`; `assurance/cli_review.ts` continues to invoke `imm-kernel session` via subprocess without importing `runtime/session/`; Pi, Claude Code, and Antigravity adapters implement thin equal-semantics bindings only.
- **Service/component interfaces**:
  - `status` adds optional `initiative_slug` (and uses `task_id` when supplied) to return read-only `enrollment_blockers` without mutating SQLite or `.imm/state/` (`host-core/runtime_base.ts`, `host-core/mcp_runtime.ts`, `.pi-extension/imm-canary-work.ts`).
  - `HostRuntime.enroll` / `runSerialInitiative` accept live `entryToken` as upfront serial authorization across `routine`, `material`, and `critical` Slices; `planSerialInitiativeQueue` accepts `allowCritical: true` when entry-authorized.
  - `ReviewSession` adds single-step `run_command` alongside existing `create_command`/`await_command` (preserving backwards compatibility), and `submit_review` / `submit_verification` auto-stop consumed sessions and return `session_stopped: boolean` plus fallback `stop_command` on failure.
- **Data flow**: Literal `/drive <Initiative>` -> Hook-minted `entryToken` -> zero-write `status` preflight -> non-conflicting index+worktree baseline capture in `.imm/state/enrollment-baseline.json` -> serial Enrollment per Slice -> async background/Review wait -> `submit_review` auto-stop -> `commitSettledDelivery` on Slice paths only -> next Slice.
- **State transitions**: Non-terminal serial sessions no longer enter `critical_slice` halt when `entryToken` is present; `run_continuation_session.ts` advances across all settled non-halted serial slices (`critical` included); Antigravity `Stop` yields `wait`/`{}` while `fullyIdle === false` or while `session-await.json` exists and is pending.
- **Temporal sequence**: Preflight runs before planning/execution exploration; Enrollment baseline snapshots index + worktree OIDs/modes before any Slice edits; `submit_review` stops the supervised session before returning `completed` so no post-settlement `session stop` race occurs.
- **False-Compromise Check**: `No false compromise detected` — removing redundant enrollment popups and `critical_slice` stops under a verified literal-user `/drive <Initiative>` entry token preserves Kernel fail-closed entry authority (`RUN_ENTRY_REQUIRED`), deterministic QA, isolated Authority Review, and non-conflicting baseline integrity without weakening any trust boundary.

### D1 (`BR-REQ-2`, `BR-REQ-6`, `BR-DEC-2`) — Non-Conflicting Baseline Isolation & Zero-Write `status` Preflight (`S1`)

- **Index & worktree baseline isolation**:
  - Extend `classifyDirtyWorkspacePaths` (`plugins/immune-brain/runtime/workspace_scope.ts`) and `classifySingleTaskEnrollmentDirt` (`plugins/immune-brain/runtime/kernel/enrollment.ts`) so Enrollment refuses **only** staged, unstaged, or untracked dirty paths that overlap the enrolling task's `scope_hint` (outside the task's own TaskIntent and bound Spec).
  - Pre-existing staged index entries outside `scope_hint` (such as `docs/initiatives/<slug>.md`, sibling `docs/plans/*.intent.json`, or unrelated staged user work) are recorded in `.imm/state/enrollment-baseline.json` (extending the baseline schema backwards-compatibly with optional `staged_files: Record<string, { mode: string | null; oid: string | null }>`) and kept byte-identical in both Git index and worktree.
  - Update `taskSnapshotOnce`, `assertBaselineDirtUntouched`, and `assertNoEnvelopeEscape` in `workspace_scope.ts` so untouched baseline-staged entries outside `scope_hint` are excluded from the task's delivery `stagedPaths` and diff, while any mutation, deletion, unstaging, or worktree tampering of a fingerprinted baseline path fails closed with `baseline_dirt_modified`.
  - Verify `commitSettledDelivery` (`workflow_autocommit.ts`) commits strictly the settled Slice's own delivery paths while leaving pre-existing baseline staged entries and worktree bytes intact.
- **Zero-write `status` preflight**:
  - Extend `status` across `host-core/runtime_base.ts`, `host-core/mcp_runtime.ts`, and Pi `.pi-extension/imm-canary-work.ts` (`task_id` and optional `initiative_slug`) to evaluate `enrollment_blockers` read-only without opening gates or writing `.imm/state/`.
- **Enumerated negative cases (`S1`)**:
  - Staged, unstaged, or untracked modification *matching* `scope_hint` (outside own intent/spec) refuses Enrollment with `workspace_not_clean` and appears in `status.enrollment_blockers`.
  - Mutating, deleting, or re-staging a fingerprinted baseline path outside `scope_hint` during task execution fails closed with `baseline_dirt_modified`.
  - Symlinked or out-of-repo path in baseline/delivery is rejected.
  - `status` preflight performs zero writes to `.imm/state/kernel.sqlite` or `.imm/state/enrollment-baseline.json` when only non-conflicting files exist outside `scope_hint` (`enrollment_blockers: []`).

### D2 (`BR-REQ-1`, `BR-REQ-6`, `BR-DEC-1`, `BR-DEC-4`) — Entry-Authorized Serial Initiative Across All Risk Rings (`S2`)

- **ADR 0044 Decision 6 amendment**:
  - Update `docs/adr/0044-v12-foreground-simplification.md` to record that an explicit literal-user `/drive <Initiative>` backed by a live Host entry token (`entryToken` on MCP Hosts, `piEntryToken` on Pi) is complete upfront human authorization for all ready topological Slices (`routine`, `material`, and `critical`).
- **Tri-host serial enrollment & continuation parity**:
  - In `local_initiative.ts` (`planSerialInitiativeQueue`), allow `allowCritical: true` when entry-authorized (`delegated || entryAuthorized`).
  - In `host-core/runtime.ts` (`enroll` / `runSerialInitiative`), when `meta.entryToken` is present for a literal `/drive <Initiative>` entry, skip `this.gate("enroll", ...)` and record `{ source: "user_session", routine_zero_popup: ... }` (or serial entry-token confirmation ref) across all queued Slices including `critical`, removing `critical_slice` halts in `enroll`, `runSerialInitiative`, and `runtime_base.ts` (`observeSerialSliceResult`).
  - In `host-core/run_continuation_session.ts` (`applyRunContinuationEvent`), remove the `(nextSlice.risk as string) !== "critical"` filter at line `450` so settled slices seamlessly hand continuation to the next queued non-halted Slice regardless of risk tier.
  - Mirror identical admission and zero-popup token checks in `antigravity/lane_guard.ts`, `claude/lane_guard.ts`, and `.pi-extension/imm-canary-work.ts` (never bypassing `RUN_ENTRY_REQUIRED` when no live entry token exists).
- **Enumerated negative cases (`S2`)**:
  - Missing, expired, or spent `entryToken` (without an active `delegated` lease) refuses fail-closed (`RUN_ENTRY_REQUIRED` / refusal).
  - Untracked or invalid Slice TaskIntent, unmet dependency, or stopped Slice halts serial queue planning before enrolling.
  - QA failure, Review `rework`/block, or `commitSettledDelivery` hook error halts downstream Slices immediately.
  - `material` and `critical` Slices still enforce deterministic QA and isolated Authority Review before settlement.

### D3 (`BR-REQ-3`, `BR-REQ-6`) — Async Continuation & Tool-Result Parsing Fix (`S3`)

- **Antigravity `fullyIdle` yielding & `PostToolUse` slot binding**:
  - In `plugins/immune-brain/runtime/antigravity/run_continuation.ts`, yield `{}` immediately in `antigravityRunContinuationHook` when `payload.fullyIdle === false` (host explicitly signals background work/tools are still running), while preserving Stop blocking when `fullyIdle === true` or `undefined`.
  - Harden `parseToolResponse` (`antigravity/run_continuation.ts`) — and verify parity with `claude/run_continuation.ts` and `.pi-extension/pi-run-continuation.ts` — to extract JSON payloads from plain objects, MCP `content` arrays, JSON strings, and Antigravity generic tool-output wrappers prefixed with metadata lines (`Created At:` / `Completed At:` / `Duration:`), so `advance_assurance` `review_ready` / `verification_ready` always binds `review_session_output` and `0`-byte `session-await.json` reliably yields `wait` in `run_continuation_session.ts`.
- **Enumerated negative cases (`S3` continuation)**:
  - `fullyIdle: true` or omitted `fullyIdle` on an incomplete bound task still triggers Stop continuation blocking / 7-stop ceiling as before.
  - Non-JSON garbage or non-`review_ready` `PostToolUse` payload leaves `metadata.review` `unobserved` without throwing.

### D4 (`BR-REQ-4`, `BR-REQ-6`) — Streamlined Review Session Dispatch & Auto-Stop (`S3`)

- **Single-step `run_command` & automatic teardown**:
  - In `plugins/immune-brain/runtime/assurance/cli_review.ts` and `host_port.ts`, persist session provider/handle metadata in the result slot (`session-meta.json` or slot state) and add an optional single-step `run_command` to `review_session` / `verification_session` (while retaining `create_command` and `await_command` for compatibility with interactive startup-dialog recovery).
  - In `cli_review.ts` / `coordinator_core.ts` / `coordinator_support.ts`, when `submit_review` or `submit_verification` consumes a verdict (`RECEIPT_CONSUMED_STATES`), invoke `imm-kernel session stop --provider <provider> <handle>` via subprocess (keeping strict layering: `runtime/assurance/` never imports `runtime/session/`) and attach `session_stopped: true` (or `session_stopped: false` with fallback `stop_command` if stopping fails).
- **Enumerated negative cases (`S3` review lifecycle)**:
  - Failed, pending, or rejected `submit_review` / `submit_verification` does NOT stop the session.
  - Failure of subprocess `imm-kernel session stop` during auto-stop degrades cleanly without discarding the settled verdict, returning `session_stopped: false` and the fallback `stop_command`.
  - Importing `runtime/session/` from `runtime/assurance/` fails `tests/runtime-layering-boundary.test.ts`.

### D5 (`BR-REQ-5`, `BR-REQ-6`, `BR-DEC-3`, `BR-DEC-4`) — Tri-Host `drive` Skill & Contract Alignment (`S4`)

- Update canonical `plugins/immune-brain/BASELINE.md` (regenerating `plugins/immune-brain/skills/BASELINE.md` and `plugins/immune-brain/dist/BASELINE.md` via `bun scripts/sync-dist-docs.ts`), `plugins/immune-brain/dist/drive.md`, `plugins/immune-brain/skills/drive/SKILL.md`, `skills/drive/SKILL.md`, `plugins/immune-brain/dist/draw-up.md`, and `plugins/immune-brain/USER_GUIDE.md` so all three Hosts share one contract:
  - `/drive <Initiative>` executes all ready Slices (`routine`, `material`, `critical`) under entry authorization without secondary popups or `critical_slice` halts;
  - Pre-existing non-conflicting staged/unstaged files (including Initiative planning drafts) do not block Enrollment;
  - `drive` runs zero-write `status` preflight first, skips redundant pre-enrollment exploration for validated TaskIntents, uses single-step `run_command` when available without spawning redundant `schedule` polling timers over reactive host wakeups, relies on `submit_review` auto-stop (`session_stopped: true`) without manual `session stop` or duplicate post-settlement `status` calls.
- **Enumerated negative cases (`S4`)**:
  - Out-of-sync `BASELINE.md` mirrors or `dist/` docs fail `tests/baseline-packaging-contract.test.ts` and `tests/dist-docs-sync-contract.test.ts`.
  - Stale contract wording prohibiting `critical` serial execution or requiring unconditional manual `session stop` fails contract assertions.

---

## Devil's Advocate Audit

- **Rollback resilience**: Each Slice lands as one self-contained local commit (`S1`..`S4`). Reverting `S4` restores documentation only; reverting `S3` restores legacy `create_command`/`await_command` + manual `stop_command` and previous Stop hook behavior with zero SQLite schema changes; reverting `S2` restores ADR 0044 Decision 6 gate/stop checks; reverting `S1` restores strict `staged_outside_task` refusal (`enrollment-baseline.json` treats `staged_files` as optional for backwards compatibility).
- **Verification vanity**: Every acceptance pins positive, negative, and boundary controls at real behavioral seams (`enrollment-dirty-scope`, `workflow-autocommit`, `local-initiative`, `dual-host-assurance-conformance`, `antigravity-assurance-conformance`, `pi-canary-assurance-continuation`, `pi-canary-work-extension`, `claude-run-continuation`, `pi-run-continuation`, `cli-review-dispatch`, `supervised-session-conformance`, `runtime-layering-boundary`, and packaging/doc contract tests).
- **Spec dilution detection**: All `BR-REQ-1..6`, `BR-DEC-1..4`, `BR-OUT-1..3`, and `BR-SCN-1..4` map 1:1 with zero narrowed deliverables and full tri-host parity (`Pi`, `Claude Code`, `Antigravity`).

---

## User Scenarios

- **`BR-SCN-1`** (`S2`, `automated`, mapped to `S2:A1`, `S2:A2`)
  - **Actor**: Developer running `/immune-brain:drive <Initiative>` on Pi, Claude Code, or Antigravity
  - **Given**: A multi-Slice Initiative containing both `material` and `critical` Slices whose TaskIntents are valid and unblocked, with no active workspace claim
  - **When**: The developer invokes `/immune-brain:drive <Initiative>` once on any of the three Hosts
  - **Then**: All ready Slices (including `critical` Slices) enroll without an extra confirmation prompt, execute, pass QA and Authority Review, produce one path-scoped local commit per settled Slice, and complete the entire Initiative in a single continuous run with no `critical_slice` stop or manual per-slice `/drive <task-id>` commands.
- **`BR-SCN-2`** (`S1`, `automated`, mapped to `S1:A1`, `S1:A2`)
  - **Actor**: Developer transitioning directly from `/immune-brain:draw-up` to `/immune-brain:drive <Initiative>` on any supported Host
  - **Given**: The Git index contains staged Initiative planning files (`docs/initiatives/<slug>.md` and sibling `docs/plans/*.intent.json`) or other staged/unstaged files outside the enrolling Slice's `scope_hint`
  - **When**: The developer invokes `/immune-brain:drive <Initiative>` without making a manual planning commit first
  - **Then**: Enrollment succeeds without `workspace_not_clean` / `staged_outside_task`, each Slice's settlement commit includes only that Slice's own delivery paths, and the unrelated staged files remain intact in the Git index afterward.
- **`BR-SCN-3`** (`S1`, `automated`, mapped to `S1:A3`)
  - **Actor**: Developer running `/immune-brain:drive` on any supported Host when an actual in-scope file conflict exists
  - **Given**: A file inside the target task's `scope_hint` already has pre-existing staged or unstaged edits
  - **When**: The developer invokes `/immune-brain:drive`
  - **Then**: The initial preflight `status` check surfaces the exact conflicting path immediately before code exploration or planning work begins, and Enrollment refuses fail-closed.
- **`BR-SCN-4`** (`S3`, `automated`, mapped to `S3:A1`, `S3:A2`, `S3:A3`)
  - **Actor**: Developer observing an active `/immune-brain:drive` run during long builds and Authority Review across supported Hosts
  - **Given**: An enrolled task has launched a background verification command or Authority Review session await and yielded the turn to wait for completion
  - **When**: The turn ends while the background command or review session is still running
  - **Then**: No false continuation/Stop hook interruption appears, the session resumes cleanly once the background command or review finishes, and `submit_review` settles the task and closes the review session without requiring a manual follow-up `session stop` command.

---

## Brainstorm Trace

| Upstream `BR-*` Item | Owning Slice / Disposition | Spec Section | Acceptance ID(s) / Reason |
| --- | --- | --- | --- |
| `BR-REQ-1` | `S2` | `D2` | `S2:A1`, `S2:A2` |
| `BR-REQ-2` | `S1` | `D1` | `S1:A1`, `S1:A2`, `S1:A3` |
| `BR-REQ-3` | `S3` | `D3` | `S3:A1` |
| `BR-REQ-4` | `S3` | `D4` | `S3:A2`, `S3:A3` |
| `BR-REQ-5` | `S4` | `D5` | `S4:A1` |
| `BR-REQ-6` | `S1`, `S2`, `S3`, `S4` | `D1`–`D5` | `S1:A3`, `S2:A2`, `S3:A1`–`A3`, `S4:A1` |
| `BR-DEC-1` | `S2` | `D2` | `S2:A1`, `S2:A2` |
| `BR-DEC-2` | `S1` | `D1` | `S1:A1`, `S1:A2` |
| `BR-DEC-3` | `S1`–`S4` | Outcome Horizon, `D5` | All `R1`–`R5` included across `S1`–`S4` (`S4:A1`) |
| `BR-DEC-4` | `S2`, `S4` | `D2`, `D5` | `S2:A2`, `S4:A1` |
| `BR-OUT-1` | Out of Scope | — | Host-internal `agy` CLI Plan/Execute 30-step cadence is outside repository control |
| `BR-OUT-2` | Out of Scope | — | Target business repository risk-tier assignments are external to `immune-brain` |
| `BR-OUT-3` | Out of Scope | — | Self-healing `edit_file` / read retries caused zero user interruption |
| `BR-SCN-1` | `S2` | User Scenarios | `S2:A1`, `S2:A2` |
| `BR-SCN-2` | `S1` | User Scenarios | `S1:A1`, `S1:A2` |
| `BR-SCN-3` | `S1` | User Scenarios | `S1:A3` |
| `BR-SCN-4` | `S3` | User Scenarios | `S3:A1`, `S3:A2`, `S3:A3` |

---

## Verification & Agreed Seam Mapping

| Slice:Acceptance | Agreed Seam | Done-Looks-Like | Negative Controls |
| --- | --- | --- | --- |
| `S1:A1` | `tests/enrollment-dirty-scope.test.ts` (`classifySingleTaskEnrollmentDirt`, `enrollTask`, `captureGitTaskSnapshot`) | Non-conflicting staged/unstaged/untracked paths outside `scope_hint` do not block Enrollment, are fingerprinted in `enrollment-baseline.json`, and stay excluded from delivery snapshots | Staged/unstaged/untracked path inside `scope_hint` refuses with `workspace_not_clean`; mutating, deleting, or re-staging a fingerprinted baseline path fails closed with `baseline_dirt_modified` |
| `S1:A2` | `tests/workflow-autocommit.test.ts` (`commitSettledDelivery`) | Settlement commits only the settled Slice's literal delivery paths while pre-existing non-conflicting staged entries remain byte-identical in index and worktree | Staged baseline path outside the Slice is absent from the created commit tree and unchanged in `git diff --cached` |
| `S1:A3` | `tests/dual-host-assurance-conformance.test.ts`, `tests/antigravity-assurance-conformance.test.ts`, `tests/pi-canary-work-extension.test.ts` (`status` preflight boundary) | Zero-write `status` with `task_id` or `initiative_slug` reports exact in-scope `enrollment_blockers` identically across Pi, Claude Code, and Antigravity | Only non-conflicting staged/unstaged files outside `scope_hint` produce empty `enrollment_blockers` and zero writes to `.imm/state/` |
| `S2:A1` | `tests/local-initiative.test.ts` (`planSerialInitiativeQueue`) | Entry-authorized `allowCritical: true` queues ready `routine`, `material`, and `critical` Slices in deterministic topological order with no `critical_stop`, and `docs/adr/0044-v12-foreground-simplification.md` records the Decision 6 amendment | Untracked or invalid Slice intent, unmet dependency, or stopped Slice halts planning cleanly |
| `S2:A2` | `tests/dual-host-assurance-conformance.test.ts`, `tests/antigravity-assurance-conformance.test.ts`, `tests/pi-canary-assurance-continuation.test.ts` (Host `enroll` & continuation boundary) | Across Pi, Claude Code, and Antigravity, literal-user `/drive <Initiative>` with a live `entryToken` serially enrolls and completes `material` and `critical` Slices with zero secondary popups and zero `critical_slice` halts while preserving QA, Review, and scoped local commits | Missing or revoked `entryToken` (without delegated lease) fails closed (`RUN_ENTRY_REQUIRED`/refusal); QA failure or Review `rework` halts downstream Slices |
| `S3:A1` | `tests/antigravity-assurance-conformance.test.ts`, `tests/claude-run-continuation.test.ts`, `tests/pi-run-continuation.test.ts` (Host continuation & Stop hook boundary) | Antigravity Stop hook yields (`{}`) when `fullyIdle === false`, and `parseToolResponse` handles plain, array-wrapped, and header/duration-prefixed MCP outputs so `review_session.output_path` binds and 0-byte `session-await.json` returns `wait` across all three Hosts | `fullyIdle: true` or omitted `fullyIdle` with incomplete bound work still blocks Stop; non-JSON garbage leaves `review` unobserved without throwing |
| `S3:A2` | `tests/cli-review-dispatch.test.ts`, `tests/supervised-session-conformance.test.ts` (`CliReviewHost` / `submit_review` boundary) | `review_session` / `verification_session` emits single-step `run_command` (preserving `create_command`/`await_command`), records session metadata in slot, and consumed `submit_review` / `submit_verification` auto-stops the session (`session_stopped: true`) | Failed/rejected verdict leaves the session open; auto-stop failure preserves the settled verdict and returns fallback `stop_command` with `session_stopped: false` |
| `S3:A3` | `tests/runtime-layering-boundary.test.ts` (module import boundary) | `runtime/assurance/` invokes `imm-kernel session` only via subprocess and never imports `runtime/session/`, and no Host adapter imports another adapter | Any `runtime/assurance/` -> `runtime/session/` or cross-adapter import fails the boundary test |
| `S4:A1` | `tests/baseline-packaging-contract.test.ts`, `tests/dist-docs-sync-contract.test.ts`, `tests/layering-rules-contract.test.ts` (packaged doc contracts) | Canonical `BASELINE.md` (and mirrors), `dist/drive.md`, both `skills/drive/SKILL.md` copies, `dist/draw-up.md`, and `USER_GUIDE.md` align with `S1`–`S3` and pass all mirror/packaging contracts | Drifted `BASELINE.md` copies or stale `critical_slice` stop / manual-only `session stop` text fails contract assertions |
