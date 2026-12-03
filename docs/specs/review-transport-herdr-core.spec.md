# Review Transport on Herdr App and herdr-core

- **Task ID**: `review-transport-herdr-core`
- **Output language**: English (project default for persisted docs; chat replies stay Chinese).
- **Design risk**: Medium. One behavior (which Supervised Session Port provider an Authority Review or findings Verification round runs on) plus one adapter option, but it crosses `runtime/assurance` (risk floor `material`), the `runtime/session` adapter, the packaged Loop contract and the port admission matrix. No Kernel state, persisted shape or state machine changes.
- **Threat model and supported environment**: Inputs are the Parent Host's own process environment (`HERDR_ENV`, `HERDR_WORKSPACE_ID`, `HC_TERMINAL_ID`, `PATH`) and the JSON printed by the locally installed `hc` CLI for the local herdr-core. Both are trusted local tooling; there is no adversary beyond a misconfigured or absent core. Supported: macOS and Linux, Herdr TUI protocol 22 (Herdr 0.9.x), herdr-core 0.1.19 or newer (generation 1), Herdr.app 0.1.18 on herdr-core, Executor Hosts at the existing OSC 7501 minimums (Claude Code 2.1.295, Pi 1.1.0, Antigravity CLI 1.4.0). Remote core machines are out of scope.
- **Design views**: service/component interfaces; temporal sequence.
- **Execution posture**: test-first for the transport selection (D1) and the placement label (D2); the existing herdr path is pinned by its current tests before the change.

## 1. Outcome

An Authority Review and its findings Verification run in a supervised session whenever the Parent runs inside Herdr TUI (unchanged), inside Herdr.app, or in any terminal that can reach a local herdr-core. Inside Herdr.app the Review session appears as a new tab in the Parent's own space. Outside all three, preparation still fails closed with `review_transport_unavailable`, now naming both transports.

## 2. Discovery Evidence

