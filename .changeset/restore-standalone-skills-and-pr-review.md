---
"immune-brain": minor
---

Restore general-purpose standalone skills and add `pr-review` under the ADR 0044 amendment (2026-12-03):

- **Restored packaged standalone skills**: `clarify`, `prune-docs`, `slim`, `prune-tests`, and `design-review` return from `examples/standalone-skills/` to the Claude Code, Antigravity, and Pi skill trees as host-native tools. None of them is a Managed Path phase entry: `clarify` stays out of `phase_entry.ts`, and proportionate inline clarification stays in `draw-up`. Only the session-log `revisit` guide remains in `examples/standalone-skills/`.
- **New `pr-review` skill**: Read-only review of one GitHub pull request that does not create or change `TaskIntent`, `TaskRecord`, Kernel, Spec, or Plan authority. It resolves the target PR from the current branch (stopping on `main`/`master`/detached HEAD before any fallback lookup), dispatches read-only reviewers through each Host's native subagent, and re-checks every blocking claim against the diff. It posts a GitHub review only when the user explicitly asks, writes the review body to a private `mktemp` file, and never resolves or replies to review threads.
- **Host-neutral `clarify` research dispatch**: Architecture evidence and optional parallel research use the current Host's native read-only research subagent (Claude Code `Agent`/`Explore`, Antigravity `invoke_subagent`, Pi foreground `Explore`) instead of a Pi-only `subagent_type` or the `drive` Loop bridge, and fall back to solo inline investigation.
- **Registry metadata**: `design-review` is registered as `role: reviewer` to match its read-only boundary.
