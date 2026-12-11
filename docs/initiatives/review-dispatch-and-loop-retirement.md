# PR Review Subagent Routing and Residual Loop Tool Retirement

Initiative aligning standalone `pr-review` and `subagent-dispatch-protocol` so Hosts with a configured read-only `Review` subagent dispatch `subagent_type: "Review"` without overriding its model (and fixing stale Pi findings-verification prose), followed by physical retirement of the unused Pi `imm_loop_action` tool, `runtime/loop_contract.ts`, and lingering `route` / `dispatch_role` references. Spec: [docs/specs/review-dispatch-and-loop-retirement.spec.md](../specs/review-dispatch-and-loop-retirement.spec.md).

## S1: Direct pr-review to prefer the Host Review subagent without model override and align subagent-dispatch-protocol
Tasks:
- review-dispatch-and-loop-retirement-s1-review-subagent

## S2: Physically retire Pi imm_loop_action, runtime/loop_contract.ts, and stale drive role-routing prose
Blocked by: review-dispatch-and-loop-retirement-s1-review-subagent
Tasks:
- review-dispatch-and-loop-retirement-s2-retire-loop-action
