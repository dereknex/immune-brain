---
name: drive
description: Use when the user explicitly requests execution or resumption of an Immune-Brain task.
---

# Immune-Brain: Drive

This skill adheres to the **[BASELINE.md](BASELINE.md)**.

## Kernel Canary Routing and Authority

Only explicit `drive` entry starts or resumes this loop. Ordinary host input
stays host-native; it never creates an execution binding. An already-bound run
keeps its binding across status questions and in-scope clarification. Explicit
cancel, planning entry or session replacement releases response continuation;
Kernel ownership changes only through its own operations. While a
non-terminal TaskRecord holds the workspace, both Hosts add a read-only notice
to ordinary input (Pi `before_agent_start`, Claude Code `UserPromptSubmit`)
naming the task, its next obligation and its scope: before committing or
modifying files inside that scope, read `status` and tell the user the task is
active and what it waits for. The notice resumes nothing. Read the current Host's zero-write `status` projection first (pass `initiative_slug` for `/drive <Initiative>`, `task_id` for a single-task entry, or omit both to inspect the active workspace task) and inspect `claim`, `TaskIntent`, `TaskRecord`, and `enrollment_blockers` (for validated TaskIntents, skip redundant pre-enrollment exploration). If `status` reports `blocked_by: "plugin_bundle_stale"` (or a `plugin_bundle_stale` warning), halt immediately before exploring code, authoring an Intent, or calling `enroll` or any other authority tool and report the exact recovery action (`status.recovery_action`: `/mcp` reconnect on Claude, `/reload` or Pi restart on Pi). Likewise, if `status` reports `blocked_by: "layout_not_ready"`, `"layout_migration_required"`, or `"layout_recovery_required"`, halt immediately and report `status.storage_layout` plus `status.recovery_action` without spending turns exploring or authoring. Invalid or contradictory projections fail closed. A
candidate TaskIntent is not Enrollment authority. A Parent Issue is not a
`drive` target: no batch runs inside Immune-Brain (ADR 0043 Slice 3), so for
single-task routing name its first unblocked Child instead and drive each Child
in dependency order. For explicit `/drive <Initiative>` serial execution
(targeting a local `docs/initiatives/<slug>.md` or a GitHub Parent Issue, ADR
0044 D7) across Pi, Claude Code, and Antigravity: run zero-write `status`
preflight with `initiative_slug` (halt immediately if `enrollment_blockers` is
non-empty before code exploration or enrollment), resolve deterministic
topological order over the carrier's Slices, queue all unblocked Slices
(`routine`, `material`, and `critical` — without creating extra `git worktree`
checkouts or switching branches), authorize the serial queue via `enroll` with
parameter `initiative_slug` (entry-authorized without upfront or per-Slice
confirmation popups and with zero `critical_slice` halts), then execute each
queued Slice serially in place.
After each Slice settles `done`, `commitSettledDelivery` creates one
local path-scoped `imm(<slice-id>): settled delivery` commit advancing `HEAD`
for the next Slice while running Git hooks normally, leaving unrelated staged
and unstaged baseline files untouched (including Initiative planning drafts),
and never pushing. Standalone single-task entries under `Git integration: manual`
remain uncommitted by default. Within an active Slice, ordinary repairable QA
or Review rework stays in the current `/drive` loop (`resolve_findings` ->
fresh `advance_assurance`) instead of halting the Initiative; serial execution
halts without enrolling downstream Slices only on escalated rework
(`convergence`, `replan_required`, or `awaiting_user`), commit hook rejection,
or overlapping dirty conflicts. A Child
entry verifies prerequisite settlement and integration before its single-task
native gate; it starts no other Slice.

