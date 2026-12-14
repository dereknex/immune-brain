# Immune-Brain

Lifecycle skills for agentic engineering: planning, execution, review, QA, and
learning capture, backed by a deterministic TypeScript workflow runtime.

Each of the ten packaged Skills is a compact `skills/<name>/SKILL.md`
trigger shim that loads its full instructions from `dist/<name>.md` only on
invocation. Execution, review, QA, and learning capabilities remain internal
runtime roles or tools, while `clarify`, `fix-pr`, `review-changes`, `prune-docs`,
`slim`, `prune-tests`, `design-review`, and `propose-issue` are standalone host-native entries;
Loop's internal repair and review roles stay private. The Immune-Brain
workflow-health guide (`revisit`) lives separately under
`examples/standalone-skills/` outside the runtime package.
Shared rules live in [`BASELINE.md`](BASELINE.md); current workflow behavior
lives in the focused modules under [`runtime/`](runtime/), including the Kernel
authority in `runtime/kernel/` and the assurance coordinator in
`runtime/assurance/`. The Code Quality Guard reference documents
correctness invariants and evidence-based Review boundaries for implementation
and repair roles; it is not a QA or style-only gate.

## Public Skill surface

The package exposes ten Skills: two Managed Path entries (`draw-up` and
`drive`) and eight standalone host-native tools (`clarify`, `fix-pr`,
`review-changes`, `prune-docs`, `slim`, `prune-tests`, `design-review`, and
`propose-issue`).
Standalone tools never create or mutate Managed authority and preserve any
active `drive` owner. Internal roles are dispatched by the runtime through
packaged prompts under `dist/role-prompts/` (including `authority-review.md`);
Skill loading never discovers them. Skills use the project's existing files and
create only the artifacts the user explicitly requested.

Managed Path starts only from explicit `draw-up` or `drive` entry; ordinary
host input and the eight standalone Skills stay host-native and are not
classified by natural-language routing. `draw-up` also starts on the user's
request for a Spec, Plan, TaskIntent, or inline requirement clarification, by
slash command or in natural language; `drive` starts only from a literal-user
entry.

- An active Assurance projection remains authoritative and resumes only when the user explicitly enters `drive`.
- `draw-up` resolves material ambiguity inline and plans repository changes on the user's request.
- `drive` consumes validated plans and active task recovery; Planner artifacts remain candidates for later literal-user Enrollment in the current Host's native gate.
- Fast-Track compresses Managed Path without bypassing TaskIntent scope, Enrollment, QA, Review, authorization, or completion.
- A single-task `drive` enrolls in place in the current worktree through the Host's native confirmation; the unattended batch and its Lanes are retired (ADR 0043 Slice 3), so a multi-task Initiative runs one Child `drive` at a time. See [Execution Loop](dist/drive.md#execution-loop).

```mermaid
flowchart LR
  request[request] --> explicit{explicit Managed Skill?}
  explicit -->|yes| skill[draw-up / drive]
  explicit -->|no| host[host-native]
  owner[active Assurance owner] --> loop[drive recovery]
  skill --> native[Current Host native Enrollment]
  native --> loop
```

## Managed lifecycle

The role-separated workflow below applies only after Managed routing. Advisory
roles attach to this line but never own it.

```mermaid
flowchart LR
  loop[drive] --> executor[internal executor]
  executor -->|evidence| qa[internal QA]
  qa -->|pass| review[internal Review]
  qa -->|rework| executor
  review -->|follow-up| executor
  review -->|pass| done[completion]
```

### Project-owned verification

Immune-Brain executes project-defined verification commands from a frozen Git
delivery tree. The verification contract names an executable, literal arguments,
working directory, resource bounds, and an optional preparation command. It does
not select a language, package manager, or test framework. Projects may reuse
their existing tracked scripts or host tools; adding an ecosystem does not
require an Immune-Brain adapter.

