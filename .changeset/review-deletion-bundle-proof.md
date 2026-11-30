---
"immune-brain": patch
---

Add fail-closed `whole-file deletion proof` and `declared derived-bundle proof` rules to the shared `code-review` contract (`runtime/prompts/code-review.md`, `STATIC_REVIEW_RULES` in `role_prompt_bridge.ts`, `dist/drive.md`, `skills/authority-review/SKILL.md`, and the packaged Claude Code / Antigravity bundles):

- Permit `approval.inspected_paths` to cover eligible whole-file deletions (verified absent at `review_commit`, authorized by the TaskIntent or bound Spec, cleared against `.imm/risk-floor.json` / `.imm/routine-classes.json`, and confirmed free of dangling references) and declared `docs/agents/derived-files.json` outputs (whose changed inputs were read in full and whose `check` command passed in settled QA, plus retired-identifier checks on `*.mjs` bundles) using only allowlisted read-only Git commands (`git --no-pager diff|ls-tree|show|grep`) and naming the proof in `approval.summary`, failing closed to full-diff reads or `incomplete` otherwise.
- Replace the dangling `docs/plans/review-verifier-eval-s1-metrics.intent.json` path reference in `docs/specs/revisit-workflow-health.spec.md`.
