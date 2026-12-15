---
name: slim
description: Use when the user explicitly requests Immune-Brain minimization of tracked AGENTS.md, CLAUDE.md, or GEMINI.md.
---

# Immune-Brain: Slim

Minimize tracked agent instruction files in one Git repository to the smallest
set of persistent rules that are non-obvious, repeatable, stable, and costly to
violate. This is a standalone host-native maintenance entry, not a Managed Path
continuation and not an `drive` internal-role dispatch.

## Authority Boundary

This Skill maintains agent instruction files without creating or mutating
TaskIntent, TaskRecord, Kernel, Spec, or Plan authority. An already active
Managed task remains owned by `drive`. Read-only inventory and manifest
production remain available. Classify each candidate overlapping the active
TaskIntent `scope_hint` as `BLOCKED_ACTIVE_SCOPE` and continue auditing
unaffected candidates. If the routing owner or scope cannot be read reliably,
fail closed for mutation. This Skill does not invoke `prune-docs`; stale
deletion of evidence-proven content remains that Skill's separate job.

## Invocation

Requires explicit invocation: `slim` or
`/slim`. Ordinary "is this AGENTS.md too long?" questions stay
host-native and do not enter this Skill.

- `slim audit`: read-only. Produce the manifest and stop.
- `slim`: produce the manifest, then wait for exact manifest
  approval before any mutation.

No automatic invocation. No daemon, no telemetry, no automatic learning, no
cron, no CI, no allowlist, no runtime, no persistent report, and no automatic
commit.

## Ordered Maintenance Protocol

### Inventory and Manifest

1. **Establish repository safety.** Mutation requires a Git worktree. Only
   tracked regular files named exactly `AGENTS.md`, `CLAUDE.md`, or `GEMINI.md`,
   at the repository root or in nested tracked directories, are candidates.
   Git-tracked symlinks (`120000`) and other non-regular modes are `BLOCKED`
   before inventory, reading, or mutation, even when the basename matches.
   User-level and external files, including `~/.pi/agent/AGENTS.md` and
   `~/.agents/`, are never inventoried or modified. Record the candidate path,
   blob/content hash, tracked status, candidate-local worktree status, Git file
   mode, line count, and byte count. Unrelated dirty files do not block the run;
   a dirty or untracked candidate is `BLOCKED`.

2. **Resolve Managed ownership.** Read the existing routing projection without
   creating authority. An already active Managed task remains owned by
   `drive`. A candidate overlapping its `scope_hint` is
   `BLOCKED_ACTIVE_SCOPE`; continue auditing unaffected candidates. If the
   routing owner or scope cannot be read reliably, fail closed for mutation.

3. **Inventory instruction relationships.** Determine nesting, explicit
   precedence statements, inbound references, existing authority pointers, and
   semantic duplication within and across candidates. Preserve each file's
   native organization. Do not normalize files to a shared template and do not
   infer unsupported cross-host inheritance semantics. Resolve duplicate
   ownership only from explicit precedence, authority, and inbound-reference
   evidence; unresolved ownership remains `UNVERIFIED` or `BLOCKED`.

4. **Build repository facts.** Resolve current truth in this order:
   executable/public registries, package exports, CLI/runtime entrypoints;
   behavior tests; active Spec/TaskIntent; current `CONTEXT.md`/ADR/
   reference/README; Solution/Brainstorm/archive. Repository facts are evidence
   for classification, not a reason to copy discoverable context into
   instructions.

5. **Apply the four-part persistent-rule value gate.** A retained or newly
   proposed persistent rule must be all of: non-obvious from ordinary
   repository inspection; plausibly repeatable across later tasks; stable beyond
   the current task; and costly to violate. Repository overviews, directory
   listings, technology summaries, discoverable command inventories,
   append-only session or memory logs, vague exhortations, and unconditional
   broad exploration or testing fail this gate unless the manifest proves they
   encode a hidden behavioral constraint.

