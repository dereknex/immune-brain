import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildLoopAction,
	buildLoopRoleDispatch,
	resolveLoopRoute,
} from "../plugins/immune-brain/runtime/loop_contract";
import {
	INTERNAL_ROLE_PROMPTS,
	type InternalRole,
} from "../plugins/immune-brain/runtime/role_prompt_bridge";
import { ROLE_PROMPT_FILES } from "../scripts/dist-sync-manifest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPAIR_ROLES: InternalRole[] = ["executor", "test-fixer", "fix-pr"];

function read(path: string): string {
	return readFileSync(resolve(ROOT, path), "utf8");
}

describe("Loop execution and repair routing", () => {
	it("ships canonical and packaged prompts for every execution role", () => {
		expect([...ROLE_PROMPT_FILES]).toEqual([
			"authority-review.md",
			"qa.md",
			"code-review.md",
			"review-verifier.md",
			"ui-review.md",
			"executor.md",
			"test-fixer.md",
			"fix-pr.md",
			"arch-explorer.md",
			"advisory-reviewer.md",
			"compounder.md",
		]);
		for (const role of REPAIR_ROLES) {
			const source = read(`plugins/immune-brain/runtime/prompts/${role}.md`);
			const packaged = read(`plugins/immune-brain/dist/role-prompts/${role}.md`);
			expect(packaged).toBe(source);
			expect(INTERNAL_ROLE_PROMPTS[role].file).toBe(`${role}.md`);
		}
	});

	it("injects Executor guidance into the current Parent context", () => {
		const action = buildLoopAction({
			ownership: "plan",
			target: "step",
			context: {
				task_id: "task-6",
				target_id: "step-1",
				active_step: { number: 1, scope: ["src/a.ts"], verification: ["bun test"] },
			},
		});
		expect(action.next).toBe("executor");
		if (action.next !== "executor") throw new Error("expected executor action");
		expect(action.context.authority).toBe("executor");
		expect(action.context.tool_policy).toBe("workspace tools");
		expect(action.context.prompt).toContain("enrolled TaskIntent acceptance");
		// branch-boundary-r2 D20: the Executor discloses files beyond the estimate instead of expanding scope.
		expect(action.context.prompt).toContain("beyond_estimate");
		const guidance = action.context.prompt.replace(/\s+/g, " ");
		for (const requirement of [
			"one compact row per violated acceptance or invariant only when handling rework",
			"Entry and consumers",
			"Positive / negative / boundary controls",
			"Command, outcome and input",
			"Finding coverage",
			"every affected caller's await, cancellation and error propagation",
			"Derive rejection controls from a successful state",
			"assert the intended rejection reason",
			"whether each check consumed worktree or delivery bytes",
			"all known trigger classes and their controls",
		]) expect(guidance).toContain(requirement);
		expect(action.context.prompt).not.toContain("skills/");
	});

	it("builds bounded internal Test Fixer and PR Fix dispatches", () => {
		const testFix = buildLoopRoleDispatch({
			role: "test-fixer",
			context: {
				task_id: "task-6",
				target_id: "step-1",
				focus_delta: { specific_changes: ["tests/a.test.ts"], verification_hint: "bun test tests/a.test.ts" },
			},
		});
		const fixPr = buildLoopRoleDispatch({
			role: "fix-pr",
			context: {
				task_id: "task-6",
				plan_id: "plan-6",
				changed_files: ["src/a.ts"],
				verification: ["bun test"],
			},
		});
		const codeReview = buildLoopRoleDispatch({
			role: "code-review",
			context: { task_id: "task-6", focus_delta: { specific_changes: ["src/a.ts"] } },
		});
		const advisoryReview = buildLoopRoleDispatch({
			role: "advisory-reviewer",
			context: { task_id: "task-6", lens: "API compatibility", focus_delta: { specific_changes: ["src/a.ts"] } },
		});
		expect(testFix.packet.tool_policy).toBe("delegated test files");
		expect(testFix.call.prompt).toContain("tests/a.test.ts");
		expect(testFix.call.prompt).toContain("only the delegated test files");
		expect(fixPr.packet.authority).toBe("pr-repair");
		expect(fixPr.call.prompt).toContain("plan-6");
		expect(fixPr.call.prompt).toContain("CI");
		expect(fixPr.call.prompt).toContain("current worktree");
		expect(fixPr.call.prompt).not.toContain("branched workspaces");
		expect(codeReview.call.subagent_type).toBe("Review");
		expect(advisoryReview.call.subagent_type).toBe("general-purpose");
		expect(read("plugins/immune-brain/runtime/prompts/code-review.md")).toContain("git diff <base_head> <review_commit>");
		expect(read("plugins/immune-brain/dist/role-prompts/code-review.md")).toBe(read("plugins/immune-brain/runtime/prompts/code-review.md"));
		for (const dispatch of [testFix, fixPr, codeReview, advisoryReview]) {
			expect(dispatch.call.run_in_background).toBe(false);
			expect(dispatch.call.isolated).toBe(true);
			expect(dispatch.call).not.toHaveProperty("isolation");
		}
	});

	it("keeps Kernel and non-Kernel work under Loop with explicit next authorities", () => {
		expect(resolveLoopRoute({ ownership: "plan", target: "step" })).toEqual({
		entry: "drive",
		next: "executor",
	});
		expect(resolveLoopRoute({ ownership: "plan", target: "test-repair" })).toEqual({
		entry: "drive",
		next: "test-fixer",
	});
		expect(resolveLoopRoute({ ownership: "plan", target: "pr-repair" })).toEqual({
		entry: "drive",
		next: "fix-pr",
	});
		expect(resolveLoopRoute({ ownership: "kernel", target: "step" })).toEqual({
		entry: "drive",
		next: "imm_kernel_canary",
	});
		expect(resolveLoopRoute({ ownership: "kernel", target: "test-repair" })).toEqual({
		entry: "drive",
		next: "imm_kernel_canary",
	});
		expect(resolveLoopRoute({ ownership: "plan", target: "step", scope_expansion: true })).toEqual({
			entry: "drive",
			next: "draw-up",
		});

		const executorAction = buildLoopAction({
			ownership: "plan",
			target: "step",
			context: { task_id: "task-6", target_id: "step-1" },
		});
		expect(executorAction.next).toBe("executor");
		if (executorAction.next === "executor")
			expect(executorAction.context.role).toBe("executor");

		const testRepairAction = buildLoopAction({
			ownership: "plan",
			target: "test-repair",
			context: {
				task_id: "task-6",
				focus_delta: { specific_changes: ["tests/a.test.ts"] },
			},
		});
		expect(testRepairAction.next).toBe("test-fixer");
		if (testRepairAction.next === "test-fixer")
			expect(testRepairAction.dispatch.packet.role).toBe("test-fixer");

		const kernelAction = buildLoopAction({
			ownership: "kernel",
			target: "step",
			context: { task_id: "task-6" },
			kernel_operation: "advance_assurance",
		});
		expect(kernelAction).toEqual({
			entry: "drive",
			next: "imm_kernel_canary",
			tool: { name: "imm_kernel_canary", operation: "advance_assurance" },
		});
	});

	it("documents internal execution routing with no public role shims", () => {
		const loop = read("plugins/immune-brain/dist/drive.md");
		// Routing and Kernel ownership are stated as obligations: the packaged
		// contract is shared by both Hosts, so it never names one Host's tools.
		expect(loop.replace(/\s+/g, " ")).toContain("role-boundary route");
		expect(loop).toContain("role-prompts/executor.md#delivery-evidence");
		expect(loop.replace(/\s+/g, " ")).toContain("table for rework only; a first delivery needs no table");
		expect(loop).not.toContain("buildLoopRoleContext");
		expect(loop).toContain("test-fixer");
		expect(loop).toContain("fix-pr");
		expect(loop).toContain("Kernel ownership");
		expect(loop.replace(/\s+/g, " ")).toContain("`scope_hint` is an estimate (ADR 0028)");
		expect(loop.replace(/\s+/g, " ")).toContain("returns to Planner's Enrolled Intent Revision route");
		expect(loop.replace(/\s+/g, " ")).toContain("the current Loop submits it through Kernel revision authority");
		expect(loop).not.toContain("route it through `imm-canary-work`");
		for (const path of [
			"plugins/immune-brain/dist/role-prompts/executor.md",
			"plugins/immune-brain/dist/role-prompts/test-fixer.md",
			"plugins/immune-brain/dist/role-prompts/fix-pr.md",
		]) {
			expect(read(path)).toContain("Internal role");
		}
	});
});

