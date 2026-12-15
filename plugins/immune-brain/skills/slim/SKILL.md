---
name: slim
description: Use when the user explicitly requests Immune-Brain minimization of tracked AGENTS.md, CLAUDE.md, or GEMINI.md.
---

# Immune-Brain: Slim

Use [`../../dist/slim.md`](../../dist/slim.md)
as the canonical contract index, not a whole-document read.
This is a standalone host-native maintenance entry, not a Managed Path
continuation and not an `drive` internal-role dispatch.

Mandatory constraints: audit is read-only. In interactive mode, mutation
requires exact hash-bound manifest approval and immediate revalidation, and
never commits; in unattended sandbox mode (active `delegation.unattended: true`
lease via `imm-kernel inspect --json` or explicit isolated-branch Draft-PR mode),
execute one single round (audit -> apply -> verify -> local commit) without
manifest wait while honoring `--no-push` and `--no-tracker`. Preserve active
Managed ownership; never install project contracts or modify external files.
Interruption requires a fresh scan.

Section routes - load a section's instructions only when its branch applies.
Read each linked heading body up to the next heading; nested sections and
references load only under their own condition. Never read the whole contract
or all references as an entry prerequisite.

- common: [Authority Boundary](../../dist/slim.md#authority-boundary), [Invocation](../../dist/slim.md#invocation), [Non-goals](../../dist/slim.md#non-goals)
- audit or manifest preparation: [Inventory and Manifest](../../dist/slim.md#inventory-and-manifest), [Manifest Approval and Recovery](../../dist/slim.md#manifest-approval-and-recovery)
- approved mutation before any edit: [Mutation Envelope](../../dist/slim.md#mutation-envelope), [Approved Mutation](../../dist/slim.md#approved-mutation)
- completion: [Verify and Report](../../dist/slim.md#verify-and-report)
- interruption or changed candidate before resuming: [Manifest Approval and Recovery](../../dist/slim.md#manifest-approval-and-recovery); start a fresh scan
- unattended sandbox single-round mode (active worktree lease or isolated-branch Draft-PR): [Unattended Sandbox Single-Round Mode](../../dist/slim.md#unattended-sandbox-single-round-mode)
