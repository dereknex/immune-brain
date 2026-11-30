---
"immune-brain": patch
---

Require the `fix-pr` Skill and the internal `fix-pr` role prompt (renamed from `pr-fix` to unify naming) to independently verify every PR review feedback item against the actual codebase, current PR diff, callers, contracts, and focused tests before editing or dispatching repair shards. Unverified, already satisfied, not applicable, declined, or blocked items skip code edits and carry concrete code or test evidence into closeout.
