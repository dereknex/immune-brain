---
name: revisit
description: Use when the user explicitly requests an Immune-Brain workflow-health retro and workflow-friction diagnosis over recent Host session logs.
---

# Immune-Brain: Revisit

Diagnose workflow friction from Pi, Claude Code and Antigravity CLI session logs and, with `--audit`, committed
terminal runs over a user-supplied window. It ranks no models. This
is a standalone host-native analysis entry, not a Managed Path continuation
and not an `drive` internal-role dispatch. It reviews no diff — a diff
review is `code-review`.

## Boundary

Allowed: read session JSONL across the three supported Hosts — Pi (`~/.pi/agent/sessions`),
Claude Code (`~/.claude/projects`), and Antigravity CLI (`~/.gemini/antigravity-cli/brain` plus
`~/.gemini/antigravity-cli/cache/conversation_metadata.json`) — or `--root`,
read the committed `.imm/audit/` of one named project at HEAD through
`--audit <project-root>` (ADR 0032, `docs/adr/0032-revisit-reads-committed-audit.md` in the source repository),
run `imm-kernel stats --json` (for committed audit stats) or standalone transcript inspection, and write a stdout report.

Blocked: code, test, Spec, Plan, or `.imm/` edits; session-log writes;
Kernel, TaskIntent, or TaskRecord mutation; Compounder or scheduled runs;
reading live `.imm/` state, SQLite or the authority store (including Antigravity GUI
protobuf SQLite transcripts under `~/.gemini/antigravity/conversations/*.db`, which are out of scope);
working-tree audit files; derived review metrics (rounds-to-pass median or p95, shares, per-model
breakdowns).

An already active Managed task remains owned by `drive`. This Skill does
not create or resume Managed authority.

## Invocation

Requires explicit invocation: `revisit` or `/revisit`.
Ordinary questions such as "which model is worse" stay host-native and do
not enter this Skill.

The window and project scope are asked once if not supplied, then reused for
follow-up questions. Record the analyzer's absolute window and reuse it through
`--since`/`--until`; do not ask again or silently move the window. Every
later analyzer run in the same conversation passes that `--since`/`--until`
and the same `--project`/`--exclude`; never rerun with `<days>`.

Default scan is the user's full session-log tree. Pass `--project <substr>`
when the user wants one repo or worktree, and `--exclude <substr>` (repeatable)
to drop sessions, for example a Lane worktree tree. Do not invent a filter.
When scope is unspecified, ask whether the user wants the full tree or a project.

Pass `--audit <project-root>` to report the project's committed terminal runs
instead of session logs; the root must be the top level of a Git work tree with
a HEAD commit. Add `--sessions` to also read session logs. One project per
call: there is no default audit scan and no multi-project scan.

No daemon, no cron, no CI, no automatic commit.

## Counting rules

These rules keep numbers comparable across runs. Read the analyzer header
aloud in the report so the 口径 stays visible.

- One transcript file is one session on every Host. Its `cwd` drives
  `--project` and `--exclude`: Pi reads header `cwd`, Claude Code reads entry
  `cwd`, and Antigravity CLI reads `conversations[<id>].summary.WorkspaceURIs[0]`
  from `conversation_metadata.json` with `file://` stripped (absent metadata or
  a missing id yields `unknown`, which `--project`/`--exclude` do not match).
- Kernel operations normalize to one shared Kernel tool `name` and `op: "<op>"`
  across Hosts: Pi's Kernel tool call, Claude Code `mcp__…__<op>`, and
  Antigravity CLI `call_mcp_tool` with `ServerName` starting with
  `immune-brain` and `ToolName` in the Kernel op set. Antigravity `Arguments`
  Python-repr strings are parsed by a bounded reader; an unparsable value
  yields the event without arguments instead of failing the run.
- Claude Code `tool_result` blocks live inside `user` entries; a `user` entry
  carrying only `tool_result` blocks counts as tool results, not `user_input`.
  On Antigravity CLI, `invoke_subagent` is not counted as a `review` dispatch
  and `GENERIC` tool-output steps carry no call id, so tool results are never
  joined to their calls (`call_line: null`).
