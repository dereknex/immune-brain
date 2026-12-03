# Spec: Foreground Simplification v12

- **Initiative**: `v12-foreground-simplification`
- **Design risk**: `High` (modifies Kernel Enrollment dirt and confirmation gates, risk-floor declarations, untracked local TaskIntent resolution, SQLite terminal-audit fallback, serial in-place Initiative commits, and the v12 skill, CLI, and root-documentation surface)
- **Design views**: Architecture layers, Service/component interfaces, Data flow, State transitions, Temporal sequence
- **Diagram decision**: `required`
- **Diagram reason**: Clarifies the three-ring risk/confirmation flow, untracked local TaskIntent plus SQLite-default audit path, and worktree-free serial Initiative commit loop across layers.
- **Threat model and supported environment**: Single-machine local developer workstation with interactive Hosts (`pi`, `claude-code`, `antigravity`) on Git >= 2.29 UTF-8 NFC repositories (macOS/Linux, Bun runtime). Kernel authority remains fail-closed: zero-popup `routine` Enrollment requires both a live Hook-minted literal-user `drive` entry token and zero overlap with `.imm/risk-floor.json` or `.imm/state`; `VerificationDescriptor` shorthand rejects shell metacharacters (`|;&$><`, backticks, quotes, newlines, and control characters); opt-in `external_approval` remains unchanged.

---

## Outcome and Slice Horizon

