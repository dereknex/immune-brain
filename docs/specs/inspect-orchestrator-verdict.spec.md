# Orchestrator-Neutral Inspect Verdict, Commit Expectation, and Integration Contract

- **Status**: Candidate; no execution authority.
- **Task ID**: `inspect-orchestrator-verdict`
- **Source**: GitHub Issue #635, reframed by Brainstorm so that an external orchestrator can fully reuse Immune-Brain while both projects stay decoupled.
- **Design risk**: High — changes the versioned machine contract `assurance_kernel/inspect/v1` consumed by external processes, adds a CLI flag to `imm-kernel inspect`, edits `plugins/immune-brain/runtime/kernel/` (inner ring of `.imm/risk-floor.json`), and publishes a schema that external consumers pin.
- **Design views**: service/component interfaces, data flow.
- **Threat model and supported environment**: `imm-kernel inspect` reads local Git state, the worktree-local `.imm/state/kernel.sqlite`, and CLI arguments from a local orchestrator process under the developer's own Unix UID. The adversary is an in-session Agent whose unsettled or out-of-scope work must never project `verdict: "pass"`, and a caller passing malformed flag combinations. Supported environment: single-machine macOS and Linux with Bun, SQLite, UTF-8 JSON, SHA-1 or SHA-256 Git repositories. Inspect stays read-only.
- **Document language**: English (BASELINE Output Language Policy; chat replies stay Chinese).

---

## 1. Outcome

An external orchestrator decides what to do with a delegated worktree by reading one field, without owning a private classification table:

- `imm-kernel inspect [--task <task-id> [--run <run-id>]] [--base <ref>] [--expect run|commit] --json` adds top-level `expect` and `verdict` (`pass` | `rework` | `human_required`) to `assurance_kernel/inspect/v1`.
- `--expect commit` evaluates worktrees whose node produces commits without a Kernel Run (`slim`, `prune-docs`, `prune-tests`, `fix-pr`).
- A generated JSON Schema plus named example outputs let consumers write conformance tests without reading Immune-Brain source.
- One orchestrator-neutral reference explains the unattended lifecycle, the packaged Skill catalog, the `grant-worktree` launch precondition, and verdict handling.

Immune-Brain carries no orchestrator-specific adapter, recipe, schema, path, or name (ADR 0043 Decision 4). Orchestrator-side packaging lives in the orchestrator's own repository.

## 2. Discovery Evidence

- `plugins/immune-brain/runtime/kernel/inspect_projection.ts:533-699` `buildInspectDiagnostics` emits `unmet_reasons` and a `feedback` whose `status` is always `rework_required`, including for `unresolved_user_decision` (`:638`) and `base_not_ancestor`.
- `inspect_projection.ts:548-549` pushes `no_run` whenever a delegation lease is active or `--base` is given and no Run exists; commit-only Skills never create a Run (`plugins/immune-brain/dist/slim.md:206`, `plugins/immune-brain/dist/prune-docs.md:161`, `plugins/immune-brain/skills/registry.yaml` `fix-pr` boundary).
- `inspect_projection.ts:381-505` `evaluateBaseRiskFloorCoverage` reports `highest_risk` and `coverage_reason` (`no_settled_run`, `uncovered_base_changes`, `base_not_ancestor`, `dirty_working_tree`, `worktree_status_unreadable`, `base_coverage_diff_failed`, `invalid_base_ref`); an invalid floor projects `highest_risk: "critical"`.
- `plugins/immune-brain/runtime/commands/kernel_core.ts:256-470` `runInspect` assembles three projection shapes (idle/inactive, active claim, audit via `runInspectAudit`) and adds `terminal_proof_missing`, `terminal_proof_invalid`, `settled_proof_hash_mismatch`, `dirty_working_tree`, `worktree_status_unreadable` as extra reasons.
- `plugins/immune-brain/runtime/commands/kernel_command.ts:350-375` `parseInspectFlags`; usage strings at `kernel_command.ts:420`, `plugins/immune-brain/runtime/v4_runtime.ts:152,176,229`.
- `plugins/immune-brain/runtime/kernel/types.ts:107-115` `AssuranceObligation` includes `resolve_user_decision` and `revise_intent`.
- `docs/adr/0043-loop-daemon-freeze-and-extraction.md:37` Decision 4: orchestrator-neutral `imm-kernel --json` seam; no orchestrator-specific schema or adapter.
- `plugins/immune-brain/runtime/kernel/worktree_delegation.ts:40-53,286-330` refuse `grant-worktree` when any ancestor process is a known agent host (including `herdr`, `claude`, `pi`).
- `plugins/immune-brain/skills/registry.yaml` lists ten packaged Skills; `CHANGELOG.md:7` renamed `pr-review` to `review-changes` without alias; `CHANGELOG.md:144` keeps `revisit` only under `examples/standalone-skills/`.
- Prior art: `tests/inspect-machine-contract.test.ts` (CLI fixture repos, delegation seeding via `tests/fixtures/mutation-authority-test-seam`), `tests/kernel-inspect.test.ts`; generated-reference precedent `docs/agents/derived-files.json` entry `host-capability-reference` with `scripts/render-host-capability.ts --check`; `zod` 4.x (`package.json` devDependency) provides `z.toJSONSchema`.