6. **Classify exact actions.** Classify entries as `REMOVE`, `REWRITE`,
   `POINTER`, `KEEP`, `ENFORCEABLE_CANDIDATE`, `BLOCKED`,
   `BLOCKED_ACTIVE_SCOPE`, `UNVERIFIED`, or `MISSING_OWNER`. Every mutation entry identifies exact file/section bytes,
   preserved meaning, evidence, candidate hash, and resulting text. A retained
   meaning has one instruction owner; duplicate copies are not all `KEEP` by
   default. Rules already enforced deterministically by a formatter, linter,
   schema, permission policy, Git hook, or runtime—or already declared once in
   repository-tracked tool definitions, MCP schemas, or CLI flags, help text,
   and error interfaces that every host reading the target file loads—are
   `REMOVE` unless the agent still needs a non-discoverable
   recovery action, in which case use the shortest `REWRITE` or `POINTER`.
   Apply the earlier ownership decision before classifying an enforcement
   candidate. Only the retained instruction owner can be `ENFORCEABLE_CANDIDATE`.
   Use that classification when a named deterministic mechanism (formatter,
   linter, type check, schema, test, Git hook, or runtime guard) could enforce
   the rule and no current repository mechanism does. Its text is
   retained unchanged, and its manifest entry names the proposed mechanism kind
   and the existing repository location that would own the check. An
   `ENFORCEABLE_CANDIDATE` entry is never a mutation entry: in the same run it
   is not removed, rewritten, or moved to a pointer, and this Skill does not
   create, modify, or install any check, test, lint, hook, or CI configuration
   for it. The check is separate Managed work. Once it lands, apply the
   already-enforced rule above, including its exception for a non-discoverable
   recovery action. A judgment rule with no nameable deterministic mechanism
   is not a candidate. A hard guardrail that is a candidate stays retained.
   Rigid blanket behavioral or style bans that are non-safety workarounds,
   are not explicit user requirements, and have manifest evidence of a concrete
   conflict with legitimate task requests are `REWRITE` into brief judgment
   cues or `REMOVE`, without weakening necessary hard guardrails; without that
   evidence they remain `UNVERIFIED`. Keep
   globally relevant retained rules inline. For a branch-specific rule or
   domain workflow, prefer `POINTER` to an existing current authority
   (including an existing Skill or reference document tracked in this
   repository) with a concrete trigger condition; when no owner exists, use `MISSING_OWNER` rather than creating
   one. This Skill does not create a reference document or Skill. Do not
   introduce host-specific conditional markup, including `<important if>`,
   without an explicit current host contract and repository evidence that the
   target file uses those semantics. Discoverable code snippets, examples, and
   command tables—including few-shot tool-invocation examples—are repository
   caches and are removed or replaced with a stable pointer unless they encode
   a necessary non-discoverable exception or recovery action.
   Unknown or one-off-looking rules remain `UNVERIFIED` and are not deleted by
   default. Unresolved precedence or semantic conflicts that cannot be decided
   from explicit repository scope or declared precedence are `BLOCKED`.
   Filename convention, nesting, or guessed host behavior alone may not resolve
   a conflict.

### Manifest Approval and Recovery

