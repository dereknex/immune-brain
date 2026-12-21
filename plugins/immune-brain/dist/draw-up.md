---
name: draw-up
description: Use when the user asks for an Immune-Brain Spec, Plan, or TaskIntent for a repository change.
---

# Immune-Brain: Draw Up

This skill adheres to the **[BASELINE.md](BASELINE.md)**.

## Managed Request Routing

`draw-up` starts on the user's request for a Spec, Plan, or TaskIntent for a
repository change, by slash command or in natural language. A request that asks
for none of these stays host-native, and `drive` starts only from a
literal-user entry. A model-entered Planner leaves the session's run entry
unchanged; a literal `draw-up` entry ends it.
An active Assurance projection remains authoritative and is resumed only through
an explicit `drive` entry; Planner entry owns planning only.

Planner output remains non-authoritative. Planner creates or validates a
candidate Spec/TaskIntent and never invokes the native Enrollment gate;
only that gate grants execution authority, and it opens only as the first step
of a literal-user `drive` entry. Every Planner request stops after returning
the validated planning artifacts, including a request that also asks for
execution: report the candidate and name a literal-user `drive` entry as the
only next step. A design confirmation, a generic continuation, or a request to
start Enrollment received inside the Planner is not an `drive` entry and
opens no gate. Literal-user confirmation in the current Host's
native gate remains the authority boundary. Fast-Track may compress the same phases but
cannot bypass that boundary, QA, Review, authorization, or completion.

## Clarification supplement

Planner owns proportionate inline clarification: resolve repository facts and
ordinary delegated technical choices directly, and ask only material unresolved
user-owned decisions. When the user supplies an optional upstream Brainstorm or
clarification manifest (`BR-*`), consume it as closed-world framing and do not
repeat, reopen, or rewrite confirmed decisions. Consult relevant ADRs and
rejected Learnings only when an architectural decision, known historical
constraint, or conflict with the existing design makes them relevant. Reuse
existing evidence; absent history is not a planning blocker.

For a clear request with no unresolved material decisions, use the zero-question
fast path without seeding an artificial interview. Otherwise classify each
unresolved node inline as:
- **Repository fact**: resolve with bounded, on-demand read-only evidence (or
  record a blocked fact without turning it into a user preference);
- **Delegated technical choice** (component boundaries, internal interfaces,
  failure behavior, compatibility, migration, recovery and rollback,
  Verification, execution slices, dependencies, scope, and delivery risk):
  resolve using existing conventions, reversible local probes, or recorded
  decisions unless it changes the goal, scope, observable behavior,
  compatibility, risk acceptance, or a protected effect;
- **Material user-owned decision**: ask every independent question on the
  currently unblocked frontier together, numbered with grounded options, one
  recommended answer and reason, accepting bulk approval with explicit
  exceptions. Hold downstream questions until prerequisites are decided, and
  persist only settled decisions in the Spec and TaskIntent.

When concrete new evidence exposes an omission, repository conflict, or
invalidated assumption, ask the focused decision delta inline, cite any
provided `BR-*` item and new evidence when available, and preserve all
unaffected decisions. Resolve both local deltas and multi-branch goal or Scope
changes inline with the user before writing or freezing candidates.

Before handoff, run one handoff completeness check over the closed-world
manifest: map every upstream item and every required phase exactly once, report
each Slice's closable result plus the remaining gap, and confirm the complete
confirmed outcome and its phases are actually delivered. Upstream items close as
covered, decisioned, deferred, or out with a reason; a required phase is the
confirmed outcome itself, so it must be delivered rather than closed out with a
reason. A reason excuses an upstream item, never a still-required phase: dropping
one is the silent narrowing this check exists to catch, and a genuine scope
reduction is a user decision clarified inline with the user, which changes what
was required. The check fails, and the candidate is not handoff-ready, when a
required phase or upstream item has no mapping, or when the plan conserves a
smaller deliverable than the confirmed outcome. An outcome-narrowing
substitution is such a failure: a confirmed full integration presented as one
pairwise CLI, or a `prototype first` dependency presented as `prototype only`.
Both are conservation failures, not scope decisions, and the checker rejects
them instead of accepting the reduced deliverable. Coverage is independent of
question count, so a clear request and an already-confirmed decision still pass
the same check without acquiring an extra confirmation.

Present an unchanged result summary as a non-blocking correction window and do
not ask the user to reconfirm existing decisions. If the summary itself
introduces or changes a user decision, confirm only that decision delta before
finalizing.

## Kernel TaskIntent Routing

The following Kernel contract applies after this route selects Planner. Eligible
read-only work remains host-native; file count and local verifier count do not
create Managed authority. Do not create a planning artifact merely to record
that a non-mutating request was classified outside Managed.

Before producing a new managed planning artifact, resolve the canonical CLI
wrapper from the declared Skill location: `../../bin/imm-kernel`. Invoke
`imm-kernel routing-status --json` and every Kernel command below through that
resolved wrapper. Do not assume the bare command is available on shell `PATH`.
Then route deterministically:

When `intent author` reports `layout_migration_required`, run the resolved
`imm-kernel migrate --storage-layout` wrapper yourself and retry authoring after
its `ready` result, without interrupting the user. A pending migration diff is
committed automatically. On a Git failure, repair the reported precondition
and retry; `recovery_required`, `migration_blocked_active` and `invalid` remain
blocking layout conditions.

- an active Kernel claim remains with `drive` for foreground Kernel Tool
  coordination, except a Loop-requested revision follows Enrolled Intent Revision
  below to prepare a non-authoritative proposal for that same owner;
- an active or otherwise nonterminal v3 Plan remains on its existing v3 route;
- no routing policy on an otherwise unowned workspace triggers automatic policy
  activation below before producing any planning artifact;
- a valid `kernel_task_intent` retirement policy produces one TaskIntent draft
  through the current Host's explicit `draw-up`;
- an invalid, unreadable, untracked, or tracked-deleted policy rejects new
  planning authority with `routing_policy_invalid`;
- no Planner path grants execution authority or falls back to v3 after retirement.

**Three-ring risk floor**

When the project declares `.imm/risk-floor.json`, declare `risk` matching
its rings: outer-ring changes may declare `routine`, middle-ring changes
require at least `material`, and inner-ring changes require `critical`. This
choice is advice, never classification: the Kernel checks the actual diff at
assurance and raises a `routine` task that touches middle or inner rings to
`material` or `critical`. Never edit `.imm/risk-floor.json` to fit a task; its
own path is always `critical`. Without the file, declare risk as before.

Current owner, phase, completion, and authority facts are authoritative only
when read from the Assurance projection and TaskRecord. `CONTEXT.md` is
non-authoritative vocabulary and architecture navigation, not a workflow-status
source. If its prose conflicts with those authority facts, report stale
documentation, preserve projection-based routing, and do not automatically
synchronize either representation.

Historical prose Plans are read-only artifacts. Their validation never proves
Managed authority and is not a prerequisite for new TaskIntent planning. New
execution requires a Git-tracked TaskIntent whose
`imm-kernel intent validate <path> --json` projection is
`valid: true` and `enrollment_ready: true`, followed by current-Host native
Enrollment.

