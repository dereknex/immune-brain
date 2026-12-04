# Spec: Hotspot and Commit-Noise Reduction

- **Initiative**: `hotspot-noise-reduction` ([carrier](../initiatives/hotspot-noise-reduction.md))
- **Design risk**: `High` (S1 edits `.github/workflows/ci.yml` and the Antigravity generator; S8 refactors `plugins/immune-brain/runtime/kernel/storage.ts`; both are in the `critical` ring of `.imm/risk-floor.json`)
- **Design views**: Service/component interfaces, Data flow
- **Diagram decision**: `not_required`
- **Diagram reason**: Each Slice is either a release-pipeline toggle, a file move, or a behavior-preserving module split; no new runtime flow or state transition is introduced.
- **Threat model and supported environment**: None beyond the repository's own tooling. All inputs are tracked repository files and local Git/SQLite state on a macOS/Linux developer workstation or the GitHub Actions Ubuntu runner (Bun runtime, Git >= 2.29, UTF-8 NFC paths). No external or untrusted input is parsed.
- **Output language**: English.

---

## Outcome and Slice Horizon

Upstream request (user, 2026-12-04): **U-1** six runtime modules exceed 1,000 lines; **U-2** every runtime/doc change is committed twice because `plugins/immune-brain-antigravity/` is a fully tracked mirror (one 2-file change produced an 18-file commit); **U-3** `docs/plans/` (270 entries, 5.2 MB) and `docs/specs/` (141 entries, 5.2 MB) are not archived; **U-4** `.imm/audit/` holds 454 tracked task directories (12 MB).

Confirmed clarification choices: **CL-1** keep the mirror tracked but refresh it only in the changesets release ("Version Packages") commit; per-PR CI drift checking moves to release time only; stable fast-forward and install paths stay unchanged; pre-release trials use `immune-brain@next`. **CL-2** archive `docs/plans`/`docs/specs` under the existing signal-based retention policy (`git mv` into `archive/`, never delete). **CL-3** keep `.imm/audit/` frozen; no change. **CL-4** split all six modules so every resulting file is at most 1,000 lines with unchanged public exports and behavior; `kernel/storage.ts` runs last as a separately driven `critical` Slice.

| Slice | Task ID | Risk | Blocked by | Result | Remaining gap after it |
| --- | --- | --- | --- | --- | --- |
| S1 (U-2, CL-1) | `hotspot-noise-reduction-s1-release-only-mirror` | critical | - | Ordinary PRs no longer regenerate or check the Antigravity mirror; release-time generate also refreshes the mirror's declared outputs. | U-1, U-3 |
| S2 (U-3, CL-2) | `hotspot-noise-reduction-s2-archive-planning` | material | S1 | Terminal sidecars and Specs move to `archive/`; top level keeps only live artifacts. | U-1 |
| S3 (U-1, CL-4) | `hotspot-noise-reduction-s3-split-issue-tracker` | routine | S1 | `github_issue_tracker.ts` split. | remaining five modules |
| S4 (U-1, CL-4) | `hotspot-noise-reduction-s4-split-kernel-command` | routine | S1 | `commands/kernel.ts` split. | four modules |
| S5 (U-1, CL-4) | `hotspot-noise-reduction-s5-split-coordinator` | material | S1 | `assurance/coordinator.ts` split. | three modules |
| S6 (U-1, CL-4) | `hotspot-noise-reduction-s6-split-host-runtime` | material | S1 | `host-core/runtime.ts` split. | two modules |
| S7 (U-1, CL-4) | `hotspot-noise-reduction-s7-split-pi-canary-work` | material | S1 | `.pi-extension/imm-canary-work.ts` split. | `kernel/storage.ts` |
| S8 (U-1, CL-4) | `hotspot-noise-reduction-s8-split-kernel-storage` | critical | S1 | `kernel/storage.ts` split. | none |

U-4 is resolved by CL-3 as an explicit no-change decision; it has no Slice. Byte size of `docs/plans`/`docs/specs` is not reduced by CL-2 (files move, they are not deleted); the outcome is top-level count, not bytes.

## Discovery Evidence

Repository evidence inspected at `ef0eb304bfe`.

