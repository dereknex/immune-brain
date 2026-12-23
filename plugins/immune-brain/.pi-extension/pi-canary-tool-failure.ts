import type { AssuranceAdvanceResult } from "../runtime/assurance/coordinator";

export type AssuranceFailureDetails = Pick<AssuranceAdvanceResult,
	"diagnostics" | "prepare_observation" | "environment_failure" | "recovery" | "recovery_error">;

export interface ToolFailureV1 extends AssuranceFailureDetails {
	contract: "immune_brain/tool_failure/v1";
	tool: "imm_kernel_canary";
	task_id: string;
	operation: string;
	state: "blocked" | "failed" | "authority_conflict" | "settlement_unknown" | "review_preparation_failed";
	code: string;
	message: string;
	next_action: string;
	/** The user's way out of the run (ADR 0045); absent where no run exists yet. */
	human_exit?: string;
}

export function throwToolFailure(
	failure: Omit<ToolFailureV1, "contract">,
): never {
	throw new Error(JSON.stringify({
		contract: "immune_brain/tool_failure/v1",
		...failure,
	} satisfies ToolFailureV1));
}

export function isToolFailureState(
	state: unknown,
): state is ToolFailureV1["state"] {
	return state === "blocked"
		|| state === "failed"
		|| state === "authority_conflict"
		|| state === "settlement_unknown"
		|| state === "review_preparation_failed";
}