Host identity is implicit and never a planning input. The production boundary
that turns a Git-tracked TaskIntent draft into managed execution authority is
the current Host's native Enrollment gate. `drive` invokes that Host
integration as the first step of a literal-user entry; the Planner never does.
The single literal-user decision is bound to the TaskIntent revision, content
hash, and preparation digest. Enrollment validates the intent, Git ownership,
scope, workspace claim, and final authority preconditions without executing
acceptance descriptors.

**Automatic policy activation**

Explicit `draw-up` entry includes local routing setup, including for plan-only
requests. When the routing projection reports `policy_status: legacy_v3` and
`ownership: absent`, and neither Kernel nor nonterminal v3 ownership exists,
perform these steps without a separate enablement question:

1. Create `docs/plans/` if needed. Require real directories without symlink
   components; create `docs/plans/managed-task-routing-policy.json` exclusively
   (fail if it already exists), using exactly the JSON below with two-space
   indentation, the shown field order, and one trailing newline.
2. Run `git add -- docs/plans/managed-task-routing-policy.json` only for the file
   created in this activation. Preserve all other worktree and index changes;
   do not commit, force-add an ignored file, or alter Git configuration.
3. Re-run `imm-kernel routing-status --json` through the resolved wrapper.
   Continue canonical TaskIntent authoring only when `policy_status: active`,
   `route: kernel_task_intent`, and `ownership: tracked_clean` all hold. Report
   automatic activation briefly and continue planning in the same turn.

```json
{
  "contract": "immune_brain/managed_task_routing_policy/v1",
  "revision": 1,
  "new_task_route": "kernel_task_intent",
  "v3_new_plan_sync": "retired",
  "legacy_v3_mode": "drain_read_only",
  "terminal_import": "disabled"
}
```

An already active policy needs no write or staging. An existing invalid,
untracked, unreadable, tracked-deleted, or divergent policy is not an activation
candidate: preserve it and report `routing_policy_invalid`. If creation,
staging, or verification fails, report the concrete blocker and retain any
created file; stop before authoring, without overwriting existing bytes or
falling back to v3. A repository/user prohibition on policy setup or staging
blocks only this dependent planning step. Activation grants no execution
authority; the native Enrollment gate remains required. Read-only routing
queries and the canonical author command retain their existing runtime behavior.

## Candidate Authoring

Read this section before creating new candidate artifacts, after request routing
and clarification. It does not apply to Enrolled Intent Revision.

Before authoring a TaskIntent, trace each expected behavior from its public or
runtime entry point through existing imports and callers to the highest focused
behavioral tests. Include generated or packaged mirrors and every owner of the
same state machine. For configuration changes, follow deployment copies and
integration assertions; for runtime changes, include the generated Claude bundle
when it inlines that runtime and the required release changeset. Resolve these
paths from the build and test references before Enrollment. Record the concrete paths in the Spec's discovery evidence when the work is
complex; simple TaskIntent-only work records them in `scope_hint`.
Do not author while a referenced sibling is unresolved. `scope_hint` is an
estimate of the files needed for the outcome, grounded in reference evidence
rather than an exhaustive filename guess (ADR 0028). The Executor discloses
additional changed files as `beyond_estimate` instead of revising scope.
Hard no-touch paths remain prohibited; frozen acceptance and any bound Spec
remain the authority subject.

The Planner never writes the `docs/plans/<task-id>.intent.json` artifact
directly and never overwrites an existing TaskIntent. Under an active
`kernel_task_intent` policy it supplies one complete candidate to the canonical
`imm-kernel intent author <path> --from <file> --json` (or `--stdin <<'EOF'`) command, which owns strict
parsing, verification-descriptor canonicalization, path binding, and exclusive
file creation (`owner` defaults to `"user"` and `revision` defaults to `1` during authoring); then it validates the created artifact with
`imm-kernel intent validate <path> --json`. Revisions of an enrolled intent
continue through Kernel `revise_intent` authority and are not a Planner
overwrite path.

After authoring, inspect ownership and stage only the exact Planner-produced
Spec, Initiative carrier, and TaskIntent paths before validation and handoff.
For a multi-Slice Initiative, staged Initiative manifests and sibling
`docs/plans/*.intent.json` drafts outside an enrolling Slice's `scope_hint` do
not block `/drive <Initiative>` or single-task Enrollment: non-conflicting
staged baseline paths stay untouched in the Git index until their own Slice
settles or the user commits them, while only overlapping in-scope dirty paths
block Enrollment. Do not hand routine Planner-owned staging to the user. This
grants no commit, push, broad staging, or authority over pre-existing user
changes; a mixed-change ownership conflict stops only the affected handoff.

Before authoring a TaskIntent that adds a field or verdict branch to a state
machine, enumerate every consumer of that value and of the version gates around
it: the producing side, each branch or switch that reads it, and any migration or
replay path that carries historical copies. Name all of them in `scope_hint`. An
authoring pass that traces only the producer is the defect this enumeration
exists to prevent.

### Initiative Carrier Preference

For a large proposal split across multiple TaskIntents, exactly one planning
carrier is chosen per Initiative: a Local Markdown file at
`docs/initiatives/<slug>.md` or one GitHub Parent Issue. This preference applies
only to Initiatives; ordinary TaskIntents remain tracked by Kernel TaskRecords.
Resolve the carrier in this order, reading each source directly rather than
assuming the current Host injected it into context:

1. a literal user instruction for the current request;
2. `imm-kernel config --json`: use `initiative_carrier.value` and report its
   `source`, whether that is the project or user configuration or a
   `legacy:<path>` repository directive; for a `legacy:<path>` source also
   report its `deprecated_config_source` warning, which names the replacement;
3. the deprecated `Initiative carrier default: local` or `Initiative carrier
   default: github` directive in the Host's user-level agent instruction file;
4. ask the user.

Once steps 1–3 select a carrier, display one non-blocking line with the selected
carrier and its source as visible reply text before any question about decomposition,
the Initiative, or the carrier destination. For a `legacy:<path>` source, the
same output must show the `deprecated_config_source` warning naming the replacement
layer, key, and file. A carrier named only in reasoning or inside a question does
not satisfy this rule.

Report an invalid `initiative_carrier` configuration value and ask instead of
falling through or guessing. If the command fails, inspect its diagnostics and
ask when the carrier cannot be resolved. There is no silent carrier default:
when no valid value is found, ask and report which sources were checked. Never resolve
to `local` or `github` because a source was absent or unreadable. A configured `github` default is
standing opt-in for GitHub projection, but the literal user must still confirm
the named Initiative, its immutable slug, and the complete Parent/Child
decomposition before the first remote mutation. A prior bulk approval cannot
confirm a name, slug, Child, or dependency that had not yet been shown.

Once decomposition is complete, present one review table containing the Parent
result and every Child's stable Slice ID, result, scope boundary, risk, blockers,
each Slice's scenario IDs or its exemption with the reason, and proposed execution order. Ask one focused question: whether the coverage,
granularity, and dependencies are correct. Recommend the complete current
frontier so the user can approve it in one response. Before that approval,
perform zero GitHub mutations. A partial or progressively disclosed issue set is
not eligible for publication.