- `plugins/immune-brain/runtime/assurance/cli_review.ts:125-128`: `reviewSessionRunner` refuses unless `HERDR_ENV=1` and `HERDR_WORKSPACE_ID`; `:217` hardcodes `--provider herdr` into `create`/`await`/`stop` commands; `:395`, `:459` check the transport before the Host binary.
- `plugins/immune-brain/runtime/session/herdr_core_provider.ts`: the `herdr-core` adapter already implements every required capability through `hc` (`HC_CLI.run` adds `--label imm-session=<token>`), probes `hc schema` + `hc server status`, and opens a Herdr TUI viewer only when one is injected (`session/cli.ts:48`).
- `docs/reference/supervised-session-port.md` admission matrix: `authority` on `herdr-core` is unadmitted (#495); `herdr` is "the only admitted transport".
- Local probe 2026-12-03 (hc 0.1.23, Herdr.app 0.1.18): a terminal inside Herdr.app is a core terminal whose environment carries `HC_TERMINAL_ID` (equal to its `hc` address, e.g. `t33`), `HC_TERMINAL_SOCKET`, `HC_SCOPE`, and no `HERDR_ENV`. `hc get <address> --json` of an app terminal carries labels `herdr.space`, `herdr.tab`, `where`. A terminal started with `hc run --bg --no-parent --label herdr.space=<space>` was adopted by Herdr.app as a new tab in that space (`where: "refine / 2"`); one without the label was not placed. Probe terminals were removed.
- Live run 2026-12-03 (SCN-5 attempts 1-2, revision 2 trigger): the Review tab opened in the Parent's space (`where: "refine / 2"`), but the reviewer could not reach `submit_session_result`. The core terminal's `PATH` (inherited from the Herdr.app-started core) lacks the Parent's mise `node`, so the plugin MCP server (`node …/mcp-server.mjs`) failed to spawn (`hc exec 'command -v node'` exit 127; `~/.claude/mcp-needs-auth-cache.json` marked the server failed at each launch). Herdr TUI panes inherit the user's shell environment and do not hit this. With D6 (attempts 3-4), attempt 4 settled a full Review round (`decision: pass`); see `docs/reports/herdr-core-review-live-run.md`.
- Boundary rules: `tests/supervised-session-boundary.test.ts:61-82` (only the CLI router imports `runtime/session`; no runtime file outside `runtime/session` compares a provider literal). `cli_review.ts` reaches sessions only through the `imm-kernel session` runner it shells to.
- Prior art: `tests/cli-review-dispatch.test.ts:728,843,986` (`review_transport_unavailable`), `tests/helpers/fake-herdr-core.ts` + `tests/fixtures/fake-herdr-core/hc` (stand-in `hc` with labels, `server_down`), `tests/managed-authority-failure-contract.test.ts:116-123` (Loop contract text).
- Mirrors: `plugins/immune-brain/dist/docs/reference/*` (`scripts/sync-dist-docs.ts --check`), `plugins/immune-brain/dist/claude/mcp-server.mjs` and the Antigravity artifact (`docs/agents/derived-files.json`).

## 3. Decisions

| ID | Decision | Source |
| --- | --- | --- |
| D1 | Transport selection is environment-determined and needs no new config key: `HERDR_ENV=1` with a non-empty `HERDR_WORKSPACE_ID` selects `herdr`; otherwise the runtime runs `imm-kernel session probe --provider herdr-core` once and selects `herdr-core` when it succeeds; otherwise `review_transport_unavailable` names both Herdr and herdr-core in its reason and its single same-Host recovery action. | Clarification Q1=B (Herdr.app and bare core), Q4 (precedence) |
| D2 | When the Parent environment has a non-empty `HC_TERMINAL_ID` and `hc get` of that terminal carries a `herdr.space` label, the `herdr-core` adapter adds `--label herdr.space=<that value>` to the session's `hc run`, so Herdr.app shows it as a new tab in the Parent's space. No other Parent label (`herdr.tab`, `where`) is copied. A missing variable, an unreadable Parent terminal or no `herdr.space` label adds no placement label and never fails the session; the result keeps the existing `hc attach <address>` viewer reason. | Clarification Q2=A with fallback B; local probe 2026-12-03 |
| D3 | The `authority` role is admitted on `herdr-core`. The #495 dialog gap is accepted: a workspace-trust or sign-in dialog that core does not report as `blocked` keeps today's `entry_submitted: false`, `unknown`, `attention` result, and the Review round stays open for the user. Admission records one live Review round on Herdr.app with `claude-code`. | Clarification Q3=A |
| D4 | `cli_review.ts` keeps importing nothing from `runtime/session/` and compares no provider literal; it only interpolates the selected literal into the commands it emits. The probe runs through the same `imm-kernel` runner with a bounded timeout. | Repository evidence: `tests/supervised-session-boundary.test.ts:61-82`; delegated technical choice |
| D6 | The `herdr-core` adapter starts the Host with the Parent's `PATH` through the existing `env` prefix of `hc run` (`env PATH=<Parent PATH> [K=V...] <host> <args>`), the same `PATH` it checked the Host version on; an explicit `PATH` in the create input wins, and a Parent with no `PATH` adds none. It applies to every herdr-core session, so the Host and its MCP servers resolve tools as in Herdr TUI. | User decision 2026-12-03 (scope expansion after the SCN-5 live run); live-run evidence above |
| D5 | Packaged contracts (`dist/drive.md`, `supervised-session-port.md`, `subagent-dispatch-protocol.md`, `immune-brain-config.md`) and their mirrors state the new selection order and admission; a minor changeset announces it; derived bundles are regenerated. | Repository evidence: `scripts/sync-dist-docs.ts`, `docs/agents/derived-files.json`; delegated technical choice |

Out of scope: `exit_proof`/`closeWithProof` on herdr-core, executor and advisory admission on herdr-core, remote core machines, any config key, Herdr TUI behavior.

## 4. Technical Design

**Service/component interfaces.**
- `reviewSessionRunner(env)` (cli_review.ts) becomes a transport resolver returning `{ runner, provider }` where `provider` is the literal `"herdr"` or `"herdr-core"`; errors stay `ReviewPreparationError("review_transport_unavailable", reason, recovery)`. Callers (Review and Verification preparation) pass `provider` to `sessionSpec`, which spells `--provider <provider>` in `create_command`, `resume_command`, `await_command` and `stop_command`. `ReviewSessionSpec` shape is unchanged.
- `createHerdrCoreSessionProvider` reads `options.env.HC_TERMINAL_ID` at `createSession`; `HC_CLI.run` gains an optional placement label. Owner and session-key labels are unchanged. `createSession` prefixes the Host argv with the Parent's `PATH` (D6).
- Admission is the existing `imm-kernel session probe` exit status (0 admitted, 1 refusal); its refusal `reason` is carried into the unavailable reason.

**Temporal sequence.**
1. Parent calls `advance_assurance`; QA settles as today.
2. Preparation resolves the transport: Herdr env → `herdr` (no probe); else probe `herdr-core` (bounded, once per preparation) → `herdr-core`; else fail closed. QA settlement is retained on failure.
3. Parent runs `create_command`: on herdr-core the adapter checks the Host version, reads the Parent terminal's `herdr.space` when `HC_TERMINAL_ID` is set, runs `hc run ... --label imm-session=<token> [--label herdr.space=<space>] -- env PATH=<Parent PATH> <host> ...`, waits for the first OSC 7501 report, submits the entry.
4. `await_command` / `submit_review` / `stop_command` proceed unchanged on the selected provider. Interruption at any point leaves no Kernel state change beyond today's; a re-entry repeats step 2 and the retained QA.

**Invariants.** I1: Herdr env always yields `herdr` (no probe, byte-identical commands). I2: no hidden process fallback; a failed probe yields `review_transport_unavailable`. I3: placement never changes ownership labels and never fails creation. I5: the Host always runs with the `PATH` its version was checked on. I4: assurance imports nothing from `runtime/session/`.

**False-compromise check.** The accepted trade-off is D3's dialog gap (core does not report trust/sign-in as `blocked`). Preliminary Action (a pre-trusted cwd) already holds for Review, which runs in the task's own working directory that the user's Host has trusted; no further pattern removes the residual sign-in case without a core change. No false compromise detected.

## 5. User Scenarios

| ID | Scenario | Tag | Acceptance |
| --- | --- | --- | --- |
| SCN-1 | Given a Parent in Herdr.app (`HC_TERMINAL_ID` set, no `HERDR_ENV`) with a reachable core, when QA settles, then the Review session commands name `--provider herdr-core`. | automated | AC1 |
| SCN-2 | Given a Parent in a plain terminal with a reachable core, Review runs on `herdr-core`; with no core, preparation fails with `review_transport_unavailable` naming Herdr and herdr-core. | automated | AC1 |
| SCN-3 | Given a Parent in Herdr TUI, Review still runs on `herdr` with unchanged commands even when a core is reachable. | automated | AC1 |
| SCN-4 | The Review terminal carries the Parent's `herdr.space` label inside Herdr.app and none outside it, and its Host runs with the Parent's `PATH`. | automated | AC2 |
| SCN-5 | In Herdr.app the user sees the Review as a new tab in the Parent's space and a full Review round with `claude-code` settles. | manual — needs the Herdr.app GUI and a real reviewer model; recorded in `docs/reports/herdr-core-review-live-run.md` | — |

## 6. Acceptance Mapping

| AC | Seam | Done looks like |
| --- | --- | --- |
| AC1 | `tests/cli-review-dispatch.test.ts` (Review/Verification preparation with stand-in `herdr` and `hc`) | Maintainer sees `review_session` commands with the selected provider in each environment and the two-transport refusal text. |
| AC2 | `tests/supervised-session-herdr-core.test.ts` (adapter against stand-in `hc`) | The recorded `hc run` argv carries exactly the Parent's `herdr.space` label, or none in each negative case, and runs the Host under `env PATH=<Parent PATH>`. |
| AC3 | `tests/managed-authority-failure-contract.test.ts`, `tests/supervised-session-boundary.test.ts` + mirror/derived checks | Packaged contract states the selection order and admission; mirrors and bundles are current; boundary rules hold. |

## 7. Requirement Trace

| Requirement | Mapping |
| --- | --- |
| Support Herdr app | D1, D2; AC1, AC2; SCN-1, SCN-4, SCN-5 |
| Support herdr core (bare) | D1; AC1; SCN-2 |
| Keep Herdr TUI | D1 I1; AC1; SCN-3 |
| Q3 admission with accepted dialog gap + live run | D3; AC3; SCN-5 |
| Q4 precedence, no config | D1; AC1 |
| Review session reaches its MCP tools in Herdr.app | D6; AC2; SCN-4, SCN-5 |

## 8. Devil's Advocate Audit

- **Rollback resilience**: the change is code and docs only; reverting `cli_review.ts` restores Herdr-only transport, reverting the adapter removes placement. No persisted state migrates. A partial implementation (selection without placement) still yields a working but unplaced Review, never a hidden process.
- **Verification vanity**: AC1 fails if the provider literal stays hardcoded (Herdr.app case expects `herdr-core`) or if precedence flips (TUI-with-core case expects `herdr`). AC2 fails if placement is missing, copies `herdr.tab`, or breaks creation when the Parent terminal is unreadable. Doc text checks are paired with the live-run report for the GUI half, which no test can observe.
- **Spec dilution detection**: every confirmed decision (Q1-Q4) maps to a decision and an acceptance or the manual scenario in §7; nothing is narrowed to "selection only".
