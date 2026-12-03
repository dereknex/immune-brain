# Supervised Session Port

The capability contract for the supervised Host session a Parent launches for Herdr Review and findings Verification (ADR 0043 Slice 3 retired the unattended batch and its Lane Executor sessions). ADR 0038 (`docs/adr/0038-supervised-session-port.md`) records why it exists and where it sits; this reference is its single operational text. The Parent's `drive` contract (`dist/drive.md`, Review and Learning) consumes it through `imm-kernel session`; the Kernel and the Host adapters never do.

A supervised session keeps the four guarantees the Loop contract defines: it is a separate Host process rooted in its working directory, it receives one explicit entry and nothing else, control returns to the Parent without polling when it stops working, and the Parent can stop it. The port states them as verbs. Session state and output are never Kernel progress evidence; Kernel projections remain the only progress signal.

## Interface

`plugins/immune-brain/runtime/session/supervised_session_port.ts`, port protocol `1`.

- **Port**: the contract below. It speaks only of *session*, *handle*, *state* and *instruction*; tabs, panes, workspaces and sockets stay inside an adapter.
- **Provider**: an implementation, named by a literal (`herdr`, `fake`; later `herdr-core`). Adding one adds a literal, not a port change.
- **Selection**: every `imm-kernel session` call names its provider with `--provider`. Nothing is auto-detected, and one provider never stands in for another. This is not a Host registry or dispatcher (ADR 0004 Decision 5): it chooses where one already-decided Executor session runs, and owns no routing.
- **Handle**: opaque; only the adapter that minted it decodes it. Handles are not persisted by the runtime and are not authority.
- **State**: `working | blocked | idle | done | error | unknown`, each with a provenance `detected | reported | none`. `error` is a Host that stopped on an error it reported (a usage limit, a crashed turn); like `blocked` it accepts no instruction.

### Required capabilities

A provider missing any of these, or implementing another port protocol, is refused admission; it is never degraded.

| Capability | Precondition | Postcondition | Fail-closed |
| --- | --- | --- | --- |
| `createSession` | Session `cwd`; one explicit entry; label ≤ 32 characters | Exactly one live session rooted in `cwd`, the entry submitted once, state reported | Refusal and no session; never a detached job, in-process subagent or serial in-place work. A start dialog reports `entry_submitted: false`, `blocked`. With `resume`, the entry is resubmitted in the same session only when it is `idle` or `done`; a provider that can restarts an exited Host in place first (Herdr), and one that cannot refuses (`state_refused`, herdr-core) so the caller creates a new session. `env` sets extra Host environment at creation |
| `sendInstruction` | Owned handle; the adapter observes `idle` or `done` (a finished turn not yet seen) immediately before sending | Delivered, with the state after delivery | Any other state: `state_refused`, nothing sent |
| `awaitTransition` | Owned handle | Returns once the session is not `working` (at once if it already is not): `changed`, `exited`, `timeout` or `events_lost` | `timeout` and `exited` carry `unknown`; `exited` is a process signal, never a verdict or settlement. An aborted signal ends the wait as `timeout` and terminates any provider process it started |
| `readOutput` | Owned handle | Text labelled `visible` or `scrollback` | For people only; never progress evidence |
| `observeState` | Owned handle | State and provenance | No readable state is `unknown`, never an invented `idle` or `done` |
| `stopSession` | Owned handle | Soft interrupt, then the provider's hard stop | Foreign handle: `not_owned` |
| `closeSession` | Owned handle (`closeWithProof` owns proven closure) | Session resources released; the working directory and its branch untouched | Foreign handle: `not_owned` |
| `reconcile` | The caller's own handles | The last known state of each | A foreign handle is listed `unknown` with `refused: not_owned`; there is no "all sessions" listing |
| `findSession` | Caller-chosen `session_key` (`[a-z0-9-]{1,64}`) | Live handle bound to the key, or `not_found` | Unknown key: `not_found` |
| `closeWithProof` | Owned handle bound to `session_key` | Idempotent proven exit (`exited` bound to `(handle, key)`) | Mismatched key or superseded handle: `not_owned`, nothing closed |

