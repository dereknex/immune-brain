---
"immune-brain": patch
---

Harden Pi `imm_kernel_canary` preflight and `imm-kernel intent author` ergonomics:
- Add disk bundle staleness detection (`plugin_bundle_stale`) to the Pi extension (`imm-canary-work.ts`), failing closed on stale mutations and surfacing `blocked_by`, `recovery_action`, and `loaded_bundle` on `status` to match the MCP server.
- Make `task_id` optional on `imm_kernel_canary` so `status` omits `task_id` cleanly (resolving the active workspace task or idle state) and `enroll` can resolve `initiative_slug` without a redundant `task_id`.
- Pre-project read-only `storage_layout` (with fail-fast `blocked_by: "layout_not_ready" | "layout_migration_required"`), `risk_floor`, `local_intents` (`.imm/state/intents/*.intent.json`), and `kernel_cli_path` on `status` across Pi and MCP Hosts.
- Accept canonical `verification_descriptor/v2` plain JSON objects in `expandVerificationShorthand` (`imm-kernel intent author`) and document the 15-path `scope_hint` cap and `scope_size_reason` in `imm-kernel intent author --help`.
- Update `drive` guidance (`dist/drive.md`, `skills/drive/SKILL.md`) to halt immediately on `status.blocked_by`, prefer `status.local_intents` and `status.kernel_cli_path`, and preserve all GitHub Issue acceptance items when authoring local TaskIntents.