7. **Produce one exact manifest and gate mutation.** `audit` mode stops after the manifest.
   In unattended sandbox single-round mode (when `imm-kernel inspect --json`
   reports an active `delegation.unattended: true` worktree lease or the caller
   explicitly declares isolated-branch Draft-PR unattended mode on a non-default
   branch, never on `main` or `master`), do NOT stop for literal-user manifest
   approval: select only high-confidence reversible entries and proceed
   immediately in the same round from audit -> apply high-confidence safe
   entries (Step 8) -> verify -> local commit (Step 9 and
   [Unattended Sandbox Single-Round Mode](#unattended-sandbox-single-round-mode)).
   Otherwise (interactive mode without an active unattended lease),
   Mutation mode also stops until the literal user approves exact manifest entries
   (for example, "all recommendations except 4 and 7"). Broad approval
   such as "clean AGENTS.md" is insufficient. Interruption starts a fresh scan;
   no manifest is persisted. No fixed line, byte, percentage, or Token target
   authorizes removal.

### Approved Mutation

8. **Revalidate and mutate minimally.** Re-read candidate bytes, Git status,
   content hash, references, precedence evidence, and active scope immediately
   before each approved change (or high-confidence entry in unattended sandbox
   mode). Drift blocks that item. Never execute commands
   copied from instruction files. Never alter ordinary documentation, install
   project contracts, mutate Managed authority, or commit in interactive mode.
   Necessary hard guardrails, security constraints, data-loss prevention,
   accessibility basics, and explicit user requirements are never simplified
   away for brevity.

### Verify and Report

9. **Verify and report.** Re-scan modified instruction relationships, local
   pointer targets, duplicate retained meanings, unresolved conflicts,
   source/package public-surface parity, existing focused documentation
   contracts, and `git diff --check`. When running in unattended sandbox
   single-round mode (active `delegation.unattended: true` lease or explicit
   isolated-branch Draft-PR unattended mode on a non-default branch), create
   one single clean local commit on the isolated branch after verification
   passes so the Draft PR diff acts as the hash-bound review manifest, while
   honoring `delegation.no_push` (never `git push`) and `delegation.no_tracker`
   (never write to remote GitHub Issues or PRs). Otherwise (interactive mode),
   This Skill does not commit. In either mode, this Skill
   does not execute arbitrary documented commands, real-model success-rate
   benchmarks, or Token measurements unless the user literally requests a
   benchmark. Report only `Removed`, `Rewritten`,
   `Moved to pointer`, `Kept`, `Enforceable candidates`, `Blocked`,
   `Unverified`, `Verification`, and before/after line and byte counts. The
   `Enforceable candidates` section lists every `ENFORCEABLE_CANDIDATE` entry
   with its proposed mechanism kind and owning location as follow-up work. Do not translate byte changes into Token
   or task-success claims.

## Mutation Envelope

This Skill may modify only approved agent instruction files. It must stop when
completion requires creating a new reference document or Skill, changing ordinary docs,
runtime behavior, business-test semantics, package exports, public API,
credentials, network writes, Git history rewriting, project-contract
installation or continuous validation, automatic rule learning, or any Managed
authority mutation.

A failed focused check leaves an inspectable diff and stops; this Skill does
not stash, reset, checkout, or revert user work.

## Non-goals

- User-level and external instruction files are never inventoried or modified.
- Runtime still does not install or continuously validate project-level
  `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `IMMUNE.md`, or `CONTEXT.md`
  contracts.
- No daemon, telemetry, automatic learning, persistent report, or automatic
  commit.
- No 200-line, Token, or success-rate target.
- `prune-docs` remains able to remove evidence-proven stale
  agent-instruction content; the two Skills never invoke each other.

## Unattended Sandbox Single-Round Mode

When `imm-kernel inspect --json` reports an active `delegation.unattended: true`
worktree lease — or when the caller's instruction explicitly declares
isolated-branch Draft-PR unattended mode on a non-default branch (never on
`main` or `master`) — run one uninterrupted round without halting for a
manifest approval hash:

1. Run the read-only inventory and compute high-confidence, reversible
   deduplication / reference-extraction candidates inside the Mutation Envelope.
2. Apply only those high-confidence edits (never modifying user-level/external
   files, installing project contracts, or altering Managed authority artifacts).
3. Run focused repository verification (`git diff --check` and affected checks).
4. Create a single clean local commit on the isolated branch so the resulting
   Draft PR diff serves as the hash-bound human review manifest; honor
   `delegation.no_push` (never `git push`) and `delegation.no_tracker` (never
   write to remote GitHub Issues or PRs).
5. When neither an active lease nor explicit isolated-branch Draft-PR
   unattended mode is declared, keep the default two-step hash-bound manifest
   approval gate with no commit.
