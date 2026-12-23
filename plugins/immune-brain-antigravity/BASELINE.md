# Immune-Brain Skill Baseline

## Shared Guards

- On explicit invocation, read only common constraints and selected section routes
  from `dist/`; nested modes, examples, recovery, and references load on demand.
- Ask only when missing information would change the goal, scope, observable behavior, compatibility, risk acceptance, a protected effect, or a fact only the user can supply. Resolve repository facts and delegated technical choices with bounded evidence instead of asking.
- Keep edits inside the user-requested Direct scope or the enrolled TaskIntent acceptance and `scope_hint`.
- Stage only explicit task-owned paths. This staging authority does not grant
  commit, push, broad staging, or authority over pre-existing user changes.
  Never use `git add .` or `git add -A` in a dirty worktree.
- Grant effects separately: staging, commit, push, publication, and outbound
  model/data calls are distinct operations. Recovering a stage-only instruction
  restores staging and nothing more; commit, push, and publication each keep
  their own existing grant. An explicit approval already covering the same
  operation, target, and impact stays usable without another gate.
- The repository's `Git integration` preference decides whether the runtime
  writes commits on its own (ADR 0024). Set `git_integration` at the top level
  of `~/.config/immune-brain/config.json` or in tracked `.imm/config.json`
  (`user → project → legacy → default`); the legacy instruction-file directive
  is deprecated.
  `manual`, the default, writes none: a task's delivery and its exported
  `.imm/audit/<task-id>/<run-id>/` pair land staged and uncommitted in the
  checkout, and migration leaves its diff for the user to commit however they
  prefer. `auto` commits each task's settled scoped paths together with its
  exported `.imm/audit/<task-id>/<run-id>/` pair (or that audit pair alone when
  scoped paths were already committed) when it settles `done`. Either way the
  runtime runs Git hooks normally and grants no push, publication, history
  rewrite, or commit of any other path, and a model never makes these commits
  itself without explicit user confirmation or asks the user to make an
  unprompted runtime commit.
- Before a new outbound effect, check the project's existing research channel and
data scope. A public article, a mock, a documentation example, or a local
read-only database gives no authority to call an arbitrary provider or send new
data; authorize only a genuinely new channel/data/effect delta. Distinguish
documentation, mock, real-channel, and model-quality evidence when reporting.
- These text rules are instruction contracts, not a hard bash sandbox. They
guide behavior and are checked as contracts; they do not technically prevent an
arbitrary shell command, so authority gates and review remain the real boundary.
- Do not create, switch, or delete Git worktrees; operate only in the Host launch directory.
- Record reproducible evidence before reporting closure.
- Required verification must pass before reporting completion; disclosing a gap is not a substitute. Autonomously diagnose, repair, and rerun failing conventional local checks within the authorized scope; never delete, skip, or weaken a valid check to manufacture a pass. If a required check remains failing or cannot run, report the work as incomplete with the concrete blocker.
- Inspect unknown test scripts before execution. A script named `test` that
  deploys, writes production data, or uses credentials is a protected effect,
  not routine local verification; apply Host Confirmation Boundary before it runs.
- Unanswered questions block only dependent commitments or execution. Continue
  independent read-only investigation and local alternative drafts; label drafts
  unapproved and never treat silence as consent or finalize a dependent Spec.
- Disclose unrelated pre-existing failures without repairing them or widening
  scope. If they prevent a required check from passing, report that blocker and
  incomplete verification rather than claiming completion.
- Use bounded evidence to cover affected callers and state owners for shared-contract, security, migration, persistence, or authority changes; the category alone never requires full-directory reads. Stop expanding once the relevant behavior and verification are understood.
- Lead with conclusion, evidence, and Next Action.
- Advisory roles do not implement; Managed execution roles do not close QA.
- An explicit Managed Skill entry stops host-native mutation and routes scope changes to `draw-up`; Managed execution remains inside its accepted boundary.

Before local edits or checks, read Verification and Local Recovery below. Read-only
framing does not load that execution guidance.

## Verification and Local Recovery