## 3. Technical Design

### 3.1 Service / Component Interfaces

**CLI** (`kernel_command.ts` `parseInspectFlags`):

| Input | Result |
| --- | --- |
| `--expect run` or no `--expect` | `expect: "run"`; current reasons unchanged |
| `--expect commit` with `--base <ref>` and without `--task` | `expect: "commit"` |
| `--expect commit` without `--base` | exit 2 `invalid_command` |
| `--expect commit` with `--task` (audit target) | exit 2 `invalid_command` |
| `--expect` with a value other than `run`/`commit`, a missing value, or repeated `--expect` | exit 2 `invalid_command` |

**Output** (all three projection shapes, contract string unchanged): additive top-level `expect` and `verdict`. Existing fields keep their names, types, and run-mode values; `feedback.status` stays `rework_required` for v1 compatibility and `verdict` is the authoritative classification. Consumers must ignore unknown fields; v1 only grows additively.

**Classifier** (`inspect_projection.ts`, exported pure function `classifyInspectVerdict(reasons, nextObligation)`):

- no reasons and `nextObligation` not in {`resolve_user_decision`, `revise_intent`} → `pass`
- any reason in the human set, any reason not in either set (fail closed), or `nextObligation` in {`resolve_user_decision`, `revise_intent`} → `human_required`
- otherwise → `rework`

| Class | Reasons | Grounding |
| --- | --- | --- |
| `rework` | `no_run`, `unsettled_run`, `scope_drift`, `dirty_working_tree`, `qa_failed`, `reviewer_rejected`, `reviewer_missing`, `uncovered_base_changes` | BR-DEC-2: an Agent session can continue the work |
| `human_required` | `unresolved_user_decision`, `base_not_ancestor` | BR-DEC-2 |
| `human_required` | `invalid_base_ref`, `worktree_status_unreadable`, `base_coverage_diff_failed`, `independence_violation`, `terminal_proof_missing`, `terminal_proof_invalid`, `settled_proof_hash_mismatch`, `risk_floor_unsettled` | Delegated (D2): integrity, provenance, or authority faults an Agent cannot repair inside its own scope |

**Commit expectation** (`buildInspectDiagnostics` input `expect`):

- `no_run` is not pushed.
- `uncovered_base_changes` is replaced by `risk_floor_unsettled` when `risk_floor.highest_risk` is `material` or `critical` (including an invalid floor) and `covered_by_settled_proof` is false; routine-only or empty diffs push neither.
- All other reasons (dirty tree, base faults, an existing unsettled Run) are unchanged.

### 3.2 Data Flow