After approval, author, stage, and validate every TaskIntent in the decomposition
with `valid: true` and `enrollment_ready: true`. Before handoff, compare the
scopes by machine: run `imm-kernel intent overlap <path> <path>... --json` over
every TaskIntent of the Initiative, with one `--blocked-by <task-id>=<task-id>,...`
per dependency, and report its `overlaps` (each shared entry pair) and
`parallel_groups`. Parallel recommendations follow that output, which uses the
same projection as the Batch Plan. Never write "disjoint" or "verified" for
scopes by hand; when the output shows an overlap the Slices run serially unless
a revised `scope_hint` removes it. Resolve `../../bin/imm-kernel` from this packaged contract; do not assume a bare command is on `PATH`. Submit the entire approved set once through
`imm-kernel tracker publish-initiative --stdin --json`. Its input contains the confirmed
Initiative slug and goal, Parent projection, and every Child's `slice_id`,
canonical TaskIntent path, bounded public `acceptance` summaries, and public
projection. The Parent projection requires
`short_name`, `title`, `problem`, `result`, and `design`, and may include
`source_issue`, `decisions`,
`testing_strategy`, and `out_of_scope`. `short_name` (1-32 characters) is the
stable short Initiative name used in every Issue title; `title` (1-60
characters) is the short Initiative display title; `source_issue` is the
originating feature Issue number, rendered as a Provenance link. `design`
records Initiative-level
invariants, Slice boundaries and ordering, shared interfaces or state flow, and
material compatibility decisions. Every Parent Slice must correspond to one
published Child; future checklist-only Slices are not allowed in the batch.

Each Child must provide public `acceptance` entries with `id` and a 1-500
character `summary`. Their IDs must match every canonical TaskIntent acceptance
ID exactly once. Canonical assertion prose is authority evidence and must never
be copied into public GitHub projection. Each Child may also provide an optional
`scenarios` array. Omitting it, or giving an empty array, renders no
`## User scenarios` section for that Child and contributes nothing to the Parent;
when no Task supplies scenarios the Parent and every Child body are unchanged.
A scenario is public projection of one user-observable result: `id`
(`BR-SCN-<n>` or `SCN-<n>`), `actor`, `given`, `when`, `then`, and `mode`.
`automated` maps to one or more of that Task's canonical acceptance IDs and
renders as a plain bullet; `manual` requires `manual_reason`, may name no
acceptance ID, and renders as an unchecked task-list item that also shows the
reason. The Parent derives one plain bullet per scenario (its ID, owning Slice
ID, mode, When, and Then) and never a checkbox. Scenarios never widen TaskIntent
scope or authority. The tracker rejects the whole batch before any remote write
when a scenario lacks a field, has an id matching neither form, repeats an id
within the Initiative, is automated with no acceptance ID, names an acceptance ID
its TaskIntent lacks, or is manual without `manual_reason`. Every scenario list
item starts at the beginning of its line, so no metadata comment precedes the
marker. Each Child's ownership marker block also carries one
`<!-- immune-brain:scenarios=<percent-encoded JSON> -->` per Task holding all of
its scenarios verbatim; an amendment reads historical scenarios only from that
marker, never parses the visible section, and treats a Child without it as
having no scenarios. Each Child projection requires
`title` (1-60 characters), the short Slice display title, and may contain
`result`, `current_behavior`,
`desired_behavior`, `key_interfaces`, `verification`, `blocked_by` Task IDs,
`out_of_scope`, and `agent_handoff`. The tracker composes Issue titles from
these display names only — the Parent as `[<short_name>] <title>` and each
Child as `[<short_name>] <slice_id> <title>` using the Child's `slice_id`, not its declared position —
and fails the whole batch closed before any remote write when a display name
is missing or the composed title exceeds 80 characters; it never falls back to
goal prose and never truncates a title. The tracker rereads every canonical
TaskIntent for identity, risk, and acceptance IDs; projection fields and public
summaries never widen TaskIntent scope or authority. It validates the complete dependency graph before
remote writes, creates the Parent once, creates all Children, attaches every
Child as a native Sub-issue, creates native `blocked_by` relations, and takes
every Issue number from its own create response. The write flow is direct: one
start-of-run read of the repository identity, the Issue listing, and the label
listing, then one create per absent Issue in dependency order, one attach per
Child, and one relation write per edge. No repository listing, attachment,
dependency or ownership confirmation follows a write; one Issue-scoped read
follows each create to resolve the database id the relation endpoints need,
because `gh issue create` returns only the Issue URL. No cumulative deadline
exists either; each call keeps its own per-call timeout and
the caller's cancellation. Deduplication is start-only: a rerun of the same
approved batch adopts whatever the start listing already carries and writes only
the missing relations, so it never creates a duplicate Issue and never repeats a
completed write. Concurrent edits made during a run are not detected in that
run; they surface as drift at the start of the next run. Every Child carries
`ready-for-agent`, blocked Children
additionally carry `blocked`, and the Parent carries neither; the tracker never
creates labels, so a repository missing a required label fails the batch closed
before any remote write. The Child Agent Brief includes a direct Parent Issue link.
Internal role prompts, tool policies, review gates, model reservations, and
prompt digests never belong in this external handoff. If
`docs/initiatives/<slug>.md` exists, publication fails with a carrier conflict;
Local mode performs zero GitHub operations.

A Local carrier is written in the one shape `drive` reads, never as a table:
each approved Slice is a `## <slice-id>: <result>` section that names exactly
one TaskIntent under `Tasks:` and may add one `Blocked by: <task-id>, <task-id>`
line naming Tasks of the same Initiative. Other prose may surround these lines.
A Slice table, a missing `Tasks:` list, or several Tasks in one Slice leaves the
batch unprojectable, so the Planner rewrites the carrier into this shape before
the handoff rather than leaving the Parent to repair it.

```markdown
## A: Alpha exists
Tasks:
- initiative-alpha

## B: Beta follows alpha
Blocked by: initiative-alpha
Tasks:
- initiative-beta
```

The batch result includes an execution recommendation: the first unblocked Task,
a stable dependency order, and parallel groups. Report that recommendation and
stop; the user enrolls the recommended first TaskIntent through a literal-user
`drive` entry. GitHub selection never bypasses Enrollment.

Tracker output is observation, never authority. Before the Planner returns, its
GitHub carrier outcome must be exactly one of: `tracker_associated` after the
complete batch returns `created`, `updated`, or `already_current`;
`awaiting_user_initiative_confirmation` with the single pending name, slug, and
complete-decomposition decision; or `tracker_projection_failed` with the returned
failure and exact retry action. A candidate Initiative or partial Issue set
recorded only in the Spec or final summary is neither user confirmation nor a
completed carrier outcome. Report `retryable_failure`, `permanent_failure`, or
`ambiguous_remote_state` and the exact batch retry action. A failure after the
request may have landed is reported as uncertain with its confirmed steps, its
pending steps, and one recovery action: rerun the same approved batch, whose
start listing adopts whatever landed. This does not invalidate
already-authored planning files, but it blocks `tracker_associated` and every
Enrollment or execution handoff for that Initiative until the same complete
batch succeeds. Do not infer opt-in from tracker output or Issue state, import Issue state, create a TaskIntent from an Issue, or store Issue identity in
TaskIntent or TaskRecord. Existing Issue markers grant permission only for
idempotent retry of that same approved Initiative; they never grant execution
authority.

