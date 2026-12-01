# Immune-Brain Handoff

<!-- GENERATED: immune-brain-handoff-state -->
## Current state

> Historical v3 output: the runtime writer for this block was removed with the
> v3 State Ledger retirement; the durable source of truth is the TaskRecord v4
> under `.imm/state/tasks/`. Content below is retained for reference only.

- Plan: `docs/plans/archive/2026-08-13-016-fix-assurance-kernel-p3-v3-creation-retirement-scope-plan.md`
- Summary: none

### Completed steps

- U2: Kernel TaskIntent planning has one host-neutral authoring-validation contract.
- U3: Exact reviewed policy bytes are the sole staged active route for new managed authority.

### Active step

None.

### Known blockers

None.
<!-- END GENERATED: immune-brain-handoff-state -->

## Current state

No active Managed task: `imm-kernel status --json` reports `claim: null` with no
workspace owner, so no plan, step, blocker, or successor decision is in flight.
The durable source of truth is the Kernel authority store
(`.imm/state/kernel.sqlite`); this file is a convenience mirror and is never
transition authority.

## Historical narrative (v3, last updated 2026-07-29)

The v3 narrative that used to live here is retired with the v3 State Ledger and
`.imm/memory/`: the completed plan
`docs/plans/2026-07-29-001-feat-roadmap-plan-boundary-successor-phase3-plan.md`,
the `awaiting_user_successor_decision` checkpoint, the `imm-finish` closure, the
Compaction Handoff block, and the P4 successor mirror. It stays recoverable from
Git history (`git log -- HANDOFF.md`). Current work continues only through
explicit user entry into `draw-up` or `drive`.
