# Planning Artifact Retention

Plans and Specs are durable workflow evidence. Their paths may be referenced by
current documentation, tests, packaged material, release records, or support
investigations. Lifecycle is governed by signal-based terminality, not by age or
completion status alone.

## Terminality Signals

An artifact is terminal when a deterministic signal proves it has no live consumer
and no normative role. Only terminal artifacts are archived. Archival is a
`git mv` move never a delete, with byte-preserving `R` rename.

### Specs

A spec under `docs/specs/<name>.spec.md` is terminal when either signal holds
over the full `docs/plans/archive/` corpus (274 archived prose Plans and 419 archived TaskIntent sidecars as of `hotspot-noise-reduction` S2):

- **S1 filename**: normalized spec name (strip `.spec.md`, strip `.spec`) is a
  substring of a normalized archived plan name (strip `-plan` / `.plan` and
  `.md`). Example: spec `2026-08-05-risk-tiered-workflow-execution` is contained
  in plan `2026-08-05-001-refactor-risk-tiered-workflow-execution`.
- **S2 citation**: archived plan or archived TaskIntent sidecar text contains the
  literal path `docs/specs/<name>.spec.md`.
- **S3 sidecar identity**: an archived TaskIntent sidecar has the exact task id
  `<name>`; a Spec whose same-named sidecar is archived must be archived with it.

`terminal(spec) := S1(spec) ∨ S2(spec) ∨ S3(spec)` — the union is the authority.
Neither signal alone suffices (filename-only 113 vs citation-only 117 of 206 in
the original measurement; union 148–150). Whatever the union leaves undetermined
`U = activeSpecs \ union(S1,S2)` is enumerated explicitly and stays in
`docs/specs/`; archival never guesses for `U`.

### Plans and TaskIntent Sidecars

- **TaskIntent sidecars** under `docs/plans/<task-id>.intent.json` are terminal
  when the TaskRecord for `<task-id>` in `.imm/state/kernel.sqlite` (table
  `runs`, column `state`) is `done`/`stopped`, or when no record exists
  but an implementing commit touches a non-planning `scope_hint` path (commits
  touching only `docs/plans/`, `docs/reference/v4-roadmap-taskintent-drafts.md`,
  or `tests/planning-artifact-archival.test.ts` do not count).
- **Prose Plans** (`docs/plans/*.md` / `*.plan.md`) are historical; all 29 were
  archived by `2026-08-20-005` and `docs/plans/*.md` is now empty (canary
  `.intent.json` fixtures excluded). No active prose Plan remains.

## Archival Record

`hotspot-noise-reduction` S2 applied these signals to the current corpus:
245 terminal TaskIntent sidecars moved to `docs/plans/archive/` and
82 terminal Specs moved to `docs/specs/archive/`, every move a byte-preserving
`R100` rename. Left in place by rule: canary `.intent.json` fixtures, the
routing-policy file, every artifact of an in-flight Initiative, any TaskIntent
whose TaskRecord is `active`, and any artifact referenced by path from `tests/`, `scripts/` or runtime source,
any Spec a test reads by building its `docs/specs/` path from the bare name
(together with its same-named sidecar, so S3 stays consistent), any Spec bound
by the `scope_hint` of a sidecar that stays at the top level (the Kernel reads a
bound Spec only from its active path), and any sidecar whose archival would add a task to the
terminal-evidence loss baseline guarded by `tests/task-record-durability.test.ts`. A terminal Spec whose only live inbound link sits in a
document outside the archival change also stays in place. Live citations in
`docs/adr/` and in remaining Specs were rewritten to the archive path; relative
links inside moved files are left byte-identical (I1) and may no longer resolve.

## Invariants Preserved

- **I1 Move never delete**: `git mv docs/plans/<name> docs/plans/archive/<name>`
  or `git mv docs/specs/<name>.spec.md docs/specs/archive/<name>.spec.md` with
  no byte change.
- **I2 Link rewrite**: inbound `docs/specs/<name>.spec.md` citations in archived
  Plans are rewritten to `docs/specs/archive/<name>.spec.md` rather than left
  dangling, except where frozen by an external signature (see Exemptions). Stale
  link checks (`scripts/detect-stale-refs.ts`) must report no new unresolved
  reference beyond the pre-existing baseline for the declared scope.
- **I3 Enumerated undetermined**: every `U` member is listed explicitly and left
  in place; `U` is not archived by heuristic.
- **I4 Historical preservation**: put reusable conclusions in `docs/solutions/`;
  do not treat a solution summary as permission to remove its source evidence.

## Named Exemptions

At most two active specs plus one frozen plan reference are exempt from S1/S2
even though the signals would otherwise mark them terminal. Each carries a live
justification; a later bulk archival must not undo them.

An exemption is only as good as its stated reason. The v4 deletion roadmap was
listed here while its program was in flight; when that program closed the
justification expired, and the spec was archived rather than left protected by
text that no longer described it.

- `docs/specs/automatic-subagent-activation.spec.md` — EXPIRED: this exemption lapsed when its program closed and the spec was archived to `docs/specs/archive/automatic-subagent-activation.spec.md` (the packaged copy pin in `tests/code-review-activation-contract.test.ts` remains in force).
- `docs/specs/opencode-native-plugin.spec.md` — EXPIRED: this exemption lapsed when its program closed and the spec was archived to `docs/specs/archive/opencode-native-plugin.spec.md` (the dual-path resolution in `tests/python-reference-boundary.test.ts` remains in force).
- `docs/plans/archive/2026-06-29-001-feat-bun-typescript-runtime-migration-plan.md` — frozen plan: its `docs/specs/opencode-native-plugin.spec.md` reference is exempt from archive-path rewriting because it is part of `REFERENCE_SIGNATURE = "e89bf7809875d215c2ca0275c8f6e86e024dd451934fdc04d8e4a422bbd03a6c"` in `tests/plan-validation.test.ts`; rewriting it changes the cross-runtime signature.

Non-terminal artifacts remain durable at their existing paths by default.

## Authority-Owned Lifecycle

An enrolled TaskIntent remains under `docs/plans/` for the whole run. A complex
task may bind one active Spec under `docs/specs/` by content identity. Before QA,
the Kernel freezes those artifacts in place: Git objects are bound, source paths
do not move, and `TaskRecord.intent_ref.path` stays on the active sidecar.
Historical files already in `archive/` remain readable. A later edit of a bound
Spec changes the delivery identity, so prior assurance cannot be reused.

Authorized Review rework returns `artifact_state` to `active` without relocating
files. Completion and stop freeze in place; they do not archive planning
artifacts. A crash fails closed and converges only through the store transaction;
no background scanner or second status writer may infer or repair lifecycle state.

Terminal cleanup outside that lifecycle remains a bounded TaskIntent with an
explicit candidate list and a copy-paste verification command. It may accompany
runtime lifecycle work only when both share one declared authority boundary and
the TaskIntent enumerates every moved artifact. Git history is rollback support,
not a replacement for preserving links that remain part of the current
repository.
