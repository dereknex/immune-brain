---
"immune-brain": minor
---

The user can always leave a run, whatever state the workspace is in (ADR 0045):

- Stop a run without strict workspace checks on Claude Code, Antigravity, Pi, and `imm-kernel approve --stop`. A changed diff, a modified or unreadable enrollment baseline, a missing or edited intent file, Spec drift, or a lost base commit no longer refuses the stop; it is recorded as a `workspace_exception` in the audit history instead. Stop still requires the user's confirmation of the current task revision, and every other action keeps its strict checks.
- Add `imm-kernel release <task-id>`, a terminal exit that needs neither a working Host nor `external_approval`. The user types the task ID to confirm; the task can only end as `stopped`, and code and Git history are left untouched. Recognized agent sessions are refused, which guards against misuse but is not a security boundary.
- Say how to leave when a run is blocked: MCP errors and blocked results, Pi tool failures, and paused Stop hooks now include the exit. When only the user can clear the refusal (such as `baseline_dirt_modified`), the Stop hook pauses at once instead of prompting the agent to continue.

A corrupt `.imm/state/kernel.sqlite` still has no supported exit.