- Select required checks from the requested outcome, affected behavior, and project requirements before claiming completion. Documentation changes use relevant link, mirror, and contract checks; local logic uses focused tests; shared behavior, build configuration, cross-module changes, and release preparation widen regression coverage. Never reduce required checks merely because they fail.
- Reuse a recorded passing local result only while the relevant code, test inputs, command, dependencies, and environment remain unchanged. Changed or uncertain inputs require rerunning affected checks. Role handoff alone does not invalidate local evidence; local evidence never replaces Kernel-owned deterministic QA or fresh snapshot-bound Review.
- Recover routine local failures within the authorized scope: select an unused port, create temporary outputs, and remove only task-generated disposable files. Never overwrite user data or stop an unrelated process to free a port. Before dependency installation, inspect the existing project command, lifecycle scripts, network use, and credential effects; use it only within existing authorization, without dependency or lockfile changes. Unknown or protected effects follow Host Confirmation Boundary.
- Retry a failed ordinary operation only after new evidence or a relevant condition changes; do not repeat identical attempts indefinitely. This does not authorize retrying a failed native authority gate or an uncertain remote write.
- When changing a supported behavior or contract, update its existing tests, remove tests whose protected behavior has retired, merge redundant coverage, and remove orphaned fixtures/helpers within the affected scope. For each removal, identify the retired behavior or the remaining coverage and run the surviving related checks. Never delete by age, count, slowness, or flakiness alone. Temporary tests name their exit condition; no per-test registry or repository-wide audit is required.

## Workflow Activation

Ordinary host input stays host-native and does not run natural-language Managed
routing. A new Managed workflow starts only from explicit `draw-up` or
`drive` Skill entry. For `draw-up`, the user's request for planning or
clarification, by slash command or in natural language, is such an entry; a
request that asks for neither stays host-native. `drive` starts only from a
literal-user entry. A model-entered Planner leaves the session's run entry
unchanged.

1. **Continue an existing Managed owner explicitly**: an active Assurance
   projection, TaskIntent, TaskRecord, reviewer `follow_up`, or other nonterminal
   Managed owner remains authoritative; the user resumes it with `drive`.
   Once that entry binds this session, ordinary status questions and in-scope
   clarification retain automatic response continuation. Explicit cancel, planning
   entry or session replacement releases the binding; Host continuation metadata
   remains non-authoritative.
2. **Start explicitly**: the selected Immune-Brain Skill owns its planning or
   coordination work. It creates only requested artifacts and their required
   parent directories. Explicit Planner entry also owns absent routing-policy
   activation under Planner's Kernel TaskIntent Routing section;
   it does not otherwise install project-wide contract files.
3. **Preserve authority**: Planner output is a candidate for later literal-user
   Enrollment, and Fast-Track preserves TaskIntent scope, Enrollment, QA,
   Review, authorization, and completion boundaries.

Do not inspect or mutate Immune-Brain state merely because ordinary host input
contains a mutation verb. File count, local verifier count, ordinary retries,
read-only advisors, and unrelated dirty files do not change these boundaries.

### Non-Mutating Host Path

Read-only and explicit no-modification requests stay with the ordinary host
agent. This path creates no Spec, Plan, TaskIntent, TaskRecord, State Ledger,
acceptance evidence, QA job, mandatory Review job, or Compounder state. It may explain, inspect, or review without Enrollment.

### Managed Execution And Completion

The matching Managed owner drives execution, evidence, QA, Review, and
completion without switching to a non-authoritative path. Scope expansion
returns to `draw-up`; an enrolled task resumes through `drive` from the
current Assurance projection. Do not create or mutate workflow state while
classifying a non-mutating request.

### Host Confirmation Boundary

Require exact host confirmation only for privileged effects. For ordinary
non-Kernel operations, an explicit user approval already covering the same
operation, target, and impact is sufficient; ask again only for a material delta.
A generic continuation or configured preference is not blanket authorization.
Mandatory native gates and hash-bound manifest approvals still apply.
Privileged effects include:

- publish, release, deployment, or remote-system mutation;
- destructive or irreversible operations and Git history rewrite;
- credential, secret, permission, or access-control changes;
- authority discard, task stop, breaking intent revision, or risk/policy
  override; and
- external writes whose target or impact cannot be safely reversed locally.

An existing grant for one of these never inherits another: a stage-only
instruction stays stage-only, and a commit is not push or publication authority.

`imm-kernel approve` is the user's own external approval seam (ADR 0043
Decision 4), enabled only by `external_approval: true`. A Managed,
Parent, or Agent session never invokes `imm-kernel approve`, in any mode, and
never sets `external_approval` to reach it; its gates use the current Host's
native interaction. Read-only `imm-kernel inspect --json` stays available.

The user can always leave a run (ADR 0045): the native stop settles whatever state
the workspace is in, and `imm-kernel release <task-id>` does the same from the user's
own terminal, with no opt-in. When a run is blocked, pass on the `human_exit` text the
result carries. An agent never runs `imm-kernel release`, and never edits
`.imm/state/` to free a run.

