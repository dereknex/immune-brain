---
"immune-brain": patch
---

Require `fix-pr` and the internal `pr-fix` role prompt to independently verify every PR review feedback item against the actual codebase, current PR diff, callers, contracts, and focused tests before editing or dispatching repair shards. Unverified, already satisfied, not applicable, declined, or blocked items skip code edits and carry concrete code or test evidence into closeout.
