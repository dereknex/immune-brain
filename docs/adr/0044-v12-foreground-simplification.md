---
status: accepted
---

# Foreground Simplification v12

**Status:** accepted. Supersedes
[ADR 0038 (routine allowlist)](0038-routine-allowlist-verifies-routine-risk.md), and amends
[ADR 0019](0019-explicit-run-entry-owns-enrollment.md),
[ADR 0024](0024-git-integration-preference.md),
[ADR 0032](0032-revisit-reads-committed-audit.md),
[ADR 0038 (supervised session port)](0038-supervised-session-port.md),
[ADR 0041](0041-simplified-configuration.md), and
[ADR 0043](0043-loop-daemon-freeze-and-extraction.md).

## Context

Following [ADR 0043](0043-loop-daemon-freeze-and-extraction.md) (which froze and removed the in-repo `loop_daemon/` and unattended `batch` subsystems), live usage of interactive `/drive`, `/draw-up`, and `/fix-pr` exposed persistent foreground ceremony and repository pollution:

1. **Enrollment dirt friction (`singleTaskEnrollmentDirt`):** Unrelated unstaged WIP edits or untracked scratch files in the working tree blocked `/drive` with `workspace_not_clean` even when completely outside the task's `scope_hint`, forcing stashing or throwaway commits.
2. **Double popup ceremony on outer-ring tasks (`HostRuntime.enroll` + `.imm/routine-classes.json`):** Restricting `routine` tasks to docs-only classes pushed ordinary business-code and test edits into `material` confirmation prompts, and even `routine` tasks still opened a native confirmation dialog despite already passing the literal-user `/drive` entry token (`lane_guard`).
3. **Hard-fail config blocks on retired v10 keys:** Existing user and project configs carrying `loop`, `decision_models`, `batch`, or `session_providers` exited `1` (`config_invalid`) instead of warning safely like `herdr`.
4. **Heavyweight single-task artifacts:** Creating tracked `docs/plans/<id>.intent.json`, optional `docs/specs/*.spec.md`, verbose `verification_descriptor/v2` JSON, and Git-tracked `.imm/audit/` pairs turned simple local fixes into multi-file ceremony.
5. **Multi-slice execution & surface sprawl:** After retiring `imm-lane` / `batch`, driving an Initiative still lacked a clean serial in-place loop; meanwhile `10` packaged skills, `5` CLI binaries, `8` root Markdown files, `#573` verification env inheritance, `#593` PTY/harness process-group leaks, and `#572`/`#456` reviewer boundary drift added maintenance overhead.

## Decision

Adopt the v12 foreground simplification architecture across four sequential slices (`docs/specs/v12-foreground-simplification.spec.md`):

1. **Coexist with unrelated unstaged/untracked baseline dirt (`D2`, Slice 1).**
   - `singleTaskEnrollmentDirt` rejects only pre-existing staged index changes and dirty files matching the task's `scope_hint` (outside the bound intent/spec pair).
   - Unstaged modifications and untracked files outside `scope_hint` are fingerprinted into `.imm/state/enrollment-baseline.json` (`dirty_files[path]`) and exempted in `blocksAsUncommitted` so long as their fingerprint remains unchanged; mutating, deleting, or staging a baseline file fails closed with `baseline_dirt_modified`.
   - Retired `^imm-lane/` branch delivery detection is removed from `workspace_scope.ts`.