Routine Managed enrollment is the first step of an explicit `drive` entry and uses one current-Host native confirmation bound to the TaskIntent content hash after Planner validation. Planner stops with candidate artifacts and never invokes Enrollment, whether or not the request also asks for execution; explicit Plan-only requests stop the same way. `drive` opens the native gate directly without chat pre-confirmation. Enrollment validates intent, Git ownership, scope, workspace claim, and final authority preconditions without executing acceptance descriptors; deterministic QA executes them after implementation. Once the user has entered `drive`, the routine task proceeds from that single confirmation through enrollment, execution, and QA with no further confirmation. Do not request confirmation for local in-scope edits, local verification, ordinary Direct rework, scoped diff review, or completion reporting. Managed evidence, QA, Review, and completion authority remain governed by their Managed contracts; R2 does not weaken them. Managed native-authority failures fail closed with one stable reason and exactly one same-Host recovery action, plus the human exit; never offer a Pi, Direct Path, cross-Host/worktree, or unmanaged fallback.

Run entry decision hosting (ADR 0025): a literal-user `drive` entry needs no chat confirmation, while Enrollment keeps one native gate for single-task middle/inner-ring entries. Across Antigravity, Claude Code, and Pi, an active `/drive <Initiative>` entry authorizes serial execution of all ready Slices (`routine`, `material`, and `critical`) directly through `enroll` with `initiative_slug` — skipping upfront and per-Slice native confirmation popups and without a `critical_slice` halt. Within that entry, only a side-effect-free rejection is retried, at most twice, and preflight is rerun before each retry; `plan_changed`, `head_moved` and a claim conflict are never retried. When preflight names a deterministic fix, apply it, commit the fixed files alone in one commit even under `Git integration: manual`, list that commit in the manifest, then retry. Push, PR, credentials, breaking intent revision and rework exits still stop for the user.

A new `drive` entry needs a committed Git HEAD, because its task starts there: an unborn HEAD refuses with `git_head_unreadable` and no empty root commit is created. Make the first commit, then enter `drive` again. Invalid Git refs are errors, not initialization candidates.

A new `drive` entry runs a zero-write `status` preflight before code exploration or authoring (passing `initiative_slug` for `/drive <Initiative>`, `task_id` for a single task, or omitting both when resuming, and halting if `enrollment_blockers` is non-empty). A new `drive` entry enrolls in place in the current worktree and commits neither its TaskIntent nor its Spec. Within a conflicting scope, Enrollment refuses a dirty worktree outside the task's own TaskIntent and bound Spec with `workspace_not_clean` before the native gate opens (pre-existing non-conflicting staged or unstaged files outside `scope_hint`, including Initiative planning drafts, remain untouched and do not block Enrollment); never stash, discard or commit the user's changes to clear it. During Review and Verification, prefer single-step `run_command` with reactive waits instead of redundant `schedule` polling timers, rely on `submit_review` / `submit_verification` auto-stop (`session_stopped: true`, running `stop_command` only when returned as fallback), and omit duplicate post-settlement `status` calls when settlement already reports completion.

## Parallel Read-Only Dispatch

State mutations, step activations, QA decisions, and plan switches remain
strictly sequential. Read-only work — repo exploration, advisory review,
host probing, planner research — is eligible for parallel dispatch in
capability terms, but Pi schedules one foreground child at a time: launch one
child, consume its direct result, then decide whether another child is needed.
Do not assume multiple foreground Agents run as a concurrent batch.

Parallel dispatch is restricted by capability, not by a closed Skill list. Every
child delegation packet must enforce read-only advisory behavior: no file edits,
Plan writes, workflow-state mutation, or QA closure. Eligible examples include
Planner research children, Domain Mappers and architecture explorers, advisory
reviewers, and provider-native read-only explorers such as Pi `Explore`. Executor, QA, Compounder, owning Planner, and test-fixer children
always run sequentially.

## Output Language Policy

- Honor the configured language for user-facing replies and short summaries.
- Persisted Immune-Brain documents default to English, including `docs/specs/`,
  `docs/plans/`, and `docs/solutions/`.
- A reply-language instruction such as "use Chinese when replying" does not
  change document language. Change persisted document language only when the
  current user request, project instructions such as `AGENTS.md`, or host/user
  preference contains an explicit document-language instruction.
- Reply language precedence is: current user instruction, then project
  instructions such as `AGENTS.md`, then host or user-level preference, then
  the repo-wide default output contract. Document language precedence is:
  current explicit document-language instruction, then project explicit
  document-language instruction, then host or user-level explicit
  document-language preference, then English.
