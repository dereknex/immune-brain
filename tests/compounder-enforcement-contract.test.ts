import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf-8");
const flat = (text: string) => text.replace(/\s+/g, " ");

const RUNTIME = read("plugins/immune-brain/runtime/prompts/compounder.md");
const DIST = read("plugins/immune-brain/dist/role-prompts/compounder.md");
const COMPOUNDER = flat(DIST);
const DRIVE = flat(read("plugins/immune-brain/dist/drive.md"));
const WORKFLOW = flat(read("docs/reference/workflow-and-subagents.md"));

describe("Compounder enforcement candidate contract", () => {
	it("keeps the packaged Compounder prompt byte-identical to its runtime source", () => {
		expect(DIST).toBe(RUNTIME);
	});

	it("returns a recurring checkable failure as an enforcement_candidate with its three fields", () => {
		for (const fragment of [
			"optional `enforcement_candidate` object instead of prose",
			"the same failure at least twice",
			"matching an existing `docs/solutions/` entry",
			"`mechanism` (one of `test`, `lint`, `type`, `schema`, `hook`, `runtime guard`)",
			"`proposed_location`",
			"`failure_evidence`",
			"write no new agent-instruction prose and no new `docs/solutions/` entry",
		]) {
			expect(COMPOUNDER).toContain(fragment);
		}
	});

	it("returns no enforcement_candidate for single-occurrence, judgment-only, or routine work", () => {
		expect(COMPOUNDER).toContain(
			"Return no `enforcement_candidate` for a single-occurrence failure, for a judgment-only Learning with no nameable deterministic mechanism, or for routine closed work.",
		);
		expect(COMPOUNDER).toContain(
			"Routine closed work without reusable evidence must not create a Learning.",
		);
	});

	it("keeps the Compounder from writing the check or any guarded surface", () => {
		expect(COMPOUNDER).toContain("You only propose the check; never write it.");
		expect(COMPOUNDER).toContain(
			"Do not modify implementation files, tests, lint or CI configuration, agent instruction files, Plan/Spec authority, task state, QA results, or terminal settlement.",
		);
	});

	it("leaves the reconsider_if and rejected-decision rules unchanged", () => {
		for (const fragment of [
			"preserve rejected decisions with `rejected: true` and a concrete `rejection_reason`",
			"Never invent a reconsideration condition",
			"If evidence cannot support one, omit `reconsider_if`.",
		]) {
			expect(COMPOUNDER).toContain(fragment);
		}
	});

	it("makes drive report the candidate as advice without dispatching or delaying settlement", () => {
		expect(DRIVE).toContain(
			"reports it in the completion report as a suggested follow-up check",
		);
		expect(DRIVE).toContain(
			"never dispatch, enroll, or author a TaskIntent from it, and it does not delay settlement.",
		);
	});

	it("documents the same output in the workflow reference", () => {
		for (const fragment of [
			"`enforcement_candidate`",
			"`mechanism`、`proposed_location`、`failure_evidence`",
			"不据此派发、登记或起草任务",
		]) {
			expect(WORKFLOW).toContain(fragment);
		}
	});
});
