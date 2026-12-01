# Spec: Retire and Archive the Lane / Unified Lane Sessions Planning Program

**Status**: candidate Spec. It grants no execution authority; each Slice becomes
executable only through its own TaskIntent and native Enrollment.

- **Initiative**: `lane-program-retirement-archival` (Local carrier, no tracker)
- **Design risk**: `material` — moves authority-adjacent planning artifacts and
  rewrites the links inside them. No runtime, Kernel schema, public Skill, or
  package surface changes.
- **Source decision**: user decision of 2026-12-01, taken after the `prune-docs`
  audit reported the program as `BLOCKED`: ADR 0043 Slice 3 retired the runtime
  these documents specify, so the documents must stop presenting it as current.
- **Document language**: English. User discussion stays in Chinese.

## Outcome

The planning family that specified `runtime/unattended/`, `runtime/lane_sessions/`,
`start_unattended_batch` and `BatchAgreement` no longer presents itself as current
work: its two Specs, its Initiative, its explanatory proposal and its settled
TaskIntent sidecars live under archive paths, the relative links inside those
artifacts resolve to the new locations, one live Spec stops asserting a retired
invariant, and a guard keeps a future retired-program Spec from sitting in
`docs/specs/` unnoticed. Nothing is deleted; Git keeps every byte.

## Evidence (measured at HEAD `ebe7ff1`)

| Fact | Evidence |
| --- | --- |
| The runtime is gone | `plugins/immune-brain/runtime/` contains no `unattended/` or `lane_sessions/`; `start_unattended_batch` has zero hits under `plugins/immune-brain/runtime/`. |
| Retirement landed | `docs/specs/retire-unattended-batch.spec.md:16` — its `S2` deletes both trees, `batch_authority.ts`, `dist/drive-batch.md`, the batch tools and the `batch`/`session_providers` keys. |
| Program documents still read as current | `docs/proposals/unified-lane-sessions.md:3` says "planned, not implemented"; `docs/initiatives/unified-lane-sessions.md:3`; `docs/specs/unified-lane-sessions.spec.md` and `docs/specs/drive-always-lanes.spec.md` both sit in `docs/specs/`. |
| Sidecars are terminal | 108 sidecars reference a retired program surface; 105 of them have `.imm/audit/<task_id>/` and only the three `workflow-friction-simplification-s1..s3` do not. |
| A live Spec asserts a retired invariant | `docs/specs/workflow-friction-simplification.spec.md:82` `BR-OUT-5` — "`drive-always-lanes` worktree isolation remains mandatory"; `:80` `BR-OUT-2` and `:81` `BR-OUT-3` cite `runtime/unattended/batch_git.ts` and `lane_cleanup.ts`. |
| Link checker is archive-aware | `tests/stale-reference-ratchet.test.ts:61-86` — a citation of a Spec or Plan that lives under `archive/` is not stale, and the ratchet compares with `<=`, so archiving cannot trip it. |
| Nothing derives from these paths | `plugins/immune-brain/dist/` packages only `docs/reference/`; `docs/agents/derived-files.json` and `scripts/` name neither program Spec. |

## Slices

| Slice | Task | Outcome | Risk | Depends on |
| --- | --- | --- | --- | --- |
| `S1` | `lane-program-retirement-archival-s1` | The four program documents move to archive paths, byte-preserving, and the five relative links inside them resolve to the new locations. | material | — |
| `S2` | `lane-program-retirement-archival-s2` | Every sidecar that references a retired program surface and has a settled `.imm/audit/<task_id>/` moves to `docs/plans/archive/`, and the two active Specs that cite a moved sidecar path are updated. | routine | `S1` |
| `S3` | `lane-program-retirement-archival-s3` | `workflow-friction-simplification.spec.md` stops asserting the retired Lane invariant, and its `S3` Slice is recorded as retired by supersession. | material | `S1` |
| `S4` | `lane-program-retirement-archival-s4` | A guard test fails when an active Spec's normative text depends on a retired module path outside an explicit exemption list; its first run reports remaining offenders as evidence and removes nothing. | material | `S1` |

## Decisions

- **D1 Move never delete.** Every archival action is `git mv`; the file content
  stays byte-identical except for the link rewrites D2 requires. Recovery is
  `git log -- <path>`.
- **D2 Archive homes.** Specs go to `docs/specs/archive/`, TaskIntent sidecars to
  `docs/plans/archive/`. `docs/proposals/` and `docs/initiatives/` have no archive
  directory, so both program documents move to the existing non-authority archive
  `docs/archives/` under `unified-lane-sessions.proposal.md` and
  `unified-lane-sessions.initiative.md`; the disambiguating rename prevents a
  basename collision in one directory.
- **D3 Relative links inside a moved file are rewritten; historical citations
  outside it are not.** `tests/stale-reference-ratchet.test.ts` resolves an
  archived Spec or Plan from its archive location, so a settled sidecar's
  historical citation stays byte-identical. Only the five Markdown links that a
  move actually breaks are rewritten: `docs/specs/archive/unified-lane-sessions.spec.md`
  `../proposals/unified-lane-sessions.md`, and in both `docs/archives/` documents
  the `../specs/unified-lane-sessions.spec.md` and
  `../initiatives/unified-lane-sessions.md` targets.
- **D4 Slice order.** `S1` runs before `S2` so the Specs already live at their
  archive paths when the citing sidecars move. `S2` does not wait for `S3`.
- **D5 `S3` retires, it does not re-scope.** `workflow-friction-simplification`
  `S3` recovers a single-task Lane, which no longer exists, so the Slice is
  recorded as retired by supersession (ADR 0043) with its acceptance rows
  `S3-AC1`, `S3-AC2`, `BR-SCN-3` and `BR-OUT-5` marked retired instead of
  rewritten into a different behavior. Its unsettled sidecar moves with it,
  because the Slice it implements no longer exists; this Spec's retirement record
  is the terminality signal, not a heuristic.
- **D6 `S4` observes before it enforces.** The guard's first run enumerates every
  active Spec whose normative text names a retired module path. That list is
  evidence for a follow-up task; this Spec archives only the artifacts named in
  `S1`–`S3` and never deletes a Spec to make the guard pass.

## Out of scope

- The 149 other settled-but-unarchived sidecars. Measured at HEAD: 254 of 264
  sidecars in `docs/plans/` have `.imm/audit/<task_id>/`, so terminality is
  already broad; sweeping them is a separate mechanical task.
- The active Specs that cite a retired path only as historical evidence (54 files
  match a naive scan). `S4` classifies them; it does not archive them.
- Any runtime, Kernel, Skill, package, or configuration change.
- Reimplementing or re-scoping the Lane model. ADR 0043 already decided it lives
  outside this repository.

## Verification

- `bun test tests/planning-artifact-archival.test.ts tests/stale-reference-ratchet.test.ts`
- `bun scripts/sync-dist-docs.ts --check`
- `git diff --check`
- Per Slice: the focused descriptor in its TaskIntent, plus `git status --porcelain`
  showing `R` entries rather than `D` + `A`.