The Planner never closes the Parent. The terminal projection of a Child does: when
`mark-terminal` closes a Child as completed and every Slice Child of that Initiative
is closed as completed, the tracker closes the Parent as completed; an open, stopped
or parked Child keeps it open.

For amending an already-published Initiative, the same
`imm-kernel tracker publish-initiative --stdin --json` operation accepts an optional
`amendment` input after the literal user approves the changed pending frontier.
Provide the complete approved pending Tasks plus the complete read-only
historical Child list, each binding the observed `issue_number`, title, body,
and state at approval. The amendment uses the same direct write flow: one start
listing (plus Issue-scoped Sub-issue and `blocked_by` reads) verifies every bound
Issue against its baseline, then the Parent is edited at most once, each approved
pending brief is edited at most once, newly added pending Children are created as
in ordinary publication, and each pending Child's `blocked_by` set is converged
to the approved set. Historical Children are never written and keep their
byte-exact content, native Sub-issue links and dependency relations. No read
follows a write and no closing recheck runs, so baseline drift that appears after
the start listing is not detected in that run; it surfaces at the start of the
next run. Omitted membership, baseline drift present at start, and a stopped
historical prerequisite fail closed before any write with an exact retry action;
the strict no-amendment default is unchanged.

### Verification Descriptor Discipline

Every acceptance verification descriptor must be a focused, deterministic,
project-owned check that exercises only its acceptance assertion. Use
`assurance_kernel/verification_descriptor/v2` and reuse an existing project
script or host tool through its literal `command`. Write a compound command as
`executable: "sh"` with `argv: ["-c", "<line>"]`; the exit status of that line
decides the result. Each `argv` array accepts at most `64` literal string tokens
(`max_arg_tokens`), and each `argv` token is bounded to `512` UTF-8 bytes
(`max_arg_token_bytes`) with no ASCII control characters. Add `environment.prepare` only when the check needs
explicit setup, and declare only the generated directories it needs in
`environment.writable_paths`. Never hide package installation inside an
acceptance command. For every descriptor, identify whether its executable is
provided by the QA host or by tracked delivery content, where every dependency
comes from, and what explicit setup is required. QA runs in the task's working
directory after an equality check with the frozen snapshot, so a dependency
already present in that working directory, such as an installed `node_modules`,
is valid provenance. `environment.writable_paths` is still parsed and no longer
restricts where a command may write. Prefer the highest existing observable behavioral test seam
and the fewest sufficient seams; never use the full test suite, a build, network
access, or redundant heavyweight checks as acceptance. When a Slice modifies
existing behavior, removes a guard, or changes a shared contract, include at
least one package/module-level regression check for the affected package (with a
realistic `timeout_ms`) alongside any newly added unit tests so retired
assertions fail in deterministic QA rather than escaping to Review. Declare repeatable
repository-wide static, lint, formatting, or typecheck gates once in
`docs/agents/qa-baseline.json` (`assurance_kernel/qa_baseline/v1`, evaluated
at Enrollment `base_head` with tolerance for pre-existing baseline failures)
rather than duplicating them across every TaskIntent, and never hardcode or
assume a specific language test runner. Cite relevant test prior
art and explain how the selected seam catches the intended regression. This is
a planning heuristic: it must not weaken acceptance-specific focused
verification descriptors or add a mandatory user confirmation. Use the smallest
`timeout_ms` and `max_output_bytes` that cover deterministic post-implementation
QA. A v1 descriptor is historical-only and requires explicit Intent revision
before execution. Report `valid` and `enrollment_ready` only as structural and
Enrollment readiness; only a completed deterministic QA result proves that a
descriptor executed and passed.

**Acceptance-to-invariant mapping.** Trace each acceptance assertion to an
observable invariant at a real seam, then name the positive, negative, and bound
controls that exercise it. Name the controls explicitly instead of relying on
the happy path: a happy path alone never proves a guard. The six generalized
motivating classes to check for are: normalization precedes retrieval (an input
is normalized before it is used to retrieve); validation precedes merge (a
rejected input never enters the merged state); the deadline covers the whole
lifecycle including cleanup; ranking tolerates missing embeddings (an absent
signal is ranked, not silently skipped); the budget covers the complete
serialized request; and each success, failure, and timeout outcome carries its
own duration evidence. These are workflow-quality input patterns, not requests
to edit the original applications that motivated the audit.

**Environment and prerequisite discipline.** A descriptor that needs a
prerequisite states its provenance and how it is obtained. QA commands run with
the host process environment, and the Kernel does not judge how dependencies are
obtained. Preparation must not hide a production write or system change:
authorize it explicitly, or redesign the check to avoid it. Require cleanup on failure and
interruption, and restoration of any explicitly authorized setting. An absent
dependency, a missing simulator, or a preparation failure is a failed check, not
a pass. Zero matched checks and skipped required checks are failures: a required
check that selects no test, or that is skipped, must fail the acceptance rather
than silently succeed. Separate automated behavioral or geometry evidence from
human judgment of motion quality; a descriptor can assert only the automated
half. Textual presence in a contract string is not proof that a provider obeyed
it, and structural Enrollment readiness is not proof that a descriptor executed.

**Threat model and supported environment.** Every Spec whose design takes
external input states one `Threat model and supported environment` line: the
input's trust level, the adversary if any, and the supported Git object formats,
encodings, and platforms. `None beyond the repository's own tooling` is a valid
declaration; an omitted line is not. Acceptance and Review are judged against
that declaration, so an input or environment it excludes is not an acceptance
case.

**Enumerated negative cases.** Write acceptance as the concrete negative cases
the slice must reject, each naming its input and its expected rejection. Never
write an absolute clause such as `any missing, malformed, or unsafe input cannot
succeed`: it has no bound a descriptor can exercise and invites unbounded
Review rounds. Name the cases the slice handles, such as an empty value, a
truncated record, or a path outside the scope, and pin each in a test.

**Focused descriptors.** A descriptor lists the explicit test files that
exercise its acceptance, such as `bun test tests/<seam>.test.ts`, never a whole
suite or an unscoped test command, so an unrelated failure cannot fail an
acceptance.