Every new single-task `drive` entry runs in place in the current worktree
(Spec retire-unattended-batch D2), including a GitHub Initiative Child entry.
When `status` shows no active claim, resolve the validated candidate the user
named (or the Planner's recommended first Task when the entry names none and
exactly one candidate fits), then call `enroll` with that `task_id` once. The
current Host opens exactly one native gate, without chat pre-confirmation, and
enrolls the task in this workspace: no Lane worktree and no Executor tab is
created. `enroll` is admitted only under this live `drive` entry in the bound
workspace. Enrollment requires a non-conflicting baseline: the task's own
TaskIntent and bound Spec are exempted as planning files (`planningPaths`), and
pre-existing staged or unstaged files outside the task's `scope_hint`
(including Initiative planning drafts) stay untouched and do not block, while
any other overlapping tracked, staged, or untracked dirty path refuses with `workspace_not_clean: <paths>` before the gate opens, and nothing
is written. Never stash, discard or commit the user's changes to clear it. The
task's diff, attribution and changed paths are taken from its Enrollment HEAD.
Files beyond `scope_hint` are disclosed in Review evidence, not refused. Then
continue with the [Execution Loop](#execution-loop) below. Planner and
Brainstorm never open that gate; a confirmation given to either is not this
entry. A gate failure preserves the candidate and reports its stable reason plus
exactly one same-Host recovery action; never recommend another Host, worktree,
Direct Path, unmanaged implementation, or automatic retry.

An active claim resumes from its Kernel facts in its own worktree and is never
enrolled again.

For an inline `/drive "<goal>"` (or standalone GitHub Issue) entry when `status` shows no active claim, no
existing `docs/plans/<task-id>.intent.json` or
`.imm/state/intents/<task-id>.intent.json` candidate matches (check `status.local_intents` and targeted `rg -l` instead of listing all of `docs/plans/`), and the goal is
clear and single-task: author a Spec-less local TaskIntent at
`.imm/state/intents/<task-id>.intent.json` using
`imm-kernel intent author --local --from <file> --json` (or `--stdin <<'EOF'`; if `imm-kernel` is not on `PATH`, run `status.kernel_cli_path` directly; no `docs/specs/`, no
`docs/plans/`, and no Git tracking required; `acceptance[i].verification`
accepts canonical `verification_descriptor/v2` JSON objects or strings, `argv` arrays, or
shell-metacharacter-free command strings; keep `scope_hint` within 15 counted paths or supply `scope_size_reason`). When authoring from a GitHub Issue, account for every acceptance item from the Issue — never silently drop manual/browser verification items (keep them explicit or report them to the user). Validate it with
`imm-kernel intent validate .imm/state/intents/<task-id>.intent.json --json`
(`enrollment_ready: true` without Git tracking), then immediately call `enroll`
with `task_id` (outer-ring `routine` enrolls without a secondary popup under the
live `/drive` entry token; middle and inner rings keep their native gate).
Ambiguous or multi-slice goals route to `draw-up`. Terminal settlement uses
`audit_export` (`"local"` by default, storing terminal proof in
`.imm/state/kernel.sqlite` with zero `.imm/audit/` working-tree files unless
`audit_export: "git"` is set).

`status` is a read, not a freeze. It stays readable while the scope holds
unstaged or untracked paths and returns them as a `warnings` entry beside the
projection.

Before the first Enrollment of a candidate TaskIntent, confirm the Planner
returned `tracker_associated` — but only when the candidate belongs to an
identified GitHub-carried Initiative. Standalone TaskIntents and Local
Initiatives carry no tracker prerequisite: their Enrollment needs only the
validated candidate. When membership is uncertain, resolve it against the
Planner's carrier decision before treating the candidate as exempt; do not
assume either way. For a GitHub-carried Initiative, `tracker_projection_failed` or
`awaiting_user_initiative_confirmation` blocks that Enrollment until the same
complete carrier batch succeeds; report the stable carrier reason and its exact
retry action instead of enrolling. A carrier command the Host refused, cancelled,
or never ran is not a completed batch, and a later `drive` entry does not
clear it. This pre-Enrollment gate is distinct from the post-settlement tracker
projection below.
For a new single-task entry this check runs before `enroll` (Child entry
included).

TaskIntent defines the goal, acceptance, and `scope_hint`.
Historical prose Plans and State Ledgers are read-only history, not execution
instructions. Do not create Steps, workflow profiles, follow-up ledgers, or
successor Plans to drive a Kernel task.

On the Claude Host a read-only internal role is dispatched through the `Agent`
tool by its plugin agent type — `immune-brain:immune-brain-qa`,
`immune-brain:immune-brain-ui-review`,
`immune-brain:immune-brain-advisory-reviewer` — and architecture exploration uses
the Host's own `Explore` agent. The agent definition, not prompt text, bounds
that role's tools. On Pi the agent configuration belongs to the Pi user and the
read-only boundary remains prompt text; the Pi dispatch rules are unchanged.

Before a child dispatch, read the [Subagent Dispatch Protocol](./docs/reference/subagent-dispatch-protocol.md#authorization).
Never load an internal role as a public Skill or spawn another loop process;
The standalone `fix-pr`
is a host-native repair entry, never dispatched as the Loop role. Internal
`test-fixer` and `fix-pr` repairs remain bounded by the enrolled TaskIntent.

## Execution Loop

Continue while the current projection has a valid action. Pi's response boundary
and Claude's Stop Hook re-read facts for the active session binding. A valid action
returns to this Loop; waiting Review/Executor invocations keep their existing call
identity. Submit a returned verdict before editing; use projected recovery after
a rejected submission. Only changed task/delivery facts or scoped source bytes
reset substantive progress. Unchanged observations stop with one recovery
action; status, formatting and repeated failed commands do not reset the count.
A Slice ends at its own terminal proof.

1. For an active task, implement the enrolled acceptance in the current
   conversation, applying `docs/reference/layering-rules.md` when the repository
   declares layers. On a fresh enrollment, `submit_assurance` means implement first,
   not call `advance_assurance` immediately: implement, run focused checks, stage,
   then advance. `implementation_pending` names this no-changed-path case.
   `scope_hint` is an estimate; disclose changed files beyond it
   as `beyond_estimate` in Review evidence instead of revising scope. Preserve
   frozen acceptance and the bound Spec, and respect hard no-touch paths. Run focused
   checks. Before `advance_assurance`, inspect ownership and stage only the exact
   task-owned paths needed for delivery. Do not hand routine task-owned staging
   to the user. If a file mixes pre-existing user changes with task changes and
   the task-owned hunks cannot be isolated reliably, stop with that ownership
   conflict instead of staging the whole file. Staging grants no commit or push
   authority. Enrollment stages only the task's TaskIntent and bound Spec;
   nothing commits them, so never stage or commit those paths by hand
   and never ask the user to. Complete the [Executor Delivery Evidence](role-prompts/executor.md#delivery-evidence)
   table for rework only; a first delivery needs no table. At settlement, pass
   the Executor's [Settlement Disclosure](role-prompts/executor.md#settlement-disclosure)
   (3–5 decisions made and assumptions relied on: defaults chosen, out-of-scope
   trade-offs, and requirement reinterpretations when two requirements
   conflicted) via `advance_assurance`'s optional `settlement_disclosure`
   parameter so the Kernel persists it in the durable `TaskRecord` settlement
   record alongside QA evidence and forwards it to Review — not into the
   transient completion output — so the reviewer reads a ready-made list instead
   of reverse-engineering the diff. This disclosure is durable evidence, never a
   machine gate, quiz, or confirmation step.
   Executor checks are diagnostic evidence, not a QA or Review approval.
2. Call `advance_assurance` in the foreground and consume its direct terminal
   result. The Kernel freezes the artifacts itself before QA: it binds Git
   content identity in place without relocating source paths. A simple task has
   TaskIntent only; a complex task may bind one active Spec. Deterministic QA
   runs all descriptors in the task's working directory. Content outside the
   scope, and untracked or ignored files, are the user's environment and are not
   compared. Do not dispatch a separate per-Step QA Agent.
3. On `review_ready`, run the returned `review_session` once: prefer
   `run_command` when present (it opens one interactive reviewer in the task's
   working directory with `review_profile`, records `session-meta.json` and
   a 0-byte `session-await.json`, and awaits completion in one command), or fall
   back to `create_command` (which prints JSON carrying `handle`) followed by
   `await_command` to wait once for the reviewer to write its strict JSON
   verdict to `output_path` in the session's ignored result slot (`await_command`
   writes `session-await.json` atomically via `--await-out` and accepts optional
   `--timeout-ms`; a bounded timeout returning `transition: "timeout"` with
   `state: "working"` means the reviewer is still running normally — keep
   awaiting the same handle rather than counting it as a repeated failure or
   stopping early). When
   `entry_submitted: false` is reported, a startup dialog (such as workspace
   trust) held the entry back: relay it to the user, send nothing into the tab,
   and after they answered run `resume_command` with that handle once, then
   `await_command`.
   Then call `submit_review` once. The receipt is a file, never terminal text, and `submit_review` is
   never polled. Never dispatch the authority Review as an Agent, and do not
   replace this snapshot-bound reviewer with a generic role dispatch. The Parent
   cannot issue its own QA or Review pass. Consuming `submit_review` and
   `submit_verification` verdicts automatically stop the supervised session and
   return `session_stopped: true`; run `stop_command` with the same handle only
   when the consuming result explicitly returns a fallback `stop_command` (for
   example `session_stopped: false` or legacy runtimes without auto-stop). A
   failed, pending, or rejected round keeps the tab open for inspection.
   A session that stopped without writing the file returns
   `review_session_aborted` and releases the round. A `review_preparation_failed`
   result with `review_profile_required` means no profile binds the `reviewer` role:
   set `agents.reviewer` in the user or project configuration, then call
   `advance_assurance`; QA settlement is retained. The same result with
   `review_config_invalid` means the user `agents` table itself is invalid: its
   `reason` names the file and key path to fix, `recovery_action` names the same
   value, and QA settlement is retained.
   The Review transport is selected from the Parent's environment: inside Herdr
   (`HERDR_ENV=1` with `HERDR_WORKSPACE_ID`) the session runs on `herdr`;
   otherwise, inside Herdr.app or any terminal that reaches a local herdr-core,
   it runs on `herdr-core`, and inside Herdr.app it opens as a new tab in the
   Parent's own space. `review_transport_unavailable` means neither Herdr nor a
   local herdr-core answered: run the task's session inside Herdr or Herdr.app,
   or start a local herdr-core, then call `advance_assurance`, which reuses the
   retained QA. On `verification_ready`
   run its `verification_session` through the same single-step `run_command` (or
   create, await, and fallback stop) sequence; a `verification result pending`
   answer means it has not written its receipt yet. Without a session, invoke its exact `agent_params`
   as one foreground verifier, then call `submit_verification`
   without a result to use the Host-observed receipt.
   Follow a returned `review_ready` or `awaiting_user` through the same loop.
4. Follow the returned Kernel obligation. Fresh QA suffices for routine work.
   Normal completion does not require a second user confirmation.
5. For rework, follow the projected artifact state before editing. Submit the
   rework verdict first, then edit. After the Kernel returns the artifacts to
   active,
   make the fix, resolve findings only after fixing and verifying their cause,
   then run the newly required obligations. Changed snapshots
   invalidate old evidence; run the newly required obligations. On the second
   rework of one acceptance id or anchor, the fix response must either state why
   it covers every known trigger class of the violated invariant — the shared
   guard, not only the reported path — or declare the trigger outside the
   accepted contract and answer with `refute_finding` bound to fresh QA evidence
   for that acceptance. Escalating a local heuristic a third time instead of
   choosing one of those two responses is the loop this step exists to break.
   A `submit_review` rework result that carries `convergence` marks the
   obligation deterministically: each `{acceptance_id, streak, obligation:
   "generalize_or_refute"}` entry says Review drew a blocking finding on that
   acceptance in `streak` consecutive rounds, so the fix response for it must
   take one of those two responses now. The entry changes no round budget,
   `replan_required` finding or verdict; pass it to the Executor with the findings.
   When two fixes that share one premise fail the same gate, write the premise
   in one sentence, name the actors that hold it, and remove the assignment
   embodying it. Do not start another fix until that is done.
   A finding whose defect lies inside the TaskIntent goal and acceptance is
   ordinary rework even when no acceptance names its exact case: fix the code,
   add the test that pins the case, and dispose the finding. It is never a
   reason to revise the Intent. Acceptance text states principles; enumeration
   of specific inputs belongs in tests, so never append a single input case to
   an acceptance assertion in order to close a finding.
6. An unresolved decision pauses only dependent execution. On `awaiting_user`,
   invoke `request_authorization` directly before ending the turn; use the
   Decisions and Recovery route for its native-gate handling. End the turn if
   the decision remains unresolved, is cancelled, or the gate fails. Otherwise
   continue from the returned projection. Stop on terminal `done` or `stopped`,
   explicit cancellation, or a failure without a safe projected action.

Read zero-write `status` after interruption, ambiguous mutation results, absent
projections, or suspected external changes; do not make duplicate
post-settlement `status` calls once `submit_review` or `advance_assurance`
already reports `state: "completed"`. Wait reactively on background commands and
supervised sessions without creating redundant `schedule` polling timers or
detached jobs; when resuming an interrupted Review or Verification session,
reattach with `imm-kernel session await` on the recorded handle instead of
polling `imm-kernel session read` in a loop.

## Decisions and Recovery

- Resume from authority facts, not prose. After an uncertain interruption, bind
the exact `task_id`, `run_id`, record revision, lifecycle, artifact state,
obligation, and claim from the Kernel projection before acting. A compaction
heading, a Handoff summary, an Issue state, or any other prose summary is not
authority and can be stale or wrong: when it conflicts with the projection,
correct the prose and resume the existing owner instead of trusting the summary.
- The workflow stages are distinct and never inferred from one another:
authored, validated, published, enrolled, assured, and completed each require
their own evidence. An open or closed Issue is not Enrollment or completion; a
published Issue is not Enrollment; a plan-only delivery is not execution
readiness.
- A falsely claimed later-Slice enrollment is a summary defect, not authority.
Retain the actual owner, and do not create or replay a mutation, gate, or
completion to match the prose. Summary production outside this repository is not
locally fixed; the consumer-side protection is these rules, and a producer bug
is recorded as a separate follow-up rather than resolved here.
- `scope_hint` is an estimate (ADR 0028). Deliver files needed for the accepted
  outcome and disclose paths beyond it as `beyond_estimate`; a missing caller,
  test or generated mirror does not require a scope revision. Any scope-only
  revision that keeps the bound Spec path is `compatible` through `revise_intent`,
  including additions, removals,
  directories and globs; it has no same-directory exception or `scope_added:`
  history. A change of goal, bound Spec design or decomposition returns to
  Planner's Enrolled Intent Revision route: Planner prepares the complete
  proposed revision without replacing the active owner, and the current Loop
  submits it through Kernel revision authority. Bounded test or PR repair stays
  inside the same TaskIntent.
- Revision ownership: the Loop owner prepares a scope or acceptance revision in
  the executing session. Planner's route is for a change of goal, bound Spec
  design, or decomposition, and returns any other proposal to the executing
  session. No Host refuses a file edit because of the session's entry.
- Run entry decision hosting (ADR 0025). The literal-user `drive` entry needs
  no chat confirmation; `enroll` keeps one native gate for single-task
  middle/inner-ring entries, whereas outer-ring `routine` single-task entries
  and active `/drive <Initiative>` serial entries (`enroll` with
  `initiative_slug`, including `critical` Slices) are entry-authorized directly
  under the live entry token without upfront or per-Slice native confirmation
  popups, and the entry token also governs same-Host recovery.
  Within one entry, only a side-effect-free rejection is retried, at most twice,
  and preflight is rerun before each retry; judge retryability from the
  rejection text and `recovery_action`. `plan_changed`, `head_moved` and a claim
  conflict are never retried, and a third native-operation failure suspends
  the run: native gates refuse until the user replies in the same session,
  which resumes it with the token intact. Only settlement, `SessionEnd`, a
  cancel or planner entry, or a lost bound identity end the token. When
  preflight names a deterministic fix (for example a `.gitignore` that ignores
  `.imm/audit/`), apply it, commit the fixed files alone in one commit even under
  `Git integration: manual`, list that commit in the manifest, then retry. Push,
  PR, credentials, breaking intent revision and rework exits still stop for the
  user.
- Effects are separate grants. A stage-only recovery restores staging and grants
  no commit, push, or publication; an existing exact approval stays usable
  without another chat gate.
  Before a new outbound research call, check the project's existing channel and
  data scope; a public article, a mock, or a local read-only database authorizes
  no new provider or data effect.
- Text instructions are contracts, not a hard bash sandbox. They guide and are
  reviewed; the Kernel authority gates remain the real boundary.
- Frozen acceptance remains the authority subject (ADR 0026). Acceptance
  changes wait for the literal user's native gate. Existing records with
  delegation fields remain readable (ADR 0028).
- Invoke `approve_breaking_intent_revision` with the complete next intent
  directly; the native Host gate is the single user decision. Do not overwrite
  enrolled intent sidecars or ask for chat pre-confirmation. A later session that
  finds the revision already committed (`status` `projection.intent_revision` above the claim's enrolled
  revision) continues the Execution Loop; resubmitting it returns
  `intent_revision_committed` with the user's confirmation. A breaking revision
  is used when the authority subject changes, including acceptance or a bound
  Spec change; scope-only changes keeping the bound Spec path are compatible.
  A defect inside the existing goal and acceptance is rework under the
  Execution Loop, not a revision, and the acceptance length limit is never
  worked around by shortening words: when an assertion grows toward it, the
  assertion is enumerating cases that belong in tests.
- On `awaiting_user`, invoke `request_authorization` directly for a concrete
  unresolved decision or rework authorization, not risk tier alone.
- When the user explicitly asks to stop an active task, invoke the Kernel stop
  operation through the invoking Host directly. Its single native confirmation
  authorizes existing Kernel stop settlement.
  Cancellation is not task termination. A busy invocation must finish or be
  cancelled through existing Host controls before requesting stop; never clear
  claims manually or use this operation to force-kill QA.
  A stop never waits for a clean workspace (ADR 0045): do not repair the diff,
  baseline, intent file or Spec first. If the Host cannot open the stop, give the
  user the `human_exit` command to run in their own terminal; never run it for them.
- After interruption or pause on an already-bound run, an explicit user
  continuation reply in the same session (such as "继续" / "continue") resumes
  the bound run via `status` without re-invoking `/drive`; ordinary input when
  no run is bound still never creates a Managed binding.
- After interruption, run only the pending obligation.
  Own-claim technical rework is repaired directly in the current conversation
  (only dispatch a child agent when bounded multi-domain work warrants it), not
  sent to user authorization.
  Repair and verify the cause, then dispose each identified finding explicitly by
  `resolve_finding` or evidence-bound `refute_finding`. Local green cannot close
  findings or settle the task; obtain fresh Kernel QA and required Review.
  Environment preparation/resolution/integrity failure is not an assertion finding.
  Use its canonical descriptor reference/digest, phase/outcome, timing and byte
  counts to diagnose.
  The stage decides what else a failed result carries. A `prepare` stage ending
  in timeout, nonzero exit or output limit adds `prepare_observation` to the
  direct Tool result only: the execution conditions (the task's working
  directory), the declared timeout, and the end of stderr with control
  characters other than newline and tab removed. It is never persisted. A
  failing `check` stage returns no output text at all. A `protected_input_or_output_drift`
  failure adds `prepare_observation.drift_paths`, the in-scope paths that
  differ from the frozen snapshot, to the direct Tool result only; restore or
  stage those paths before a fresh attempt. Re-entry does not blindly retry an
  unchanged failure. Fix the environment before a fresh attempt.
  Scope/authority exceptions still use their existing native gates. A committed
  QA result is honored; an interrupted precommit QA run produces no approval.
  Do not rerun fresh QA simply because Review was interrupted.
- Preserve fresh QA and follow the Host's exact `recovery_action`; an unchanged
  envelope returned by `advance_assurance` alone does not authorize redispatch
  of an already-dispatched reservation. Keep a reservation only if the Host
  reports it valid; obtain a new
  one only through its supported recovery. If the returned action cannot clear
  the observed fault, report that concrete Host blocker rather than loop.
- Missing tools, credentials, invalid projections, or repeated unchanged failures
  stop with a concrete cause. Cancellation performs no decision write and is not
  task termination. Explicit task stop uses its native authority gate.
- Executor decisions and assumptions at settlement: pass 3–5 concise items
  (defaults chosen, out-of-scope trade-offs, and reinterpretations when two
  requirements conflicted) via `advance_assurance`'s optional
  `settlement_disclosure` parameter so the Kernel persists them in the durable
  `TaskRecord` settlement record alongside QA evidence and forwards them to
  Review — not into the transient completion output (see
  [Settlement Disclosure](role-prompts/executor.md#settlement-disclosure)), so
  reviewers read the list directly instead of reverse-engineering the diff.
  This disclosure is evidence only — it adds no machine gate, quiz,
  confirmation step, acceptance change, or reviewer-side disclosure rule.

## Review and Learning

Reviewers are read-only and bound to the frozen snapshot. They cannot edit files,
write planning artifacts, mutate Kernel state, or settle decisions. Report all
substantiated blockers in one round, tied to acceptance or a concrete regression;
separate optional advice from blockers. Suggestions alone do not justify rework.
Inspect archived pass advice in `attestations[].advisory_findings`, not only
record-level `findings`. Cite its record/attestation before claiming it is
archived; session-only notes are not durable evidence. Reuse this storage rather
than creating another advisory archive.
Use the returned verdict schema exactly, including omission of unsupported fields.
A Review pass verdict's approval must carry `inspected_paths`: an array of
unique repository-relative path strings listing every path of the reviewed
change set, deleted paths included; an empty change set is listed as an empty
array. A path may be listed only after its diff was read, or the
[code-review role's generated snapshot proof](role-prompts/code-review.md#generated-snapshot-proof)
was completed for an eligible added Drizzle snapshot, or its
[whole-file deletion or declared derived-bundle proof](role-prompts/code-review.md#whole-file-deletion-and-declared-derived-bundle-proof)
was completed for an eligible deleted file or declared derived output and named
in `approval.summary`. A pass that omits any changed path, lists a path outside
the change set, or duplicates a path is rejected as a correctable invalid
verdict.

Authority Review is a separate explicit Code Agent session, not an Agent call.
The runtime writes the review brief into the session's ignored result slot
`.imm/state/sessions/review-<operation>/` inside the task's working directory
and returns `review_session` with `review_profile`; `run_command` (or
`create_command` + `await_command`) opens one interactive reviewer in that
directory, loading the runtime `authority-review.md` contract (`runtime/prompts/authority-review.md` / `dist/role-prompts/authority-review.md`) and the brief, records `session-meta.json` and 0-byte `session-await.json`, and awaits completion. The brief names `base_head` and the
immutable `review_commit`, and the reviewer reads the diff with read-only Git.
The slot is inside the working directory, so the reviewer Host asks no
directory-trust question. `run_command` / `await_command`
waits once for the agent to write the strict JSON verdict or verification to
`output_path`, the only path its write allowlist carries. Terminal text is never
a receipt, and the same tree guard covers the interactive session. The hidden
background `--print` process transport is retired: with neither Herdr nor a
local herdr-core, both Review and Verification preparation fail with
`review_transport_unavailable`, naming both transports, and one same-Host
recovery action that never falls back to a hidden process.
`run_command` / `await_command` also writes its result to `session-await.json` beside the
receipt, so a session that ended or went idle without writing `output_path`
releases the round as `review_session_aborted` / `verification_session_aborted`
instead of reading as still running. `submit_review` / `submit_verification`
auto-stops the single round (`session_stopped: true`) once the Kernel consumes a
valid receipt into a pass, a rework, `verification_ready`, or `awaiting_user`,
returning `stop_command` only as a fallback when auto-stop fails or cannot run; a
failed round, an aborted session, a changed tree or a non-JSON output keeps the
tab open and runs no stop.
Releasing the reservation removes the brief and the output with the
result slot. A finished review
releases its reservation without a Review round when the receipt is not one
strict JSON object (`review_output_invalid`), when HEAD, the index or tracked
content differ from the reviewed tree (`review_tree_changed` with the changed
paths). The runtime restores those tracked paths, including a reviewer commit,
to the reviewed tree and releases the round. Call `advance_assurance` for a
fresh review. Untracked files are left untouched. If the reason still says to
restore the paths, the automatic restore did not finish. A session that has
not written its file is not an error: `submit_review` retains the reservation. A
blocked `submit_review` is recovered only through its returned `recovery_action`.
Findings verification after a CLI Review is an explicit session too (ADR 0039):
`verification_ready` returns `verification_session`, which opens one verifier
session of the reviewer Host on the reviewer's model and
writes its JSON receipt to the reservation's `output_path`. `submit_verification`
reads those bytes twice and binds them as the receipt; an invalid or missing
verifier receipt keeps every finding. A verification that follows no CLI Review
keeps its Host subagent dispatch through `agent_params`.

Delegated read-only role prompts follow the user's interaction language:
include `"interaction_language"` in the delegated role context with the current
reply language (the current explicit user instruction, else the project
`AGENTS.md` reply-language default, for example `"中文"` or `"English"`), so
role findings and summaries arrive in the user's language. Machine contracts
stay literal regardless. Omit the field to keep English role output.

The internal Compounder is optional: only closed work with structured evidence
of a reusable Learning may route to it. Routine completion creates no Learning.
It cannot approve successors or delay terminal settlement. A projection with
`recommended_authority: user` must not dispatch successor work automatically.
When the Compounder returns an `enforcement_candidate`, the Parent reports it
in the completion report as a suggested follow-up check, naming its
`mechanism` and `proposed_location`. It is advice only: never dispatch, enroll,
or author a TaskIntent from it, and it does not delay settlement.

The Host may attach an opted-in GitHub projection after settlement. Only a fresh claimless
`done`/`stopped` projection plus its exact terminal tombstone projects
`completed`/`not planned`; Enrollment performs no GitHub projection. Report a
tracker failure separately.

## Observable Output

Emit progress at execution start, QA/Review phase changes, failures, and terminal
stop. Every Agent round has one dispatch line and one result line; never claim a
successful collection on timeout, cancellation, malformed output, or stale identity.
Normal conversation and visible Tool calls are the observation surface. Do not
narrate routine projection reads or add Footer status content.

Every exit includes a concise summary:

```text
Task:
Completed work:
QA:
Review:
Stop reason:
Next action:
```

Every line reports authority evidence, not prose inference: name the exact
task/run identity and the observed lifecycle, artifact, obligation, and claim
facts that decided the exit. If a summary claimed more than the projection
proves — for example a later Slice as enrolled or the task as completed — report
the projection instead and correct the prose. When the bound Spec lists `manual`
scenarios owned by the settled Task's Slice, add one line naming those scenario
IDs as pending manual walkthrough; the line is informational and changes no
stop reason, obligation, or completion fact, and is absent when that Slice owns
no manual scenario.

Append a history digest to the exit summary: the TaskRecord `history[]`
action-and-reason entries, condensed, so the completed work is traceable to the
recorded actions that produced it.

Record the Executor's 3–5 decisions and assumptions (defaults chosen,
out-of-scope trade-offs, and conflicting-requirement reinterpretations) via
`advance_assurance`'s optional `settlement_disclosure` parameter into the
durable `TaskRecord` settlement record alongside QA evidence (and forwarded to
Review) — not into this transient completion output; it is recorded as evidence
only, with no machine gate, quiz, or confirmation step.

When a task settles `done` (`completion_ready: true`, `claim: null`) on a
non-default branch (neither `main`, `master`, nor detached `HEAD`) with pending
staged task/audit changes (`manual`), unpushed commits ahead of upstream, or no
open Pull Request for that branch, emit the exit summary and `history[]` digest
first and then proactively open **one** current-Host confirmation prompt in the
same turn naming the exact branch, remote (`origin/<branch>`), any pending
`manual` commit paths, proposed PR title, and linked Issue (`Fixes #<n>` when
evidenced). On explicit user confirmation, execute sequentially in that turn:
under `manual`, commit only the settled task's scoped paths and exported
`.imm/audit/<task-id>/<run-id>/` pair, then `git push -u origin <branch>`, then
`gh pr create` (or push-only update if an open PR already exists). On `main`,
`master`, detached `HEAD`, or user decline, perform no commit, push, or PR
creation; never run unconfirmed `git push` or `gh pr create`, and never use
`--force` or `--amend`.

## Failure Output

For `settlement_unknown`, call `advance_assurance` once to reconcile the Kernel
projection before resuming; never replay the uncertain write directly. The runtime
retries only explicit `EINTR`/`EAGAIN` failures of its initial projection read, once,
with cancellation checks. Semantic authority errors and mutation failures are not
retryable reads. For `review_preparation_failed`, repair the reported transport or
environment cause before advancing; committed QA remains valid. For
`verdict_invalid`, correct the existing payload once and resubmit without another
reviewer dispatch. If correction fails, report the schema failure and stop the
correction loop.

For `layout_not_ready`, the failure names a Kernel-owned or known `.imm/state`
entry that conflicts with the layout: report that path and the one recovery action
it returns, never move or delete the entry, then stop; do not read runtime source
to diagnose the layout. For `layout_migration_required`, a retired owner-free
file store awaits migration: report `status.storage_layout` and the returned
`imm-kernel migrate --storage-layout` recovery action, then stop. For
`layout_recovery_required`, a pending retired transaction marker blocks
migration and `imm-kernel migrate --storage-layout` refuses it: report
`status.storage_layout` and the returned `recovery_action` to settle or recover
that marker with the writing runtime first, never advise running
`imm-kernel migrate --storage-layout` before settling, then stop. Unrecognized `.imm/state` entries are warnings that never
block: report them only if the result lists them. A serial Initiative `enrollment_refused` that lists TaskIntents not
Git-tracked opened no gate: report those paths so the user can add or commit them,
then enter `drive` again.

For failures, name the cause, stages already committed, the safe retry boundary,
exactly one next action, and the `human_exit` text when the result carries it. Distinguish user approval from environment repair
and runtime failure. Do not ask the user to manually switch internal roles.

## Unattended Worktree Delegation

When `imm-kernel inspect --json` reports `delegation.unattended: true` (a lease
granted externally by the host via `imm-kernel grant-worktree --unattended`),
`drive` operates in non-blocking unattended sandbox mode on the isolated worktree:

- **Zero-prompt Enrollment**: `enroll` authorizes `routine`, `material`, and
  `critical` TaskIntents automatically as `assurance_kernel/task_record/v5`
  with `authority_source: "delegated_worktree"` (and
  `confirmation_source: "delegated_worktree"`) without opening interactive
  MCP elicitation or terminal selector prompts.
- **Single-round inline TaskIntent**: When no pre-drafted `docs/plans/*.intent.json`
  or `docs/specs/*.spec.md` exists, build an inline lightweight `TaskIntent` (via
  `enroll` with `intent` or `imm-kernel intent author --local --stdin --json`),
  atomically persisted in git-ignored `.imm/state/intents/<task-id>.intent.json`
  only after preflight and confirmation succeed, plus `.imm/state/kernel.sqlite`
  (`intent_snapshot`), without forcing git-tracked `docs/specs/*.spec.md` creation.
- **Full Kernel gates preserved**: `TaskIntent` scope lock, contract-drift checks,
  deterministic QA raw exit codes, isolated Reviewer signature, and pre-complete
  clean-worktree local settle commit (with repo hooks suppressed so hooks cannot
  bypass `--no-push`/`--no-tracker`, plus byte-exact tree guard verification, and
  `audit_export: "local"`) remain 100% enforced.
- **Side-effect fences**: Honor `delegation.no_push` (local settle commits only,
  zero `git push`) and `delegation.no_tracker` (zero remote GitHub Issue or PR
  write-back). Agents must never invoke `imm-kernel grant-worktree`; leases are
  bound to the granting branch and re-validated on every read.
