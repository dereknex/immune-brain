---
"immune-brain": patch
---

Separate `recovery_required` from `migration_required` across Kernel storage-layout preflight, authoring, Pi mutation gates, and `drive` guidance:
- Emit distinct `blocked_by: "layout_recovery_required"`, warning code `layout_recovery_required`, and `storage_layout.pending_marker` in `statusLayoutPreflight()` (`storage_paths.ts`), directing operators to settle or recover the pending retired transaction marker with the runtime that wrote it instead of running `imm-kernel migrate --storage-layout`.
- Update `imm-kernel intent author` (`kernel_intent_author.ts`) error message and journal `next_action` for `layout_recovery_required` to instruct settling/recovering the pending transaction marker with the writing runtime rather than running `imm-kernel migrate --storage-layout`.
- Handle `recovery_required` explicitly in Pi extension mutation layout gates (`imm-canary-work.ts`) without calling `migrateLegacyLayout` or reporting `layout_migration_required`.
- Document `layout_recovery_required` distinctly from `layout_migration_required` in `plugins/immune-brain/dist/drive.md` and `plugins/immune-brain/skills/drive/SKILL.md`.