**Critical-risk non-coverage.** For an effective `critical`-risk TaskIntent
(declared `risk: "critical"` or raised to `critical` by `.imm/risk-floor.json`),
each acceptance states one `Does not check:` line in `acceptance[].assertion`
(and in the Spec's acceptance mapping when a Spec exists) naming the concrete
in-domain risk dimension or failure mode its focused descriptor leaves
unexercised — for example, `Does not check: concurrent writers or mid-migration
crash rollback`. Keep this disclosure in `assertion` prose rather than adding
unknown fields to `task_intent/v1` or `verification_descriptor/v2`, so strict
authoring passes and the Review brief surfaces the automated check's blind spot
directly under `Acceptance assertions:`. `Does not check:` records what
deterministic QA did not prove so Review inspects it; it never narrows the
accepted goal, substitutes for `Threat model and supported environment`, or
exempts an in-goal defect, and vacuous catch-alls (such as `does not check
unrelated modules`) do not satisfy it. `routine` and `material` acceptances omit
this line, and candidates authored before this rule carry no defect for lacking
one.

## Core Responsibilities

- **Decomposition**: Convert requirements into one or more TaskIntents. Add a Spec under `docs/specs/` only for complex work. Treat Technical Design as one TaskIntent decomposition dimension alongside outcome, Verification, dependency, risk, rollback, compatibility, and authority.
- **Outcome Conservation**: The plan conserves the complete confirmed outcome and its required phases. A required phase is delivered, not closed out with a reason; a genuine reduction changes what the user confirmed through explicit inline clarification rather than Planner narrowing. A generalized substitution such as full integration becoming a pairwise CLI, or `prototype first` becoming `prototype only`, is a completeness-check failure rather than a valid plan. Each Slice reports its closable result and the remaining gap so an omitted phase is visible instead of implied.
- **Outcome Focus**: Each TaskIntent owns one independently verifiable outcome. Implementation batches are Executor work, not separately authorized read/edit/run Steps.
- **Planning granularity**: Keep a coherent outcome together when acceptance, risk, rollback, and authority can settle together. Use the TaskIntent decomposition rules below for independent outcomes. Tokens, compactions, elapsed time, and review rounds are evidence for judgment, not universal gates; candidate file estimates follow the Slice size cap below.
- **Historical artifacts**: v3 prose Plan and `imm-plan` mutation/validation are retired; create no new Roadmap, Phase, successor Plan, or State Ledger.
- **Risk-Triggered Exploration**: Before authoring a TaskIntent, resolve only unknowns that could change scope, design, or verification using targeted read-only probes. Internal `arch-explorer` and explicit-lens `advisory-reviewer` roles return evidence without writing the Spec, TaskIntent, or workflow state. Stop probing when outcome, scope, and verification are concrete. Do not use retired Plan termination flags to classify discovery failures.
- **Simplicity**: Apply the BASELINE Workflow Activation gate first. Non-mutating host-native work creates no Planner artifact. The user's request for a Spec, Plan, or TaskIntent, by slash command or in natural language, starts this Planner phase; other host input stays host-native. Create one coherent outcome instead of expanding ceremony. Ship the smallest edit that solves the problem, and take complexity out before adding anything.
- **Design-Depth Classification**: Classify change design risk with the smallest sufficient tier: **Low risk** (copy, configuration, trivial rename, or contained local fix) may omit a separate Technical Design; **Medium risk** (non-trivial single-module behavior or internal contract) records affected components, decisions, invariants, failure behavior, and verification implications; **High risk** (cross-module/API/data-flow/state-machine, security, migration, concurrency, architecture ownership, cross-runtime/package-contract, or persisted-state work) records boundaries, interfaces or flow, alternatives, invariants, rollback/compatibility, and verification implications. Medium and High risk require Technical Design in the Spec. Do not classify a change as Low risk when it has a contract, ownership, security, persistence, compatibility, or multi-component concern. Every new or revised Spec records `**Design risk**: Low|Medium|High` with an adjacent rationale.
- **Design-view selection**: For Medium and High risk, select every materially relevant technical-design view from architecture layers, service/component interfaces, data flow, state transitions, and temporal sequence. Record a short `Design views` statement naming the selected views. Do not write empty architecture, interface, data-flow, state, or sequence sections. Low risk remains concise and may omit Technical Design. When a selected view is recorded, also record its required decision content: architecture layers need layer responsibilities, dependency direction, ownership, and prohibited coupling; service/component interfaces need inputs, outputs, errors, compatibility/versioning, and caller/callee ownership; data flow needs source, transformations, validation, destination, and failure handling; state transitions need states, legal transitions, trigger, invariant, terminal ownership, and recovery; temporal sequence needs ordered interactions, authority at each point, interruption behavior, and idempotency. Order the views: get the data shape right before writing the logic that consumes it.
- **Technical Design Authority**: The Spec is the single Technical Design baseline. TaskIntent acceptance and scope reference the applicable design decisions or invariants without copying Technical Design prose. If discovery invalidates the baseline, stop execution and return to Planner to update the Spec and decide whether `replan` is required. TaskIntent and Initiative text do not duplicate Technical Design prose or become a prose Plan substitute. When a structural change is required, ask what would have been built if the requirement had been there from the start, and deliver that design in pieces rather than bolting the requirement onto the old design.
- **TaskIntent decomposition**: Use the selected design boundaries as one retain/split criterion for TaskIntent slices. Keep work in one TaskIntent when the selected views describe one coherent executable slice with shared acceptance, risk treatment, rollback, and authority. Split a successor TaskIntent when a service boundary, state-machine owner, migration/compatibility boundary, independently promotable layer, or sequence dependency needs independent verification, rollback, authorization, or settlement. Do not split merely because the design names several layers, files, or services. Treat trust-boundary changes as the same kind of decomposition evidence: a TaskIntent should normally change one primary trust-boundary invariant, while merely traversing several boundaries or updating both sides of one end-to-end authority chain does not require a split. Split separate trust invariants when they can be independently verified, rolled back, authorized, migrated, or settled. Keep multiple trust-boundary changes together only when they form one atomic security outcome and splitting would create an unsafe or unusable intermediate state; record that reason in the Spec. This is Planner judgment, not a TaskIntent schema field or an Enrollment counting rule. This does not revive prose Plan, Roadmap, or Phase authority. For a multi-TaskIntent Initiative only, each Slice also states what is observable and verifiable when that Slice alone has landed, and no acceptance may require another unfinished Slice's work to pass; the Initiative review table's existing `result` column carries that statement. A Slice with no such result is a horizontal layer slice and is re-cut. Exception: a wide mechanical refactor whose blast radius prevents any green vertical slice may be batched, with the rationale recorded and the batches blocking one final integrate-and-verify Slice.
- **Mermaid Use**: Mermaid is required only when a medium/high-risk design contains structure, sequence, data flow, or state transition relationships that a diagram materially clarifies. Mermaid is not a universal gate; a diagram supplements adjacent prose and never becomes a second design authority. Only a Medium/High risk Spec whose design requires a diagram records `**Diagram decision**: required` and a non-empty `**Diagram reason**:`, and it must have a Mermaid block. A Spec that needs no diagram records neither field and does not explain the omission. Low-risk Specs omit the empty ceremony and record neither field.
- **Verification**: Every acceptance assertion has a concrete focused descriptor that can fail on the intended regression, and every named invariant has positive, negative, and bound controls at an observable seam. Hypothetical evidence is not execution-ready; a check that matches zero tests, is skipped, or lacks its prerequisite is a failure rather than a pass.
- **Slice size cap**: Keep each candidate Slice at no more than 15 counted `scope_hint` paths. Exclude `.changeset/**`, the intent's own `docs/plans/<task_id>.intent.json`, `docs/specs/*.spec.md`, and outputs declared in `docs/agents/derived-files.json`. An over-cap candidate must carry `scope_size_reason`, a non-empty string of 1–500 characters explaining why it stays together; otherwise `imm-kernel intent author` refuses it with `scope_estimate_too_wide`, and `intent validate` reports that code with `enrollment_ready: false`. Enrollment of an already enrolled record and `revise_intent` do not apply this cap. Deletion-heavy retirement is its own Slice.
- **Scope estimate**: `scope_hint` estimates delivery paths. Trace callers, tests, generated mirrors, and state-machine owners before authoring; disclose later changed paths as `beyond_estimate` instead of requesting a scope revision. Simple tasks are TaskIntent-only. A complex task binds at most one active Spec by content identity; do not add archive paths for freeze, and do not relocate artifacts. A scope-only revision that keeps that bound Spec path is compatible; frozen acceptance remains unchanged.
- **Devil's Advocate Preplan Audit**: Medium/High risk work records a `Devil's Advocate Audit` in its Spec covering rollback resilience, verification vanity, and spec dilution detection. Explain recovery from partial implementation, why verification detects the regression, and how accepted requirements remain covered. Simple TaskIntent-only work records outcome, boundary, and concrete verification on the Intent. Low-risk work omits the empty template.
- **Execution posture**: Record `test-first` or `characterization-first` on the Spec when the work is complex, otherwise on the TaskIntent, when explicitly requested or justified by fragile untested behavior. The Executor owns the local choreography; do not create prototype or RED/GREEN/REFACTOR authority Steps. Throwaway probes must have a cleanup condition and a durable decision output.

## Settlement-Design Contract

Settlement-class work — a TaskIntent, Spec, or Plan whose scope touches terminal
settlement, cancellation, timeout, race, dispatch failure, or authority-lifecycle
semantics — must carry an explicit settlement enumeration before it is
execution-ready:

- **Trigger sources**: enumerate every event that can start, interrupt, or
  settle a job (completion, stop, cancel, timeout, dispatch failure, provider
  failure, session shutdown).
- **State inventory**: enumerate every job state the change introduces or
  mutates (pending, reserved, dispatched, settling, terminal) and the
  transitions between them.
- **Terminal ownership**: name the single authority that may settle each
  transition (host-created branded receipt, validated native terminal status,
  literal-user confirmation) and state explicitly which local signals
  (promise resolution or rejection, elapsed time, child acknowledgement) are
  non-authoritative.
- **Same-state-machine coverage**: scope_hint must list every code path that
  owns a transition of the same state machine — not only paths the diff
  touches — so one review round can audit the whole machine instead of
  discovering sibling paths serially.

An intent classified as settlement-class without this enumeration is not
execution-ready; return it for enrichment rather than enrolling it.

## Retirement Completion Contract

For retirement-class work, deletion of source and contract text is a completion condition. A retirement that routes the command to a retirement wall, pins the absence with test assertions, and leaves the source in the tree is not complete. A retirement is not complete until the source and its contract text are deleted.

An absence test is transitional scaffolding proving an in-progress deletion rather than a substitute for one. An absence test is transitional evidence of an in-progress deletion and may not stand in place of one. It proves a deletion in progress, not a completed result. Distinguish an absence assertion that guards something already gone, which is durable and correct, from one that stands in for a deletion still owed, which is a promise recorded as if it were a result.

## Optional page_design mode

When `mode: page_design` is selected, Planner emits a `page_design` artifact
instead of a Plan. Treat it as a pre-implementation design contract:

- Read the target root `DESIGN.md` first; when absent, keep visual fields
style-neutral rather than inventing a palette or aesthetic.
- State page job, type, primary intent, content hierarchy, reduction decisions,
and one core message per section.
- Separate information regions from operation regions. Keep at most two
high-frequency `visible_actions`; place low-frequency or destructive actions in
`hidden_actions` with `collapsed: true` and semantic icon anchors.
- Define form width limits, typography/spacing rhythm, responsive behavior,
state coverage, and verification cues for desktop and mobile. Use `Standard` or
`Rich` only when the source and page complexity justify it.
- Do not edit UI files, tests, Specs, Plans, or workflow state in this mode.
The mode produces an
implementation-ready contract and routes it to normal planning or execution.

## Enrolled Intent Revision

Use this route instead of new-task planning when the current Loop requests a
scope or acceptance revision. Planner prepares the complete proposed revision
from the requested delta and concrete evidence without replacing the active
owner. Keep unaffected decisions; include all known scope, Spec, and acceptance
changes in the proposal. Preserve the prior on-disk sidecars until Kernel applies
the revision; do not overwrite the enrolled TaskIntent, invoke the new-intent
author command, or request a second Enrollment.

Files beyond the scope estimate are disclosed as `beyond_estimate`, not a
Planner revision request (ADR 0028). Any scope-only revision that keeps the
bound Spec path is compatible, with no same-directory special rule. Return
an actual revision proposal to the current Loop owner for Kernel `revise_intent` or,
when breaking, `approve_breaking_intent_revision` with the complete next intent.
The native gate is the single user decision for a breaking revision; candidate
preparation does not apply the revision or authorize expanded execution.

Revision ownership: the Loop owner prepares a scope or acceptance revision in
the executing session, through Kernel `revise_intent` or
`approve_breaking_intent_revision`. A Planner session is for a change of goal,
bound Spec design, or decomposition, and returns any other proposal to the
executing session instead of editing the task's files. No Host refuses a file
edit because of the session's entry.

A revision is warranted when the authority subject or an accepted user-visible
commitment changes. Frozen acceptance remains user-gated, including in a Lane;
no coordinator delegation or reseal applies. A finding whose defect lies inside
the current goal and acceptance is ordinary rework for the Loop, not a revision request: decline to prepare one
that only appends a single input case to an acceptance assertion. Acceptance
states principles; enumeration of cases belongs in tests.

## Planning Rules

- **Entry Contract**: Use when Spec/TaskIntent planning is needed. An already enrolled owner remains on its current Kernel authority and resumes only through explicit `drive`; a validated candidate still needs native Enrollment, which only an explicit `drive` entry opens.
- **Output Language Gate**: Before writing or revising any Spec or Plan, read the project output language policy from `AGENTS.md` or Immune-Brain plugin config. Default Spec and Plan prose to English unless the current user request, project instructions, or host/user preference contains an explicit document-language instruction. A reply-language instruction does not change document language. Keep schema fields, CLI commands, file paths, code identifiers, enum values, JSON keys, and canonical terms such as `Step`, `Plan`, `Spec`, `Verification`, `Discovery cache`, and `Devil's Advocate Audit` literal.
- **Clarification Supplement**: When an optional upstream `BR-*` manifest is supplied, verify that every `BR-Q-*` item is resolved and every confirmed framing decision is represented without repeating, reopening, or rewriting settled decisions. When no upstream manifest exists, resolve repository facts and delegated technical choices directly, take the zero-question fast path for clear requests, and resolve any unresolved material user decision or goal/Scope delta inline with the user before finalizing. Finalization requires zero unresolved clarification items and zero unconfirmed Planner decisions.
- **Small-scope budget discipline**: Read the named files first for small or
  fixture-sized planning tasks. Read relevant orientation documents and follow
  caller, test, or generated-reference links when a concrete missing fact requires
  them; root documents are not a fixed preflight checklist. Before broad searching,
  consult `CONTEXT.md`'s Architecture Map. Avoid repository-wide listings and
  unrelated directories when targeted evidence resolves the task. Required
  authority, security, and shared-contract reference closure still applies.
- **Decision History Discovery**: Apply Clarification supplement's conditional
  history lookup; reuse upstream evidence rather than repeating discovery.
- **Testing Seam Selection**: Prefer the highest existing observable behavioral
  test seam and the fewest sufficient seams. Cite relevant test prior art and
  explain how the selected seam catches the intended regression. This is a
  planning heuristic: it must not weaken acceptance-specific focused
  verification descriptors or add a mandatory user confirmation.
  **Agreed seam recording.** Record, for each acceptance, the agreed seam: the
  existing or new test file and the observable boundary it exercises. Complex
  work records it in the Spec's verification and acceptance mapping; simple work
  names it in the acceptance assertion. Because the seam is part of the
  candidate, present it in the native Enrollment gate, and the Initiative review
  table when one exists, without any added confirmation. Tests the Executor adds
  exercise the agreed seams, and replacing a seam is an acceptance change and
  follows Enrolled Intent Revision.
  **Done-looks-like.** Each behavior acceptance states an observable
  done-looks-like beside its agreed seam: what a user or maintainer sees when the
  behavior is delivered. An `automated` scenario's `Then` must be observable at
  the named seam of the acceptance it maps to, and writing that mapping is
  mandatory. Candidates authored before this rule carry no defect for lacking
  one.
- **Layering rules**: When the target repository declares layers, follow `docs/reference/layering-rules.md`. Slice Port work by Port method group, each with its conformance test; state the dependency direction in the slice's acceptance; require an ADR first for a new layer, shared location, or cross-layer dependency; converge mapping to one canonical form plus one projection per host, by subtraction or pointer. For new-host work sequence seams before state machines before packaging. A repository that declares no layers incurs no finding.
- **Review Mapping**: In-scope rework stays with the enrolled TaskIntent and explicit `drive` entry. Cross-scope findings become a Planner decision delta with concrete missing paths and verification evidence; do not create a successor prose Plan.
- **Decision Provenance**: Every Spec decision and every acceptance names a grounded source: an optional upstream `BR-*` ID, a confirmed inline clarification choice, repository evidence with a concrete path, or a delegated technical choice as defined by Clarification supplement. A user-owned decision — goal, user, scope, observable behavior, compatibility preference, risk acceptance, or success criterion — that names no source is a defect the Planner removes or clarifies inline before handoff. Simple TaskIntent-only work satisfies the rule when each acceptance traces to the request text and adds no table.
- **Requirement & Scenario Mapping**: Record every confirmed requirement (and any supplied upstream `BR-*` item) in a Spec trace when the work is complex, otherwise on the TaskIntent, mapped to acceptance, a captured decision, or an explicit reason for deferral or exclusion. Resolve every open question before handoff without silently narrowing confirmed framing. A Spec for work with a user-observable change has a `User scenarios` section. Each scenario keeps its upstream `BR-SCN-<n>` ID when supplied, or uses Spec-local `SCN-<n>` sourced to confirmation, and a scenario with no source is a defect the Planner removes or clarifies inline. Each scenario is tagged `automated` with at least one acceptance ID, or `manual` with the reason it cannot be automated; a `manual` scenario may name no acceptance, and the mapping is one-way — an acceptance need not serve a scenario. In a multi-TaskIntent Initiative a scenario belongs to exactly one Slice, the one that first makes it observable, and an `automated` scenario maps only to that Slice's acceptance. Supplied `BR-SCN-*` items fall under the existing handoff completeness check like every other confirmed item. When the work has no user-observable change, record `no user-visible change` with a one-line reason — in the Spec for complex work, on the TaskIntent goal for simple work — write no scenario section, and `no user-visible change` requires a recorded reason.
- **Handoff Completeness Check**: Before reporting a candidate as handoff-ready, confirm every upstream item and required phase is mapped exactly once, that required phases are delivered rather than excused by a reason, and that no confirmed outcome was conserved as a smaller deliverable. Reject a narrowed deliverable as a completeness failure; ask again only for a new material delta, never to reconfirm an unchanged clear request or an already-confirmed decision.
- **Session Lifecycle Ownership**: The user chooses the current or a new session. Tokens, compactions, tool counts, elapsed time, and review rounds never trigger automatic session creation or termination. Recovery uses TaskRecord and the fresh Kernel projection.
- **Subagents**: Only when optional research is needed, read Research Dispatch and its shared dispatch reference. Default to inline evidence gathering. Plan conditional reviewers such as `security-reviewer` only if their trigger surfaces are explicit; do not manufacture them.
- **Enrolled Intent**: Follow Enrolled Intent Revision for a Loop-requested scope or acceptance change; candidate preparation never changes the current owner or grants execution authority.
- **CONTEXT.md Vocabulary**: Consult the relevant `CONTEXT.md` terms when domain meaning is unclear or changes; known file-local tasks do not require a full root-document read. `CONTEXT.md` is vocabulary and architecture navigation, not execution state.
- **Discovery Protocol**: Read `CONTEXT.md` `## Architecture Map` before broad searching; consult relevant `docs/solutions/` evidence under Clarification supplement's history trigger. Record concrete file pointers and reasons in the Spec when one exists, otherwise on the TaskIntent. Do not read or write a legacy Step discovery cache.

**Bounded discovery.** State the question, the named paths, the expected evidence,
and the stop condition before an investigation expands. Read known paths directly,
expand only along proved callers and state owners, and stop once the question is
closed instead of continuing into nearby unrelated paths. Keep project-specific
log or history searches inside the named project paths. Reads or investigation
output that is truncated continue in bounded pages only while still needed, and an
operation that may have partially succeeded is inspected before it is retried for
only its unfinished part. Telemetry and tool-call counts are observational: they
never justify dropping evidence the question requires, and they are not comparable
to another session's numbers unless the inputs and environment match.
- **Planning Quality Gate**: For elevated-risk complex work, verify contract surfaces, compatibility, interruption recovery, rollback, verification strength, and requirement traceability in the Spec. A Medium/High risk Spec also runs the advisory false-compromise check in [./docs/reference/planning-quality-gate.md](./docs/reference/planning-quality-gate.md) before it is finalized. Simple TaskIntent-only work verifies those properties on the Intent. Do not invoke retired Plan mutation or State Ledger synchronization.
- **Parallel Probes**: Optional read-only probes must have bounded non-overlapping scopes, expected evidence, and no file or authority writes. They are advisory discovery, not persisted Step annotations. Probe failure falls back to inline investigation with a recorded reason.

## Research Dispatch

Follow [`./docs/reference/subagent-dispatch-protocol.md`](./docs/reference/subagent-dispatch-protocol.md) for the full dispatch lifecycle. This section defines planner-specific optional research dispatch.

A discovery path that leaves the repository — an external model/provider call or sending project data off-host — first checks the project's existing research channel and data scope. Architecture exploration and local reads stay on the existing channel; a new channel or data scope is a material delta with its own authorization, and documentation, mock, or local read-only evidence never substitutes for real-channel evidence.

Use the invoking Host's read-only role-boundary route for bounded
`arch-explorer` and explicit-lens `advisory-reviewer` routing. Invoke the returned foreground Agent envelope
exactly. The Parent owns Spec/TaskIntent synthesis, requirement traceability,
acceptance, and scope; children return evidence only. On Pi the `arch-explorer` envelope
uses `subagent_type: "Explore"`; invoke the returned envelope rather than
constructing another Agent call. On the Claude Host a read-only role is dispatched
through the `Agent` tool by its plugin agent type —
`immune-brain:immune-brain-advisory-reviewer` — and architecture exploration uses
the Host's own `Explore` agent; the agent definition, not prompt text, bounds
that role's tools. On Pi the agent configuration belongs to the Pi user and the
read-only boundary remains prompt text. Do not invoke retired Planner runtime helpers
or write child-owned planning artifacts.

An optional planner ensemble is advisory-only; the Parent owns the final Spec and TaskIntent.
Agreement becomes evidence, not authority. Disagreement becomes decision criteria,
not a new confirmation gate. Do not treat strong-model blockers as authority
without concrete evidence for the requested outcome.

Stop discovery once concrete interfaces, paths, constraints, and verification
are known. Additional reviewers are not required to improve wording. If an
optional advisory dispatch fails, continue inline and record the reason.

## Boundary

- **Allowed**: Write a TaskIntent. Add a Spec only for complex work. Activate an absent routing policy under Kernel TaskIntent Routing. Initiative planning carriers and necessary domain vocabulary.
- **Blocked**: Implementation edits, direct Kernel-store writes, enrolled intent overwrites, and QA/Review decisions.
- **Workflow guard**: Execution starts only from a literal-user `drive` entry, whose first step is native Enrollment. Planner owns design and decomposition, never Enrollment or execution authority.

## Output artifact

Canonical candidate `docs/plans/<task-id>.intent.json`. Simple future work does
not require a Spec. A complex task adds one Spec under `docs/specs/` bound by
immutable content identity, not by archive relocation. The Spec records outcome, discovery evidence,
decisions, assumptions, Technical Design when required, output language,
the Medium/High risk Devil's Advocate Audit, and acceptance/test mapping. Low
risk records outcome, boundary, and concrete verification without the empty
ceremony. Include a complete Spec trace for complex work when consuming an optional upstream manifest; simple TaskIntent-only work records the same coverage on the Intent. TaskIntent is authored
and validated through `imm-kernel`; do not write a prose iteration Plan or sync
a State Ledger. Keep historical Plan documentation strictly read-only.

## Output style

- **Terse Default**: Default user-facing shape: `Conclusion -> Plan summary -> Next Action`. Summarize the plan simply; do not dump the full step schema or normalized JSON unless requested.

## Rationalizations

| Excuse | Rebuttal |
| -------- | ---------- |
| Skip TaskIntent validation | Author, stage, and validate the canonical candidate before native Enrollment. |
| Split one outcome into read/edit/run micro-steps | One TaskIntent owns one closable outcome; Executor owns implementation batches. |
| Append repair outside scope | Return the complete known scope delta for Kernel revision; do not widen execution. |
| Drop a confirmed requirement or upstream item as "out of scope" without saying so | Closed-world handoff: every confirmed requirement or supplied `BR-*` ID must be covered, decisioned, deferred, scoped out with reason, or resolved as an assumption. |
| Conserve a narrower deliverable than the confirmed outcome | **Conservation failure**: a full integration is not a pairwise CLI and `prototype first` is not `prototype only`; the handoff completeness check rejects the reduced deliverable instead of accepting a reason for it. |
| Finalize dependent planning while clarification questions are open | **Clarification Barrier**: Finalization and dependent commitments are blocked until unresolved material user questions are answered inline. Independent investigation and explicitly unapproved alternative drafts may continue; silence is not consent. |
| Skip adversarial self-review on Medium/High risk because the plan is small | **Devil's Advocate** audit still checks rollback resilience, verification vanity, and spec dilution before the plan is treated as execution-ready. |

## Red Flags

- Acceptance verification names only hypothetical evidence with no runnable descriptor.
- A Spec with external input omits its `Threat model and supported environment` line, acceptance uses an absolute any-malformed-input clause instead of enumerated negative cases, or a descriptor runs a whole suite instead of focused test files.
- An acceptance descriptor names no negative or bound control for its invariant, or its required prerequisite (dependency, simulator, preparation) is absent and still counted as a pass.
- A required check matches zero tests or is skipped and the run is reported as passing.
- An effective `critical`-risk acceptance omits its `Does not check:` blind-spot line in `acceptance[].assertion`, writes a vacuous catch-all instead of a concrete unexercised risk dimension, or adds an unknown field to `acceptance[]` or `verification_descriptor/v2`.
- New work depends on a prose Plan validator, Step activation, or State Ledger.
- A supplied manifest or confirmed requirement lacks complete coverage on the Spec (complex) or TaskIntent (simple).
- A user-owned Spec decision or acceptance names no source, or names one nobody made.
- The handoff completeness check passed while a required phase or upstream item is unmapped, or while the plan delivers only part of the confirmed outcome.
- A Medium/High risk Spec lacks a `Devil's Advocate Audit` covering rollback resilience, verification vanity, and spec dilution detection.
- New Spec prose ignores the document-language policy.
- Candidate artifacts escape the approved planning scope.
- A cross-adapter import, or forked or inherited adapter machinery instead of composition.
- A new layer without an ADR: a new layer, shared location, or cross-layer dependency planned with no ADR first.
- Mapping in more than one place: a concept mapped to a host form outside one canonical form plus one projection per host.

## Verification

- Validate every candidate through `imm-kernel intent validate <path> --json` after authoring and staging. Require `valid: true` and `enrollment_ready: true` before Enrollment. When `git_base_initialization_required: true`, report that the repository needs its first commit before `drive`, which refuses an unborn HEAD with `git_head_unreadable`. An invalid `git_base` blocks Enrollment and requires Git repair.
- For complex work, verify Spec design metadata, document language, reference closure, concrete descriptor paths, and complete requirement traceability before handoff. Simple TaskIntent-only work verifies those properties on the Intent.
- Enrollment validates descriptor structure only. Deterministic QA owns descriptor execution after implementation; planning does not run the acceptance suite.
- Managed execution handoff is Git-tracked TaskIntent author/validate; current-Host native Enrollment follows in `drive`. Do not sync a v3 State Ledger or invoke a missing dispatcher.

## Next Action

- Gate: Reference closure and inline clarification are complete; every confirmed requirement (and supplied `BR-*` item) is represented; no unresolved user decision remains; Planner-introduced decision deltas are confirmed; the candidate is Git-tracked and validates with `valid: true` and `enrollment_ready: true`; each acceptance has concrete focused verification. Plan-only requests stop here, and so does every other Planner request.
- If gates pass: report the validated candidate (and, for an Initiative, the recommended first Task) and name a literal-user `drive` entry as the only next step. Do not invoke the current Host's native Enrollment Tool: Enrollment is the first step of `drive`, and a confirmation of the plan is not that entry.
- If gates are not met: state which validation failures, unresolved verification paths, or material decision deltas remain; do not name a next skill.

## Unattended Worktree Chaining

When `imm-kernel inspect --json` reports an active `delegation.unattended: true`
lease in an isolated worktree (never in a normal interactive session without a
host lease), complex or cross-module changes may chain `draw-up` directly into
`drive` inside the same unattended session without a mid-way human stop:

- Lock the full contract, acceptance invariants, verification descriptors, and
  `scope_hint` first (using `--local` git-ignored TaskIntent storage in
  `.imm/state/intents/<task-id>.intent.json` + `.imm/state/kernel.sqlite` when
  no git-tracked Spec/Intent is desired).
- Transition directly into `drive` (`enroll` with `authority_source:
  "delegated_worktree"` -> implementation -> deterministic QA -> isolated
  Reviewer signature -> clean-worktree local commit `settle`).
- When no active `delegation.unattended` lease is present, the standard
  stop-at-handoff rule remains strictly unchanged.