- Mirror coupling: `.github/workflows/ci.yml:49-50` runs `bun scripts/build-antigravity-plugin.ts --check` on every PR; `package.json` `changeset:version` already regenerates the mirror and `verify:release` (run by `changeset:publish`) already checks it. `scripts/build-antigravity-plugin.ts:213-230` (`buildAntigravityPlugin`) writes the artifact but never updates `docs/agents/derived-files.json`; `checkAntigravityPlugin` (`:272-287`) fails on `antigravityDeclarationDrift`. Without a generator fix, the first release after a Slice that adds a runtime file would fail `verify:release`.
- Tests that read mirror bytes and would fail against a stale mirror: `tests/ceremony-trim-contract.test.ts:26`, `tests/technical-design-conformance-contract.test.ts:241-248`, `tests/pi-subagent-dispatch-observability-contract.test.ts:97-103`, `tests/layering-rules-contract.test.ts:9`, `tests/claude-host-package.test.ts:537-540`; `tests/antigravity-host-package.test.ts:569` pins the CI step. Executing the committed mirror bundle (`antigravity-host-package.test.ts:462`) remains valid against a stale but self-consistent mirror.
- Prose stating per-PR mirror freshness: `CONTEXT.md` (Architecture Map, Antigravity package bullet), `docs/reference/layering-rules.md:33` and its synced copy `plugins/immune-brain/dist/docs/reference/layering-rules.md`, `README.md:103,111,739`, `docs/README.zh-CN.md:102,110,742`, `plugins/immune-brain-antigravity/README.md:25` (canonical, hand-maintained).
- Risk floor (`.imm/risk-floor.json`): `critical` covers `.github/workflows` and `plugins/immune-brain/runtime/kernel`; `material` covers `runtime/assurance`, `runtime/host-core`, `.pi-extension`, and changed `docs/plans`/`docs/specs`.
- Retention policy: `docs/reference/planning-artifact-retention.md` (signals S1 filename and S2 citation for Specs; terminal TaskRecord or implementing commit for sidecars; I1-I4 invariants). It still names the retired `.imm/tasks/<task-id>.json` record; the current authority is `.imm/state/kernel.sqlite`. At `ef0eb304bfe` the estimate is ~266 terminal sidecars and ~62 terminal Specs; 3 sidecars and 26 Specs are referenced by path from `tests/`.
- Packaging: `package.json` `files` lists `plugins/immune-brain/runtime/github_issue_tracker.ts` and `plugins/immune-brain/runtime/commands/kernel.ts` individually, so split siblings of those two must be added; directory entries already cover `runtime/assurance`, `runtime/host-core`, `runtime/kernel`, and `.pi-extension`.
- `tests/pi-canary-package-boundary.test.ts:147-150` pins the exact production importers of `enrollTask` to `runtime/commands/kernel.ts` and `runtime/host-core/runtime.ts`.
- `plugins/immune-brain/.pi-extension/package.json` lists only `./imm-canary-work.ts` as a Pi extension factory, so flat helper siblings are not loaded as extensions.
- Claude MCP bundle `plugins/immune-brain/dist/claude/mcp-server.mjs` is a declared derived output checked by `bun scripts/build-claude-plugin.ts --check`.
- Line counts at `ef0eb304bfe`: `github_issue_tracker.ts` 3,204; `assurance/coordinator.ts` 2,242; `commands/kernel.ts` 2,030; `kernel/storage.ts` 1,981; `.pi-extension/imm-canary-work.ts` 1,766; `host-core/runtime.ts` 1,552; existing `kernel/storage_paths.ts` 873 and `kernel/storage_layout_migration.ts` 274.

## Technical Design

### Service and Component Interfaces

- `buildAntigravityPlugin(root)` (S1) gains one responsibility: after writing the artifact it rewrites only the `antigravity-plugin-artifact` entry's `outputs` in `docs/agents/derived-files.json` to the sorted generated inventory, leaving every other entry and key byte-stable. `checkAntigravityPlugin` and `--check` are unchanged.
- Split facades (S3-S8): the original file path stays the module every existing importer uses and re-exports every symbol it exports today; implementation moves to flat prefixed siblings in the same directory.

### Data Flow

Release flow after S1: changeset PR → `changeset:version` (regenerates mirror and its declared outputs) → Version Packages commit → `changeset:publish` → `verify:release` (`--check` passes) → npm `@next` → `release:promote` fast-forwards `stable`. Between releases, `main` carries the mirror from the last release commit.

### D1 (U-2, CL-1) — Release-only mirror refresh (S1)

1. Remove the "Check the built Antigravity plugin is in sync" step from `.github/workflows/ci.yml`; keep `build-antigravity-plugin.ts --check` in `verify:release` and the generator in `changeset:version`. `scripts/release-promote.ts`, `release.yml` and `promote.yml` are not modified.
2. `buildAntigravityPlugin` refreshes the declared outputs (interface above).
3. Tests in Discovery Evidence that compare mirror bytes with canonical sources compare the canonical sources (`plugins/immune-brain/dist/`, `docs/reference/`) instead; `tests/antigravity-host-package.test.ts` asserts `ci.yml` does **not** contain the per-PR check while `verify:release` and `changeset:version` still do.
4. Docs state that the mirror is refreshed only by release commits, `main` may lag the canonical source between releases, and pre-release trials install from `immune-brain@next` (the "check out `main`" pre-release path is removed).
5. A changeset records the release-process change.

### D2 (U-3, CL-2) — Archive terminal planning artifacts (S2)

