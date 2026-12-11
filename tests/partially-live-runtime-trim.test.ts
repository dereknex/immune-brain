import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN_DIR = resolve(REPO_ROOT, "plugins/immune-brain/bin");
const LOOPS = "plugins/immune-brain/runtime/loop_contract.ts";
const PLAN_CORE = "plugins/immune-brain/runtime/plan_core.ts";

const RETIRED_WRAPPERS = [
	"imm-autowork",
	"imm-check-child-output",
	"imm-finish",
	"imm-heal",
	"imm-migrate",
	"imm-plan",
	"imm-pr-diag",
	"imm-review",
	"imm-session",
	"imm-tracker",
	"imm-work",
];

function spawnWrapper(name: string, args: string[]) {
	return spawnSync(resolve(BIN_DIR, name), args, {
		cwd: REPO_ROOT,
		encoding: "utf-8",
	});
}

describe("partially live runtime trim", () => {
	it("removes the retired modules: loop_contract.ts, plan_core.ts, activation-plan wrapper", () => {
		expect(existsSync(resolve(REPO_ROOT, LOOPS))).toBe(false);
		expect(existsSync(resolve(REPO_ROOT, PLAN_CORE))).toBe(false);

		expect(existsSync(join(BIN_DIR, "imm-activation-plan"))).toBe(false);
		expect(existsSync(join(BIN_DIR, "imm-retired"))).toBe(false);
	});

	it("keeps the live halves intact: imm-kernel routing-status", () => {
		const routing = spawnWrapper("imm-kernel", ["routing-status", "--json"]);
		expect(routing.status).toBe(0);
		const payload = JSON.parse(routing.stdout);
		expect(payload).toHaveProperty("policy_status");
		expect(payload).toHaveProperty("ownership");
	});

	it("removes every retired command name while the retained commands stay live", () => {
		for (const name of RETIRED_WRAPPERS) {
			expect({ name, present: existsSync(join(BIN_DIR, name)) }).toEqual({
				name,
				present: false,
			});
		}
		expect(existsSync(join(BIN_DIR, "imm-retire-stale-wrapper"))).toBe(false);

		const kernel = spawnWrapper(
			"imm-kernel",
			["status", "--json"],
		);
		expect(kernel.status).toBe(0);
		expect(JSON.parse(kernel.stdout).contract).toBe(
			"assurance_kernel/status/v1",
		);

		expect(existsSync(join(BIN_DIR, "imm-kernel"))).toBe(true);
		expect(existsSync(resolve(REPO_ROOT, "plugins/immune-brain/skills/fix-pr/scripts/imm-pr-diag"))).toBe(true);
	});
});