`parseInspectFlags` → `runInspect` (idle / active / audit) → `evaluateBaseRiskFloorCoverage` → `buildInspectDiagnostics({ expect, ... })` → merge extra reasons → `classifyInspectVerdict(unmet_reasons, next_obligation)` → JSON. Classification runs after the final reason merge in every shape so extra reasons from `runInspect` participate. Failure handling is unchanged: source failures still exit non-zero without a verdict.

**Schema generation**: `scripts/inspect-contract-schema.ts` owns a zod description of the consumer-facing v1 fields (`contract`, `expect`, `verdict`, `delegation`, `run`, `risk_floor`, `unmet_reasons`, `feedback`; other keys allowed). It writes `docs/reference/inspect-v1.schema.json` via `z.toJSONSchema`, `--check` fails on drift, and `docs/agents/derived-files.json` declares the output. `docs/reference/inspect-v1.examples.json` holds named examples (run pass, run rework, run human_required, commit pass, commit human_required) validated against the same zod schema.

### 3.3 Decisions

- **D1** (BR-DEC-1): no orchestrator name, adapter, recipe, or install flow in this repository; a test bans `takt`, `GateRequest`, `GateResponse`, `.takt/`, `Ed25519` in all new files.
- **D2** (delegated): classify integrity and provenance faults as `human_required` and unknown reasons fail closed, so a new reason added later can never silently project `rework` loops or `pass`.
- **D3** (delegated): keep the `assurance_kernel/inspect/v1` contract string; precedent is #634 extending v1 additively.
- **D4** (delegated): `--expect commit` requires `--base` because commit nodes are judged only by the `base..HEAD` diff; combining with `--task` is rejected because audit inspection is Run-bound.
- **D5** (BR-DEC-5): the reference states that an orchestrator must start outside agent hosts; trusted launch from an agent host is deferred (BR-DEFER-2).
- **D6** (delegated): the schema is generated from one zod source and checked through `derived-files.json`, following `host-capability-reference`; the reference doc and schema are not packaged into Host `dist/`.

## 4. User Scenarios

- **SCN-1** (automated → AC1) — Actor: orchestrator maintainer. Given: a delegated worktree whose Kernel Run is not settled. When: they run `imm-kernel inspect --base <ref> --json`. Then: stdout shows `"verdict": "rework"` with `unsettled_run` in `unmet_reasons`.
- **SCN-2** (automated → AC1) — Actor: orchestrator maintainer. Given: an active task with an open user decision. When: they run `imm-kernel inspect --json`. Then: stdout shows `"verdict": "human_required"`.
- **SCN-3** (automated → AC1) — Actor: orchestrator maintainer. Given: a branch with one routine-only cleanup commit and no Kernel Run. When: they run `imm-kernel inspect --base <ref> --expect commit --json`. Then: stdout shows `"verdict": "pass"`; the same command after a commit touching a `critical` floor path shows `"verdict": "human_required"` with `risk_floor_unsettled`.
- **SCN-4** (automated → AC2, AC3) — Actor: orchestrator maintainer. Given: the repository at this revision. When: they open `docs/reference/orchestrator-integration.md`. Then: they find the verdict handling table, the ten packaged Skills, the launch precondition, and links to the schema and examples files.

## 5. Acceptance, Agreed Seams, and Controls

- **AC1 — Verdict and commit expectation** (BR-DEC-2, BR-DEC-3; SCN-1..3). Seam: `tests/inspect-machine-contract.test.ts` (real `bin/imm-kernel` in fixture repos) plus a table test of the exported classifier in the same file.
  - Positive: settled covered run → `pass`; unsettled run → `rework`; open user decision → `human_required`; routine commit with `--expect commit` → `pass`; every CLI output in the file parses with the schema from `scripts/inspect-contract-schema.ts`.
  - Negative: `base_not_ancestor` → `human_required`; `critical` floor commit under `--expect commit` → `human_required` with `risk_floor_unsettled`; dirty tree under `--expect commit` → `rework`; unknown reason string → `human_required`; `next_obligation: "revise_intent"` with no reasons → `human_required`; `--expect commit` without `--base`, `--expect commit --task <id>`, `--expect bogus`, repeated `--expect` → exit 2 `invalid_command`.
  - Bound: run-mode `unmet_reasons` for the existing fixture scenarios are unchanged and `expect` defaults to `run`; inspect still creates no `.imm/state`.
