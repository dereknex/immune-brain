---
"immune-brain": minor
---

Add the standalone host-native `propose-issue` Skill (`plugins/immune-brain/skills/propose-issue/SKILL.md` and `plugins/immune-brain/dist/propose-issue.md`) for Claude Code, Pi, and Antigravity. It checks existing open and closed GitHub issues via `gh` before drafting, clarifies vague ideas or discussions into goal-level issue proposals (`Problem`, `Goal`, optional `Decisions & Constraints`, `Out of scope`, and optional `Related`) without technical design or Managed Path state mutations, and creates the issue via `gh issue create --body-file` only after explicit user confirmation.
