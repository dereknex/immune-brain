# Spec: Cross-Host Ergonomics and Generic Product Hardening

- **Initiative**: `cross-host-ergonomics` ([carrier](../initiatives/cross-host-ergonomics.md))
- **Design risk**: `High` (spans Kernel enrollment diagnostics in `plugins/immune-brain/runtime/kernel/` [critical floor], host-core MCP runtime/schema, assurance QA/review coordination, and packaged plugin distribution across all three Hosts)
- **Design views**: Architecture layers, Service/component interfaces, Data flow, State transitions
- **Threat model and supported environment**: Local developer workstations (macOS/Linux POSIX `/bin/sh`, Git >= 2.29, UTF-8 paths, Node.js and/or Bun runtimes) and CI Ubuntu runners; untrusted or malformed inputs include malformed CLI candidate JSON/flags, oversized or symlink-escaping `--from` files, dirty Git index/worktree entries, stale MCP bundles on disk, and non-interactive shells with minimal `PATH`. Excluded: Windows non-POSIX shells and arbitrary host-side command-rewriting hooks.
- **Output language**: English.

---

## Outcome and Slice Horizon

Upstream retrospective items (user, 2026-12-05):
- **U-1**: `imm-kernel intent author` is hard to invoke across all three Hosts (`--stdin` hangs on non-piped shells, empty/TTY stdin yields EOF instead of immediate error, `--help` fails with `invalid_command`, docs omit file-based input and defaults).
- **U-2**: Sibling planning drafts left by `draw-up` trigger `workspace_not_clean` during Enrollment when staged or ambiguously reported.
- **U-3**: `"completed"` tasks do not guarantee static/CI readiness or branch cleanliness vs upstream, and generic product defaults must not hardcode `bun test` or `origin/main` or push/create PRs inside Kernel Settlement.
- **U-4**: Supervised Reviewer session startup/stop is unstable (`herdr` prompts injected before TUI readiness, `herdr-core` `stopSession` blocked when soft interrupt stalls, silent idle-without-result ambiguity).
- **U-5**: MCP server suffers from `plugin_bundle_stale` being ignored after `status` warnings, interrupted Review recovery polling `session read` instead of `session await`, and `node`/`bun` missing in non-interactive `$PATH`.
- **U-6**: Post-install plugin paths break (`plugins/immune-brain/...` repo paths in `fix-pr`, relative link root ambiguity in `draw-up.md`, Pi-only `imm_kernel_canary` in `skills/drive/SKILL.md`).
- **U-7**: MCP tool schemas are sparse (`status({})` requires `task_id`, `enroll({ initiative_slug })` rejects omitted `task_id`, `next_intent` and `verdict` expose bare `{ type: "object" }`, and staging guidance is unclear).
- **U-8**: Long-run cost and continuity suffer (verbose `status`/`advance_assurance` payloads, Review reading derived artifacts verbatim, in-memory `serialInitiative` lost across reconnects/compaction).
- **U-9**: Miscellaneous friction (no visible wait notice before blocking on native confirmation, QA 60s shorthand timeout conflated with assertion failure rework, noise from missing `.imm/risk-floor.json`).