Preparation and checks run in the task's working directory with the host
environment. Tracked content inside the task's scope must equal the frozen
snapshot before and after every command; untracked and ignored output is the
user's environment. Missing tools and preparation or
integrity failures block QA separately from acceptance failures. Local process
execution is not a malicious-code sandbox and does not prove that transitive
tools or external services are reproducible.

New and revised TaskIntents use
`assurance_kernel/verification_descriptor/v2`. Version 1 descriptors remain
readable as historical TaskRecord data but must be explicitly revised before
execution; no prior QA result is inferred during migration.

Managed invariants (see `BASELINE.md`):

- One active step at a time; edits only inside the activated step boundary.
- Evidence is recorded before closure; QA (`pass` / `rework` / `replan`) is the
  only closure authority.
- Advisory roles never implement; execution roles never close QA.
- Scope changes return to `draw-up`.

### Authority store

Kernel authority is one SQLite database per worktree at `.imm/state/kernel.sqlite`,
opened under a store lock. Enrollment, freeze, QA, Review, settlement and audit
export are single transactions over a run row, and Git keeps sole ownership of
code identity. Settled terminal evidence stays tracked under
`.imm/audit/<task-id>/`; the database, its WAL/SHM siblings and backups stay
Git-ignored.

A workspace still carrying the retired `.imm/state/*.json` file store is diagnosed
rather than migrated automatically: the explicit migration refuses to run with an
active task or recoverable batch, imports raw historical facts into a temporary
database, verifies identities and digests, and publishes atomically. Rolling back
after new writes means forward repair or a designed recovery — never overwriting
the database with an older backup. The read-only `bin/imm-kernel audit --legacy`
projection is the only remaining reader of historical v3 artifacts and is removed
in the next major release.

## Skill roles

<!-- GENERATED: skill-registry-role-map -->
### Registry-derived role map

| Entry | Role | Boundary |
| ------- | ---- | -------- |
| `clarify` | brainstorm; framing; canonical | Problem framing only; no implementation or QA closure. |
| `draw-up` | plan; authority; canonical | Owns plan creation and revision; no executor edits. |
| `drive` | coordinate; coordinator; canonical | Coordinate the validated plan through execution, review, and settlement; no planning bypass. |
| `fix-pr` | execute; repair; canonical | Repair one GitHub PR directly; no Managed authority mutation or scope expansion. |
| `review-changes` | reviewer; discovery; canonical | Read-only review of one change target (a GitHub PR, local uncommitted changes, or a revision range) with verified blocking findings; automatic GitHub review feedback posting for the PR target only, unless local-only is requested; no worktree, index, ref, or branch edits or Managed authority mutation. |
| `prune-docs` | execute; repair; canonical | Prune stale current documentation after explicit manifest approval; no Managed authority mutation or authority-artifact deletion. |
| `slim` | execute; repair; canonical | Minimize tracked agent-instruction context after explicit manifest approval; no Managed authority mutation, contract installation, or reference-document creation. |
| `prune-tests` | execute; repair; canonical | Audit and prune redundant tests after explicit manifest approval; no Managed authority mutation, production-source change, or assertion weakening. |
| `design-review` | reviewer; discovery; canonical | Read-only UI/UX and design-contract critique across code, diffs, screenshots, live pages, and DESIGN.md. No source edits or Managed Path mutation. |
| `propose-issue` | brainstorm; framing; canonical | Clarify vague requirements or discussion into a goal-focused GitHub issue proposal after checking existing issues; no concrete technical design, code edits, or Managed authority mutation. |
<!-- END GENERATED: skill-registry-role-map -->

The authoritative public role manifest is [`skills/registry.yaml`](skills/registry.yaml).
It contains the ten user-facing Skill entries; internal role authority
and transitions live in the runtime bridge.

## Review gates

Whether a change needs independent Review is decided by the task's risk:
`routine` work stops at deterministic QA, while `material` and `critical` work
also requires one independent Review. The Kernel freezes the artifacts, and
`advance_assurance` returns the exact `agent_params` of one snapshot-bound
reviewer (`imm-code-review`; UI surfaces use the `imm-ui-review` role) — the
runtime is the single source of truth, and `drive` dispatches that envelope
verbatim. A verdict is bound to the frozen `snapshot_digest`, so any later
change to the task's tracked content invalidates it and requires a fresh QA
round before another Review.