| Slice / Item | Task ID | Risk | Dependencies | Closable Result & Remaining Gap |
| --- | --- | --- | --- | --- |
| `S1` (`BR-REQ-1`, `BR-REQ-2`, `BR-REQ-3`, `BR-REQ-4`, `BR-REQ-11` hardening, `BR-DEC-1`, `BR-SCN-2`) | `v12-foreground-simplification-s1` | `critical` | Unblocked | **Result**: Authors `docs/adr/0044-v12-foreground-simplification.md` amending ADRs `0019`, `0024`, `0032`, `0038`, `0041`, and `0043`; relaxes `singleTaskEnrollmentDirt` and `blocksAsUncommitted` so pre-existing unstaged/untracked dirt outside `scope_hint` coexists safely in `enrollment-baseline.json` (failing closed with `baseline_dirt_modified` if touched, while still refusing pre-existing staged index changes and in-scope dirt); retires `.imm/routine-classes.json` (`routine_classes.ts`) and enables three-ring `.imm/risk-floor.json` + `no_touch.ts` (outer `routine` zero-popup when backed by a live literal-user `drive` `lane_guard` token, middle `material` + Herdr Review, inner `critical` + native human gate + Review); downgrades retired v10 keys (`loop`, `decision_models`, `batch`, `session_providers`) in `layered_config.ts` to `retired_key` warnings (exit `0`); lands `#593` `-pgid` process-group reaping, `#573` verification subprocess credential-env stripping, and `#572`/`#456` reviewer boundaries (Pi reviewer narrowed to `--tools read,grep,find,ls,bash,write` with its isolation flags withdrawn by the [ADR 0044 amendment (2026-12-02)](../adr/0044-v12-foreground-simplification.md#amendment-2026-12-02-pi-reviewer-isolation-flags-removed); Antigravity reviewer documented `guard-only`). **Remaining gap**: `S2` (untracked local intents, SQLite-default audit, shorthand, inline `/drive`), `S3` (serial Initiative loop), `S4` (surface consolidation & `#602`/`#603` cleanup). |
| `S2` (`BR-REQ-5`, `BR-REQ-6`, `BR-REQ-7`, `BR-DEC-3`, `BR-SCN-1`) | `v12-foreground-simplification-s2` | `critical` | `v12-foreground-simplification-s1` | **Result**: Supports untracked local `TaskIntent`s at `.imm/state/intents/<task-id>.intent.json` (`imm-kernel intent author --local` and `readTaskIntentSource` with `requireTracked = false`); adds `audit_export: "local" \| "git"` (default `"local"` storing terminal proof only in `.imm/state/kernel.sqlite` with read-only SQLite fallback in `imm-kernel inspect --task` and audit metrics while preserving historical committed `.imm/audit/` reads); adds shell-metacharacter-free command shorthand expansion in `imm-kernel intent author` into canonical `verification_descriptor/v2`; adds inline single-entry `/drive "<goal>"` authoring a Spec-less local `TaskIntent` directly when no active task or candidate exists. **Remaining gap**: `S3` (serial Initiative loop), `S4` (surface consolidation & `#602`/`#603` cleanup). |
| `S3` (`BR-REQ-8`, `BR-DEC-6`, `BR-OUT-2`, `BR-SCN-3`) | `v12-foreground-simplification-s3` | `material` | `v12-foreground-simplification-s2` | **Result**: Adds worktree-free, single-branch serial execution for `/drive <Initiative>` (local `docs/initiatives/*.md` and GitHub Parent Issues) gated by one upfront native confirmation authorizing sequential execution of unblocked non-`critical` Slices with per-slice path-scoped `git commit` via `commitSettledDelivery` advancing `HEAD` for the next Slice (unrelated unstaged files untouched, zero extra worktrees or pushes), halting immediately on QA failure, Review `rework`, hook failure, `critical` Slice, or dirty conflict. **Remaining gap**: `S4` (surface consolidation & `#602`/`#603` cleanup). |
| `S4` (`BR-REQ-9`, `BR-REQ-10`, `BR-REQ-11` surface/hygiene, `BR-DEC-2`, `BR-DEC-4`, `BR-DEC-5`, `BR-DEC-7`, `BR-SCN-4`) | `v12-foreground-simplification-s4` | `critical` | `v12-foreground-simplification-s3` | **Result**: Consolidates packaged skills (`plugins/immune-brain/skills/`, `skills/` root mirror, `plugins/immune-brain-antigravity/skills/`, `registry.yaml`, `dist-sync-manifest.ts`) from 10 to 3 (`drive`, `draw-up`, `fix-pr`), moves `authority-review` to `runtime/prompts/authority-review.md`, folds proportionate clarification into `draw-up.md` & `BASELINE.md` (removing `"clarify"` from `phase_entry.ts` and `"return to clarify"` dead links), exports 6 standalone self-contained skills to `examples/standalone-skills/`, consolidates `package.json#bin` from 5 binaries to single `imm-kernel` (`session`, `tracker`, `stats` via `v4_runtime.ts`, internalizing `imm-pr-diag` under `skills/fix-pr/scripts/`, retiring `imm-plan` & `plan_core.ts`), slims root docs to `README.md`, `AGENTS.md`, `CONTEXT.md` + `CLAUDE.md -> AGENTS.md` symlink (deleting `HANDOFF.md` + `workspace_scope.ts` special case, relocating `.github/SECURITY.md` & `docs/README.zh-CN.md`, folding `IMMUNE.md` & `CODING_STANDARDS.md` into `AGENTS.md`), and completes `#602`/`#603` dead-code & prompt deduplication with tri-host bundles synced. **Remaining gap**: none (full Initiative outcome closed). |
| Deferred Backlog (`BR-DEFER-1`) | — | — | Parked outside v12 | All 16 ceremony-heavy proposals labeled `parked:ceremony-budget` (`#601, #600, #599, #578, #577, #575, #507, #411, #410, #405, #404, #403, #399, #317, #316, #284`) remain parked outside v12 core scope. |

---

## Architecture & Lifecycle Diagram

```mermaid
flowchart LR
    U["User invokes '/drive <goal|task|initiative>'"] --> G["Host Hook ('lane_guard / phase_entry') mints literal drive token"]
    G --> I["Optional inline author ('imm-kernel intent author --local') -> '.imm/state/intents/<id>.intent.json'"]
    I --> D["Preflight ('singleTaskEnrollmentDirt'): refuse staged/in-scope dirt; snapshot unstaged baseline"]
    D --> R{"Three-Ring Risk Check ('.imm/risk-floor.json')"}
    R -- "Outer ('routine') + live drive token" --> E["Enroll in place ('0 native popups')"]
    R -- "Middle/Inner or Initiative" --> N["Host Native Gate ('1 confirmation')"]
    N --> E
    E --> W["Implement in place + Deterministic QA ('env-stripped subprocess')"]
    W --> P{"Actual Git Diff Risk ('completion.ts')"}
    P -- "Outer ('routine')" --> S["Settle in SQLite ('audit_export: local')"]
    P -- "Middle ('material')" --> RV["Isolated Herdr Review ('-pgid safe')"] --> S
    P -- "Inner ('critical')" --> HG["Native Human Gate + Herdr Review"] --> S
    S -- "Serial Initiative mode" --> C["commitSettledDelivery ('git commit' scoped paths -> next HEAD)"]
```

---

## Discovery Evidence

- `plugins/immune-brain/runtime/kernel/enrollment.ts:54-57,228-240,543` — `singleTaskEnrollmentDirt` refuses all non-ignored dirty paths outside `[intentPath, boundSpec]`; `enrollCanaryTask` calls `writeEnrollmentBaseline(root, checks.claimedScopePaths, true)`.
- `plugins/immune-brain/runtime/workspace_scope.ts:65-68,105-119,157,434-460,508-520,667-680` — `usesBranchDelivery` already skips `assertNoEnvelopeEscape` when `whole_workspace_delivery` is true, yet `blocksAsUncommitted` still throws on any unstaged/untracked path in `branchDelivery` mode, `imm-lane/*` branch matching remains at lines `107-109`, and `HANDOFF.md` is exempted at line `157`.
- `plugins/immune-brain/runtime/host-core/runtime.ts:493-552` — `HostRuntime.enroll` always calls `this.gate("enroll", ...)` unconditionally; `advance` / `submitReview` / `submitVerification` wrap settlement with `withSettleCommit`.
- `plugins/immune-brain/runtime/claude/lane_guard.ts:3-8` & `plugins/immune-brain/runtime/antigravity/lane_guard.ts:58-82,356,589-601` — both Hosts already enforce literal-user `/drive` entry tokens before admitting `enroll`.
- `plugins/immune-brain/runtime/assurance/phase_entry.ts:31-40` — `PACKAGED` and `SKILL_MENTION` map `"clarify"` as a packaged plan-phase skill.
- `plugins/immune-brain/runtime/config/layered_config.ts:35,76,110-127` & `plugins/immune-brain/runtime/config/migrate.ts:27` — `herdr` emits a `retired_key` warning and is ignored, whereas `loop`, `decision_models`, `batch`, `session_providers` emit `config_invalid` (exit `1`).
- `.imm/risk-floor.json:1-21` & `.imm/routine-classes.json:1-13` — `.imm/routine-classes.json` restricts `routine` to `docs-only`; `.imm/risk-floor.json` omits `plugins/immune-brain/runtime/host-core` and `plugins/immune-brain/runtime/antigravity` and sets `critical.paths` empty.
- `plugins/immune-brain/runtime/kernel/intent.ts:44,542-586` — `INTENT_SIDECAR_RELATIVE_PREFIX` is hard-locked to `"docs/plans/"`, and `readTaskIntentSource` checks `git ls-files --error-unmatch` when `requireTracked = true`.
- `plugins/immune-brain/runtime/kernel/storage.ts:1082-1175`, `plugins/immune-brain/runtime/kernel/sqlite_store.ts:810`, `plugins/immune-brain/runtime/commands/kernel.ts:379-430,475-945`, `plugins/immune-brain/skills/revisit/scripts/audit_reader.ts:17,197` — `runs` SQLite rows already store `record_json` and `terminal_proof_json`; `exportTerminalAudit` unconditionally writes `.imm/audit/<task-id>/<run-id>/`; `runInspectAudit` and `audit_reader.ts` read only `.imm/audit/`.
- `plugins/immune-brain/runtime/verification_descriptor.ts:63-120` — enforces `executable`, `argv`, `cwd`, `timeout_ms`, `max_output_bytes`, and `environment`.
- `plugins/immune-brain/runtime/local_initiative.ts:47-94` & `plugins/immune-brain/runtime/assurance/workflow_autocommit.ts:1-7,317-363` — `observeLocalInitiative` parses `docs/initiatives/<slug>.md` (currently zero runtime callers); `commitSettledDelivery` commits literal settled paths cleanly while leaving unrelated working-tree dirt untouched.
- `plugins/immune-brain/runtime/v4_runtime.ts:29-160`, `plugins/immune-brain/runtime/plan_core.ts`, `plugins/immune-brain/skills/registry.yaml`, `skills/registry.yaml`, `scripts/dist-sync-manifest.ts:112-160`, `package.json:58-64` — 10 skill directories in two trees, 5 binaries in `package.json#bin`, and legacy `imm-plan` / `plan_core.ts`.

---

## Technical Design

Selected views:
- **Architecture layers**: Preserve `kernel <- assurance <- host-core <- adapter <- v4_runtime` strictly (`tests/runtime-layering-boundary.test.ts`); `v4_runtime.ts` composes `session`, `tracker`, and `stats` CLI subcommands without `runtime/kernel/` importing `session/` or `github_issue_tracker.ts`.
- **Service/component interfaces**: `HostRuntime.enroll` / Pi `enroll` gate bypass for verified outer-ring `routine`; `imm-kernel intent author [--local]` shorthand expansion & untracked `.imm/state/intents/` resolution; `imm-kernel inspect --task` / `imm-kernel stats` SQLite read-only fallback; `imm-kernel {session,tracker,stats}` subcommands.
- **Data flow**: `/drive` entry token -> preflight dirt classification -> `.imm/state/intents/<id>.intent.json` (or tracked `docs/plans/`) -> `enrollment-baseline.json` worktree fingerprint baseline -> `TaskRecord v4` in SQLite -> post-QA diff risk escalation -> local SQLite proof or explicit `commitSettledDelivery` per Initiative slice.
- **State transitions & Temporal sequence**: Covered in detail in `D2`–`D7` and the Settlement-Design Contract below.
- **False-Compromise Check**: `No false compromise detected` — literal-user authorization is preserved via Hook-minted `drive` entry tokens (`lane_guard`) for outer-ring `routine` tasks while middle/inner risk rings and Initiatives enforce Review and native human confirmation gates.

### D1 (`BR-REQ-1`, `BR-DEC-5`) — ADR 0044 Authority Cutover (`S1`)
- Author `docs/adr/0044-v12-foreground-simplification.md` formally amending ADRs `0019` (routine zero-popup under live `drive` entry token and untracked `.imm/state/intents/`), `0024` (default `audit_export: "local"` and serial-Initiative per-slice local commit), `0032` (`imm-kernel stats` SQLite fallback alongside historical `HEAD:.imm/audit/`), `0038` (retiring `.imm/routine-classes.json` in favor of three-ring `.imm/risk-floor.json`), `0041` (`retired_key` warnings for v10 keys), and `0043` (worktree-free serial in-place Initiative driving & `5->1` CLI / `10->3` skill consolidation).

### D2 (`BR-REQ-2`) — Baseline Unstaged/Untracked Dirt Coexistence (`S1`)
- Update `singleTaskEnrollmentDirt` (`plugins/immune-brain/runtime/kernel/enrollment.ts`) so pre-Enrollment checks reject only:
  1. any staged Git index change (`git diff --cached --name-only`) outside `[intentPath, boundSpec]`, and
  2. any unstaged or untracked dirty path matching the TaskIntent's `scope_hint` (outside `[intentPath, boundSpec]`).
  Unstaged modifications and untracked files outside `scope_hint` are allowed and fingerprinted into `.imm/state/enrollment-baseline.json` (`dirty_files[path]`).
- Update `blocksAsUncommitted` (`plugins/immune-brain/runtime/workspace_scope.ts`) in `whole_workspace_delivery` mode: exempt paths absent from `stagedPaths` whose live `fileFingerprint(root, path)` matches `baseline.dirty_files[path]`. If any baseline dirty file was modified, deleted, or staged during the task, fail closed with `baseline_dirt_modified: <paths>` during freeze/snapshot/QA checks so user drafts are never overwritten or swept into delivery.
- Remove the retired `^imm-lane/` branch check from `usesBranchDelivery` (`plugins/immune-brain/runtime/workspace_scope.ts:107-109`).

### D3 (`BR-REQ-3`, `BR-DEC-1`) — Three-Ring Risk Floor & Zero-Popup Outer-Ring `routine` (`S1`)
- Retire `.imm/routine-classes.json` and `plugins/immune-brain/runtime/kernel/routine_classes.ts` (keeping `imm-kernel inspect --json` backwards-compatible by omitting/empty-reporting allowlist escapes).
- Reconfigure `.imm/risk-floor.json` into three concentric rings:
  - **Outer ring** (unlisted business code, tests, docs): stays `routine`.
  - **Middle ring** (`material.paths`): `plugins/immune-brain/runtime/assurance`, `plugins/immune-brain/runtime/host-core`, `plugins/immune-brain/runtime/claude`, `plugins/immune-brain/runtime/antigravity`, `plugins/immune-brain/.pi-extension`, `plugins/immune-brain/runtime/authority_commit_receipts.ts`; `material.changed_only`: `docs/specs`, `docs/plans`.
  - **Inner ring** (`critical.paths`): `plugins/immune-brain/runtime/kernel`, `.imm/risk-floor.json`, `scripts/release-promote.ts`, `.github/workflows`.
  - **Hard no-touch**: `.imm/state/**` via `plugins/immune-brain/runtime/no_touch.ts`.
- In `HostRuntime.enroll` (`plugins/immune-brain/runtime/host-core/runtime.ts`) and Pi `enroll` (`.pi-extension/imm-canary-work.ts`), compute `applyScopeRiskFloor(intent.risk, intent.scope_hint, floor)`. When the projected risk is `"routine"`, a valid literal-user `drive` entry admission is active (`lane_guard` / Pi phase entry), and the task is a standalone single task, skip `this.gate("enroll", ...)` and commit Enrollment directly with `{ source: "user_session", routine_zero_popup: true }`. Any missing `drive` entry token still fails closed (`RUN_ENTRY_REQUIRED`).
- At assurance/settlement time (`completion.ts` / `coordinator.ts`), `resolveProjectedRisk` evaluates actual changed paths: if `material`, require isolated Herdr Review; if `critical` (elevated from `routine`/`material`), block settlement and open a native human authorization gate (`request_authorization`) plus Herdr Review.

### D4 (`BR-REQ-4`, `BR-REQ-11` hardening, `BR-DEC-1`) — Config Warning Downgrade & Security/Process Hardening (`S1`)
- In `plugins/immune-brain/runtime/config/layered_config.ts`, treat retired v10 keys (`loop`, `decision_models`, `batch`, `session_providers`) identically to `herdr`: emit `retired_key` (`severity: "warning"`) and ignore them so `imm-kernel config --json` exits `0`. Genuine unknown keys and permission-key violations still emit `config_invalid` (exit `1`). Keep `config/migrate.ts --write` stripping all five retired keys.
- Implement `#593` (`kill -- -pgid` `SIGTERM -> SIGKILL` cleanup in E2E/probe harness teardown for `script`/`agy`/`pi` groups), `#573` (strip `GH_TOKEN`, `GITHUB_TOKEN`, `NPM_TOKEN`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` from verification subprocess env), and `#572`/`#456` (narrow the Pi reviewer tool set to `--tools read,grep,find,ls,bash,write` and document both Pi port P5 and `review_host: antigravity` as `guard-only`). The `#572` isolation flags (`--no-extensions --no-skills --no-mcp`) were withdrawn by the [ADR 0044 amendment (2026-12-02)](../adr/0044-v12-foreground-simplification.md#amendment-2026-12-02-pi-reviewer-isolation-flags-removed) because `--no-extensions` drops extension-registered model providers and breaks a configured `review_host: pi` reviewer; ambient Pi extensions/MCP tools are a disclosed residual risk behind the immutable tree guard.

### D5 (`BR-REQ-5`, `BR-REQ-7`, `BR-OUT-3`) — Untracked Local Intents, Verification Shorthand & Inline `/drive` (`S2`)
- Extend `plugins/immune-brain/runtime/kernel/intent.ts` and `commands/kernel.ts` to support `.imm/state/intents/<task-id>.intent.json` when authored with `--local`:
  - `readTaskIntentSource` accepts `.imm/state/intents/<task-id>.intent.json` (in addition to `docs/plans/<task-id>.intent.json`) with `requireTracked = false`.
  - `intent validate` returns `enrollment_ready: true` for valid `.imm/state/intents/` files without requiring `git ls-files` tracking; `singleTaskEnrollmentDirt` and `blocksAsUncommitted` treat `.imm/state/intents/` as non-delivery runtime state.
- Extend `imm-kernel intent author` (`commands/kernel.ts` & `verification_descriptor.ts`) to accept, in `acceptance[i].verification`, either:
  1. a canonical `verification_descriptor/v2` JSON string,
  2. an `argv` string array (e.g. `["bun", "test", "tests/foo.test.ts"]`), or
  3. a single command string containing **no** shell metacharacters (`|`, `;`, `&`, `$`, `>`, `<`, `` ` ``, `"`, `'`, `\`, `\r`, `\n`, control chars, whitespace-split into `executable` + `argv`).
  Both shorthand forms expand deterministically to canonical v2 JSON (`cwd: "."`, `timeout_ms: 60_000`, `max_output_bytes: 65_536`, `environment: { prepare: null, writable_paths: [] }`) before hashing/writing; metacharacter strings fail validation (`verification_shorthand_unsafe`). `parseVerificationDescriptor` continues to accept only canonical v2 JSON.
- Update `plugins/immune-brain/skills/drive/SKILL.md`, `dist/drive.md`, and Host instructions so `/drive "<goal>"` (when no active task or existing candidate matches and the goal is clear and single-task) authors a Spec-less local `.imm/state/intents/<task-id>.intent.json` via `imm-kernel intent author --local` and immediately proceeds to `enroll`.

### D6 (`BR-REQ-6`, `BR-DEC-3`) — `audit_export: "local" | "git"` & SQLite Read-Only Fallback (`S2`)
- Add `audit_export` (`"local" | "git"`, default `"local"`) to `FILE_KEYS` and `EffectiveConfig` in `layered_config.ts`.
- At terminal settlement (`plugins/immune-brain/runtime/kernel/storage.ts` & `assurance/workflow_autocommit.ts`), always persist `record_json` and `terminal_proof_json` in `.imm/state/kernel.sqlite` (`runs` table), and run `exportTerminalAudit` to `.imm/audit/<task-id>/<run-id>/` **only when `audit_export === "git"`**.
- Add read-only SQLite fallback (via `readAuditTaskPairFromSqlite` or inspecting `.imm/state/kernel.sqlite` runs when `audit_export === "local"` and no `.imm/audit/` pair exists) in `runInspectAudit` (`imm-kernel inspect --task <id>`) and the audit statistics reader (`imm-kernel stats` / `revisit` `audit_reader.ts`), while preserving full read compatibility for committed historical `.imm/audit/**` files.

### D7 (`BR-REQ-8`, `BR-DEC-6`, `BR-OUT-2`) — Worktree-Free Serial `/drive <Initiative>` (`S3`)
- Wire `plugins/immune-brain/runtime/local_initiative.ts` (`observeLocalInitiative`) and `github_issue_tracker.ts` topological frontier resolution into `HostRuntime` / `skills/drive/SKILL.md` / `dist/drive.md` for `/drive <Initiative>`.
- **Zero worktrees / zero branches**: execution stays strictly in the current checkout on the current branch (`git worktree list` count unchanged; no `git checkout -b` or `push`).
- **One upfront native confirmation**: Host opens 1 native confirmation gate displaying the Initiative ID, ordered unblocked non-`critical` Slice queue, and explicit authorization to run them serially with one local path-scoped `git commit` per settled Slice.
- **Per-slice commit progression**: Extend `commitSettledDelivery` (`workflow_autocommit.ts`) with an explicit `{ sequentialInitiativeAuthorized: true }` option so each settled `done` Slice in the run commits its exact `changed_paths` (`imm(<slice-id>): settled delivery`, honoring Git hooks and leaving unrelated unstaged baseline files untouched), immediately advancing `HEAD` for the next Slice's `git_base_head`. Single-task `/drive` under `git_integration: manual` remains uncommitted by default.
- **Fail-closed halt**: Stop the loop immediately and surface the exact blocker if any Slice hits QA failure, Review `rework`, commit hook failure, a `critical` Slice (requires explicit human turn), or a `baseline_dirt_modified` / scope conflict.

### D8 (`BR-REQ-9`, `BR-DEC-2`, `BR-DEC-7`) — `10 -> 3` Skill Consolidation & `clarify` Resolution (`S4`)
- Keep exactly 3 packaged skills in `plugins/immune-brain/skills/`, `skills/` root mirror, `plugins/immune-brain-antigravity/skills/`, `registry.yaml`, and `scripts/dist-sync-manifest.ts`: `drive`, `draw-up`, and `fix-pr`.
- Move `skills/authority-review/` instructions into `plugins/immune-brain/runtime/prompts/authority-review.md` (`dist/role-prompts/authority-review.md`) and update `cli_review.ts` / reviewer dispatchers to reference it instead of `skills/authority-review/SKILL.md`.
- Absorb lightweight proportionate clarification directly into `plugins/immune-brain/dist/draw-up.md` and `plugins/immune-brain/BASELINE.md`: make upstream `BR-*` manifests optional, resolve material questions inline during `draw-up`, and delete all `"return to clarify"` dead links. Remove `"clarify"` from `PACKAGED` and `SKILL_MENTION` in `plugins/immune-brain/runtime/assurance/phase_entry.ts` (preserving `"clarify"` in `config/migrate.ts:27` solely for v1 config migration).
- Strip `BASELINE.md` relative dependencies from `clarify`, `design-review`, `prune-docs`, `slim`, `prune-tests`, and session-log `revisit` (`dist/<skill>.md`) to synthesize self-contained `examples/standalone-skills/<name>/SKILL.md` files excluded from `package.json#files` and Host plugin bundles, then delete those 6 skill directories from `plugins/immune-brain/skills/`, `skills/`, `plugins/immune-brain-antigravity/skills/`, and `dist/<skill>.md`.
- Fold deterministic `.imm/audit/` + SQLite run metrics into `imm-kernel stats`.

### D9 (`BR-REQ-10`, `BR-REQ-11`, `BR-DEC-4`) — `5 -> 1` CLI, `8 -> 3` Root Docs & `#602`/`#603` Cleanup (`S4`)
- Collapse `package.json#bin` to `"imm-kernel": "./plugins/immune-brain/bin/imm-kernel"`. Route `imm-kernel session ...`, `imm-kernel tracker ...`, and `imm-kernel stats ...` inside `plugins/immune-brain/runtime/v4_runtime.ts` (top-level composition root, keeping `runtime/kernel/` import-free from `session/` and `github_issue_tracker.ts`). Move `imm-pr-diag` to `plugins/immune-brain/skills/fix-pr/scripts/imm-pr-diag`; physically delete `bin/imm-session`, `bin/imm-tracker`, `bin/imm-plan`, `bin/imm-pr-diag`, and `plugins/immune-brain/runtime/plan_core.ts` (plus its CLI route and `package.json#files` entry).
- Consolidate root Markdown documentation to `README.md`, `AGENTS.md`, `CONTEXT.md` + `CLAUDE.md -> AGENTS.md` symlink:
  - Delete `HANDOFF.md`, remove `path === "HANDOFF.md"` from `plugins/immune-brain/runtime/workspace_scope.ts:157`, and delete `tests/handoff-scope-exclusion.test.ts` (coverage of runtime path exclusion stays on `.imm/state/`).
  - Move `SECURITY.md` (updated with concrete reporting instructions) to `.github/SECURITY.md` and `README.zh-CN.md` to `docs/README.zh-CN.md`.
  - Fold unique rules from `IMMUNE.md` and `CODING_STANDARDS.md` into concise `AGENTS.md`, delete `IMMUNE.md` and `CODING_STANDARDS.md`, and update `tests/code-quality-guard-contract.test.ts` and `tests/pi-only-release-contract.test.ts`.
- Complete `#602` & `#603` cleanup: `S5` prompt deduplication (`tests/prompt-dedupe-contract.test.ts`), add `Retired` headers to the 14 retired batch/lane specs in `docs/specs/`, delete `benchmark-results/review-eval/` & `docs/reports/decision-eval/`, merge `canary_application.ts` dual switch (`C1`), delete `session/provider_registry.ts` (`C2`), delete `relocations` (`C3`) & QA `materialized` branch (`C4`), remove dead projection fields (`C5`/`C6`), and regenerate all synced docs and Claude/Antigravity bundles.

---

## Settlement-Design Contract (`S2` & `S3`)

- **Trigger sources**:
  - `S2`: `advance_assurance` / `submit_verification` / `submit_review` completion, `stop` termination, or `baseline_dirt_modified` abort.
  - `S3`: Serial Initiative loop start (`enroll` first Slice), Slice QA/Review/hook pass (`commitSettledDelivery` + advance to next Slice), Slice failure/rework/hook rejection/`critical` hit (halt), user abort signal (`AbortSignal`).
- **State inventory**:
  - `TaskRecord.lifecycle`: `"active" | "done" | "stopped"`; `TaskRecord.artifact_state`: `"active" | "frozen"`; SQLite `runs.audit_exported_at` (`null` when `audit_export: "local"`).
  - Ephemeral `HostRuntime` serial Initiative loop state (in-memory frontier queue + upfront authorization grant; never persisted as a second workflow authority store — resumability comes strictly from `HEAD` commits + `TaskRecord` / `runs` terminal state).
- **Terminal ownership**:
  - Only `runtime/kernel/storage.ts` (`commitTerminalTransaction`) settles a `TaskRecord` (`done` or `stopped`) atomically in `.imm/state/kernel.sqlite`.
  - Only `workflow_autocommit.ts` (`commitWorkflowPaths`) creates per-slice local Git commits after Kernel settlement succeeds. Elapsed time, subagent text output, or unverified `git status` never settle a task or advance the Initiative loop.
- **Same-state-machine coverage**:
  - `S2` covers `storage.ts`, `sqlite_store.ts`, `commands/kernel.ts`, `workflow_autocommit.ts`, and `audit_reader.ts`.
  - `S3` covers `host-core/runtime.ts`, `workflow_autocommit.ts`, `local_initiative.ts`, `github_issue_tracker.ts`, `claude/`, `antigravity/`, and `.pi-extension/`.

---

## Retirement Completion Contract (`S1` & `S4`)

- **Deleted in `S1`**:
  - `.imm/routine-classes.json`, `plugins/immune-brain/runtime/kernel/routine_classes.ts`, `plugins/immune-brain-antigravity/runtime/kernel/routine_classes.ts`, and `tests/routine-allowlist.test.ts` (routine risk verification superseded by three-ring `.imm/risk-floor.json` coverage in `tests/kernel-enrollment-authority.test.ts`).
  - `^imm-lane/` branch detection in `plugins/immune-brain/runtime/workspace_scope.ts`.
- **Deleted in `S4`**:
  - Packaged & root-mirror skill directories: `authority-review`, `clarify`, `design-review`, `prune-docs`, `slim`, `prune-tests`, `revisit` under `plugins/immune-brain/skills/`, `skills/`, and `plugins/immune-brain-antigravity/skills/`, plus `plugins/immune-brain/dist/{clarify,design-review,prune-docs,slim,prune-tests,revisit}.md` and obsolete registry/manifest entries.
  - CLI binaries & retired modules: `plugins/immune-brain/bin/{imm-plan,imm-session,imm-tracker,imm-pr-diag}` (with `imm-pr-diag` moved into `skills/fix-pr/scripts/`) and `plugins/immune-brain/runtime/plan_core.ts`.
  - Root docs & dead eval/code artifacts: root `HANDOFF.md`, `IMMUNE.md`, `CODING_STANDARDS.md`, `SECURITY.md`, `README.zh-CN.md`, `benchmark-results/review-eval/`, `docs/reports/decision-eval/`, `plugins/immune-brain/runtime/session/provider_registry.ts`, QA `materialized` branch in `assurance/qa.ts`, `relocations` dead pipeline in `kernel/canary_application.ts`, and `tests/handoff-scope-exclusion.test.ts`.
- **Zero-reference invariant**: After `S4`, `package.json#bin` exposes only `imm-kernel`, `plugins/immune-brain/skills/` and `skills/` contain only `drive`, `draw-up`, and `fix-pr`, `phase_entry.ts` no longer recognizes `clarify`, and `bun run typecheck` plus all release/sync contract checks pass with zero dangling imports or `"return to clarify"` routes.

---

## User Scenarios

| Scenario ID | Slice Owner | Mode | Actor | Given | When | Then |
| --- | --- | --- | --- | --- | --- | --- |
| `BR-SCN-2` | `S1` (`v12-foreground-simplification-s1`) | `automated` | Developer running `/drive` on a task initially started as `routine` | An active `/drive` task in the workspace | The staged delivery modifies a middle-ring adapter path (such as `plugins/immune-brain/runtime/host-core/`) or an inner-ring kernel path (such as `plugins/immune-brain/runtime/kernel/`) | Settlement is blocked until an isolated Herdr Review passes for middle-ring changes, or until both a native human confirmation prompt is approved and an isolated Herdr Review passes for inner-ring changes |
| `BR-SCN-1` | `S2` (`v12-foreground-simplification-s2`) | `automated` | Developer in a supported Host (`Pi`, `Claude Code`, or `Antigravity`) | A Git repository with a committed `HEAD`, an unstaged edit in an unrelated file `notes.txt`, and no existing `TaskIntent` | The developer invokes `/drive` with a clear outer-ring goal modifying an application module and its test | The task executes deterministic QA and settles without opening a native enrollment confirmation prompt, `notes.txt` remains untouched in the working tree, and `git status` shows only the modified application and test files with zero new files under `docs/specs/`, `docs/plans/`, or `.imm/audit/` |
| `BR-SCN-3` | `S3` (`v12-foreground-simplification-s3`) | `automated` | Developer driving a multi-slice Initiative on the current branch | A local `docs/initiatives/<slug>.md` or GitHub Parent Issue with multiple unblocked non-`critical` Slices, an unrelated unstaged file `scratch.md`, and no pre-existing staged index changes | The developer invokes `/drive <Initiative>` and approves the single upfront native confirmation prompt | Each unblocked non-`critical` Slice runs serially in the current working tree with `git worktree list` showing no extra worktrees, `git log` on the current branch shows one new `imm(<slice-id>): settled delivery` commit per completed Slice while `scratch.md` remains unstaged and untouched, and execution stops immediately with an observable blocker report if any Slice fails QA, receives a Review rework verdict, fails a commit hook, or reaches a `critical` Slice |
| `BR-SCN-4` | `S4` (`v12-foreground-simplification-s4`) | `automated` | Developer or external orchestrator inspecting the v12 package and repository | The v12 simplified checkout and a config file containing retired v10 keys (`loop`, `batch`) | The actor inspects `plugins/immune-brain/skills/`, `package.json`, root Markdown files, and runs `imm-kernel config --json` and `imm-kernel inspect --task <settled-id> --json` | `plugins/immune-brain/skills/` lists only `drive`, `draw-up`, and `fix-pr`; `package.json` exposes only `imm-kernel`; the repository root lists only `README.md`, `AGENTS.md`, `CONTEXT.md`, and `CLAUDE.md`; `imm-kernel config --json` exits `0` with `retired_key` warnings; and `imm-kernel inspect --task <settled-id> --json` returns `audit.valid: true` from local SQLite without requiring `.imm/audit/` files in Git |

---

## Acceptance, Agreed Seams, and Controls

### `S1` (`v12-foreground-simplification-s1`)
- **`V12-S1-A1`** (Source: `BR-REQ-2`): Baseline unstaged/untracked dirt outside `scope_hint` coexists through Enrollment, Freeze, QA, and Settlement while untouched (`tests/enrollment-dirty-scope.test.ts`).
  - *Controls*: Positive — unrelated unstaged & untracked files survive untouched; Negative — pre-existing staged index paths and dirty files inside `scope_hint` fail Enrollment with `workspace_not_clean`, and mutating or staging a baseline file fails with `baseline_dirt_modified`; Bound — empty baseline vs multi-file baseline fingerprint equality and `^imm-lane/` deletion.
- **`V12-S1-A2`** (Source: `BR-REQ-3`, `BR-SCN-2`): `.imm/routine-classes.json` is retired and three-ring `.imm/risk-floor.json` + `lane_guard` admission runs outer-ring `routine` with zero Enrollment popup while escalating middle-ring diffs to `material` Herdr Review and inner-ring diffs to `critical` native human gate + Review (`tests/kernel-enrollment-authority.test.ts`).
  - *Controls*: Positive — outer-ring `routine` with live `drive` token enrolls with zero native gate; Negative — missing `drive` entry token fails with `RUN_ENTRY_REQUIRED`, middle-ring diff refuses settlement without Review, inner-ring diff refuses settlement without native confirmation + Review, `.imm/state/` write refuses with `no_touch_path_changed`; Bound — declared `routine` vs dynamic `resolveProjectedRisk` upgrade.
- **`V12-S1-A3`** (Source: `BR-REQ-4`): `layered_config.ts` emits non-fatal `retired_key` warnings (exit `0`) for `loop`, `decision_models`, `batch`, and `session_providers` while keeping genuine unknown keys and invalid permissions `config_invalid` (`tests/layered-config.test.ts`).
  - *Controls*: Positive — v2 config carrying retired keys exits `0` with `retired_key` warnings; Negative — unrecognized top-level key or invalid `git_integration` / `external_approval` exits `1` with `config_invalid`; Bound — stricter-wins permission resolution preserved.
- **`V12-S1-A4`** (Source: `BR-REQ-1`, `BR-REQ-11`, `BR-DEC-1`): `docs/adr/0044-v12-foreground-simplification.md` exists amending ADRs `0019`, `0024`, `0032`, `0038`, `0041`, `0043`; `#593` `-pgid` reaping, `#573` verification credential env stripping, and `#572`/`#456` reviewer boundaries (narrowed Pi `--tools`, Antigravity `guard-only`) pass focused tests, and `build-claude-plugin.ts --check`, `build-antigravity-plugin.ts --check`, `sync-dist-docs.ts --check` exit `0` (`tests/pi-canary-verification-descriptor.test.ts`, `tests/pi-canary-review-bundle.test.ts`, `tests/cli-review-dispatch.test.ts`, `tests/host-capability-contract.test.ts`).
  - *Controls*: Positive — stripped env omits `GH_TOKEN`/`NPM_TOKEN`, `-pgid` reaper terminates child group, Pi reviewer argv carries the narrowed `--tools` set without `--no-extensions`, and Antigravity review capability reports `guard-only`; Negative — verification subprocess fails to read inherited `GH_TOKEN`; Bound — ADR 0044 presence and derived bundle `--check` exit `0`.

### `S2` (`v12-foreground-simplification-s2`)
- **`V12-S2-A1`** (Source: `BR-REQ-5`): `imm-kernel intent author --local` creates untracked `.imm/state/intents/<task-id>.intent.json`, `imm-kernel intent validate` reports `enrollment_ready: true` without Git tracking, and `/drive` enrolls it cleanly (`tests/kernel-intent-authoring.test.ts`, `tests/kernel-intent-validation.test.ts`).
  - *Controls*: Positive — `.imm/state/intents/<id>.intent.json` validates `enrollment_ready: true` and enrolls; Negative — untracked `docs/plans/<id>.intent.json` without `--local` still reports `enrollment_ready: false`, path traversal outside `.imm/state/intents/` rejects; Bound — `docs/plans/` vs `.imm/state/intents/` path binding.
- **`V12-S2-A2`** (Source: `BR-REQ-6`, `BR-DEC-3`): `audit_export` defaults to `"local"` (terminal proof written to SQLite `runs` with zero `.imm/audit/` working-tree files created), `imm-kernel inspect --task <id> --json` and audit stats read from SQLite fallback when `.imm/audit/` is absent while keeping `"git"` opt-in and historical `.imm/audit/` reads working (`tests/kernel-canary-terminal-transaction.test.ts`).
  - *Controls*: Positive — default settlement leaves zero `.imm/audit/` files while `inspect --task` returns `audit.valid: true`; Negative — tampered SQLite proof or missing task returns `task_audit_missing`/`task_audit_invalid`; Bound — `audit_export: "local"` vs `"git"` and legacy `.imm/audit/` read tolerance.
- **`V12-S2-A3`** (Source: `BR-REQ-7`, `BR-OUT-3`): `imm-kernel intent author` expands `argv` arrays and shell-metacharacter-free command strings into canonical `verification_descriptor/v2` JSON while rejecting shell metacharacters (`tests/pi-canary-verification-descriptor.test.ts`).
  - *Controls*: Positive — `["bun", "test", "tests/foo.test.ts"]` and `"bun test tests/foo.test.ts"` canonicalize to valid v2 JSON; Negative — strings containing `|`, `;`, `&`, `$`, `>`, `<`, `` ` ``, quotes, or `\n` fail with `verification_shorthand_unsafe`; Bound — `max_arg_tokens` (`64`) and `max_descriptor_bytes` (`65536`).
- **`V12-S2-A4`** (Source: `BR-REQ-5`, `BR-SCN-1`): Inline `/drive "<goal>"` workflow contract is documented in `skills/drive/SKILL.md` and `dist/drive.md` and synchronized across all Host bundles (`sync-dist-docs.ts --check`, `build-claude-plugin.ts --check`, `build-antigravity-plugin.ts --check`).
  - *Controls*: Positive — `dist/drive.md` specifies Spec-less local `.imm/state/intents/` inline authoring and all three `--check` scripts exit `0`; Negative — stale generated Antigravity/Claude mirror fails `--check`; Bound — exact mirror parity.

### `S3` (`v12-foreground-simplification-s3`)
- **`V12-S3-A1`** (Source: `BR-REQ-8`, `BR-OUT-2`): `/drive <Initiative>` resolves dependency order for local `docs/initiatives/*.md` and GitHub Parent Issues and executes unblocked non-`critical` Slices serially in place with zero extra `git worktree`s or branches (`tests/local-initiative.test.ts`, `tests/pi-canary-assurance-continuation.test.ts`).
  - *Controls*: Positive — multi-slice local Initiative runs `S1 -> S2` serially on the current branch with `git worktree list` count `1`; Negative — cyclic dependency or invalid carrier fails closed before execution; Bound — single upfront confirmation covers only ready non-`critical` Slices.
- **`V12-S3-A2`** (Source: `BR-REQ-8`, `BR-DEC-6`, `BR-SCN-3`): Under upfront Initiative authorization, each settled `done` Slice invokes `commitSettledDelivery` on exact scoped paths (`imm(<slice-id>): settled delivery`) advancing `HEAD` without pushing or touching unrelated unstaged files, while standalone single-task `/drive` under `manual` stays uncommitted (`tests/workflow-autocommit.test.ts`).
  - *Controls*: Positive — `git log` records 1 commit per completed Slice with `scratch.md` untouched; Negative — standalone single-task `manual` writes 0 commits; Bound — unrelated dirty file never staged or committed.
- **`V12-S3-A3`** (Source: `BR-REQ-8`, `BR-SCN-3`): Serial loop halts immediately on QA failure, Review `rework`, commit hook rejection, `critical` Slice, or dirty conflict and preserves all prior Slice commits, with Host bundles synced (`tests/pi-canary-assurance-continuation.test.ts`, `--check` scripts).
  - *Controls*: Positive — `critical` or failing Slice halts before enrolling downstream Slices while keeping prior commits; Negative — downstream blocked Slice is never enrolled after upstream stop/failure; Bound — tri-host build & doc `--check` exit `0`.

### `S4` (`v12-foreground-simplification-s4`)
- **`V12-S4-A1`** (Source: `BR-REQ-9`, `BR-DEC-2`, `BR-DEC-7`, `BR-SCN-4`): Public packaged & root-mirror skills collapse to `drive`, `draw-up`, `fix-pr` (`authority-review` moved to `runtime/prompts/authority-review.md`); `draw-up.md` & `BASELINE.md` handle inline proportionate clarification with zero `"return to clarify"` references; `phase_entry.ts` removes `"clarify"`; 6 standalone self-contained skills live in `examples/standalone-skills/*/SKILL.md` excluded from `package.json#files` (`tests/pi-only-release-contract.test.ts`, `tests/pi-canary-package-boundary.test.ts`).
  - *Controls*: Positive — skill inventories count 3 skills and standalone skills carry zero `BASELINE.md` relative links; Negative — presence of `clarify` in `PACKAGED`, `SKILL_MENTION`, or `"return to clarify"` in `draw-up.md` fails contract tests; Bound — `config/migrate.ts` v1 alias read compatibility preserved.
  - *Revision (2026-12-03, [ADR 0044 amendment](../adr/0044-v12-foreground-simplification.md#amendment-2026-12-03-restored-general-purpose-standalone-skills-and-added-pr-review))*: The 3-skill surface above is superseded. Packaged skills are now 9 (`draw-up`, `drive` + standalone `fix-pr`, `pr-review`, `clarify`, `prune-docs`, `slim`, `prune-tests`, `design-review`); only `revisit` stays in `examples/standalone-skills/`. `clarify` stays out of `phase_entry.ts`. The settled S4 TaskIntent is left unchanged as the historical record; the same verification tests now assert the 9-skill inventory.
- **`V12-S4-A2`** (Source: `BR-REQ-10`, `BR-SCN-4`): `package.json#bin` exposes only `imm-kernel`, `v4_runtime.ts` routes `session`, `tracker`, and `stats`, `imm-pr-diag` moves under `skills/fix-pr/scripts/`, and `bin/{imm-plan,imm-session,imm-tracker,imm-pr-diag}` plus `runtime/plan_core.ts` are deleted (`tests/canary-command-retirement-contract.test.ts`).
  - *Controls*: Positive — `imm-kernel session/tracker/stats` dispatch cleanly and `runtime/kernel/` keeps zero `session`/`tracker` imports; Negative — deleted `bin/imm-*` scripts or `runtime/plan_core.ts` still present fails retirement test; Bound — `package.json#bin` keys `=== ["imm-kernel"]`.
- **`V12-S4-A3`** (Source: `BR-REQ-11`, `BR-DEC-4`, `BR-SCN-4`): Root Markdown files slim to `README.md`, `AGENTS.md`, `CONTEXT.md` plus `CLAUDE.md -> AGENTS.md` symlink; `HANDOFF.md`, `IMMUNE.md`, `CODING_STANDARDS.md` removed from root (rules merged into `AGENTS.md`), `.github/SECURITY.md` & `docs/README.zh-CN.md` relocated, and `HANDOFF.md` special case removed from `workspace_scope.ts` (`tests/code-quality-guard-contract.test.ts`).
  - *Controls*: Positive — root directory lists exact target files and `AGENTS.md` preserves Code Quality Guard rule; Negative — residual root `HANDOFF.md`/`IMMUNE.md`/`CODING_STANDARDS.md`/`SECURITY.md`/`README.zh-CN.md` fails contract check; Bound — `CLAUDE.md` resolves to `AGENTS.md`.
- **`V12-S4-A4`** (Source: `BR-REQ-11`, `BR-DEC-5`): `#602` & `#603` cleanup items (`S5` prompt dedupe, 14 retired batch spec `Retired` headers, dead eval deletion, `C1`–`C6` dead-branch removals) pass alongside `plugin_versioning.ts validate`, `build-claude-plugin.ts --check`, `build-antigravity-plugin.ts --check`, `sync-dist-docs.ts --check`, and `bun run typecheck` (`tests/prompt-dedupe-contract.test.ts`).
  - *Controls*: Positive — all validation & typecheck scripts exit `0`; Negative — dead `relocations`/`materialized`/`provider_registry` symbols remain in runtime; Bound — zero broken links from active docs.

---

## Devil's Advocate Audit

| Risk / Failure Mode | Concrete Impact | Architectural Control |
| --- | --- | --- |
| Silent `routine` self-enrollment in ordinary chat | A prompt-injected model bypasses human authorization by claiming `risk: "routine"` outside `/drive` | `HostRuntime.enroll` & Pi `enroll` continue to require a live Hook-minted literal-user `drive` entry token (`lane_guard` / `phase_entry.ts`); zero-popup applies ONLY when both the literal `drive` token holds AND `applyScopeRiskFloor` is `"routine"`. |
| Baseline unstaged dirt leaks into `git diff --cached` or gets overwritten | User's pre-existing WIP edits get committed or destroyed | `singleTaskEnrollmentDirt` still refuses pre-existing staged index changes and in-scope dirty files; `blocksAsUncommitted` checks `fileFingerprint` equality against `enrollment-baseline.json` and aborts (`baseline_dirt_modified`) if any baseline file changes or is staged. |
| Command shorthand opens shell injection in QA descriptors | Arbitrary `sh -c` metacharacters run untrusted subshells | `verification_descriptor.ts` parser stays strict v2 JSON; shorthand expansion lives strictly in `imm-kernel intent author` and rejects `|;&$><`, backticks, quotes, newlines, and control characters (`verification_shorthand_unsafe`). |
| Disabling `.imm/audit/` breaks `imm-kernel inspect --task` or `stats` | External orchestrators or `revisit` cannot verify settled tasks | `S2` adds read-only `.imm/state/kernel.sqlite` fallback to `runInspectAudit` and `imm-kernel stats` / `audit_reader.ts` while preserving opt-in `audit_export: "git"` and historical `.imm/audit/` readers. |
| Serial Initiative leaves uncommitted staging state that pollutes the next Slice's `git_base_head` | Slice 2's diff and Review accidentally include Slice 1's changes | Single upfront `/drive <Initiative>` confirmation explicitly authorizes `commitSettledDelivery` (literal paths only, hooks enabled, no push) after every settled Slice so each subsequent Slice starts on a clean `HEAD`. |
| Removing `clarify` leaves `draw-up` with broken `"return to clarify"` routes or drops `runtime/kernel/` layering | `draw-up` refuses ambiguous user prompts with no target skill, or `imm-kernel` fails layering checks | `S4` inlines proportionate clarification into `draw-up.md` / `BASELINE.md`, removes `"clarify"` from `phase_entry.ts`, exports 6 self-contained skills to `examples/standalone-skills/`, and composes `session`/`tracker`/`stats` strictly inside `v4_runtime.ts`. |

---

## Brainstorm Trace

| Brainstorm ID | Category | Mapping in Spec & Slices |
| --- | --- | --- |
| `BR-REQ-1` | Requirement | `D1`; owned by `S1` (`V12-S1-A4`) — `ADR 0044` amending ADRs `0019`, `0024`, `0032`, `0038`, `0041`, `0043` |
| `BR-REQ-2` | Requirement | `D2`; owned by `S1` (`V12-S1-A1`) — baseline unstaged/untracked dirt coexistence & `baseline_dirt_modified` |
| `BR-REQ-3` | Requirement | `D3`; owned by `S1` (`V12-S1-A2`) — retire `.imm/routine-classes.json`; three-ring `.imm/risk-floor.json` + zero-popup outer `routine` with `lane_guard` |
| `BR-REQ-4` | Requirement | `D4`; owned by `S1` (`V12-S1-A3`) — `retired_key` warnings for v10 keys in `layered_config.ts` |
| `BR-REQ-5` | Requirement | `D5`; owned by `S2` (`V12-S2-A1`, `V12-S2-A4`) — untracked `.imm/state/intents/` + inline `/drive "<goal>"` |
| `BR-REQ-6` | Requirement | `D6`; owned by `S2` (`V12-S2-A2`) — `audit_export: "local" \| "git"` (default `"local"`) + SQLite fallback |
| `BR-REQ-7` | Requirement | `D5`; owned by `S2` (`V12-S2-A3`) — `argv` & metacharacter-free string shorthand in `imm-kernel intent author` |
| `BR-REQ-8` | Requirement | `D7`; owned by `S3` (`V12-S3-A1`, `V12-S3-A2`, `V12-S3-A3`) — worktree-free serial `/drive <Initiative>` with per-slice `git commit` |
| `BR-REQ-9` | Requirement | `D8`; owned by `S4` (`V12-S4-A1`) — `10 -> 3` skills (`drive`, `draw-up`, `fix-pr`), `authority-review` -> `runtime/prompts/`, 6 standalone skills exported; revised 2026-12-03 to 9 packaged skills (see `V12-S4-A1` revision) |
| `BR-REQ-10` | Requirement | `D9`; owned by `S4` (`V12-S4-A2`) — `5 -> 1` `imm-kernel` CLI, `imm-pr-diag` moved, `imm-plan` & `plan_core.ts` retired |
| `BR-REQ-11` | Requirement | `D4` (`S1`: `V12-S1-A4` `#593/#573/#572/#456`) & `D9` (`S4`: `V12-S4-A3`, `V12-S4-A4` root docs `8->3` + `CLAUDE.md` symlink & `#602/#603` cleanup) |
| `BR-DEC-1` | Decision | `D3`, `D4`; owned by `S1` — keep thin tri-host adapters & Herdr Review; fix `#593` via `-pgid` reaping |
| `BR-DEC-2` | Decision | `D8`; owned by `S4` — retain 3 packaged skills and extract 6 advisory/maintenance skills rather than `imm-kernel hygiene` CLI |
| `BR-DEC-3` | Decision | `D6`; owned by `S2` — default `audit_export` to `"local"` while retaining `"git"` opt-in & historical `.imm/audit/` reads |
| `BR-DEC-4` | Decision | `D9`; owned by `S4` — retain `CLAUDE.md -> AGENTS.md` symlink alongside `README.md`, `AGENTS.md`, `CONTEXT.md` |
| `BR-DEC-5` | Decision | Outcome & Slice Horizon — 4-slice sequential Initiative `S1 -> S2 -> S3 -> S4` |
| `BR-DEC-6` | Decision | `D7`; owned by `S3` — zero worktrees, serial in-place per-slice `git commit` under upfront Initiative gate |
| `BR-DEC-7` | Decision | `D8`; owned by `S4` — absorb proportionate clarification into `draw-up.md` / `BASELINE.md`, remove `"clarify"` from `phase_entry.ts`, export self-contained skills to `examples/standalone-skills/` |
| `BR-OUT-1` | Out of scope | Single-task `scope_hint` non-refusal (`beyond_estimate`) already active on `main` per ADR 0028 (`workspace_scope.ts:105-119`) |
| `BR-OUT-2` | Out of scope | No `git worktree`, merge queue, parallel `lane_sessions`, or dropping `Antigravity` / `Claude Code` support (`D7`, `S3`) |
| `BR-OUT-3` | Out of scope | No shell metacharacters in verification shorthand and no tokenless silent Enrollment (`Threat model`, `D3`, `D5`) |
| `BR-DEFER-1` | Deferred | Outcome & Slice Horizon — 16 `parked:ceremony-budget` issues stay parked outside v12 core scope |
| `BR-Q-NONE` | Open questions | None — all framing questions resolved prior to `/draw-up` |
| `BR-SCN-1` | User scenario | User Scenarios (`S2`, `automated`) -> `V12-S2-A4` (with `S1` dirt coexistence `V12-S1-A1` & `S2` local intent/audit `V12-S2-A1`, `V12-S2-A2`) |
| `BR-SCN-2` | User scenario | User Scenarios (`S1`, `automated`) -> `V12-S1-A2` |
| `BR-SCN-3` | User scenario | User Scenarios (`S3`, `automated`) -> `V12-S3-A2`, `V12-S3-A3` |
| `BR-SCN-4` | User scenario | User Scenarios (`S4`, `automated`) -> `V12-S4-A1`, `V12-S4-A2`, `V12-S4-A3` |
