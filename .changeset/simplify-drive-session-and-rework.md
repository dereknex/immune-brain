---
"immune-brain": patch
---

Simplify `/drive` session await, in-slice rework continuation, and Kernel tool surface:

- Support `--await-out <path>` directly on `imm-kernel session await` (and `--timeout-ms` on `create --await-out`), removing fragile `| tee` pipes from `review_session.await_command` / `verification_session.await_command`, keeping the 0-byte wait marker on bounded timeouts, and enriching timeout responses via `observeState` so callers observe `state: "working"` instead of `unknown`. Unify `next_action` and Pi tool guidelines around `run_command` (falling back to `create_command` + `await_command`).
- Keep interactive serial `/drive <Initiative>` running across ordinary repairable single-Slice QA/Review `rework` (`resolve_findings` -> fresh `advance_assurance`), halting the serial queue only on escalated rework (`convergence`, `replan_required`, `awaiting_user`), `commit_failed`, `dirty_conflict`, or explicit stop/cancel (ADR 0044 2026-12-18 amendment). Align `drive/SKILL.md` and `dist/drive.md` with same-session continuation on paused bound runs and direct in-conversation rework repair.
- Remove the redundant `freeze_artifacts` op from the Pi `imm_kernel_canary` external schema (`advance_assurance` already freezes artifacts automatically), and fall back to `runtime.resolveActiveTaskId()` across Pi and MCP active-task operations when `task_id` is omitted.
- Fix the broken `#authorization-authority` anchor in `dist/drive.md` (`#authorization`), add an automated Markdown `#anchor` check covering all packaged skills and `dist/` contracts, and require package/module-level regression checks in `dist/draw-up.md` when a Slice modifies existing behavior or removes a guard.
