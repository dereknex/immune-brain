---
"immune-brain": patch
---

Split the Pi lifecycle extension `.pi-extension/imm-canary-work.ts` into a facade plus `imm-canary-work-core.ts` and `imm-canary-work-support.ts`, each under 1,000 lines, with its export surface unchanged. The package `files` list now names the earlier `github_issue_tracker_*` and `commands/kernel_*` split modules explicitly, because the release-time Antigravity generator reads those entries as literal paths.
