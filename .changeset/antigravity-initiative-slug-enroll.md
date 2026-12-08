---
"immune-brain": patch
---

Fix Antigravity `PreToolUse` native confirmation for `enroll({ initiative_slug })` without `task_id` by resolving the first queued Slice before previewing and issuing `force_ask`, fix cross-host Run Continuation binding/rebinding when `task_id` is omitted on `enroll`/`status` or when the workspace claim moves to the next serial Slice, and restrict Antigravity `PostToolUse` `SerialGrantCache` invalidation to `immune-brain` MCP calls.
