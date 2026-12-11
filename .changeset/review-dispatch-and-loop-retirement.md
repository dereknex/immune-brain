---
"immune-brain": patch
---

Align standalone `pr-review` subagent routing and retire the unused Pi `imm_loop_action` tool and `runtime/loop_contract.ts`:

- Direct `plugins/immune-brain/dist/pr-review.md` (§3 Fan out) to select `subagent_type: "Review"` without overriding `model` whenever the Host exposes a dedicated read-only `Review` subagent (with explicit read-only fallback to `immune-brain:immune-brain-advisory-reviewer` on Claude Code or `general-purpose` when absent), and align `docs/reference/subagent-dispatch-protocol.md` (and its `dist/` mirrors) with runtime findings-verification behavior (`verification_session` after CLI Review, `PI_VERIFIER_AGENT = "general-purpose"` fallback on Pi).
- Physically delete `plugins/immune-brain/runtime/loop_contract.ts`, unregister the unused Pi `imm_loop_action` tool and `loopResultDetails` helper while retaining `prepareActionArgs` JSON-string `action` recovery on `imm_kernel_canary`, and remove stale `route` / `dispatch_role` / `loop_contract.ts` references from `dist/drive.md`, `package.json`, `docs/agents/derived-files.json`, `CONTEXT.md`, and `docs/reference/immune-brain-skills-guide.md`.