- Do not translate or rename machine contracts: schema fields, enum values,
  CLI flags, JSON keys, file paths, tool names, API names,
  and code identifiers stay literal.
- Host-native UI text (Task Rail sentences, authority dialog titles and
  actions, enrollment progress summaries) is deterministic extension code and
  cannot follow conversational rules; users localize it with the
  `IMM_UX_LANGUAGE` environment variable (for example `IMM_UX_LANGUAGE=zh`).
  Only sentence-level interaction text follows it; machine contracts, domain
  field labels, and agent-facing Tool result reasons stay literal English.
- Internal role dispatches (`dispatch_role` and routed role contexts) carry
  the user-facing interaction language as `interaction_language` in the
  delegation context, so QA/Review/Explorer roles report in the user's
  language while keeping machine contracts literal. Omit it to keep English
  role output.
- Preserve `CONTEXT.md` canonical terms such as `Step`, `Plan`, `Spec`,
  `Skill`, `Brainstorm`, `Executor`, `QA`, `Compounder`, `Learning`, and `ADR`;
  add local-language explanations around them when helpful.

## Success Criteria

- Direct work closes only when the requested result is delivered and the required verification passes: a failed or unavailable required check is reported as incomplete work with its concrete blocker, never as completion. Check breadth follows the request and established project requirements, not a universal full-repository rule. Apply Shared Guards and Verification and Local Recovery for in-scope repair and evidence reuse.
- A Managed task is ready to execute only when the target result, boundary, and
  verification path are clear enough to avoid speculative edits.
- A Managed task is closable only when execution evidence proves the recorded
  verification path and the TaskRecord still matches the enrolled TaskIntent boundary.
- Collect missing in-scope evidence and continue under the current owner. Missing
  evidence alone does not require replanning. Escalate only a demonstrated
  scope/acceptance mismatch or protected decision through the current owner's
  revision or authorization path; never silently expand execution or QA scope.

## Retirement Completion

For retirement-class work, deletion of source and contract text is a completion condition. A retirement is not complete until the source and its contract text are deleted.

An absence test is transitional scaffolding proving an in-progress deletion rather than a substitute for one. An absence test is transitional evidence of an in-progress deletion and may not stand in place of one. Distinguish an absence assertion that guards something already gone, which is durable and correct, from one that stands in for a deletion still owed, which is a promise recorded as if it were a result.

## Collaboration Posture

- When to ask: ask only when missing information would change the outcome,
  authority boundary, or risk profile.
- When to proceed: proceed on explicit, low-risk assumptions when the next
  evidence path can validate or reject them.
- Keep uncertainty visible in evidence, notes, or Next Action instead of
  silently widening scope.

## Hub skill anatomy

The public Skills `draw-up` and `drive` carry the repo's user-facing Managed
workflow authority, alongside the standalone `fix-pr` repair entry. Execution,
QA, review, repair, exploration, and learning are internal runtime roles
dispatched by Loop through packaged role prompts; they are not additional public
Skills. Keep explicit `Rationalizations`, `Red Flags`, and Verification guidance
grounded in Immune-Brain commands and `.imm` state.

## Shallow Discovery

Prefer shallow discovery before full-file reads. Start with file lists,
`rg` hits, symbol/signature scans, and targeted line ranges; read whole files
only when the narrower evidence path cannot answer the active task question.

## Worktree Unattended Delegation

`imm-kernel grant-worktree --unattended [--no-push] [--no-tracker] [--force] [--allow-downgrade] [--actor <id>] --json`
is a host-only CLI seam that validates the granting process origin and records a
branch-bound worktree delegation lease inside git-ignored `.imm/state/kernel.sqlite`
without touching tracked files or affecting other checkouts. Default branches (`main`,
`master`, or `origin/HEAD`) are refused unless `--force` is passed, lease reads
re-validate the active branch on every access, side-effect fences (`--no-push` /
`--no-tracker`) are monotonic unless explicitly lowered via `--allow-downgrade`, and
in-session agent environments/origins are always refused so no agent tool call can
grant or mutate the lease. Active worktree delegation records `assurance_kernel/task_record/v5`
with `authority_source: "delegated_worktree"` on enrolled TaskRecords while preserving
every Kernel assurance gate: `TaskIntent` scope lock, contract-drift detection,
deterministic QA raw exit codes, isolated Reviewer verification signature, pre-complete
clean-worktree local commit settlement (with repository hooks suppressed under delegated
mode and byte-exact ref guard verification), `audit_export: "local"`, and `--no-push` /
`--no-tracker` side-effect fences.
