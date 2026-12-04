---
"immune-brain": patch
---

Align `README.md` and `docs/README.zh-CN.md` with v12.x behavior:

- **Initiatives**: `/drive <Initiative>` runs ready non-`critical` Slices serially in place on the current branch under one upfront confirmation, with no extra worktrees.
- **Retired config keys**: `batch` and `session_providers` now produce non-blocking `retired_key` warnings instead of `config_invalid`.
- **Confirmations and storage**: outer-ring routine tasks need zero prompts, local untracked `--local` TaskIntents are documented, and terminal audit evidence defaults to SQLite (`audit_export: "local"`).
- **clarify**: documented as one of the 9 packaged Skills since v12.1.0.