- **AC2 — Schema and examples** (BR-DEC-4). Seam: `tests/orchestrator-integration-contract.test.ts`.
  - Positive: `bun scripts/inspect-contract-schema.ts --check` exits 0; each named example parses and its `verdict` equals its declared name.
  - Negative: an example with `verdict` removed, and one with `verdict: "unknown"`, fail to parse.
  - Bound: the committed schema declares `verdict` and `expect` as required enums with exactly the documented values.
- **AC3 — Orchestrator-neutral integration reference** (BR-REQ-1, BR-DEC-1, BR-DEC-4, BR-DEC-5, BR-OUT-3; SCN-4). Seam: `tests/orchestrator-integration-contract.test.ts`.
  - Positive: the reference names every Skill in `plugins/immune-brain/skills/registry.yaml`, every verdict value, both `--expect` values, and `imm-kernel grant-worktree --unattended` with its agent-host launch precondition.
  - Negative: the reference does not name `pr-review` or `revisit` as a catalog Skill; the reference, schema, examples, and generator contain none of `takt`, `GateRequest`, `GateResponse`, `.takt/`, `Ed25519` (case-insensitive).
- **AC4 — Host bundle parity**. Seam: `tests/claude-host-package.test.ts`, `tests/antigravity-host-package.test.ts`, `tests/derived-files.test.ts`. Generated Claude and Antigravity bundles and the new derived schema entry have zero drift.

## 6. Devil's Advocate Audit

- **Rollback resilience**: all changes are additive. Reverting the commit removes two fields, one flag, and new docs; v1 consumers that ignore unknown fields keep working. No persisted state or migration is involved.
- **Verification vanity**: every verdict branch is pinned by a real CLI fixture or by the classifier table, including fail-closed unknown reasons; schema conformance is checked against real CLI outputs, not just hand-written examples, so drift between runtime and schema fails AC1.
- **Spec dilution**: AC3 derives the Skill list from `registry.yaml` rather than a copied list, so a future rename breaks the test instead of the doc. Orchestrator-side recipe and gate are explicitly out (BR-OUT-1) and are not silently substituted by these neutral deliverables.

## 7. Brainstorm Trace

| ID | Item | Mapping |
| --- | --- | --- |
| BR-REQ-1 | An external orchestrator fully reuses Immune-Brain capabilities while the two projects stay decoupled | AC1–AC3 |
| BR-DEC-1 | No orchestrator adapter, recipe, schema, path, or name in this repository (ADR 0043 Decision 4) | D1; AC3 |
| BR-DEC-2 | `verdict`: QA failure, scope drift, Reviewer rejection, unsettled run → `rework`; `unresolved_user_decision`, high-risk exceptions, `base_not_ancestor` → `human_required` | §3.1; AC1 |
| BR-DEC-3 | `--expect commit`: no Run required; `material`/`critical` without settled proof → `human_required`, else `pass` | §3.1; AC1 |
| BR-DEC-4 | Deliverables: verdict + expect, JSON Schema + examples, neutral integration reference with ten packaged Skills | AC1–AC3 |
| BR-DEC-5 | Reference states the launch-outside-agent-hosts precondition for `grant-worktree` | D5; AC3 |
| BR-DEFER-1 | Commit-only Skills creating Kernel Runs | Deferred; separate proposal |
| BR-DEFER-2 | Trusted orchestrator launch from an agent host | Deferred; security-boundary change |
| BR-OUT-1 | Orchestrator recipe, gate script, leader instructions, presets, install/update flow | Out; orchestrator repository |
| BR-OUT-2 | Rewriting GitHub Issue #635 | Out of this TaskIntent; user-performed remote write |
| BR-OUT-3 | `revisit` (not packaged) and `pr-review` (retired) in the catalog | Out; AC3 negative |
