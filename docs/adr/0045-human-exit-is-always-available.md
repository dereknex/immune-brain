---
status: accepted
---

# The Human Exit Is Always Available

**Status:** accepted. Amends
[ADR 0043](0043-loop-daemon-freeze-and-extraction.md) Decision 4 (terminal writes behind
`external_approval`) and [ADR 0044](0044-v12-foreground-simplification.md) Decision 1
(`baseline_dirt_modified` fails closed).

## Context

`stop` was the only way a user could leave a run, and it ran the same strict workspace checks
as QA. Whenever the workspace was abnormal, both were refused together. In one Antigravity
session a file that was dirty at Enrollment had been reverted; `advance_assurance` and `stop`
both failed with `baseline_dirt_modified`, the native dialog never opened, and the user got out
only by editing `.imm/state/enrollment-baseline.json` by hand. Unstaged in-scope work, a corrupt
or missing baseline, a deleted or edited intent sidecar, and a rewritten base commit locked the
run in the same way. Meanwhile the Stop hook kept asking the Executor to continue, because it
read status leniently and never saw the refusal.

## Decision

1. **A stop depends on the Kernel store and the user, nothing else.** It needs the literal user's
   confirmation and the exact run and TaskRecord revision that confirmation showed. The diff,
   enrollment baseline, intent sidecar, Spec and risk floor are observed and written into the
   stop's history entry as `workspace_exception` lines; none of them can refuse it. The stop
   capability is therefore not bound to a diff hash. Every other action stays strict.
2. **`imm-kernel release <task-id>` is a Host-independent exit, on by default.** It asks for the
   task id at an interactive terminal and records `stopped`. It never enrolls, approves, resolves,
   completes, or changes code, so it needs no `external_approval` opt-in. It refuses positively
   identified agent sessions, and the Host hooks refuse the command from an agent's shell. An
   unreadable process tree is not a refusal: that would lock the user in again.
3. **Every refusal names the exit.** MCP errors and blocked results, Pi Tool failures and paused
   Stop hooks carry the exit text next to their one same-Host recovery action. A refusal only the
   user can clear pauses the continuation instead of prompting the Executor again.
4. **All stop entries share one implementation** (`runtime/assurance/run_exit.ts`) and one scene
   matrix (`tests/helpers/human-exit-scenes.ts`). A new stop entry or a new workspace check joins
   that matrix.

## Consequences

- A stop can never look like a pass: it only produces `stopped`, and its audit entry says what was
  wrong with the workspace.
- The origin check for `release` is a guard against accidents, not a security boundary. A process
  running as the user can imitate a terminal; the worst outcome is a task stopped by mistake,
  which loses no code and can be enrolled again.
- An unreadable `.imm/state/kernel.sqlite` still has no exit, because the run itself lives there.
- Work already committed outside the run is still recorded as `stopped`, not `done`.