- `user_input` carries `synthetic: true` for pure Host-injected pseudo-user
  frames: a whole `<task-notification>` / `<system-reminder>` /
  `<local-command-*>` / `<command-name>` envelope with no text left outside it,
  `Tool loaded.`, a `Base directory for this skill:` preamble, a usage-limit
  reset notice, or a `[plan review]` continuation. A `<skill>` block or any text
  outside the envelope — a `/skill <instruction>` call included — makes the turn
  human (`synthetic: false`). Synthetic entries stay in `--json` `events[]`
  unchanged; only the `user_resume` candidates and the `user inputs` total count
  `synthetic: false`, so a Host notification between a stop and a human reply
  neither creates nor hides a resume.
- Timestamps are parsed to epoch milliseconds (ISO strings with any offset, or
  numeric milliseconds) and compared with the window. A line with a missing or
  unparsable timestamp is skipped and counted in the header
  (`skipped lines (no usable timestamp)`); report that count.
- `registr` counts the Kernel `submit_review` registration in the session log.
  `rounds/task` is registrations per distinct `(cwd, task_id)` over all kept
  sessions. Registrations without a `task_id` are counted separately and are
  not a task. High values can be canary/QA harness re-registration, not
  human-visible rework.
- Findings are the `verdict.findings` entries of `submit_review` calls plus
  legacy `record_finding` calls, deduped per session by summary, so a finding
  re-submitted across rounds counts once. A `submit_review` without a verdict
  takes the observed receipt, as the Kernel does (ADR 0017): the assurance
  verdict JSON in the latest Review `Agent` toolResult of that session. Each
  `submit_review` consumes the receipt, so a bare resubmit counts nothing and
  the Review `toolResult` copy is never counted on its own. Summaries that match
  `recorded cleanly`, `receipt recorded`, `round recorded`, or `no finding(s)`
  receive a bookkeeping marker (unverified), excluded from `blocking` /
  `advisory` totals without changing their structured kind.
- The analyzer records the last editor model (Pi `edit`, `write`, `multiedit`,
  `apply_patch`; Claude Code `Edit`, `Write`, `MultiEdit`; Antigravity CLI
  `edit_file`, `write_file`, `replace_file_content`, `write_to_file`) as an
  `author` field on each review and finding event. When a
  session carries `violated.kind` on blocking findings, the report adds one
  `review quality` section listing, per author model, the `acceptance` / and
  `security_boundary` counts, plus `resolve` / `refute` /
  `accept_residual_risk` counts when those tool events appear. It ranks
  nothing, and a log without those fields leaves the report unchanged.

Committed audit (`--audit`):

- The reader exports `.imm/audit/**` from the project's HEAD commit into a
  temporary directory (`git archive`) and parses each pair, flat `<task>/` or
  run-scoped `<task>/run-<id>/`, with the Kernel's `readAuditTaskPair`. It never
  opens working-tree audit files; uncommitted edits and untracked pairs do not
  appear. The temporary directory is removed afterwards.
- A pair that is incomplete, fails the proof check (`final_record_hash`) or does
  not parse is skipped and counted by reason (`incomplete`, `proof_mismatch`,
  `invalid`, `no_terminal_time`). The window applies to the proof's
  `terminalized_at`; pairs outside it are not counted.
- Per run: lifecycle and schema version; QA pass attestations; QA execution
  failures (`findings[source=execution]`); review rework events (`request_rework`
  with review authority); review pass attestations; findings by source and
  status; compatible revisions, breaking revisions, user-authorized rework and
  stop events; distinct evidence bindings (`<n>i/<n>d` = distinct
  `intent_content_hash` / `diff_hash` over attestations). A field the record's
  schema cannot carry prints `-`, never `0`.
- Rows are ordered newest `terminalized_at` first, path as tie-breaker, and
  `--sample` caps them; the totals cover every in-window run.
- The header names the project root, the HEAD commit, schema counts, skipped
  counts and the sample-bias line. Copy it into the write-up: only merged
  terminal runs are present.
- Counts are raw. `revisit` computes no median, p95, share, rounds-to-pass,
  per-acceptance series or model column from audit records.

- Candidate improvements section (evidence only, `--audit`): over in-window
  review findings, repeat groups (same normalized summary in at least two
  distinct runs, with run count, finding count and up to three
  `run-path#finding-id` pointers), jitter marker (unverified) (a missing or
  cleaned-up reviewer agent, or an empty verdict, kept out of the content
  rework count) and, for every run with three or more review rework events,
  one line per round with that round's finding acceptance ids, repeats marked
  `*`. The analyzer suggests no improvement level and no disposition.

