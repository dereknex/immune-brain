import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");

function read(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

const KERNEL_SURFACE = [
	"advance_assurance",
	"submit_review",
	"request_authorization",
] as const;

// The packaged loop contract is shared by both Hosts, so routing and stop are
// named by the obligation they impose rather than by one Host's tool spelling.
// tests/packaged-contract-tool-surface.test.ts enforces that property generally.
const HOST_NEUTRAL_OBLIGATIONS = ["Kernel stop operation"] as const;

describe("loop contract v4 alignment", () => {
	test("packaged loop contract instructs the Kernel path and not the retired autowork playbook", () => {
		const dist = read("plugins/immune-brain/dist/drive.md");
		for (const token of KERNEL_SURFACE) {
			expect(dist).toContain(token);
		}
		for (const obligation of HOST_NEUTRAL_OBLIGATIONS) {
			expect(dist.replace(/\s+/g, " ")).toContain(obligation);
		}
		expect(dist).not.toContain("imm-autowork");
		expect(dist).not.toMatch(/State Ledger authority/i);
		expect(dist).not.toMatch(/Run `imm-autowork --json`/);
		expect(dist).not.toMatch(/Consume `imm-autowork --json`/);
	});

	test("packaged loop contract names the native Claude read-only dispatch route", () => {
		const dist = read("plugins/immune-brain/dist/drive.md").replace(/\s+/g, " ");
		expect(dist).toContain("On the Claude Host a read-only internal role is dispatched through the `Agent` tool by its plugin agent type");
		for (const agent of ["immune-brain:immune-brain-qa", "immune-brain:immune-brain-ui-review", "immune-brain:immune-brain-advisory-reviewer"])
			expect(dist).toContain(agent);
		expect(dist).toContain("architecture exploration uses the Host's own `Explore` agent");
		expect(dist).toContain("The agent definition, not prompt text, bounds that role's tools");
		// The Pi boundary stays prompt text and the Pi rules are unchanged.
		expect(dist).toContain("On Pi the agent configuration belongs to the Pi user and the read-only boundary remains prompt text");
		expect(dist).toContain("the Pi dispatch rules are unchanged");
		// No native arch-explorer definition: the Host owns that agent.
		expect(dist).not.toContain("immune-brain:immune-brain-arch-explorer");
	});

	test("packaged loop contract runs the Review session and omits retired dispatch_role instructions", () => {
		const dist = read("plugins/immune-brain/dist/drive.md").replace(/\s+/g, " ");
		expect(dist).not.toContain("dispatch_role");
		expect(dist).not.toContain("imm_loop_action");
		expect(dist).toContain("Authority Review is a separate explicit Code Agent session, not an Agent call");
		expect(dist).toContain("run the returned `review_session` once");
		// The retired hidden `--print` process transport is not offered again.
		expect(dist).not.toContain("review_command");
		expect(dist).toContain("prefer `run_command` when present");
		expect(dist).toContain("followed by `await_command` to wait once for the reviewer to write its strict JSON verdict to `output_path`");
		// ADR 0039: verification after a CLI Review is an explicit session too; otherwise it keeps the Host subagent.
		expect(dist).toContain("Findings verification after a CLI Review is an explicit session too (ADR 0039)");
		expect(dist).toContain("A verification that follows no CLI Review keeps its Host subagent dispatch through `agent_params`");
		expect(dist).toContain("On `verification_ready` run its `verification_session` through the same single-step `run_command` (or create, await, and fallback stop) sequence");
		expect(dist).toContain("A blocked `submit_review` is recovered only through its returned `recovery_action`");
		expect(dist).not.toContain("The reserved prompt is dispatched verbatim");
		expect(dist).not.toContain("All internal Agent envelopes use `run_in_background: false`");
	});

	test("plugin README no longer names the removed imm-autowork command", () => {
		const readme = read("plugins/immune-brain/README.md");
		expect(readme).not.toMatch(/drive` consumes `imm-autowork/);
		expect(readme).not.toContain("imm-autowork");
		expect(readme).not.toMatch(/Retired after v4 storage retirement/);
	});

	test("public Loop loader points to the packaged Kernel surface", () => {
		const skill = read("plugins/immune-brain/skills/drive/SKILL.md");
		expect(skill).toContain("dist/drive.md");
		expect(skill).toContain("canonical contract");
	});
});
