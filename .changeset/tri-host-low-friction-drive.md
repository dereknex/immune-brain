---
"immune-brain": minor
---

Streamline `/drive` execution across Pi, Claude Code, and Antigravity (`tri-host-low-friction-drive`):

- Allow non-conflicting dirty baselines and zero-write `status` preflight during Enrollment, keeping disjoint staged/unstaged files (including Initiative planning drafts) intact outside delivery snapshots while still refusing overlapping in-scope conflicts with `workspace_not_clean`.
- Support entry-authorized `/drive <Initiative>` serial execution across all three Hosts for `routine`, `material`, and `critical` Slices with zero secondary confirmation popups or `critical_slice` halts.
- Eliminate Stop-hook false blocks during async waits across all three Hosts by yielding on Antigravity `fullyIdle === false` and parsing MCP `PostToolUse` payloads uniformly via shared `parseToolResponsePayload`.
- Expose single-step `review_session.run_command` / `verification_session.run_command` (`imm-kernel session create --meta-out --await-out`) and automatically stop consumed supervised sessions on `submit_review` / `submit_verification` (`session_stopped: true`, with `stop_command` fallback on failure) while keeping `runtime/assurance/` isolated from `runtime/session/`.
- Align canonical `BASELINE.md` mirrors, `dist/drive.md`, `skills/drive/SKILL.md`, `dist/draw-up.md`, `USER_GUIDE.md`, and packaging contract tests with tri-host `/drive` behavior.
