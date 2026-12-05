---
status: superseded by ADR-0043
---

# Parent Branch and Merge Queue

Superseded by [ADR 0043](0043-loop-daemon-freeze-and-extraction.md) Slice 3
(`retire-unattended-batch`): the unattended batch, its Lanes and `start_unattended_batch`
/ `retire_stale_batch` are removed from every Host. The decision below is preserved
as historical context; multi-task orchestration belongs to the standalone Loop.

Accepted by the repository owner with Slice S1 of Initiative `branch-boundary-r2`
(`batch-parent-branch`): Parent-branch Lane lifecycle and final verification
(decisions D11–D14 in `docs/specs/archive/branch-boundary-r2.spec.md`). Merge redo,
derived regeneration and serial retirement remain the later Slices defined by
that Spec (D15–D18), not S1 delivery claims. Slice S9 (`final-report-return`)
delivers D24's final report and preference-controlled coordinator return. It delivers
[ADR 0026](0026-branch-boundary-frozen-acceptance.md) item 5. It supersedes
[ADR 0005](0005-unattended-initiative-batch-run.md) §6 and
[ADR 0013](0013-optional-parallel-batch-lanes.md) §3 for worktree management,
and amends [ADR 0024](0024-git-integration-preference.md) §5 for batches.

## Context

A batch keeps its progress on a hidden ref and copies each integrated child's
files into the user's working tree. The runtime may not create a worktree, so
every Lane needs an offered path, and a serial batch runs inside the user's
checkout. A conflict parks the child with no retry, nothing regenerates
derived files, final verification runs on the user's tree instead of the batch
result, and nothing returns the work to main.

## Decision

1. **Parent branch.** A new batch's progress ref is the real branch
   `imm/<slug>`, written with `update-ref` at `base_head` and never checked out
   by the runtime. Hidden-ref and legacy branch records keep their mode.
2. **Runtime-owned worktrees.** The runtime creates each child's worktree on
   `imm-lane/<slug>/<task_id>` at the Parent tip under the Git common directory.
   It never removes or recreates that Lane without trusted Executor exit
   evidence, which no Host supplies yet (amendment below). Offered Lanes are
   retired for new batches. Serial is a Lane batch
   with `max_parallel` 1.
3. **Merge queue.** Settled children integrate one at a time as one rebuilt
   commit each; ADR 0013's rejection of merge commits stands. The child's
   frozen acceptance reruns on the rebuilt commit and a failure counts as a
   conflict. Declared derived files are regenerated and checked instead of
   conflicting. A conflict restarts the child at the new Parent tip under the
   same authorization; the third conflict parks only that child.
4. **Verification on the result.** Final verification runs in a detached
   worktree at the Parent tip.
5. **Return to main.** Batches follow the Git integration preference: `manual`
   stops with a final report and leaves the Parent branch; `auto`
   fast-forwards the coordinator's existing branch only after final verification
   passes on the Parent tip, with a clean working tree and an ancestor HEAD.
   Dirty, diverged or detached checkouts, failed verification and Git failures
   stop with an explicit reason; the Parent branch remains. The report records
   each child's approved acceptance ids against QA results, files beyond the
   estimate, declared and projected risk, redo count and parked reason. Missing
   evidence is unknown, never a pass. Terminal replay returns the recorded
   observation without repeating the return step.

## Consequences

- The user's checkout is never written by a new batch until the return step.
- The runtime now owns worktree creation; a crash can leave a worktree under
  the Git common directory, which `retire_stale_batch` reports.
- An integration conflict parks only that child (see amendment) instead of
  stopping the batch.

## Amendment: single-task Lane delivery (drive-always-lanes S3)

A single-task Lane returns its integrated delta, including audit evidence, to
the user's checkout. `manual` stages it without moving a ref or creating a
commit; `auto` fast-forwards the current branch over unrelated dirty paths when
HEAD is an ancestor. A dirty path overlapping the delta parks the child without
changing the checkout; an inapplicable delta also parks it. Initiative batches
keep their existing return behavior.

## Amendment: single-task Lane cleanup (drive-always-lanes S4)