2. **Three-ring risk floor & zero-popup outer-ring `routine` (`D3`, Slice 1).**
   - Retire `.imm/routine-classes.json` and `plugins/immune-brain/runtime/kernel/routine_classes.ts`.
   - Structure `.imm/risk-floor.json` as three concentric rings plus hard `no_touch` (`.imm/state/**`):
     - **Outer ring** (unlisted application code, tests, docs): `routine`. Enrolls with zero native confirmation popup **only** when backed by a live Hook-minted literal-user `/drive` entry token (`lane_guard` / Pi phase entry) for a single task; missing entry tokens still fail closed (`RUN_ENTRY_REQUIRED`).
     - **Middle ring** (`plugins/immune-brain/runtime/{assurance,host-core,claude,antigravity}`, `plugins/immune-brain/.pi-extension`, `authority_commit_receipts.ts`, and `changed_only` `docs/{specs,plans}`): `material` — native confirmation + isolated Herdr Review.
     - **Inner ring** (`plugins/immune-brain/runtime/kernel`, `.imm/risk-floor.json`, `scripts/release-promote.ts`, `.github/workflows`): `critical` — native human authorization gate (`request_authorization`) + isolated Herdr Review.
   - If an initially outer-ring `routine` task produces an actual Git diff touching middle-ring or inner-ring paths (`completion.ts` / `assurance/coordinator.ts`), settlement is blocked until isolated Herdr Review (and for inner-ring escalations, a native human authorization gate) passes.