### Optional capabilities

A missing optional capability takes its degrade path, and the degrade is stated in the `imm-kernel session` result. `admitSessionProvider` names the missing ones.

| Capability | Degrade when absent |
| --- | --- |
| `waitForState` | `awaitTransition` and a re-observe; the re-observe races, so state it |
| `sendKeys` | Hard stop only |
| `subscribeEvents` | List and get reconciliation; `events_lost` stays part of the port |
| `snapshot` | `reconcile`; a mismatch is `unknown` and wakes the user |
| `manageWorktree` | None: the session runs in the caller's existing working directory |
| `reportState` | Provider detection only; a provider whose only state source is self-report must declare it in the admission matrix |
| `attachSession` | No effect on Parent scheduling; `imm-kernel session attach` refuses with `provider_unavailable` |
| `runCommand` | A command (not an agent) runs in a new watched session and returns its exit status once finished. Without it, a caller runs the command as a plain process; `imm-kernel session run` refuses with `provider_unavailable` |

The port carries no result. A caller that needs one from a session uses the result slot (`runtime/session_result_slot.ts`, ADR 0038 addendum #565 and its receipt-submission addendum): `<cwd>/.imm/state/sessions/<id>/` inside the session's own working directory, ignored by its own `*` file, holding the caller's brief and one result file. On Claude Code and Antigravity the runtime writes that file through the Immune-Brain MCP tool submit_session_result, because a worktree under `.git/` refuses an agent write; Pi's reviewer writes it with its own tool. The caller reads the result after the session is idle or done and validates it; release removes the slot. The slot is not a port capability and no provider implements it: the Parent runs the session commands, handles are opaque and never persisted, and every provider's session already runs in its `cwd`, so reading a file there needs no provider.

### Refusal codes

`invalid_input`, `provider_unavailable`, `protocol_mismatch`, `not_owned`, `state_refused`, `start_failed`, `close_unproven`, `provider_error`. A `provider_error` proves nothing about delivery: observe before repeating.

### `imm-kernel session`

```text
imm-kernel session <verb> --provider herdr|herdr-core [options]
  probe
  create --cwd <lane_path> --label <name> --host claude-code|pi|antigravity --entry <drive entry> [--resume <handle>] [--env KEY=VALUE]... [-- <host arguments>]
  send <handle> --text <instruction>
  await <handle>... [--timeout-ms <ms>]
  observe <handle>
  run --cwd <dir> --label <name> [--env KEY=VALUE]... -- <command> [args...]
  read <handle> [--source visible|scrollback] [--lines <n>] [--extract advisory]
  attach <handle>
  stop <handle>
  close <handle> --session-key <session_key>   (proves exit with closeWithProof; no batch record)
  reconcile <handle>...
```

Each call admits and probes the provider, runs one verb and prints one JSON object. `await` over several handles returns the first transition with its `handle` (a shared `timeout` names none) and aborts the other waits, terminating their provider processes before it exits; this lets a Parent Host that a background command cannot re-invoke (Pi) wait for all its sessions in the foreground, in bounded rounds. Exit `0` on success, `1` on a refusal, `2` on a usage error.

## Provider mapping

### Herdr TUI (`herdr`)

`runtime/session/herdr_provider.ts`, pinned to Herdr protocol `22` (Herdr 0.9.x). Admission requires `HERDR_ENV=1`, `HERDR_WORKSPACE_ID`, a `herdr` executable and `herdr api schema --json` stating a pinned top-level `protocol`. A handle names the Parent's workspace, tab, pane and a random token that is also written into the tab label at creation (`<label> [imm:<token>]`). Every verb first reads `pane get` (the pane is in that workspace and tab) and `tab get` (the label carries the token); any other pane, including the Parent's own, is `not_owned`. A session whose pane is gone is only observed (`unknown`), awaited (`exited`), stopped or closed; nothing is sent to it. The adapter's `HERDR_CLI` table is the one place a command is spelled.

Every spelling and response shape below is checked against the Herdr 0.9.5 CLI reference and API schema (`docs/reports/issue-426-herdr-provider-probe.md`). A success prints `{"id","result":{...}}` on stdout; a server error prints `{"id","error":{"code","message"}}` on stderr and exits `1`. State is read from `.result.agent.agent_status`; a word in the port's vocabulary passes through and anything else is `unknown`.

| Port | Herdr command |
| --- | --- |
| `createSession` | `tab create --workspace <ws> --cwd <lane> --label "<name> [imm:<token>]" [--env K=V]... --no-focus` (IDs at `.result.tab.tab_id`, `.result.root_pane.pane_id`), `agent start <agent-name> --kind claude\|pi\|agy --pane <pane> -- <args>` (`claude-code`, `pi`, `antigravity`), `agent prompt <pane> <entry> --wait --until working --until blocked --timeout 30000`. The agent name is derived from the folded label plus a 12-hex slice of the session's ownership token (`<folded-label>-<token-slice>`, ≤ 32 chars matching `[a-z][a-z0-9_-]{0,31}`, falling back to `lane-<token-slice>` when no leading ASCII letter survives); `agent_not_ready` is a dialog. `agent_prompt_stalled` on the entry (a sign-in or selection dialog Herdr reads as idle took the text, #426 F1) keeps the tab and returns `entry_submitted: false`, `unknown` and an `attention` text; on `send` it stays `provider_error`. On `resume`, an exited Host (`agent get` answers `agent_not_found` or `agent_not_running` while the pane lives) is started again with `agent start` in the same pane reusing the handle's ownership token before the entry; a gone pane is `state_refused` |
| `sendInstruction` | `agent get <pane>`, then `agent prompt` as above only when `idle` or `done`; Herdr's own `agent_blocked` refusal is `state_refused` |
| `awaitTransition` | `agent wait <pane> --until idle --until done --until blocked --until unknown [--timeout <ms>]`: Herdr's default ignores `unknown`, the port does not. `timeout` and `pane_not_found` / `agent_not_running` / `agent_not_found` map to `timeout` and `exited` |
| `readOutput` | `pane read <pane> --source visible\|recent-unwrapped`, which prints terminal text |
| `observeState` | `agent get <pane>`; provenance `detected`. Herdr reads Claude Code and Antigravity state from the screen, and Pi state from its Herdr integration when installed, else from the screen |
| `stopSession` | `agent send-keys <pane> ctrl+c`, then `pane close <pane>` |
| `closeSession` | `tab close <tab>`; a `confirmation_required` answer is a `provider_error` |
| `reconcile` | `agent get` per owned handle |
| `sendKeys` | `agent send-keys <pane> <key>` |
| `runCommand` | `tab create` as for `createSession` (token label, `--env`), `pane run <pane> "<command>; printf 'IMM_%s_%s_%s\\n' <token> DONE \"$?\""`, then `pane wait-output <pane> --regex 'IMM_<token>_DONE_[0-9]+' --source recent --lines 400`; the status is read from `.result.matched_line`. `printf` assembles the sentinel at run time, so the echoed command line never matches. The tab stays open for the user |
| `snapshot` | Not wired; Herdr offers `api snapshot`, to adopt with event subscriptions |
| `waitForState`, `subscribeEvents`, `manageWorktree`, `attachSession` | Not implemented in this adapter; degrade as above |
| `reportState` | Not applicable: Herdr TUI state is `detected` |

The shapes are checked against Herdr's published source and schema, not yet by running a Herdr binary; the first live create → send → await → read → stop run confirms them.

### herdr-core (`herdr-core`)

`runtime/session/herdr_core_provider.ts`, driving the `hc` CLI with `--json`. It is selectable with `--provider herdr-core` and passes the conformance suite against a stand-in `hc`. The Loop contract runs Authority Review and findings Verification on it when the Parent is not inside Herdr and the probe admits a local core (Spec review-transport-herdr-core D1); Executor and advisory sessions do not use it until a live run with each Executor Host passes (D2). Shapes come from herdr-core 0.1.19 (`docs/reports/issue-426-herdr-provider-probe.md`): a success prints the method result on stdout; an error prints `{"error":{"kind","message","hint"}}` on stderr with exit `3` not_found, `9` blocked, `10` status_mismatch, `11` finished. The adapter's `HC_CLI` table is the one place a command is spelled.

Admission requires `hc schema --json` to state version 0.1.19 or newer, protocol generation 1 and every method the adapter calls, and `hc server status --json` to answer. A handle carries the terminal address and a random token kept as the terminal label `imm-session`; every verb reads the terminal first, and one without that token is `not_owned`, so the user's own terminals are never touched.

| Port | `hc` command | Note |
| --- | --- | --- |
| `createSession` | `<host> --version`, then `get $HC_TERMINAL_ID` when that variable is set, then `run --bg --json --no-parent --name <name> --cwd <lane> --label imm-session=<token> [--label herdr.space=<space>] -- env PATH=<Parent PATH> [K=V...] <host> <args>`, then `get` until the Host's first report, then `send <t> <entry> --if idle` | The Host must be at least Claude Code 2.1.295, Pi 1.1.0 or Antigravity CLI 1.4.0, else `provider_unavailable` and nothing starts. A first report of `blocked` returns `entry_submitted: false`; no report within 30 s keeps the terminal and returns `entry_submitted: false`, state `unknown` and an `attention` text pointing at the viewer tab, or naming `hc attach <address>` outside Herdr (Claude Code 2.1.322 shows workspace trust that way); after the user answers, `resume` submits the entry. The name is derived from the folded label plus a 12-hex slice of the session's ownership token (`<folded-label>-<token-slice>`, 1–32 chars of `a-z 0-9 - _`, falling back to `lane-<token-slice>` when empty), matching the viewer tab label. `resume` of a finished terminal is `state_refused`: core cannot restart it in place. Inside Herdr.app the Parent's terminal carries `HC_TERMINAL_ID`; when `hc get` of it has a `herdr.space` label, the run copies that one label so Herdr.app shows the session as a new tab in the Parent's space. No other Parent label (`herdr.tab`, `where`) is copied, and an unset or empty variable, an unreadable Parent terminal or a missing label places nothing and never fails creation. The Host runs with the Parent's `PATH` (an explicit `env` `PATH` wins), the one its version was checked on, because the core's own `PATH` (Herdr.app's launchd one, say) can lack tools such as the `node` an MCP server needs (Spec review-transport-herdr-core D6) |
| `sendInstruction` | `send <t> <text> --if idle` when observed `idle`; plain `send <t> <text>` when observed `done`, because `--if` cannot name `done` | Core itself refuses `blocked` (and, with `--if idle`, any other state) and sends nothing. The `done` case keeps a check-then-act race against a turn starting in between. `--force`, which may answer a dialog, is never sent |
| `awaitTransition` | `wait <t> [--timeout <seconds>]` | `reason` `exit` is `exited`; `timeout` is `timeout` when the Parent set a bound, otherwise core's own 180-second check-in and the wait continues; a `message` to a waiting Parent also continues |
| `readOutput` | `read <t> --lines 0` (visible) or `--lines 200` (scrollback) | |
| `observeState` | `get <t>` | Provenance `reported`; `error` is reported as `error`; no report or a finished terminal is `unknown` |
| `stopSession` | `interrupt <t>`, then `kill <t>` | |
| `closeSession` | `kill <t>` when live, then `rm <t>` | |
| `reconcile` | `get` per owned handle | |
| `sendKeys` | `keys <t> <key>` | |
| `attachSession` | Inside Herdr: `hc attach <t>` in a new unfocused Herdr tab in the Parent's workspace, opened by the Herdr adapter (`herdr tab create ... --no-focus`, `herdr pane run <pane> "hc attach <t> && exit"`) | Core draws nothing, and `hc attach` takes over the terminal that runs it, so it never runs in the Parent's own. A new session gets one viewer before its first status poll, so a startup dialog shows there; the result carries `viewer: { opened }`, and a viewer that fails to open never fails the session. `HC_SESSION` and the `XDG_*` directories are passed to the tab so it reaches the same core. Outside Herdr nothing opens and the refusal names `hc attach <t>` for another terminal; the Herdr provider has no separate viewer, its sessions are already tabs |
| `subscribeEvents`, `snapshot`, `manageWorktree`, `waitForState` | Not implemented | Degrade as above; core offers `events.subscribe`, and no snapshot |
| `reportState` | Not applicable | The Host reports OSC 7501 itself |

## Session provider dispatch and session keys (S2 / C2)

`runtime/session/cli.ts` dispatches directly to the built-in providers (`herdr` and `herdr-core`) via `resolveSessionProviderByName(name, env)` instead of reading `provider_registry.ts` or `session_providers` configuration. `herdr` requires `HERDR_ENV=1` and non-empty `HERDR_WORKSPACE_ID` (`find_by_key: true`, `exit_proof: true`); `herdr-core` remains selectable with `--provider herdr-core` (`exit_proof: false` until #495); unknown provider names fail closed with `invalid_input`.

`CreateSessionInput` gains optional `session_key` (`[a-z0-9-]{1,64}`) bound into session identity (`herdr`: tab label suffix `[imm:<session_key>]`; omitting keeps random-token behavior). `herdrAgentName` uses the trailing 12 characters so sibling keys sharing a prefix never collide. The port gains `findSession(session_key)`, which returns the live handle or `not_found`, and idempotent `closeWithProof(handle, session_key)`, which verifies live `[imm:<session_key>]` ownership before closing and proves exit on crash re-entry when the pane is gone and `findSession` reports `not_found`; a mismatched key returns `not_owned` without closing.

## Admission matrix

A role is admitted per provider, not globally. The close rule is a Kernel fact on every provider.

| Role | Needs | `herdr` | `herdr-core` |
| --- | --- | --- | --- |
| executor | create, await, observe, stop, close | Admitted for `claude-code`, `pi` and `antigravity`; the sign-in dialog is the one G3 gap (below, #496) | Executor Host at least Claude Code 2.1.295, Pi 1.1.0 or Antigravity CLI 1.4.0, which report OSC 7501 natively after a feature probe core answers; admitted only after a live run shows `blocked` for every dialog kind (permission, workspace trust, sign-in). An older Host has no state on core. No Immune-Brain integration is needed; should a Host drop native support, one would live in the herdr-core adapter |
| authority | create, await with a reliable completion signal, file-protocol verdict | The authority Review is an explicit session created through `runCommand` (#426 S4): its completion signal is the reviewer submitting the JSON receipt into its result slot, by calling the MCP tool submit_session_result on Claude Code and Antigravity and by writing the file on Pi. So does findings verification after a CLI Review (#426 S3, ADR 0039), in a `verify <task_id>` tab; whether it runs at all stays `review_verifier`. Selected when the Parent runs inside Herdr (`HERDR_ENV=1` with `HERDR_WORKSPACE_ID`), without probing herdr-core | Admitted (Spec review-transport-herdr-core D3) when the Parent is not inside Herdr and `imm-kernel session probe --provider herdr-core` succeeds, for Herdr.app and a bare local core; inside Herdr.app the session carries the Parent's `herdr.space` label. The #495 dialog gap is accepted: a workspace-trust or sign-in dialog core does not report as `blocked` returns `entry_submitted: false`, `unknown` and `attention`, and the round stays open for the user. Live run: `docs/reports/herdr-core-review-live-run.md`. With neither transport, Review and Verification preparation fail closed with `review_transport_unavailable` naming both |
| advisory | create, send, read (scrollback with `--extract advisory`), observe, stop | Admitted when `lanes.advisory_transport: herdr` (#426 S2; `subagent-dispatch-protocol.md` "Advisory Child In A Supervised Session"); experimental, opt-in | Same OSC 7501 condition as executor |

Measured 2026-11-10 to 2026-11-13 (`docs/reports/issue-426-herdr-provider-probe.md`). On `herdr-core` no Executor Host is admitted yet (#495): Claude Code 2.1.322 shows the workspace trust and sign-in dialogs without reporting any status for 30 s, so `create` keeps the terminal and returns `entry_submitted: false` with `unknown` and an `attention` text, never `blocked`; the permission dialog does report `blocked` (`status.kind = permission`). Pi 1.5.2 and Antigravity CLI 1.5.5 have not been observed there on the permission or sign-in dialog. Executor and advisory roles on `herdr-core` stay unadmitted until a live run reports `blocked` for every dialog kind; the authority role is admitted with that gap accepted (above).

On `herdr`, all three Hosts pass G1, G2 and G4. G3 holds for workspace trust (Claude Code and Antigravity, about 4 s) and for permission (Claude Code 4.3 s, Antigravity reported `blocked` in the v4 run); Pi has neither a permission nor a sign-in dialog. The sign-in dialog is not reported as `blocked` for Claude Code or Antigravity: Herdr reads it as `idle`. The executor admission on `herdr` keeps that one gap rather than withdrawing: `create` then returns `entry_submitted: false` with `unknown` and an `attention` text and never sends the entry into the dialog, so the Parent waits for the user instead of driving a signed-out Host. Closing the gap needs Herdr to report sign-in as `blocked` (#496).

## Invariants

- The Kernel and the Host adapters import nothing from `runtime/session/`; only the CLI router does.
- Only `runtime/session/herdr_provider.ts` spawns `herdr`, and no packaged contract spells a `herdr` command.
- No session handle or heartbeat is written to Kernel state.
- An instruction reaches only an `idle` or `done` session; a dialog is never answered by the Parent.
- `unknown` is a wake and ordering signal only, never terminal proof.
- `error` is never terminal proof either: the caller closes an `error` session with proof before opening another.

## Side Effects

The Herdr adapter creates tabs in the Parent's own workspace, starts Host processes there, submits text and keys to panes it owns, and closes panes or tabs it owns. The herdr-core adapter runs each Executor Host's `--version`, starts one labelled terminal per session on the local core, submits text and keys to terminals carrying its token, and kills and removes them. Neither writes a file or any Kernel state.

## Verification

`bun test tests/supervised-session-conformance.test.ts tests/supervised-session-herdr.test.ts tests/supervised-session-herdr-core.test.ts tests/supervised-session-boundary.test.ts`. A new provider is accepted by passing the same conformance suite, then a live create → send → await → read → stop run on the real provider.

## New provider checklist

1. Transport and authentication: socket, stdio or HTTP; local or remote.
2. Lifecycle: create, stop and close verbs; whether a create spawns a stray shell.
3. State model and source: vocabulary, provenance, how often `unknown` occurs.
4. Wait semantics: event-driven or polled; a wait on a session that is not working; what a timeout returns.
5. Instruction delivery: when it refuses, and what a refusal leaves sent.
6. Structured results: none means the file protocol (the result slot in the session cwd, written by the session on Pi and by the runtime on Claude Code and Antigravity).
7. Event durability: how loss is detected and what reconciles it.
8. Ownership: which sessions it may close; a rule that the user's own sessions are never closed.
9. Worktrees: none means the caller's existing working directory.
10. Multiple machines: remote sessions, addressing, disconnection.
11. Versioning: a versioned, self-describing API; unknown methods fail closed.
12. Conformance: the suite above, then a live run on the real provider.
