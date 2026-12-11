# Spec: PR Review Subagent Routing and Residual Loop Tool Retirement

- **Initiative**: `review-dispatch-and-loop-retirement` ([carrier](../initiatives/review-dispatch-and-loop-retirement.md))
- **Design risk**: `Medium` (updates compiled tri-host skill contracts `dist/pr-review.md`, `dist/drive.md`, and `docs/reference/subagent-dispatch-protocol.md`, and retires middle-ring Pi extension tool `imm_loop_action` in `plugins/immune-brain/.pi-extension/imm-canary-work.ts` together with `plugins/immune-brain/runtime/loop_contract.ts`; modifies no inner-ring Kernel state machine or SQLite persistence)
- **Design views**: Architecture layers, Service/component interfaces, Data flow (State transitions and Temporal sequence are omitted because Kernel `TaskRecord` lifecycles, enrollment gates, and supervised Review/Verification session transitions remain unchanged)
- **Threat model and supported environment**: Local developer workstations (macOS/Linux POSIX `/bin/sh`, Git >= 2.29, UTF-8 paths, Node.js and Bun runtimes) and CI Ubuntu runners; untrusted inputs remain remote GitHub PR/issue payloads inspected read-only by `pr-review` and model-supplied JSON tool arguments validated by Pi TypeBox / MCP schemas. None beyond the repository's own tooling for static contract alignment and dead-tool deletion.
- **Output language**: English.

---

## Outcome and Slice Horizon