Usage counters on the same pass: sessions with activity, assistant turns,
edit counts, and a tool-call name histogram.

## CLI

Run `imm-kernel stats --json` (for committed audit stats) or standalone transcript inspection with `bun`. The session reader imports only `node:` APIs; the audit reader imports the
Kernel's `readAuditTaskPair`, so Bun is the supported runtime.

```
imm-kernel stats --json (<days> | --since <iso> [--until <iso>]) [--json] [--host <pi|claude|antigravity>]... [--root <sessions-dir>] [--project <substr>] [--exclude <substr>]... [--audit <project-root> [--sessions] [--sample <n>]]
```

- `<days>` must be `> 0`; it resolves one absolute window. `--since` and `--until` select a reproducible half-open ISO window; `--until` defaults to now.
- `--json` outputs the `immune_brain/revisit_evidence/v2` session evidence
  document instead of the text report: line pointers, sessions with activity in
  the window, and candidates grouped by kind and key (`occurrences` plus every
  chain). Every `sessions[]` and `events[]` entry carries a non-empty `host`
  field, and `scope.hosts` lists the resolved trees. A resume after an `error`
  or `aborted` stop is an `error_resume`; a
  `user_resume` chain also carries `last_result`, `last_result_is_error`,
  `last_result_state` and `reply_chars` to locate it. The text report prints
  one line per group and at most five groups per kind.
- Every `events[]` entry carries `host`, `session`, `line`, `entry_id`, `timestamp`,
  `role`, `cwd`, `task_id`, `run_id` and `type`: `user_input` (`skill`,
  `instruction`, `chars`, `synthetic`); `tool_call` (`tool_call_id`, `name`, `op`,
  `author`); `tool_result` (`tool_call_id`, `call_line`, `is_error`, and
  `state`, `lifecycle`, `batch_id`, `batch_state`, `stop_applied` when
  present); `turn_end` (`stop_reason`); `review`; `registration`; `finding`.
  Result text is not copied into events; read it at `session#line`.
- `--host <pi|claude|antigravity>` (repeatable) restricts the scan to the named
  Host(s); `--host` on a missing root reports zero sessions without throwing.
  With neither `--host` nor `--root`, every existing standard root is scanned
  (`~/.pi/agent/sessions`, `~/.claude/projects`, `~/.gemini/antigravity-cli/brain`)
  and the header prints one `host: <name> <root> sessions=<n>` line per tree.
- `--root <dir>` alone keeps meaning "this Pi tree only" (`host: pi`); with one
  `--host`, it scans `<dir>` using that Host's reader. Combining `--root` with
  more than one `--host` value is a usage error.
- `--project` keeps sessions whose `cwd` contains the substring.
- `--exclude` drops sessions whose `cwd` contains the substring; repeat it for
  several. Combined with `--project`, a session must match the project and none
  of the exclusions. The header names the active filters.
- `--audit` names one project root and switches to the committed-audit report;
  session logs are read only when `--sessions` is also given (`--root`,
  `--project` and `--exclude` then apply to them). A root that is not a Git work
  tree with a HEAD commit is a usage error. `--sample` caps the per-run rows
  (default 10).
- Malformed JSONL lines are skipped. `days <= 0` is a hard error.

Do not scan live `.imm/` directories. Tests use committed fixtures under
`tests/fixtures/review-retro/` and `tests/fixtures/review-retro-audit/`.

## Report

Lead with the workflow answer: verified findings and one recommendation, or
"not enough evidence to change anything". State which candidates were checked
and which were not, with pointers, counterexamples and unknowns. Include the
window, scope and 口径 (including skipped lines); for audit include project root,
HEAD, skipped counts and sample bias. A nonzero skipped count makes the window
a lower bound.

Put usage, the tool histogram and `rounds/task` in an appendix; they are
locating context, never used as a cause. Include relevant finding totals,
task_id-less registrations and audit rows as context, not proof of causation.

## Follow-through

Apply this method to candidate chains, Candidate improvements and per-run rows.
It is judgment over evidence, not analyzer output. The sessions show human
interaction, failures and recovery; committed audit confirms terminal state,
formal findings and assurance history. Neither proves what only the other records.