1. Apply `docs/reference/planning-artifact-retention.md` signals over the current corpus; for sidecars use the SQLite TaskRecord in `.imm/state/kernel.sqlite` (terminal = `done`/`stopped`) or, with no record, the implementing-commit signal.
2. Exempt and leave in place: every artifact of this Initiative (`docs/specs/hotspot-noise-reduction.spec.md` and `docs/plans/hotspot-noise-reduction-*.intent.json`); any TaskIntent whose TaskRecord is non-terminal; canary `.intent.json` fixtures; routing-policy files; Named Exemptions; any artifact referenced by path from `tests/` or `scripts/` unless that reference is updated in the same change; the undetermined set `U`.
3. Every move is a byte-preserving `git mv` (I1); inbound links are rewritten (I2) and `scripts/detect-stale-refs.ts` reports nothing beyond `scripts/stale-reference-baseline.json`; counts and the `.imm/tasks` reference in the retention doc and its tests are updated. `.imm/audit/` is untouched (CL-3).

### D3-D8 (U-1, CL-4) — Behavior-preserving module splits (S3-S8)

Shared rules for every split Slice:

1. The original path remains a facade that keeps every current export name (runtime values and types) and any `import.meta.main` entry behavior; importers outside the split are not edited except where a test pins a module path.
2. New modules are flat siblings named `<original-basename>_<part>.ts` (S7: `imm-canary-work-<part>.ts`), each at most 1,000 lines, as is the facade.
3. No behavior, error text, or ordering change; no new dependency edge that `tests/runtime-layering-boundary.test.ts` rejects; no import cycle through the facade.
4. S3 adds `plugins/immune-brain/runtime/github_issue_tracker_*.ts` and S4 adds `plugins/immune-brain/runtime/commands/kernel_*.ts` to `package.json` `files`.
5. If `enrollTask` moves out of `commands/kernel.ts` (S4) or `host-core/runtime.ts` (S6), `tests/pi-canary-package-boundary.test.ts` is updated to the new importer path; the single-entry invariant is kept.
6. When the split changes `plugins/immune-brain/dist/claude/mcp-server.mjs`, it is regenerated with `bun scripts/build-claude-plugin.ts`. The Antigravity mirror is not regenerated (D1).
7. Each runtime Slice adds a `patch` changeset.

## User Scenarios

- **SCN-1** (S1, automated → `S1-AC1`, `S1-AC2`): Actor: a contributor. Given a PR that edits only canonical runtime or dist sources, When CI runs, Then no Antigravity mirror sync is required and the focused mirror-reading tests pass against the unchanged mirror.
- **SCN-2** (S2, automated → `S2-AC1`, `S2-AC2`): Actor: a maintainer. Given the planning directories, When they list `docs/plans` and `docs/specs`, Then the top level holds only live artifacts and no link is left dangling.
- S3-S8: `no user-visible change` — pure internal refactors with identical exports and behavior.

## Acceptance, Agreed Seams, and Controls

- **S1**: AC1 CI pin (`tests/antigravity-host-package.test.ts`: positive = `verify:release`/`changeset:version` contain the check; negative = `ci.yml` does not). AC2 stale-tolerant tests (`ceremony-trim`, `technical-design-conformance`, `pi-subagent-dispatch-observability`, `layering-rules`, `claude-host-package` contracts read canonical sources). AC3 generator declaration refresh on the existing fixture tree in `tests/antigravity-host-package.test.ts` (positive: a new runtime file in the fixture → generate → `--check` passes; negative: generating leaves non-Antigravity entries byte-identical; bound: an outputs-only change is the sole diff to `derived-files.json`). AC4 `bun run typecheck` plus `bun scripts/sync-dist-docs.ts --check`.
- **S2**: AC1 retention tests (`retention-policy-consistency`, `planning-artifact-archival`, `stale-reference-ratchet`). AC2 top-level bound: at most 40 files directly under `docs/plans` and at most 95 `*.spec.md` directly under `docs/specs`, while every `hotspot-noise-reduction` artifact is still at the top level (negative control).
- **S3-S8**: AC1 size bound over the facade and the prefixed siblings (fails if no sibling exists). AC2 the module's focused behavioral tests. AC3 `bun run typecheck` plus `bun scripts/build-claude-plugin.ts --check` (S3/S4 also `npm pack --dry-run` listing a sibling; S7 omits the Claude bundle check).

## Devil's Advocate Audit

- *Stale mirror on `main` misleads users who install from a `main` checkout.* Mitigated by D1.4 doc changes; `stable` always points at a release commit whose mirror is fresh.
- *Release breaks because generate leaves declarations stale.* D1.2 plus S1-AC3 close this; `verify:release` still fails closed if they diverge.
- *Archiving a still-live artifact.* D2.2 exempts non-terminal TaskRecords and this Initiative; `U` is never guessed; moves are reversible `git mv`.
- *Splits silently change exports.* Facade rule D3-D8.1, `bun run typecheck` over every importer, and unchanged focused tests; `npm pack` check guards the package whitelist.
- *Kernel storage split corrupts authority.* S8 is `critical`, runs last, alone, with durability and migration tests.