## CLI runtime

`bin/imm-kernel` shells into the single v4-only CLI entrypoint
`runtime/v4_runtime.ts` via Bun (`imm-plan`, `imm-session`, `imm-tracker`, and
`imm-pr-diag` are retired as top-level bins; `imm-pr-diag` is internalized under
`skills/fix-pr/scripts/imm-pr-diag`). Common subcommands:

| Command | Purpose |
| --------- | --------- |
| `bin/imm-kernel intent author/validate` | Author or validate host-neutral TaskIntent drafts (sole new-managed-work surface). |
| `bin/imm-kernel status --json` | Read-only layout and claim status. |
| `bin/imm-kernel inspect --json` | Read-only Inspect Projection of current Kernel facts. |
| `bin/imm-kernel routing-status --json` | Read-only Git-owned routing-policy projection. |
| `bin/imm-kernel session <verb>` | Supervised Session Port CLI for Herdr Review/Verification sessions. |
| `bin/imm-kernel tracker publish-initiative` | Opt-in, one-way GitHub Issue projection; never grants Kernel authority. |
| `bin/imm-kernel stats [--json]` | Committed `.imm/audit/` and local SQLite terminal metrics. |
| `bin/imm-kernel audit --legacy` | Explicit read-only legacy audit projection. |

The eight retired v3 mutating command names and their `bin/` wrappers are fully
removed, so invoking one now returns the generic
`Unknown Immune-Brain v4 command` response instead of a per-command diagnostic.

Current Managed execution
runs through the Pi host extension or the Claude Code plugin and `runtime/kernel`:
TaskRecord v4 is the current production workflow authority (lifecycle,
artifact_state, and a single `attestations[]` collection). v3 records are
read-only and must be drained by the prior runtime before v4 workflows take
over; new enrollments write v4 only. `workspace_transaction/v2` remains the
recoverable persistence envelope; its version identifies the transaction wire
format, not the TaskRecord schema.

Active TaskRecord v2 owners are upgraded once, only when their backend claim,
workspace ownership, record snapshot, and Git-tracked TaskIntent sidecar agree.
Terminal v2 records remain read-only historical evidence. Every risk tier runs
host-attested deterministic QA; `material` and `critical` add native Review,
then settle without a generic final confirmation. User authority is reserved
for unresolved decisions, explicit stop, and breaking Intent revisions;
proven stale claims repair deterministically without user interaction.

On Pi, an explicit task-stop request uses
`imm_kernel_canary({ task_id, action: { op: "request_stop" } })` and one native
confirmation. Successful Kernel settlement preserves implementation files and
releases the claim. Dialog or Tool cancellation is not task termination. A busy
invocation must finish or be cancelled with existing Host controls first;
`request_stop` does not force-kill QA. `request_authorization` remains reserved
for unresolved decisions and for the exception rework cases Kernel pauses on
(a recurring security boundary, or an exhausted rework budget); ordinary rework
and ordinary completion settle without a new user gate.

On Claude Code, privileged operations use server-initiated MCP
`elicitation/create` after preparation has produced the exact revision, content
hash, and binding digest. Claude Code `2.1.236` is the minimum version verified
against this transport. Permission modes and Tool allowlists are
non-authoritative: only the matching response on the same MCP connection can
produce a one-shot confirmation. Failure remains in the current Host and reports
one recovery action; there is no Pi, cross-worktree, or unmanaged fallback.

## Development

Tests are Bun contract tests. Run the immune-brain suite from this directory:

```bash
bun test tests/
```

Broader `drive` and Kernel contract tests live in the repo-root `tests/` directory. Consistency guards (`plugins/immune-brain/tests/skill-registry-consistency.test.ts`, `plugins/immune-brain/tests/host-manifest-consistency.test.ts`) keep the registry, skill shims, `dist` files, and host manifests aligned.