1. **Locate** candidates from pointers and chains: counts, short-message matches
   and repeated acceptance ids only locate; they do not establish causes.
   Answer intervention and gate questions from `events[]`: filter by `type`,
   `name` and `op`, join a result to its call through `call_line`, and read
   result text only at the pointed `session#line`. Do not grep or parse raw
   session files to rebuild what `events[]` already holds; a fact the document
   lacks is reported as unknown or read at a pointed line.
2. **Verify** selected candidates (default about three). Select the candidate
   groups that answer the user's question first. When the question points at no
   specific kind, take the group with the most occurrences of each kind until
   about three are selected. List every unselected group as not checked. Kinds
   carry no fixed priority. Rebuild prior state →
   actual stop or failure → user or Host action → next state from the pointed
   evidence; classify each as necessary decision, valid quality catch, avoidable
   process friction, or unknown. State which candidates were checked and which
   were not. Read all findings and relevant event sequences for selected
   candidates, not only keyword matches; read every finding only for a full retro
   or when requested. Cite exact paths and event or finding IDs, distinguish
   observation from inference, and check counterexamples.

   Aggregate per task before proposing any pattern: group rounds by task identity
   (working directory plus task id), report rounds per task, and for every task
   at three or more rounds list each round's finding acceptance ids and mark
   repeats. Apply full per-round tables only to selected candidates or a requested
   full retro. Label a missing or cleaned-up reviewer agent or empty verdict as a
   jitter marker (unverified) and keep it out of the content-rework count.
   Zero-valued aggregate columns do not prove a clean run; inspect the relevant
   per-round findings before judging rework.

   A tool call is never a human confirmation; a user message containing a Skill
   and instruction is human input. Always read `request_stop` with its result.
   Resuming after a quota error or tool interruption is not a premature stop
   based on a `continue` message alone. Judge whether a stop was unjustified over
   the pointed context, never by a regex; bookkeeping and jitter labels are
   unverified markers.

   For repeated cross-boundary findings, trace the evidence through the real
   public/host entry, authorization and preconditions, changed behavior and state
   owner, serialization or durable write, and reload and downstream consumer. For
   rejection tests, ask whether the original state could succeed, whether only the
   target condition changed, and whether the asserted rejection reason proves the
   intended invariant. A test that fails because another prerequisite is missing
   does not prove the claimed protection.

   Historical resolved findings show past rework, not current bugs. Before
   proposing a current fix, inspect the named current paths or explicitly mark the
   proposal as requiring reproduction. Repeated rework alone does not establish
   that a task was too large or an authorization gate was unnecessary.
3. **Recommend** at most three findings, each observation → causal evidence →
   counterexample or unknown → direction. Choose one recommended next step: the
   smallest change addressing the best-supported recurring pattern, with target
   behavior, likely files, focused verification and a bounded follow-up sample;
   or explicitly say not enough evidence to change anything. Prefer existing
   prompts, tests and recovery mechanisms; check existing instructions first.
   Preserve authority and assurance boundaries; never bypass them for convenience.
   Place a fix at the strongest level that can hold it: architecture > types >
   lint > test > docs. A docs-only fix is justified only when no higher level can
   express the rule.

Report-only: write a copy-ready TaskIntent or issue draft only on request.
`revisit` creates no issue, TaskIntent, branch or commit, and never resumes a
stopped managed run.

Keep unavailable cost, escaped-defect and post-delivery outcome metrics unknown,
and do not copy local metrics into standing rules.

The ten-task baseline (`docs/reports/workflow-evidence-baseline.md` in the source repository) is a
fixed historical worked example of this method, not a threshold for future tasks.

## Caveats

The unverified `bookkeeping` marker stays visible next to the totals it
would contaminate; it does not establish that a finding is not a defect. Flag
any finding count you cannot trace to a real defect.

High `rounds/task` can be canary/QA harness re-registration, not
human-visible rework.

This Skill does not persist snapshots or compute week-over-week diffs.
Re-run with a new window when the user wants a later period.

The personal python prototype under `~/.pi/agent/skills/review-retro/` is
not this Skill and is not modified by it.

Antigravity CLI limitations: (1) `invoke_subagent` is not counted as a review
dispatch because sampled transcripts do not identify a review role reliably;
(2) `GENERIC` tool-output steps carry no call id, so tool results are not
joined to their calls (`call_line: null`). Antigravity GUI SQLite protobuf
transcripts (`~/.gemini/antigravity/conversations/*.db`) are out of scope.
