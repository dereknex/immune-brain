# herdr-core Review live run (SCN-5)

Task: `review-transport-herdr-core` (run `run-90e8e280-35e3-4add-81cc-ec86b903cad3`), Spec `docs/specs/review-transport-herdr-core.spec.md` D3 / D6, SCN-5.
Date: 2026-12-03. Host: Claude Code 2.1.335 (`claude-code`), reviewer model `claude-sonnet-5-5`, effort `low`.

## Setup

- Parent ran inside Herdr.app (core terminal `t2x`, space `refine`), with `HERDR_ENV` unset and `HC_TERMINAL_ID=t2x`.
- The script `live-run.ts` (session scratchpad) used the task's working-tree code to prepare an authority Review session (`review_session` create / await / inspect / stop) for the release commit range `2797e01ea7f..bb5800dfb26`. The script ran from this worktree, which was checked out on `herdr-core`.
- The user started each run from the Parent prompt (`! bun …/live-run.ts`).

## Observed in every run

- Transport selection: `HERDR_ENV` unset, `imm-kernel session probe --provider herdr-core` succeeded, so the prepared commands named `--provider herdr-core` (D1).
- Placement: `hc get` on the Review terminal showed `labels.herdr.space = spc8323f8fda2fd51024311f53f73baee9` (the Parent's space) and `where: "refine / 2"`. The user saw the Review open as a new tab in the Parent's space. The terminal carried no `herdr.tab` label (D2).
- `imm-kernel session await` returned `{"ok":true,"transition":"changed","state":"done","provenance":"reported"}`.

## Runs

| # | UTC start | Terminal | Await | Outcome | Cause |
| - | --------- | -------- | ----- | ------- | ----- |
| 1 | 14:29:30 | t35 | 54.3 s | `review_session_aborted` (no receipt) | The plugin MCP server did not start in the core terminal: the Herdr.app-started core's `PATH` lacks the mise `node` (`hc exec 'command -v node'` exit 127). Claude Code cached the failure in `~/.claude/mcp-needs-auth-cache.json`, so `submit_session_result` was absent. A script brief bug (unexpanded `$(git rev-parse …)`) was also fixed after this run. |
| 2 | 14:49:31 | t36 | 32.2 s | `review_session_aborted` (no receipt) | Same `PATH` cause; this launch refreshed the failure cache timestamp (`1796309371489`). This led to D6 (intent revision 2). |
| 3 | 15:03:42 | t37 | 41.4 s | `review_session_aborted` (no receipt) | With D6, the Host argv began `env PATH=<Parent PATH> claude …` and `node` now resolved (`/Users/…/mise/installs/node/24/bin/node`, `v24.18.0`). The run started 48 s before the run-2 cache entry expired (15:04:31), so the reviewer still reported "recent failure cached". It had read all 9 changed paths. |
| 4 | 15:05:08 | t38 | 21.8 s | **settled**: receipt submitted, `decision: "pass"` | MCP server connected through the forwarded `PATH`; the reviewer called `submit_session_result`. |

## Run 4 receipt

`inspect` returned `ok: true`, actor `cli:claude-code:live-run-1796310308571`, with an `assurance_kernel/assurance_verdict/v2` verdict:

- `role: "review"`, `decision: "pass"`, `snapshot_digest: bb5800dfb2655fc9ebddf515c15d3882d276813e`.
- `approval.summary`: the release commit bumps 12.0.0 to 12.1.0 consistently, adds the changelog entry and deletes the consumed changeset; blast radius low.
- `approval.inspected_paths`: all 9 changed paths of the range.

## Cleanup

Each run's terminal (t35–t38) was stopped through `imm-kernel session stop --provider herdr-core` and removed with `hc rm` after inspection.

## Findings

- D1 and D2 work in Herdr.app as specified. A full authority Review round with `claude-code` settles on `herdr-core` once D6 forwards the Parent's `PATH`.
- The #495 dialog gap (D3) did not occur: the worktree was already trusted.
- Recovery note: after an MCP spawn failure, Claude Code skips the server for 15 minutes from the failed launch. A Review dispatched inside that window aborts without a receipt even after the cause is fixed.
