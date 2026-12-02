import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const read = (path: string) => readFileSync(resolve(REPO_ROOT, path), "utf-8");

const PLANNER = read("plugins/immune-brain/dist/draw-up.md");
const QUALITY_GATE = read("docs/reference/planning-quality-gate.md");
const PACKAGED_QUALITY_GATE = read(
	"plugins/immune-brain/dist/docs/reference/planning-quality-gate.md",
);
const CONTEXT = read("CONTEXT.md");
// Storage-layout cutover: the retired prose Plan template has been deleted;
// archived plans remain readable only through Git history and the parser.
// The template-vocabulary assertions below verify the parser compatibility
// fields live in the canonical contract instead of a deleted template.
// The storage-layout spec is the canonical contract owner; Kernel rework
// restores it to the active path and freeze archives it, so both locations
// must resolve.
const SPEC_ACTIVE = "docs/specs/imm-storage-layout-cutover.spec.md";
const SPEC_ARCHIVE = "docs/specs/archive/imm-storage-layout-cutover.spec.md";
const PLAN_TEMPLATE = (() => {
	for (const candidate of [SPEC_ACTIVE, SPEC_ARCHIVE]) {
		try {
			return read(candidate);
		} catch {
			// try next location
		}
	}
	throw new Error(`storage-layout spec missing at both ${SPEC_ACTIVE} and ${SPEC_ARCHIVE}`);
})();

function expectAll(text: string, fragments: string[]) {
	for (const fragment of fragments) expect(text).toContain(fragment);
}

function expectNone(text: string, fragments: string[]) {
	for (const fragment of fragments) expect(text).not.toContain(fragment);
}

describe("Roadmap Plan boundary authoring contract", () => {
	it("keeps TaskIntent granularity separate from implementation batches", () => {
		expectAll(PLANNER, [
			"Each TaskIntent owns one independently verifiable outcome",
			"Implementation batches are Executor work",
			"Keep a coherent outcome together when acceptance, risk, rollback, and authority can settle together",
			"Split separate trust invariants when they can be independently verified",
			"splitting would create an unsafe or unusable intermediate state",
		]);

		expectAll(CONTEXT, [
			"**Plan boundary**:",
			"one coherent executable slice",
			"**Scope pressure**:",
			"semantic retain-or-split rationale",
		]);
	});

	it("retires unfollowable Roadmap-backed prose Plan instructions: v3 mutation and imm-plan retired, roadmap-slice historical", () => {
		// Retirement markers must be present
		expectAll(PLANNER, [
			"v3 prose Plan and `imm-plan` mutation/validation are retired",
			"Historical prose Plans are read-only artifacts",
			"create no new Roadmap, Phase, successor Plan, or State Ledger",
		]);

		// Old instructive phrases that told agents to produce Roadmap-backed Plans must be gone
		expectNone(PLANNER, [
			"When a Spec contains a Roadmap or phase map and only part of it is ready to execute, add a current-slice banner to the Plan",
			"Add a coverage matrix for compound requirements",
			"New successor-ready slices may opt into `Plan contract: roadmap-slice/v1`",
			"Deferred roadmap phases must keep enough information for a future planner to continue without replaying the conversation",
			"Roadmap-backed Plans also record their executable boundary and deferred continuation",
		]);

		// CONTEXT still defines roadmap-family terms for parser compatibility, but marked historical (checked in vocabulary contract)
		expectAll(CONTEXT, [
			"**Successor candidate**:",
			"Zero or one stable Roadmap Phase",
			"does not create or validate a Plan",
		]);

		// The retired iteration-plan template is deleted; its vocabulary now
		// lives only in the archived plans it parsed. The spec owns the
		// storage-layout contract instead.
		expectAll(PLAN_TEMPLATE, [
			"# Immune-Brain Storage Layout Cutover",
			".imm/state/",
			".imm/audit/",
		]);
	});

	it("keeps scope pressure advisory and session lifecycle user-owned", () => {
		expectAll(PLANNER, [
			// branch-boundary-r2-followups D6: file count is capped by the Slice size rule; the rest stays advisory.
			"Tokens, compactions, elapsed time, and review rounds are evidence for judgment, not universal gates; candidate file estimates follow the Slice size cap below",
			"Session Lifecycle Ownership",
			"The user chooses the current or a new session",
			"Tokens, compactions, tool counts, elapsed time, and review rounds never trigger automatic session creation or termination",
		]);

		expectAll(QUALITY_GATE, [
			"scope-pressure reasoning",
			"semantic retain-or-split rationale",
			"successor authority",
			"session neutrality",
			"no planning field may force session creation or closure",
		]);

		expectAll(PLAN_TEMPLATE, [
			"one-release",
			"immediate successor release",
		]);
	});

	it("keeps the canonical and packaged quality gates synchronized", () => {
		expect(PACKAGED_QUALITY_GATE).toBe(QUALITY_GATE);
	});
});
