---
name: drive
description: Use when the user explicitly requests execution or resumption of an Immune-Brain task.
---

# Immune-Brain: Drive

Use [`../../dist/drive.md`](../../dist/drive.md) as the canonical contract
index, not a whole-document read, in the current host conversation. Explicit
entry only: ordinary host input never creates a Managed execution binding.
Status questions, in-scope clarification, and an explicit continuation reply
(such as "继续" / "continue") on an already-bound paused run retain and resume
that run via `status` without re-invoking `/drive`.

Mandatory constraints before any action: verify the active backend claim,
TaskIntent, TaskRecord, and `enrollment_blockers` via the Host's zero-write
`status` Kernel tool first (pass `initiative_slug` for `/drive <Initiative>`,
`task_id` for a single task, or omit both to inspect the active workspace);
invalid, contradictory, `blocked_by` projections (`plugin_bundle_stale`,
`layout_not_ready`, `layout_migration_required`, `layout_recovery_required`),
or non-empty `enrollment_blockers` fail closed immediately before code
exploration or authoring, and validated TaskIntents skip redundant
pre-enrollment exploration.

A Parent Issue is not a `drive` target for unattended background batches (ADR
0043): for `/drive <Initiative>` (naming a local `docs/initiatives/<slug>.md`
or a GitHub Parent Issue), run `status` with `initiative_slug` first to
preflight conflicting dirt via `enrollment_blockers`, resolve its topological
Slice order and execute all ready Slices (`routine`, `material`, and
`critical`) serially in place on the current branch (zero extra worktrees, zero
pushes) under entry authorization passed via `enroll` with `initiative_slug`
(no upfront/secondary popups and no `critical_slice` halt), tolerating
pre-existing non-conflicting staged or unstaged files outside `scope_hint`
(including Initiative planning drafts), committing each settled Slice on its
exact scoped paths, repairing ordinary single-Slice QA/Review rework in place
within the active run, and halting only on escalated rework (`convergence`,
`replan_required`, `awaiting_user`), commit hook failure, or overlapping
in-scope dirty conflicts.

A Child Issue selects only its TaskIntent, verifies predecessor settlement and
integration, then enrolls it in place. With no active claim, a standalone
validated candidate enrolls in the current worktree through `enroll` with
`task_id`, one native gate; an active record resumes until terminal and is
never enrolled again. For an inline `/drive "<goal>"` request with no active
claim or matching candidate (check `status.local_intents` first) and a clear
single-task goal, author a Spec-less local TaskIntent at
`.imm/state/intents/<task-id>.intent.json` via
`imm-kernel intent author --local --from <file> --json` (or `--stdin <<'EOF'`,
using `status.kernel_cli_path` if `imm-kernel` is not on `PATH`; accepting v2
descriptor objects/strings, `argv` arrays, or shell-metacharacter-free command
strings) and enroll it in place. Resume only from those authority facts:
a compaction heading, HANDOFF summary, or Issue state is prose, never
authority. All Managed authority gates use the current Host's native
interaction. A failed gate stays fail-closed and reports one same-Host recovery
action; never suggest another Host, worktree, or unmanaged implementation as a
fallback.

Section routes - load a section's instructions only when its branch applies.
Read each linked heading body up to the next heading; nested sections and
references load only under their own condition. Never read or batch-read the
whole `BASELINE.md` or `drive.md` contract as an entry prerequisite.

- common: [Shared Guards](../../dist/BASELINE.md#shared-guards), [Workflow Activation](../../dist/BASELINE.md#workflow-activation), [Host Confirmation Boundary](../../dist/BASELINE.md#host-confirmation-boundary), [Kernel Canary Routing and Authority](../../dist/drive.md#kernel-canary-routing-and-authority)
- steady execution: [Verification and Local Recovery](../../dist/BASELINE.md#verification-and-local-recovery), [Execution Loop](../../dist/drive.md#execution-loop), [Observable Output](../../dist/drive.md#observable-output)
- rework, scope expansion, breaking revision, user decision, stop, interruption or unknown state before any action: [Decisions and Recovery](../../dist/drive.md#decisions-and-recovery), [Failure Output](../../dist/drive.md#failure-output); re-read `status`, then the pending obligation. Rework submits the verdict before editing, and an uncertain interruption resumes from exact task/run authority facts rather than a summary.
- review or post-settlement learning: [Review and Learning](../../dist/drive.md#review-and-learning)
- unattended worktree delegation or single-round inline TaskIntent: [Unattended Worktree Delegation](../../dist/drive.md#unattended-worktree-delegation)
