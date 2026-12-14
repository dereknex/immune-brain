---
"immune-brain": major
---

**Breaking:** the `pr-review` Skill is renamed to `review-changes` and now reviews three target shapes: a GitHub pull request, local uncommitted changes, or a revision range (a single commit is `<sha>^..<sha>`). There is no alias; `pr-review` is no longer recognized.

- Use `/review-changes` (Claude Code: `/immune-brain:review-changes`). Update any user alias or command that names `pr-review` by hand, then refresh the Claude Code plugin cache or run Pi `/reload`.
- Only the PR target posts `gh pr review` feedback; local-changes and revision-range reviews end at the local report.
- With no target named, a dirty worktree plus a PR for the current branch is ambiguous and the Skill asks instead of defaulting to the PR.
- Registry output artifact `pr_review_report` is now `review_report`.