3. **Config warning downgrade & process/reviewer hardening (`D4`, Slice 1).**
   - `layered_config.ts` treats `loop`, `decision_models`, `batch`, and `session_providers` identically to `herdr`: ignored with non-blocking `retired_key` warnings (`imm-kernel config --json` exits `0` without echoing secret values) while genuinely unknown keys and invalid permission keys continue to emit `config_invalid` (exit `1`).
   - Harden `runFixedVerification` (`#573`) by stripping the named credentials (`GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) alongside the Git repository bindings, so they never reach verification subprocesses while proxy, CA bundle, and toolchain variables still do.
   - Harden E2E and PTY test wrappers (`#593`) with `-pgid` `SIGTERM -> SIGKILL` process-group reaping in the harness teardown (`tests/e2e/harness/hosts.ts`, `tests/e2e/live/run-live.ts`) and detached spawn cleanup so child sessions never orphan.
   - ~~Restore Pi reviewer CLI isolation flags (`--no-extensions --no-skills --no-mcp --skill ...`, `#572`) in `cli_review.ts`~~ (removed by the 2026-12-02 amendment below) and explicitly document `review_host: antigravity` as `guard-only` (`#456`) in `antigravity/capability.ts`.
4. **Untracked local `TaskIntent`s, command shorthand & inline `/drive` (`D5`, Slice 2).**
   - Support `.imm/state/intents/<task-id>.intent.json` via `imm-kernel intent author --local` and `readTaskIntentSource` (`requireTracked = false`) alongside canonical `verification_descriptor/v2` expansion from `argv` arrays or shell-metacharacter-free command strings.
5. **Local SQLite-default terminal audit (`D6`, Slice 2).**
   - Add `audit_export: "local" | "git"` (default `"local"`): terminal proofs remain in `.imm/state/kernel.sqlite` (`runs` table) without polluting Git with `.imm/audit/` files unless opted in (`"git"`), while `imm-kernel inspect --task` and audit metrics fall back read-only to SQLite.
6. **Worktree-free serial `/drive <Initiative>` (`D7`, Slice 3; amended by 2026-12-16 below).**
   - Under a single upfront native confirmation gate, `/drive <Initiative>` executes ready non-`critical` Slices serially in place on the current branch via `commitSettledDelivery` (scoped literal paths, `imm(<slice-id>): settled delivery`, no push, unrelated unstaged dirt untouched), halting immediately on QA failure, Review `rework`, hook error, or `critical` Slices.
7. **Packaged skill, CLI, and root-documentation consolidation (`D8–D9`, Slice 4).**
   - Collapse packaged skills from `10 -> 3` (`drive`, `draw-up`, `fix-pr`), relocate `authority-review` instructions into internal runtime prompts, inline proportionate clarification into `draw-up.md` / `BASELINE.md`, and export 6 standalone non-packaged skills to `examples/standalone-skills/`.
   - Collapse `package.json#bin` from `5 -> 1` (`imm-kernel` routing `session`, `tracker`, `stats` at the `v4_runtime.ts` composition root), slim root docs to `README.md`, `AGENTS.md`, `CONTEXT.md` + `CLAUDE.md -> AGENTS.md` symlink, and retire remaining `#602`/`#603` dead paths.

## Amendment (2026-12-02): Pi reviewer isolation flags removed

The `#572` part of decision 3 is withdrawn. `--no-extensions` also drops model providers that a Pi extension registers at runtime (for example a provider whose `models.json` entry declares only `baseUrl`/`api` and whose model list comes from the extension), so a configured `review_host: pi` reviewer fails to start with `Model "<id>" not found`. The Pi reviewer argv now keeps the user's extensions, skills and MCP and retains only the narrowed `--tools read,grep,find,ls,bash,write`. Pi port P5 stays `guard-only`: the immutable tree guard remains the Review boundary, and ambient Pi extensions/MCP tools are a disclosed residual risk. The Antigravity `guard-only` documentation (`#456`) is unchanged.

## Amendment (2026-12-03): Restored general-purpose standalone skills and added pr-review

Decision 7's skill surface is revised from 3 to 9 packaged skills:

- **Packaged Managed Path entries (2):** `draw-up` and `drive`. Proportionate inline clarification stays in `draw-up`, and `clarify` remains excluded from `phase_entry.ts`.
- **Packaged standalone host-native tools (7):** `fix-pr`, `pr-review` (merged from the local host-native PR review workflow and adapted for tri-host dispatch without Managed authority), plus the 5 general-purpose tools restored from `examples/standalone-skills/` (`clarify`, `prune-docs`, `slim`, `prune-tests`, `design-review`).
- **Remaining non-packaged / internal items:** `authority-review` remains an internal role prompt under `plugins/immune-brain/runtime/prompts/authority-review.md`, and `revisit` (which analyzes Immune-Brain session logs and committed audits) remains a standalone guide under `examples/standalone-skills/revisit/`.

## Amendment (2026-12-16): Entry-authorized serial `/drive <Initiative>` across all risk rings

Decision 6 is amended so that a literal-user `/drive <Initiative>` entry backed by a live Host entry token (`entryToken` on MCP Hosts, `piEntryToken` on Pi) constitutes complete upfront human enrollment authorization for all ready topological Slices (`routine`, `material`, and `critical`) across Pi, Claude Code, and Antigravity:
- **Zero secondary enrollment popups & zero `critical_slice` halts:** When `meta.entryToken` is present for `/drive <Initiative>`, `planSerialInitiativeQueue` sets `allowCritical: true`, `HostRuntime.enroll` / `runSerialInitiative` and `readPersistedSerialInitiative` bind serial slices directly to `entry-token:<token>` without opening secondary native enrollment gates or halting at `critical_slice`, and `applyRunContinuationEvent` continues cleanly across settled `critical` Slices.
- **Preserved fail-closed invariants:** Missing, expired, or revoked entry tokens (without an active `delegated_worktree` lease) continue to fail closed (`RUN_ENTRY_REQUIRED` / `serial_initiative_entry_revoked` / `critical_slice_requires_human`); invalid/untracked Slice TaskIntents, unmet `blocked_by` dependencies, or `stopped` Slices still halt serial queue planning cleanly; and every Slice continues to enforce per-slice deterministic QA, isolated Authority Review (`material` and `critical`), and path-scoped `commitSettledDelivery`.

## Amendment (2026-12-18): In-slice repairable rework, same-session resume, and atomic session await

Live Pi `/drive <Initiative>` sessions exposed four remaining foreground friction points that are simplified without adding new state or configuration:

1. **In-slice repairable rework does not halt a serial Initiative:** Interactive `recordSerialStepOutcome` (`classifySerialHaltFromResult`) leaves `serial_initiative.halted` unset on ordinary repairable QA/Review `rework`, so the active `/drive` loop repairs findings in place (`resolve_findings` -> fresh `advance_assurance`) and advances to the next Slice once settled. Serial execution still halts on escalated rework (`convergence`, `replan_required`, `awaiting_user`), `commit_failed`, `dirty_conflict`, `stopped`, or `user_cancelled` (and synchronous `runSerialInitiative` callbacks without a repair loop continue to report `qa_failed` / `review_rework`).
2. **Same-session continuation alignment:** `drive/SKILL.md` and `drive.md` align with `run_continuation_session.ts`: ordinary input without an active binding never creates a Managed run, while an explicit continuation reply ("继续" / "continue") on an already-bound paused run resumes via `status` without re-invoking `/drive`.
3. **Atomic `session await --await-out` and graceful timeout observation:** `imm-kernel session await` accepts `--await-out <path>` directly (retiring fragile `| tee` shell pipes), enriches bounded `--timeout-ms` expirations via `observeState` so callers observe `state: "working"` instead of `unknown`, and keeps the 0-byte wait marker intact until a terminal/blocked transition arrives. `next_action` and Pi tool guidelines unify on `run_command` (falling back to `create_command` + `await_command`).
4. **Reduced tool surface:** Pi's external `imm_kernel_canary` schema removes the redundant `freeze_artifacts` op (already performed automatically inside `advance_assurance`), and active-task operations reuse `runtime.resolveActiveTaskId()` when `task_id` is omitted.

## Amendments Summary

- **Amends [ADR 0019](0019-explicit-run-entry-owns-enrollment.md):** Preserves literal-user `/drive` entry tokens while omitting the redundant secondary native popup on outer-ring `routine` tasks and accepting untracked `.imm/state/intents/<id>.intent.json` sources.
- **Amends [ADR 0024](0024-git-integration-preference.md):** Keeps `git_integration: "manual" | "auto"` (default `"manual"`) for standalone tasks, adds local SQLite-default audit storage (`audit_export: "local"`), and authorizes path-scoped per-slice `git commit` inside `/drive <Initiative>`.
- **Amends [ADR 0032](0032-revisit-reads-committed-audit.md):** Adds read-only `.imm/state/kernel.sqlite` terminal-proof fallback for `imm-kernel inspect --task` and audit metrics when `.imm/audit/` is omitted locally while retaining historical committed `.imm/audit/` compatibility.
- **Supersedes [ADR 0038 (routine allowlist)](0038-routine-allowlist-verifies-routine-risk.md) & amends [ADR 0038 (supervised session port)](0038-supervised-session-port.md):** Replaces `.imm/routine-classes.json` with three-ring `.imm/risk-floor.json`, enforces Herdr Review + dynamic `critical` escalation for middle/inner-ring diffs, and retains thin tri-host Herdr adapters with `#572`/`#456` reviewer boundaries explicit.
- **Amends [ADR 0041](0041-simplified-configuration.md):** Downgrades retired v10 keys (`loop`, `decision_models`, `batch`, `session_providers`) to non-fatal `retired_key` warnings alongside `herdr`, and prepares `audit_export`.
- **Amends [ADR 0043](0043-loop-daemon-freeze-and-extraction.md):** Completes the foreground simplification follow-through with serial in-place Initiative driving (`D7`), `imm-kernel` single-CLI surface (`D9`), and streamlined `drive`/`draw-up`/`fix-pr` skills (`D8`).

## Rejected Alternatives

- **Drop `Claude Code` or `Antigravity` support:** Rejected because shared `host-core` + thin adapters preserve portability and conformance coverage with modest maintenance cost (`#456` constraint is explicitly documented as `guard-only`).
- **Restore `git worktree` + merge queue for `/drive <Initiative>`:** Rejected because serial execution in the current checkout avoids worktree explosion, stale-branch merge conflicts, and duplicate build/cache directories while clean `HEAD` progression is achieved via path-scoped `commitSettledDelivery`.
- **Tokenless silent `routine` enrollment or shell-interpolated verification shorthands:** Rejected to maintain fail-closed Kernel authority (`RUN_ENTRY_REQUIRED`) and prevent shell injection inside frozen verification descriptors (`verification_shorthand_unsafe`).

## Consequences

- Ordinary outer-ring tasks run `/drive` with unrelated WIP dirt intact and zero enrollment popups while middle/inner-ring modifications cannot bypass Herdr Review or human authorization.
- Existing v2 configs carrying retired v10 keys no longer block developer CLI workflows with exit `1`, while secrets remain unlogged and unknown keys still fail closed.
- Verification subprocesses and E2E PTY harnesses run with minimal allowlisted environments (`#573`) and deterministic `-pgid` process-group teardown (`#593`).