The runtime now owns the Executor of a single-task Lane (drive-always-lanes S2),
so it holds exit proof for that Lane: the exit event of the child process it
spawned, bound to the repository, Lane path, pid and current generation. After
delivery (S3) it removes the Lane worktree, the `imm-lane/` branch and
`imm/<task_id>` only when every condition holds: a normal exit (code 0, no
signal) of the current generation, not an interrupted, `stopped_by_parent` or
unobservable one and not an observation from a superseded generation; a clean
Lane by `git status --porcelain --untracked-files=all` (ignored files do not
count); the Lane branch contained in `imm/<task_id>`; and `imm/<task_id>` not
checked out elsewhere. Removal is recorded as `lane_removed` with the exit
observation it relied on. Any failed condition keeps the worktree and both
branches and reports `batch_lane_retained` naming that condition; nothing is
deleted automatically later.

Initiative (multi-child) Lanes stay under the retained-Lane rule below: no
Executor exit is observed for them, so they remain retained.

## Amendment: two-tier proof-based cleanup (unified-lane-sessions S6)

Supersedes the S4 single-task-only rule and the retained-Lane rule below for
session Lanes. For every integrated child of any agreement (single-task or
Initiative, Host or daemon), `advanceBatch` calls
`BatchSessionPort.closeWithProof(handle, key)`. Only when that call returns a
proven `exited` exit proof bound to `(handle, key)` and per-child Git
conditions hold (clean Lane worktree by
`git status --porcelain --untracked-files=all`, `refs/heads/imm-lane/<slug>/<task_id>`
ancestor of the batch branch) does cleanup remove that child's Lane worktree
and `imm-lane/<slug>/<task_id>`, recording `lane_removed` with the exit proof
while leaving sibling Lanes and `refs/heads/imm/<slug>` untouched. Only when
the whole batch completes under `return_policy: checkout_delivery` and
`deliverSingleTask` succeeds (with `refs/heads/imm/<slug>` not checked out in
any worktree) is `refs/heads/imm/<slug>` deleted; under `retain_branch` it is
kept. Any failed proof (`unknown`/`timeout`/`events_lost`, foreign or
superseded handle/key) or failed Git condition retains the Lane and reports
`batch_lane_retained` naming the condition, with no time-based relaxation.
Parked, stopped and redo children are never removed. `session_closes` and
`closeRecordUnproven` are retired: `closeWithProof` owns closure, and the
Parent never runs `imm-session close` from a batch record.

## Amendment: single-task Herdr execution

The owner's 2026-11-05 correction replaces Spec drive-always-lanes D3 inside
Herdr: a new single-task entry records `executor_mode: "interactive"`, returns
an Executor handoff and uses the same Parent-created Herdr tab and event-driven
wait as an Initiative Lane. This gives Pi an interactive TUI for Kernel writes.
The runtime still creates, enrolls, integrates and delivers the Lane. Re-entry
keeps the recorded mode, so it never starts a runtime child alongside a tab;
existing runtime-owned tasks retain their original supervision until settlement.
Outside Herdr new tasks keep runtime supervision. Interactive session state
supplies no trusted process exit, so these Lanes and branches remain retained.
Parent decision relay still applies Kernel decisions and rebinds approved Intent
revisions, but starts no runtime Executor for an interactive Lane.

Verification: `tests/claude-batch-authority.test.ts`,
`tests/pi-batch-authority.test.ts`, `tests/single-task-lane-batch.test.ts`,
`tests/single-task-lane-decision.test.ts` and `tests/unattended-contracts.test.ts`.

## Amendment: retained Lanes (batch-resource-safety S2)

Neither supported Host reports a trusted Executor exit, and Git cleanliness,
Kernel-terminal proof, a missing claim, a missing directory or a UI `idle`/`done`
do not prove one. Until such evidence exists the runtime keeps every Lane it
created: an integrated Lane keeps its directory, branch and all tracked,
untracked and ignored files, and the report carries a `batch_lane_retained`
`lane_refusals` notice that delivery completed but cleanup was not performed.
A conflict redo, a durable redo grant, parked revival and missing-path recovery
park the child `needs_human` with `batch_lane_redo_retained` and spend no grant;
independent children keep integrating. Detached Parent verification worktrees
keep their own cleanup. `released` remains only the observation that the user
removed the Lane, never exit proof and never permission for a redo.

Restoring automatic cleanup is a separate proposal owned by the runtime/Host
lifecycle maintainer (prioritized by the project owner). It is revisited only
when a Host-owned Executor identity/exit observation exists that binds to the
repository, Lane and execution generation, invalidates on relaunch, fails
closed on interruption and timeout, is tested for live/exited/unknown processes
in every provider, and keeps unknown-file protection. There is no time-based
relaxation. The redo re-issue path that spent a grant is retired, so that
proposal must reintroduce a grant-spending redo alongside Lane recreation;
durable `redo_grants` are only restored to bound a parked child.