Upstream requirements and confirmed clarification choices (user, 2026-12-11):
- **U-1**: Standalone `pr-review` intermittently dispatches `subagent_type: "general-purpose"` (inheriting the parent session model instead of the host's configured `Review` subagent model such as `gpt-6.2-sol`) because `plugins/immune-brain/dist/pr-review.md` §3 omits `subagent_type` and delegates to `subagent-dispatch-protocol.md`, whose Pi template hardcodes `"general-purpose"`.
- **U-2**: `docs/reference/subagent-dispatch-protocol.md` groups standalone code-review dispatches under `"general-purpose"` and contains a stale claim at line 157 that Pi findings verification uses `subagent_type: "Review"`, whereas `plugins/immune-brain/.pi-extension/pi-canary-assurance-progression.ts:72` sets `PI_VERIFIER_AGENT = "general-purpose"` for the non-session fallback while CLI Review verification uses `verification_session`.
- **U-3** (`out` — user-managed local environment): Pinning the user's local `~/.pi/agent/agents/Review.md` `model` frontmatter to `nextty/codex/gpt-6.2-sol`. Excluded from repository scope by explicit user decision (`CL-1`: `"3我来操作，其余制定方案"`).
- **U-4**: Residual Pi tool `imm_loop_action`, `plugins/immune-brain/runtime/loop_contract.ts`, `loopResultDetails`, and lingering `route` / `dispatch_role` prose in `plugins/immune-brain/dist/drive.md` remain in the tree after ADR 0043 and v12 foreground simplification, even though Claude Code and Antigravity MCP servers expose neither `route` nor `dispatch_role` and zero packaged skills invoke `imm_loop_action`.
- **CL-1**: Exclude `U-3` from repository planning so the user updates `~/.pi/agent/agents/Review.md` locally.
- **CL-2**: Approve the 2-Slice Local Initiative `review-dispatch-and-loop-retirement` (`S1` reviewer subagent contract & dispatch protocol alignment; `S2` deletion-heavy physical retirement of `imm_loop_action` and `runtime/loop_contract.ts`).

| Slice | Task ID | Risk | Blocked by | Result | Remaining gap after it |
| --- | --- | --- | --- | --- | --- |
| S1 (U-1, U-2, CL-2) | `review-dispatch-and-loop-retirement-s1-review-subagent` | material | - | `dist/pr-review.md` §3 requires `subagent_type: "Review"` with omitted `model` whenever the Host provides a read-only `Review` subagent (with explicit read-only fallback when absent); `docs/reference/subagent-dispatch-protocol.md` and its `dist/` mirror allow standalone `Review` dispatch and accurately state Pi findings-verification behavior. | U-4 (`imm_loop_action` & `loop_contract.ts` retirement) |
| S2 (U-4, CL-2) | `review-dispatch-and-loop-retirement-s2-retire-loop-action` | material | S1 | Physically delete `runtime/loop_contract.ts`, unregister `imm_loop_action` from `.pi-extension/imm-canary-work.ts`, remove `loopResultDetails`, clean stale `route`/`dispatch_role`/`loop_contract` references from `dist/drive.md`, `package.json`, `derived-files.json`, `CONTEXT.md`, and `docs/reference/immune-brain-skills-guide.md`, and update/retire affected tests. | none (repository scope complete; U-3 is user-owned local config per CL-1) |

---

## Discovery Evidence

Repository evidence inspected at `HEAD 504ff0b707c`:

- Standalone `pr-review` and dispatch protocol (`U-1`, `U-2`):
  - `plugins/immune-brain/dist/pr-review.md:65-86`: §3 Fan out specifies read-only reviewer subagents and references `docs/reference/subagent-dispatch-protocol.md`, mentioning reviewer summary trailers (`[SCORE: ...]`) at lines 82-85 without naming `subagent_type: "Review"` or `model` omission.
  - `docs/reference/subagent-dispatch-protocol.md:126-158` (mirrored to `plugins/immune-brain/dist/docs/reference/subagent-dispatch-protocol.md`): `## Pi Agent Invocation` template sets `subagent_type: "general-purpose"`, and line 157 states `Kernel findings verification uses subagent_type: "Review"` while routing other advisory/discovery roles to `general-purpose`.
  - `plugins/immune-brain/.pi-extension/pi-canary-assurance-progression.ts:72-97`: defines `export const PI_VERIFIER_AGENT = "general-purpose"` for in-process findings verification when no CLI `verification_session` applies.
  - `tests/pr-review-contract.test.ts:72-81`, `tests/pi-subagent-dispatch-observability-contract.test.ts:59-125`, `tests/host-runtime-cutover.test.ts:133-149`: enforce tri-host neutrality on `pr-review.md` and byte-identity plus Pi `general-purpose` advisory envelope presence on `subagent-dispatch-protocol.md`.
- Residual Loop action surface (`U-4`):
  - `plugins/immune-brain/runtime/loop_contract.ts:1-281`: defines `resolveLoopRoute`, `buildLoopAction`, `loopRoleSubagentFor`, and `buildLoopRoleDispatch`; imported in production solely by `plugins/immune-brain/.pi-extension/imm-canary-work.ts:17`.
  - `plugins/immune-brain/.pi-extension/imm-canary-work.ts:17,22,43-55,93-106,664-727`: registers Pi tool `imm_loop_action` and injects 3 Loop prompt guidelines into every Pi session.
  - `plugins/immune-brain/.pi-extension/pi-canary-interaction.ts:412-430`: defines `loopResultDetails`, called only by `imm_loop_action` in `imm-canary-work.ts:713`.
  - `plugins/immune-brain/runtime/host-core/mcp_runtime.ts:133-148`: Claude and Antigravity MCP `TOOLS` tables register 13 Kernel/session tools and expose neither `route` nor `dispatch_role`.
  - `plugins/immune-brain/dist/drive.md:110-116,375-379,423-428`: retains legacy prose referencing `route` and `dispatch_role`; `CONTEXT.md:234` and `docs/reference/immune-brain-skills-guide.md:59-60` still cite `loop_contract.ts` / `buildLoopAction` / `buildLoopRoleDispatch`.
  - `package.json:102` and `docs/agents/derived-files.json:197`: list `plugins/immune-brain/runtime/loop_contract.ts` and `plugins/immune-brain-antigravity/runtime/loop_contract.ts`.
  - Test callers of `imm_loop_action` or `loop_contract.ts`: `tests/loop-execution-routing.test.ts` (solely tests `loop_contract.ts`), `tests/imm-canary-work-contract.test.ts:34-41`, `tests/canary-command-retirement-contract.test.ts:36-39`, `tests/pi-canary-work-extension.test.ts:548,591-600,868,920`, `tests/role-prompt-bridge.test.ts:7-10,58-266`, `tests/claude-host-package.test.ts:19,492-507`, `tests/partially-live-runtime-trim.test.ts:7-13,56-85`, `tests/imm-core-barrel-retirement.test.ts:10-25`, and `tests/e2e/install.e2e.ts:28`.

---

## Technical Design

### False-Compromise Check

No false compromise detected. Preferring a host-configured `Review` subagent with omitted `model` and explicit read-only fallback (`immune-brain:immune-brain-advisory-reviewer` or `general-purpose`) honors user-configured reviewer models without sacrificing tri-host portability on unconfigured hosts or adding stateful runtime hooks for a stateless skill. Physically deleting `imm_loop_action` and `loop_contract.ts` removes dead code that has zero active skill or MCP counterparts.

### Architecture Layers

- **Packaged skill & reference contracts (`plugins/immune-brain/dist/pr-review.md`, `plugins/immune-brain/dist/drive.md`, `docs/reference/subagent-dispatch-protocol.md`)**: Own host-neutral subagent dispatch rules and Kernel coordination instructions across Pi, Claude Code, and Antigravity. `pr-review` remains a stateless standalone discovery skill with zero imports into or mutations of Kernel authority.
- **Role prompt bridge (`plugins/immune-brain/runtime/role_prompt_bridge.ts`)**: Owns `INTERNAL_ROLE_PROMPTS`, `loadRolePrompt`, `buildRoleDelegationPacket`, `STATIC_REVIEW_RULES`, and `currentReviewContractHash` for `runtime/kernel/`, `runtime/assurance/`, `runtime/host-core/`, and plugin build scripts. Must not depend on `.pi-extension/` or any Loop action router.
- **Pi host adapter (`plugins/immune-brain/.pi-extension/`)**: Composes `HostRuntime` into the single foreground Kernel assurance tool `imm_kernel_canary` and the read-only `/imm-tasks` command, mirroring the Kernel-only tool boundary of Claude and Antigravity MCP adapters.

### Service and Component Interfaces

- **D1 (`S1`; sources: `U-1`, `U-2`, `CL-2`) — Deterministic Reviewer subagent selection in `pr-review` and `subagent-dispatch-protocol` alignment**:
  1. In `plugins/immune-brain/dist/pr-review.md` (`### 3. Fan out`):
     - Require the orchestrator to select the Host's dedicated read-only `Review` subagent (`subagent_type: "Review"`) whenever available in the Host's `Agent` catalog (for example Pi's `Review` agent), and **omit the `model` override** unless the user explicitly requested a specific model for the review, so the `Review` agent's own configured model and thinking level take effect.
     - Define the explicit tri-host fallback when the Host exposes no `Review` subagent type: use `immune-brain:immune-brain-advisory-reviewer` on Claude Code, or a read-only `general-purpose` subagent (or Host equivalent such as Antigravity `invoke_subagent`) bounded by the prompt's `"modify nothing, post nothing"` rule.
  2. In `docs/reference/subagent-dispatch-protocol.md` (and synced to `plugins/immune-brain/dist/docs/reference/subagent-dispatch-protocol.md` via `bun scripts/sync-dist-docs.ts`):
     - Keep `subagent_type: "general-purpose"` as the default Pi `Agent` envelope for generic advisory/discovery work while stating that standalone code-review workflows (`pr-review`) use `subagent_type: "Review"` with omitted `model` when the Pi Host defines a `Review` agent so its configured model/thinking defaults apply.
     - Replace the stale claim `Kernel findings verification uses subagent_type: "Review"` at line 157 with the actual runtime contract: findings verification after a CLI Review runs its `verification_session`, while a findings verification that follows no CLI Review dispatches the complete foreground verifier `Agent` envelope (`subagent_type: "general-purpose"` on Pi via `PI_VERIFIER_AGENT`, `immune-brain:immune-brain-review-verifier` on Claude Code) correlated by reserved prompt bytes; update the prose from `Loop arch-explorer` / `Loop internal roles` to `arch-explorer uses subagent_type: "Explore"; standalone code review (pr-review) uses subagent_type: "Review" when configured on the Host; other advisory and discovery dispatches use general-purpose`.

- **D2 (`S2`; sources: `U-4`, `CL-2`) — Physical retirement of `imm_loop_action` and `runtime/loop_contract.ts`**:
  1. Delete `plugins/immune-brain/runtime/loop_contract.ts` and remove `"plugins/immune-brain/runtime/loop_contract.ts"` from `package.json` `files[]`. Run `bun scripts/build-claude-plugin.ts` and `bun scripts/build-antigravity-plugin.ts` (and remove `"plugins/immune-brain-antigravity/runtime/loop_contract.ts"` from `docs/agents/derived-files.json` plus delete the generated copy under `plugins/immune-brain-antigravity/runtime/loop_contract.ts`) so both `--check` verifiers pass cleanly.
  2. In `plugins/immune-brain/.pi-extension/imm-canary-work.ts`: remove `imm_loop_action` tool registration, `LOOP_OWNERS`, `LOOP_TARGETS`, `LOOP_DIRECT_ROLES`, `LoopToolAction`, and unused imports (`buildLoopAction`, `buildLoopRoleDispatch`, `RoleDelegationContext`, `loopResultDetails`). Retain `prepareActionArgs` on `imm_kernel_canary` (Issue #14 shim) and move any remaining JSON-string `action` normalization tests in `tests/pi-canary-work-extension.test.ts` that targeted `imm_loop_action` onto `imm_kernel_canary` if not already duplicated there.
  3. In `plugins/immune-brain/.pi-extension/pi-canary-interaction.ts`: delete unused `loopResultDetails`.
  4. In `plugins/immune-brain/dist/drive.md`: remove the three legacy `route` / `dispatch_role` paragraphs/clauses (lines 110-116, 375-379, and the `dispatch_role` mention at line 424, preserving `interaction_language` guidance for delegated read-only role prompts and preserving the `standalone fix-pr is a host-native repair entry, never dispatched as an internal role` boundary). Update `CONTEXT.md:234` and `docs/reference/immune-brain-skills-guide.md:59-60` to describe `role_prompt_bridge.ts` and Kernel Assurance operations without referencing `loop_contract.ts`, `buildLoopAction`, or `buildLoopRoleDispatch`.
  5. Update and prune test coverage per `Verification and Local Recovery`:
     - Delete `tests/loop-execution-routing.test.ts` (protected solely the retired `loop_contract.ts` routing table).
     - Update `tests/pi-canary-work-extension.test.ts`, `tests/canary-command-retirement-contract.test.ts`, and `tests/e2e/install.e2e.ts` so registered Pi tools equal `["imm_kernel_canary"]` and assert `imm_loop_action` is absent.
     - Update `tests/imm-canary-work-contract.test.ts` (replace `LOOP_TARGETS` parity check with an absence assertion for `imm_loop_action` and `loop_contract.ts`).
     - Update `tests/role-prompt-bridge.test.ts` to test `buildRoleDelegationPacket` directly from `role_prompt_bridge.ts` (preserving review-gate, `interaction_language`, mismatched-gate rejection, and packaged `role_prompt_bridge.ts`/`prompts` assertions while asserting `loop_contract.ts` is not in `package.json#files`), and remove retired `loop_contract` assertions from `tests/claude-host-package.test.ts`, `tests/partially-live-runtime-trim.test.ts`, and `tests/imm-core-barrel-retirement.test.ts` (note `tests/direct-first-routing-contract.test.ts:77` already asserts `ROOT_AGENTS` does not contain `imm_loop_action` and stays green).

### Data Flow

- **Standalone `pr-review` fan-out (`S1`)**: Parent loads `dist/pr-review.md` → inspects Host `Agent` types → selects `subagent_type: "Review"` with no `model` override when `Review` exists (else documented read-only fallback) → Host resolves `Review` frontmatter model → child returns read-only Spec/Standards findings → Parent verifies every blocking claim against post-PR code before reporting/posting.
- **Pi extension load (`S2`)**: Pi loads `plugins/immune-brain/.pi-extension/imm-canary-work.ts` → registers `imm_kernel_canary` and `/imm-tasks` only → emits zero `imm_loop_action` tool schema or prompt guidelines.

---

## User Scenarios

- **SCN-1** (`S1`, `automated` → `S1-AC1`, `S1-AC2`; source: `U-1`, `U-2`, `CL-2`): Actor: developer invoking `pr-review` on a GitHub pull request in Pi or Claude Code. Given a Host with a configured read-only `Review` subagent (or an unconfigured Host without `Review`), When `pr-review` dispatches reviewer subagents under `dist/pr-review.md` and `subagent-dispatch-protocol.md`, Then the contract directs `subagent_type: "Review"` with omitted `model` so the `Review` agent's configured model runs, defines the read-only fallback when `Review` is absent, and aligns Pi findings-verification prose with `verification_session` / `general-purpose` runtime behavior.
- **SCN-2** (`S2`, `automated` → `S2-AC1`, `S2-AC2`; source: `U-4`, `CL-2`): Actor: developer running Pi, Claude Code, or Antigravity with Immune-Brain installed. Given the packaged Pi extension and `dist/drive.md`, When the extension initializes and contracts are validated, Then Pi registers only `imm_kernel_canary` and `/imm-tasks` (with `imm_loop_action` and `runtime/loop_contract.ts` physically deleted) and `dist/drive.md` contains zero `route` or `dispatch_role` tool instructions.

---

## Acceptance, Agreed Seams, Done-Looks-Like, and Controls

- **S1 (`review-dispatch-and-loop-retirement-s1-review-subagent`)**:
  - `S1-AC1` (Agreed seam: `tests/pr-review-contract.test.ts`):
    - Done-looks-like: `dist/pr-review.md` §3 explicitly directs `subagent_type: "Review"` with omitted `model` when the Host provides a `Review` subagent and names the read-only fallback (`immune-brain:immune-brain-advisory-reviewer` or read-only `general-purpose`) when `Review` is unavailable, while passing all existing tri-host neutrality gates.
    - Controls: positive = `pr-review.md` contains `subagent_type: "Review"`, `omit` / no `model` override guidance, and the fallback rule; negative = `pr-review.md` still contains zero single-host proprietary tool names (`SubagentWorkflow`, `codemode`, `imm_kernel_canary`) and never claims Managed Review verdict authority (`imm-code-review`).
  - `S1-AC2` (Agreed seams: `tests/pi-subagent-dispatch-observability-contract.test.ts`, `tests/host-runtime-cutover.test.ts`):
    - Done-looks-like: `docs/reference/subagent-dispatch-protocol.md` and `plugins/immune-brain/dist/docs/reference/subagent-dispatch-protocol.md` are byte-identical, permit standalone `pr-review` to use `subagent_type: "Review"` when configured, and state that non-CLI Pi findings verification uses the reserved foreground `Agent` envelope (`general-purpose`) while CLI Review verification uses `verification_session`.
    - Controls: positive = canonical and `dist/` protocol files match byte-for-byte via `sync-dist-docs.ts --check`, include standalone `Review` routing, and match `PI_VERIFIER_AGENT = "general-purpose"`; negative = protocol no longer claims `Kernel findings verification uses subagent_type: "Review"` and `dist/drive.md` still dispatches zero `subagent_type: "Review"` Agent for authority Review.
- **S2 (`review-dispatch-and-loop-retirement-s2-retire-loop-action`)**:
  - `S2-AC1` (Agreed seams: `tests/pi-canary-work-extension.test.ts`, `tests/canary-command-retirement-contract.test.ts`, `tests/imm-canary-work-contract.test.ts`):
    - Done-looks-like: Loading `imm-canary-work.ts` registers `tools: ["imm_kernel_canary"]` and `commands: ["imm-tasks"]` only; `plugins/immune-brain/runtime/loop_contract.ts` and `loopResultDetails` are physically deleted; `imm_kernel_canary` retains `prepareActionArgs` JSON-string `action` recovery.
    - Controls: positive = extension factory exposes `imm_kernel_canary` and recovers stringified `action` objects on `imm_kernel_canary`; negative = `tools` does not contain `imm_loop_action`, `existsSync("plugins/immune-brain/runtime/loop_contract.ts")` is `false`, `package.json#files` omits `loop_contract.ts`, and `pi-canary-interaction.ts` exports no `loopResultDetails`.
  - `S2-AC2` (Agreed seams: `tests/packaged-contract-tool-surface.test.ts`, `tests/role-prompt-bridge.test.ts`, `tests/claude-host-package.test.ts`, `tests/partially-live-runtime-trim.test.ts`, `tests/imm-core-barrel-retirement.test.ts`, plus `typecheck` and Claude/Antigravity build checks):
    - Done-looks-like: `dist/drive.md`, `CONTEXT.md`, and `docs/reference/immune-brain-skills-guide.md` contain no `imm_loop_action`, `loop_contract.ts`, `buildLoopAction`, `buildLoopRoleDispatch`, or `dispatch_role` call instructions; `role_prompt_bridge.ts` continues building valid role delegation packets; `typecheck`, `sync-dist-docs.ts --check`, `build-claude-plugin.ts --check`, and `build-antigravity-plugin.ts --check` exit `0`.
    - Controls: positive = `buildRoleDelegationPacket` preserves `imm-code-review` / `imm-ui-review` gates and `interaction_language` injection; negative = mismatched review gate still throws, `packaged-contract-tool-surface.test.ts` still rejects `imm_loop_action` in historical contract fixtures as an unregistered tool, and `antigravityDeclarationDrift` reports zero undeclared or missing outputs after removing `loop_contract.ts`.

---

## Devil's Advocate Audit

- **Rollback resilience**: `S1` (pure Markdown contract + mirror + contract assertions) and `S2` (physical deletion of `imm_loop_action` / `loop_contract.ts` + derived bundle sync) touch disjoint source sets and settle in separate commits. Reverting `S2` restores `imm_loop_action` without affecting `S1`'s `pr-review` subagent routing; reverting `S1` restores prior `pr-review` prose without touching Pi extension registration.
- **Verification vanity**: `S1` tests assert both positive routing clauses and negative tri-host tool-leakage / stale-verifier clauses plus `sync-dist-docs.ts --check` byte identity. `S2` satisfies the Retirement Completion Contract by deleting `runtime/loop_contract.ts` and the `imm_loop_action` registration rather than gating them behind a runtime error, backed by extension factory instantiation (`loadFactory`), `packaged-contract-tool-surface.test.ts` AST/regex surface discovery, `tsc`, and `build-antigravity-plugin.ts --check` closure verification.
- **Spec dilution detection**: Every confirmed item is accounted for 1:1 — `U-1` and `U-2` are delivered in `S1`, `U-4` is delivered in `S2` (including the newly discovered stale `drive.md` `route`/`dispatch_role` paragraphs and Antigravity `derived-files.json` entry), and `U-3` is explicitly recorded as `out` under user confirmation `CL-1` (`"3我来操作"`).