Confirmed clarification choices (user, 2026-12-05):
- **CL-1**: Create independent branch `fix/cross-host-ergonomics` from `origin/main` (`3b98097c34c`).
- **CL-2**: Plan all 5 Slices (`S1`–`S5`) together in Initiative `cross-host-ergonomics` covering `U-1`–`U-9`.
- **CL-3**: Keep Immune-Brain product-generic:
  - Do **not** couple remote `git push` or GitHub PR creation into Kernel Settlement or native gates (explicitly out of scope for Kernel).
  - Do **not** hardcode `bun test` or `origin/main` as universal defaults; use project-declared `docs/agents/qa-baseline.json` (and add this repo's real static check `bun scripts/sync-dist-docs.ts --check` to its own `docs/agents/qa-baseline.json`) plus dynamic upstream detection (`@{u}` then `refs/remotes/origin/HEAD`, silent when absent).
  - Do **not** blindly exempt staged `docs/specs/` or arbitrary staged directories from `workspace_not_clean`; distinguish staged vs in-scope dirt and fix `draw-up` guidance instead.
- **CL-4**: Approve the 5-Slice cut (`S1`–`S5`), risk tiers (`S3` = `critical`; `S1`/`S2`/`S4`/`S5` = `material`), dependencies, and scenario mappings.

| Slice | Task ID | Risk | Blocked by | Result | Remaining gap after it |
| --- | --- | --- | --- | --- | --- |
| S1 (U-6, U-1, CL-2) | `cross-host-ergonomics-s1-packaged-paths-and-cli` | material | - | Install-safe packaged skill/doc paths with link/leak guard; `imm-kernel intent author` `--from <file>`, TTY/empty fail-fast, all-subcommand `--help`, authoring defaults. | U-2..U-5, U-7..U-9 |
| S2 (U-5, U-7, U-8, CL-2) | `cross-host-ergonomics-s2-mcp-runtime-and-schema` | material | S1 | `bin/` runtime PATH wrappers (`imm-node`, `imm-kernel`), `status({})` + top-level `plugin_bundle_stale` blocker, complete MCP schemas, compact payloads, `drive.md` `session await` recovery. | U-2..U-4, U-8 (brief/serial), U-9 |
| S3 (U-2, U-3, U-9, CL-2, CL-3) | `cross-host-ergonomics-s3-enrollment-clean-diagnostics` | critical | S2 | Structured `staged_outside_task` vs `unstaged_in_scope` diagnostics, dynamic upstream-ahead advisory + pre-gate wait notice, `risk_floor` pre-projection, generic `qa-baseline.json` guidance & repo baseline update. | U-4, U-8 (brief/serial), U-9 (QA timeout) |
| S4 (U-4, U-9, CL-2) | `cross-host-ergonomics-s4-session-and-qa-timeout` | material | - | `herdr` idle-ready wait before entry prompt, `herdr-core` bounded interrupt before `hc kill`, explicit `session_idle_without_result` diagnostic (no blind resend), QA `180_000ms` shorthand default & structured `timeout` vs `nonzero_exit` classification. | U-8 (brief/serial) |
| S5 (U-8, CL-2) | `cross-host-ergonomics-s5-review-brief-and-serial-continuity` | material | S2, S3, S4 | Review brief grouping `source_paths` vs `derived_paths` (`derived-files.json` + `.gitattributes` `linguist-generated`) with `declared derived-bundle proof` guidance; worktree-persisted `serialInitiative` queue surviving reconnects. | none |

---

## Discovery Evidence

Repository evidence inspected on branch `fix/cross-host-ergonomics` at `3b98097c34c`:

- CLI authoring and help (`U-1`):
  - `plugins/immune-brain/runtime/commands/kernel_core.ts:423-428`: `readBoundedStdin` calls `readFileSync(0)` directly with no `process.stdin.isTTY` or empty-input fast-fail.
  - `plugins/immune-brain/runtime/commands/kernel_intent_author.ts:23-75`: accepts only `--stdin`, `--json`, `--local`; lacks `--from <file>` and rejects `--help` with `invalid_command`.
  - `plugins/immune-brain/runtime/v4_runtime.ts:56-61,132-135,183`: only `imm-kernel intent --help` returns help; root `--help` and `intent author --help` fail; `intentAuthorHelp()` hardcodes `"executable": "bun"` in its example.
  - `plugins/immune-brain/runtime/kernel/intent.ts:250-253`: `parseTaskIntentV1` strictly requires `owner === "user"` and positive integer `revision`.
- Packaged paths and docs (`U-6`):
  - `plugins/immune-brain/dist/fix-pr.md:33` and `plugins/immune-brain/runtime/prompts/fix-pr.md:25` (mirrored to `dist/role-prompts/fix-pr.md:25`) reference repo-root `plugins/immune-brain/skills/fix-pr/scripts/imm-pr-diag`.
  - `plugins/immune-brain/dist/draw-up.md:664,669` link to `docs/reference/planning-quality-gate.md` and `docs/reference/subagent-dispatch-protocol.md` without an explicit plugin-root-relative `./` anchor.
  - `plugins/immune-brain/skills/drive/SKILL.md:14` still names Pi-specific `imm_kernel_canary` `status`.
- Runtime PATH and MCP wrappers (`U-5`):
  - `plugins/immune-brain/.mcp.json:4`, `plugins/immune-brain-antigravity/mcp_config.json:4`, `plugins/immune-brain/hooks/hooks.json:10`, and `plugins/immune-brain-antigravity/hooks.json:6` invoke bare `node`.
  - `plugins/immune-brain/bin/imm-kernel:13` invokes bare `bun` without probing common user/Homebrew install locations when `PATH` is minimal.
  - `plugins/immune-brain/runtime/host-core/mcp_runtime.ts:381,407-412`: `status` puts `plugin_bundle_stale` inside `warnings[]` without a top-level blocker field.
- MCP schemas and payloads (`U-7`, `U-8`):
  - `plugins/immune-brain/runtime/host-core/mcp_runtime.ts:153-184,394-395`: `status` and `enroll` enforce `task_id is required`; `next_intent` and `verdict` expose bare `{ type: "object" }`.
  - `plugins/immune-brain/runtime/host-core/runtime.ts:110-224`: `enroll` already supports `initiative_slug` when `task_id` matches the first queued Slice, but MCP rejects omitted `task_id`.
- Enrollment cleanliness, upstream base, baseline, and risk-floor (`U-2`, `U-3`, `U-9`):
  - `plugins/immune-brain/runtime/workspace_scope.ts:493-506` (`dirtyWorkspacePaths`): out-of-scope unstaged/untracked paths are already tolerated per ADR 0044; pre-staged paths (`stagedBlocking`) and in-scope unstaged paths merge into one undifferentiated `workspace_not_clean` string (`enrollment.ts:233-235`, `runtime.ts:58`).
  - `plugins/immune-brain/runtime/assurance/enrollment_git_base.ts:1-22`: checks local working tree and `HEAD` / unborn branch only; does not inspect upstream divergence.
  - `plugins/immune-brain/runtime/host-core/runtime.ts:59,242-248`: calls `readRiskFloor(this.cwd)` internally and opens native `this.gate("enroll", ...)` without printing a pre-gate wait message or pre-projecting `risk_floor` presence.
  - `docs/agents/qa-baseline.json:1-28` and `.github/workflows/ci.yml:44-53`: project baseline currently runs `bun run typecheck` only; repository CI also checks `bun scripts/sync-dist-docs.ts --check` (no Biome is configured in this repository).
- Supervised sessions & QA timeouts (`U-4`, `U-9`):
  - `plugins/immune-brain/runtime/session/herdr_provider.ts:80,265,281-298,408-419`: `startHost` + `submitEntry` send `agent prompt` immediately after `agent start` without waiting for `idle` readiness; `stopSession` runs `sendKeys("ctrl+c")` then `paneClose`.
  - `plugins/immune-brain/runtime/session/herdr_core_provider.ts:283-294,370-380`: `createSession` already polls for `idle` before `--if idle` send, whereas `stopSession` calls un-timed `hc(HC_CLI.interrupt(...))` before `hc kill`.
  - `plugins/immune-brain/runtime/assurance/cli_review.ts:394-415`: directs waiting sessions to `imm-kernel session await`, without surfacing a dedicated idle-without-result diagnostic.
  - `plugins/immune-brain/runtime/verification_descriptor.ts:124` sets `VERIFICATION_SHORTHAND_DEFAULTS.timeout_ms = 60_000`; `plugins/immune-brain/runtime/assurance/qa.ts:206-211` produces identical blocking finding shapes for timeout and nonzero exit.
- Review brief & serial Initiative continuity (`U-8`):
  - `plugins/immune-brain/runtime/prompts/authority-review.md:173-203` defines `.imm/risk-floor.json` inspection and `declared derived-bundle proof` via `docs/agents/derived-files.json`.
  - `plugins/immune-brain/runtime/assurance/review_evidence.ts:243-249` (`ReviewFacts`) reports flat `changed_paths` without grouping declared derived paths or pre-projecting `risk_floor_present`.
  - `plugins/immune-brain/runtime/host-core/runtime_base.ts:40` and `runtime.ts:113,199` hold `serialInitiative` solely in an in-memory field on `HostRuntime`.
- Risk floor (`.imm/risk-floor.json`): `critical` covers `plugins/immune-brain/runtime/kernel`; `material` covers `runtime/assurance`, `runtime/host-core`, `runtime/claude`, `runtime/antigravity`, `.pi-extension`, and changed `docs/specs`/`docs/plans`.

---

## Technical Design

### Design Views

1. **Architecture layers (ADR 0035 / ADR 0038)**:
   - Dependency direction remains strictly `kernel ← assurance ← host-core ← adapter`; `runtime/session/` remains isolated behind CLI/assurance ports and is never imported by `runtime/kernel/`.
   - `S3` isolates its Kernel change (`dirtyWorkspacePaths` / `enrollment.ts` structured classification) into the single `critical` Slice.
2. **Service and component interfaces**:
   - `imm-kernel`: `intent author [<path>] [--local] (--stdin | --from <file>) --json`; `imm-kernel --help` and `<subcommand> [...] --help` return exit code `0` with structured usage/schema text.
   - `plugins/immune-brain/bin/imm-node` and `plugins/immune-brain/bin/imm-kernel`: POSIX `/bin/sh` wrappers resolving `node` / `bun` via `command -v` then standard fallback directories (`/opt/homebrew/bin`, `/usr/local/bin`, `$HOME/.nvm/versions/node/*/bin`, `$HOME/.volta/bin`, `$HOME/.local/share/fnm`, `$HOME/.local/share/mise/shims`, `$HOME/.asdf/shims`, `$HOME/.bun/bin`), failing with exit `127` and diagnostic message naming searched locations if absent.
   - MCP `status`: `task_id` becomes optional; returns `{ plugin_version, loaded_bundle, risk_floor: { present, path }, active_task, blocked_by?, recovery_action?, ... }`.
   - MCP `enroll`: when `initiative_slug` is provided without `task_id`, resolves the first queued Slice from `planSerialInitiativeQueue` before `preflightSliceEnrollment`.
   - QA findings (`qa.ts` / `coordinator_support.ts`): attach structured `failure_kind: "timeout" | "nonzero_exit" | "output_limit"` and tailored remediation text while keeping backward-compatible finding IDs and blocking semantics.
3. **Data flow**:
   - Packaged plugin docs (`skills/`, `dist/`, `runtime/prompts/`) resolve sibling scripts and reference docs relative to the installed plugin root, never via source-repo `plugins/immune-brain/` prefixes.
   - `ReviewFacts` enriches the Review brief with `derived_paths` (intersected against `docs/agents/derived-files.json` outputs and `.gitattributes` `linguist-generated=true` attributes) vs `source_paths` and `risk_floor_present`, allowing the Reviewer to execute `declared derived-bundle proof` without loading full generated diffs.
   - `HostRuntime` mirrors `serialInitiative` to worktree-local `.imm/state/serial-initiative.json` (Git-ignored) on upfront confirmation, cursor advance, and halt/completion, validating `workspace`, `initiative_id`, `plan_digest`, and `intent_content_hash` on reload.
4. **State transitions**:
   - **Enrollment cleanliness**: `dirtyWorkspacePaths` classifies dirt into `staged_outside_task` vs `unstaged_in_scope`; out-of-scope unstaged/untracked drafts remain tolerated; pre-staged files outside the task's own artifacts stay blocked (including unrelated `docs/specs/`).
   - **Stale bundle**: when `bundle.stale()` is true, `status` remains callable (read-only) with `blocked_by: "plugin_bundle_stale"` at top level and all authority tools refuse with `plugin_bundle_stale`.
   - **Supervised session**: `herdr_provider` transitions `started -> await_idle -> send_entry`; `cli_review` transitions `running -> idle_without_result` as a diagnosable error (`session_idle_without_result`) without automatic resend; `herdr-core` `stopSession` transitions `interrupt(bounded 3s timeout) -> hc kill -> ok`.
   - **Serial Initiative continuity**: persisted queue state restores across MCP reconnects and `HostRuntime` construction when `workspace` and `plan_digest` match; any `critical` Slice, intent hash change, rework, or explicit `stop` halts and persists `halted`.

### Decision Records

- **D1 (U-6, U-1, CL-2) — Install-safe paths & `imm-kernel intent author` ergonomics (S1)**:
  1. Replace `plugins/immune-brain/skills/fix-pr/scripts/imm-pr-diag` in `plugins/immune-brain/dist/fix-pr.md:33` and `plugins/immune-brain/runtime/prompts/fix-pr.md:25` (+ mirrored `dist/role-prompts/fix-pr.md`) with plugin-root-relative `./skills/fix-pr/scripts/imm-pr-diag` (or skill-dir-relative script invocation), and replace `./`-less `docs/reference/...` links in `dist/draw-up.md` with `./docs/reference/...`. Replace `imm_kernel_canary` in `plugins/immune-brain/skills/drive/SKILL.md:14` with host-neutral `status` MCP/CLI phrasing.
  2. Extend `tests/skill-dist-consistency.test.ts` to scan all packaged `dist/*.md`, `dist/role-prompts/*.md`, and `skills/**/SKILL.md` for (a) literal `plugins/immune-brain/` repo-root path leaks, (b) Pi-only `imm_kernel_canary` leakage in shared skill entrypoints, and (c) unresolvable relative Markdown file links inside the packaged tree.
  3. Update `plugins/immune-brain/runtime/v4_runtime.ts`: support `--help`/`-h` on root `imm-kernel` and all subcommands (`intent author --help`, `intent validate --help`, `status --help`, `inspect --help`, `session --help`, `tracker --help`, `stats --help`, `config --help`, `migrate --help`, `approve --help`, `routing-status --help`); replace `"executable": "bun"` in `intentAuthorHelp()` with a language-neutral placeholder (`"<test-runner>"`).
  4. Update `plugins/immune-brain/runtime/commands/kernel_intent_author.ts` and `kernel_core.ts`:
     - Add `--from <file>` (mutually exclusive with `--stdin`; rejects missing path, non-regular file/symlink escaping workspace or unreadable file, and payloads > `INTENT_MAX_BYTES`).
     - In `readBoundedStdin`, check `process.stdin.isTTY` before reading fd 0 and fail fast with `stdin_is_tty` / `stdin_empty` when interactive or zero-byte rather than blocking.
     - Normalize `owner` default to `"user"` and `revision` default to `1` exclusively during `intent author` input normalization (leaving strict `parseTaskIntentV1` unchanged so `revise_intent` and `intent validate` never silently fabricate missing fields).
     - Update `dist/draw-up.md` and `dist/drive.md` authoring examples to `--from <file>` and heredoc `--stdin <<'EOF'`.
- **D2 (U-5, U-7, U-8, CL-2) — Runtime PATH wrappers, MCP schemas, stale-bundle blocker, and compact payloads (S2)**:
  1. Add `plugins/immune-brain/bin/imm-node` and update `plugins/immune-brain/bin/imm-kernel` to probe `PATH` plus common user/Homebrew/version-manager directories before failing clearly (`127`). Point `.mcp.json`, `plugins/immune-brain/hooks/hooks.json`, `plugins/immune-brain-antigravity/mcp_config.json`, and `plugins/immune-brain-antigravity/hooks.json` to `${CLAUDE_PLUGIN_ROOT}/bin/imm-node` / `${PLUGIN_ROOT}/bin/imm-node` / `./bin/imm-node` rather than bare `node`, and update `scripts/build-antigravity-plugin.ts` closure validation and `tests/claude-host-package.test.ts` / `tests/antigravity-host-package.test.ts`. Keep `mcp-server.mjs` running on Node.js (do not silently switch it to Bun).
  2. In `plugins/immune-brain/runtime/host-core/mcp_runtime.ts`:
     - Allow `status({})` with omitted `task_id` (resolving active claim/workspace owner or returning `{ active_task: null, ... }` when idle).
     - Surface `blocked_by: "plugin_bundle_stale"` and `recovery_action` at the top level of `status` whenever `bundle.stale()` is true.
     - Allow `enroll({ initiative_slug })` without `task_id` by peeking the first queued Slice from `planSerialInitiativeQueue`.
     - Replace `{ type: "object" }` schemas for `next_intent` (`revise_intent`, `approve_breaking_intent_revision`) and `verdict` (`submit_review`) in `listMcpTools()` with explicit JSON Schemas (`properties`, `required`, enums).
     - Add "Stage in-scope task changes before calling." to `advance_assurance` tool description (never to `enroll`).
     - Deduplicate/compact verbose diagnostic echoes in `status` and `advance_assurance` outputs while preserving every contract field (`contract`, `state`, `task_id`, `obligation`, `findings`, `delivery`, `serial_initiative`).
  3. Update `plugins/immune-brain/dist/drive.md` to halt immediately on `blocked_by === "plugin_bundle_stale"` and to resume interrupted Review/Verification waits via `imm-kernel session await` instead of polling `session read`.
- **D3 (U-2, U-3, U-9, CL-2, CL-3) — Enrollment cleanliness diagnostics, generic upstream notice, risk-floor projection, and repo baseline (S3)**:
  1. In `plugins/immune-brain/runtime/workspace_scope.ts` and `plugins/immune-brain/runtime/kernel/enrollment.ts`: preserve exact ADR 0044 dirt semantics (unstaged/untracked outside `scope_hint` stay allowed; staged paths outside planning artifacts stay blocked including unrelated `docs/specs/`), and return classified paths (`stagedOutsideTask`, `unstagedInScope`) so `workspace_not_clean` formats concrete per-category recovery commands (`git reset -- <paths>` vs checking `scope_hint` / workspace state). Update `dist/draw-up.md` to warn against `git add` on sibling un-enrolled drafts.
  2. In `plugins/immune-brain/runtime/assurance/enrollment_git_base.ts` and `plugins/immune-brain/runtime/host-core/runtime.ts` (plus `.pi-extension/imm-canary-work.ts` for parity):
     - Add read-only `inspectUpstreamDivergence(root)` resolving `@{u}` then `refs/remotes/origin/HEAD` (returning `null` silently on unborn/detached/no-remote repos) and append a non-blocking local-commits-ahead advisory line to Enrollment `gitBaseNotice` when ahead > 0.
     - Emit an observable pre-gate status notice before awaiting `this.gate("enroll", ...)`.
     - Pre-project `risk_floor: { present: boolean, path: ".imm/risk-floor.json" }` in `status` (`runtime_base.ts` / `mcp_runtime.ts`) so hosts do not run failing `cat .imm/risk-floor.json` probes.
  3. Add language-neutral `docs/agents/qa-baseline.json` onboarding guidance in `dist/draw-up.md` (and never hardcode `bun test` or `origin/main` in runtime), and add `bun scripts/sync-dist-docs.ts --check` to this repository's `docs/agents/qa-baseline.json` (keeping remote `git push` and PR creation outside Kernel Settlement per `CL-3`).
- **D4 (U-4, U-9, CL-2) — Supervised session readiness/stop reliability & QA timeout classification (S4)**:
  1. In `plugins/immune-brain/runtime/session/herdr_provider.ts`: wait up to a bounded `readyTimeoutMs` for the started agent pane to report `idle` (or `blocked`) via `observe` before invoking `submitEntry`; if `blocked`, return `entry_submitted: false` without injecting entry text. Do not strip escape sequences inside `sendInstruction`, and do not auto-resend inside `session await`.
  2. In `plugins/immune-brain/runtime/session/herdr_core_provider.ts`: bound `hc interrupt` inside `stopSession` with a short timeout (3,000 ms via `AbortSignal` / timeout race) so a hung interrupt cannot prevent `hc kill`.
  3. In `plugins/immune-brain/runtime/assurance/cli_review.ts`: when a supervised session is observed `idle` with an empty result slot, return an explicit structured diagnostic (`session_idle_without_result` with bounded scrollback tail) rather than silently looping or auto-resending.
  4. In `plugins/immune-brain/runtime/verification_descriptor.ts`, `qa.ts`, and `coordinator_support.ts`: change `VERIFICATION_SHORTHAND_DEFAULTS.timeout_ms` from `60_000` to `180_000`; include structured `failure_kind: "timeout" | "nonzero_exit" | "output_limit"` in QA check diagnostics and finding summaries with distinct recovery guidance (`timeout` advises checking hang or raising descriptor `timeout_ms`, distinct from assertion failure).
- **D5 (U-8, CL-2) — Derived-output grouping in Review briefs & persisted serial Initiative continuity (S5)**:
  1. In `plugins/immune-brain/runtime/assurance/review_evidence.ts`, `cli_review.ts`, and `runtime/prompts/authority-review.md` (+ mirrored `dist/role-prompts/authority-review.md`):
     - Classify `changed_paths` into `source_paths` and `derived_paths` using `docs/agents/derived-files.json` (`outputs[]`) when present and `git check-attr linguist-generated` (`set` / `true`) as a generic Git fallback; include `risk_floor_present` in `ReviewFacts` and the brief.
     - Direct Reviewers to verify `derived_paths` via `declared derived-bundle proof` when backed by `derived-files.json` + QA `check`, avoiding multi-megabyte generated diff reads.
  2. In `plugins/immune-brain/runtime/host-core/runtime.ts`, `runtime_base.ts`, and `run_continuation_session.ts`:
     - Persist `SerialInitiativeSession` metadata in `.imm/state/serial-initiative.json` (Git-ignored under `.imm/state/`) keyed by `workspace` realpath, `initiative_id`, `plan_digest`, `request_id`, `queue` (with `intent_content_hash`), `cursor`, `completed`, and `halted`.
     - Rehydrate persisted session state on `HostRuntime` startup / `enroll` / `advance` when `workspace`, `initiative_id`, and `plan_digest` still match; clear or halt fail-closed on `critical` Slice, intent hash mismatch, workspace mismatch, or explicit `stop`.

---

## User Scenarios

- **SCN-1** (S1, automated → `S1-AC1`): Actor: user running installed plugin in an external repository. Given `fix-pr`, `draw-up`, and `drive` skills, When the agent resolves scripts and reference docs, Then paths resolve inside the packaged plugin root with zero repo-root `plugins/immune-brain/` or Pi-only `imm_kernel_canary` leakage.
- **SCN-2** (S1, automated → `S1-AC2`): Actor: agent or developer authoring a TaskIntent. Given `imm-kernel intent author`, When invoking `--help` or `--from <file> --json` or TTY/empty stdin, Then help displays language-neutral schema examples, `--from` writes normalized JSON with default `owner`/`revision`, and TTY/empty stdin fails fast instead of hanging.
- **SCN-3** (S2, automated → `S2-AC1`): Actor: host launching MCP or `imm-kernel` in a non-interactive environment with stripped `PATH`. Given `bin/imm-node` and `bin/imm-kernel`, When invoked without `node`/`bun` in the minimal `PATH`, Then the wrapper locates the runtime in standard install locations or fails clearly with exit `127`.
- **SCN-4** (S2, automated → `S2-AC2`): Actor: host calling MCP `status`. Given an omitted `task_id` or an updated on-disk bundle, When calling `status({})`, Then `status` returns the active task (or `active_task: null`) and surfaces `blocked_by: "plugin_bundle_stale"` at the top level.
- **SCN-5** (S2, automated → `S2-AC3`): Actor: MCP host inspecting tools and driving an Initiative. Given `tools/list` and `enroll`, When listing schemas or enrolling with `initiative_slug` alone, Then `next_intent`/`verdict` expose full schemas, `enroll` resolves the first queued Slice, and `advance_assurance` states staging scope.
- **SCN-6** (S3, automated → `S3-AC1`): Actor: developer running `drive` with leftover planning drafts. Given an out-of-scope unstaged draft vs a pre-staged sibling draft, When Enrollment runs, Then unstaged out-of-scope drafts do not block while pre-staged sibling drafts fail with `staged_outside_task` and an exact `git reset` command.
- **SCN-7** (S3, automated → `S3-AC2`): Actor: developer enrolling a task offline or in a repo without `.imm/risk-floor.json`. Given local commits ahead of `@{u}`/`origin/HEAD` or no remote and no risk-floor file, When calling `status` and `enroll`, Then `risk_floor.present: false` is reported cleanly, pre-gate wait output is emitted, and upstream-ahead is shown as a non-blocking advisory only when a remote ref exists.
- **SCN-8** (S4, automated → `S4-AC1`): Actor: Parent driving Review via `herdr` or `herdr-core`. Given a slow-starting TUI or stalled soft interrupt or silent idle exit, When starting, awaiting, or stopping the session, Then `herdr` waits for `idle` before sending, `stopSession` kills after bounded interrupt timeout, and `cli_review` reports `session_idle_without_result` without blind resend.
- **SCN-9** (S4, automated → `S4-AC2`): Actor: Executor hitting a slow verification command. Given a shorthand verification string or a timed-out command, When authoring and running deterministic QA, Then shorthand defaults to `180_000ms` and timeout reports structured `failure_kind: "timeout"` separate from `nonzero_exit`.
- **SCN-10** (S5, automated → `S5-AC1`): Actor: Reviewer inspecting a change that updates declared derived bundles. Given `docs/agents/derived-files.json` or `.gitattributes` `linguist-generated=true`, When `cli_review` generates the brief, Then `derived_paths` are separated from `source_paths`, `risk_floor_present` is set, and the prompt directs `declared derived-bundle proof`.
- **SCN-11** (S5, automated → `S5-AC2`): Actor: user running a multi-Slice serial Initiative across an MCP reconnect. Given an upfront-confirmed non-`critical` queue, When `HostRuntime` restarts after Slice settlement, Then the queue rehydrates and advances to the next ready Slice while still halting on `critical` Slices or hash drift.

---

## Acceptance, Agreed Seams, and Controls

- **S1**:
  - `S1-AC1` (`tests/skill-dist-consistency.test.ts`, `tests/dist-docs-sync-contract.test.ts`): positive = all packaged links resolve inside `plugins/immune-brain/` and `plugins/immune-brain-antigravity/`; negative = injecting `plugins/immune-brain/skills/...`, broken `./docs/...` target, or `imm_kernel_canary` in `SKILL.md` fails the test.
  - `S1-AC2` (`tests/kernel-intent-authoring.test.ts`): positive = `imm-kernel --help` & `intent author --help` exit `0` with `<test-runner>` example, `--from <file>` succeeds with defaulted `owner`/`revision`; negative = combining `--from` + `--stdin`, nonexistent `--from`, file > `INTENT_MAX_BYTES`, symlink escaping root, empty stdin, and `parseTaskIntentV1` missing `owner`/`revision` each reject deterministically.
  - `S1-AC3`: `bun run typecheck && bun scripts/sync-dist-docs.ts --check && bun scripts/build-claude-plugin.ts --check`.
- **S2**:
  - `S2-AC1` (`tests/claude-host-package.test.ts`, `tests/antigravity-host-package.test.ts`, `tests/plugin-package-runtime.test.ts`): positive = `bin/imm-node` and `bin/imm-kernel` resolve runtime in fallback dir under restricted `PATH`; negative = empty `PATH` + absent fallback dirs exits `127` with diagnostic naming searched locations; bundle closure rejects missing `bin/imm-node`.
  - `S2-AC2` (`tests/dual-host-assurance-conformance.test.ts`): positive = `status({})` resolves active task or `active_task: null`; negative = on-disk bundle modification yields top-level `blocked_by: "plugin_bundle_stale"` and compact payload retains contract fields.
  - `S2-AC3` (`tests/dual-host-assurance-conformance.test.ts`, `tests/claude-host-package.test.ts`): positive = `next_intent` and `verdict` expose non-empty `properties`/`required` schemas, `enroll({ initiative_slug })` resolves first Slice, `advance_assurance` description mentions staging; negative = `enroll` description does not instruct pre-staging.
  - `S2-AC4`: `bun run typecheck && bun scripts/build-claude-plugin.ts --check && bun scripts/sync-dist-docs.ts --check`.
- **S3**:
  - `S3-AC1` (`tests/enrollment-dirty-scope.test.ts`, `tests/kernel-enrollment-authority.test.ts`): positive = out-of-scope unstaged `docs/plans/` and `docs/specs/` drafts pass Enrollment; negative = pre-staged sibling `docs/plans/*.intent.json` or unrelated `docs/specs/*.spec.md` fails with `staged_outside_task` + `git reset` hint, and in-scope unstaged file fails with `unstaged_in_scope`.
  - `S3-AC2` (`tests/enrollment-git-base.test.ts`, `tests/risk-tier-floor.test.ts`, `tests/dual-host-assurance-conformance.test.ts`): positive = local branch ahead of mocked upstream emits advisory notice, `risk_floor.present` reflects `.imm/risk-floor.json` presence, `docs/agents/qa-baseline.json` validates and includes `sync-dist-docs`; negative = repo with no remote/unborn upstream emits zero error and zero ahead notice, and `enroll` emits pre-gate wait message.
  - `S3-AC3`: `bun run typecheck && bun scripts/build-claude-plugin.ts --check && bun scripts/sync-dist-docs.ts --check`.
- **S4**:
  - `S4-AC1` (`tests/supervised-session-herdr.test.ts`, `tests/supervised-session-herdr-core.test.ts`, `tests/cli-review-dispatch.test.ts`): positive = `herdr` polls until `idle` then prompts, `herdr-core` `stopSession` kills after interrupt timeout, `cli_review` returns `session_idle_without_result` when slot empty; negative = `herdr` `blocked` state does not submit entry text and `session await` performs zero automatic retries.
  - `S4-AC2` (`tests/shared-deterministic-qa.test.ts`, `tests/kernel-intent-v2.test.ts`): positive = shorthand defaults `timeout_ms` to `180_000`; negative = command timing out emits `failure_kind: "timeout"` distinct from `nonzero_exit` and `output_limit`.
  - `S4-AC3`: `bun run typecheck && bun scripts/build-claude-plugin.ts --check`.
- **S5**:
  - `S5-AC1` (`tests/generated-snapshot-review-contract.test.ts`, `tests/cli-review-dispatch.test.ts`): positive = outputs matching `derived-files.json` or `.gitattributes` `linguist-generated=true` appear under `derived_paths` and brief sets `risk_floor_present`; negative = undeclared generated-looking paths stay in `source_paths`.
  - `S5-AC2` (`tests/local-initiative.test.ts`, `tests/dual-host-assurance-conformance.test.ts`, `tests/claude-run-continuation.test.ts`): positive = serial Initiative state persists to `.imm/state/serial-initiative.json` and advances after `HostRuntime` reload; negative = halts on `critical` Slice, changed `intent_content_hash`, or different `workspace`.
  - `S5-AC3`: `bun run typecheck && bun scripts/build-claude-plugin.ts --check && bun scripts/sync-dist-docs.ts --check`.

---

## Devil's Advocate Audit

- **Rollback resilience**: Each Slice is scoped to independent commits; `S3` isolates Kernel-layer enrollment diagnostics under `critical` review. Persisted `.imm/state/serial-initiative.json` is strictly Git-ignored runtime cache verified against `workspace` + `plan_digest` + `intent_content_hash`; corruption or mismatch fails closed and requires explicit re-confirmation rather than guessing.
- **Verification vanity**: Every behavioral claim uses real subprocess execution (`spawnSync` with stripped `PATH`, TTY/empty fd-0 tests, real `git index` staging fixtures, fake `hc`/`herdr` process stubs with interrupt delays, and `HostRuntime` reinstantiation) rather than static string assertions alone.
- **Spec dilution detection**: All nine retrospective items (`U-1`–`U-9`) and all four user confirmations (`CL-1`–`CL-4`) trace 1:1 to `S1`–`S5` or are explicitly recorded as intentional Kernel non-goals (`CL-3`: no remote push/PR in Settlement, no hardcoded `bun test`/`origin/main`, no blind `docs/specs/` staged bypass).
