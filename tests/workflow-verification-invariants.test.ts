// S4 of docs/specs/workflow-decision-closure.spec.md: verification by invariant
// and environment.
//
// Layer 1: the canonical Planner contract and the packaged QA/Review role
// prompts require an acceptance-to-invariant mapping with positive, negative,
// and bound controls, explicit prerequisite provenance, preparation/cleanup
// ownership, and the zero-match/skipped/prerequisite-absent failure rule.
// Layer 2: the descriptor gate those contracts describe is decisive — a
// descriptor with no negative control for its invariant, an absent prerequisite,
// a zero-match required check, or a skipped required check fails, while a
// complete descriptor passes.
//
// The gate below is a mock-evidence model of the documented rule, not a runtime
// check: nothing in production calls it, and the strict descriptor parser in
// runtime/verification_descriptor.ts is unchanged. It exists so the contract has
// a decisive control over the six motivating invariant classes instead of a
// phrase-presence assertion.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
	parseProjectTaskIntent,
	parseTaskIntentV1,
} from "../plugins/immune-brain/runtime/kernel/intent";
import {
	canonicalDescriptorBytes,
	parseVerificationDescriptor,
} from "../plugins/immune-brain/runtime/verification_descriptor";
import {
	buildReviewBrief,
	type SnapshotDescriptor,
} from "../plugins/immune-brain/runtime/assurance/coordinator_support";

const ROOT = join(__dirname, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const flat = (text: string) => text.replace(/\s+/g, " ");

const PLANNER = read("plugins/immune-brain/dist/draw-up.md");
const QA = read("plugins/immune-brain/runtime/prompts/qa.md");
const QA_MIRROR = read("plugins/immune-brain/dist/role-prompts/qa.md");
const REVIEW = read("plugins/immune-brain/runtime/prompts/code-review.md");
const REVIEW_MIRROR = read("plugins/immune-brain/dist/role-prompts/code-review.md");

/**
 * The six generalized motivating invariant classes from the audited sessions.
 * They are workflow-quality fixture inputs; none of them edits an original
 * application.
 */
type InvariantClass =
	| "normalization_to_retrieval"
	| "validation_before_merge"
	| "whole_lifecycle_deadline"
	| "missing_embedding_ranking"
	| "serialized_request_budget"
	| "duration_evidence";

/** What a control observes. `bound` is a boundary/limit control. */
type ControlKind = "positive" | "negative" | "bound";

/** Where a required prerequisite comes from. */
type PrerequisiteProvenance = "qa_host" | "tracked_delivery" | "absent";

interface InvariantSpec {
	invariant: InvariantClass;
	/** Controls the descriptor names for this invariant. */
	controls: ControlKind[];
	/** Provenance of every prerequisite the check needs. */
	prerequisites: PrerequisiteProvenance[];
	/** Required checks that actually matched at least one test. */
	required_checks_matched: number;
	/** Required checks the runner skipped. */
	required_checks_skipped: number;
	/** Explicit setup the check declares, if any. */
	preparation: string | null;
	/** Cleanup declared for failure and interruption. */
	cleanup: string | null;
	/** Evidence class this descriptor can assert. */
	evidence: "automated_behavior" | "automated_geometry" | "human_motion_quality";
}

interface VerificationVerdict {
	ok: boolean;
	failures: string[];
}

/**
 * The descriptor gate. A control set must include a positive, a negative, and a
 * bound control for the invariant: the happy path alone never proves a guard,
 * and the boundary/limit behavior is a third distinct claim. Every prerequisite
 * must have real provenance, and the run must have matched at least one test
 * with nothing skipped. Preparation and cleanup are required whenever the
 * descriptor declares preparation. A human judgment claim is never satisfied by
 * an automated descriptor.
 */
function judgeDescriptor(spec: InvariantSpec): VerificationVerdict {
	const failures: string[] = [];
	const kinds = new Set(spec.controls);
	if (!kinds.has("positive")) {
		failures.push(`${spec.invariant}: no positive control`);
	}
	if (!kinds.has("negative")) {
		failures.push(`${spec.invariant}: no negative control for the invariant`);
	}
	if (!kinds.has("bound")) {
		failures.push(`${spec.invariant}: no bound control for the invariant`);
	}
	for (const provenance of spec.prerequisites) {
		if (provenance === "absent") {
			failures.push(`${spec.invariant}: a required prerequisite is absent`);
		}
	}
	if (spec.required_checks_matched < 1) {
		failures.push(`${spec.invariant}: a required check matched zero tests`);
	}
	if (spec.required_checks_skipped > 0) {
		failures.push(`${spec.invariant}: a required check was skipped`);
	}
	if (spec.preparation && !spec.cleanup) {
		failures.push(`${spec.invariant}: declared preparation has no cleanup`);
	}
	if (spec.evidence === "human_motion_quality") {
		failures.push(`${spec.invariant}: human motion quality cannot be asserted by a descriptor`);
	}
	return { ok: failures.length === 0, failures };
}

const complete = (invariant: InvariantClass): InvariantSpec => ({
	invariant,
	controls: ["positive", "negative", "bound"],
	prerequisites: ["qa_host"],
	required_checks_matched: 2,
	required_checks_skipped: 0,
	preparation: null,
	cleanup: null,
	evidence: "automated_behavior",
});

const SIX: InvariantClass[] = [
	"normalization_to_retrieval",
	"validation_before_merge",
	"whole_lifecycle_deadline",
	"missing_embedding_ranking",
	"serialized_request_budget",
	"duration_evidence",
];

describe("S4 verification by invariant and environment", () => {
	test("Planner maps acceptance to positive, negative, and bound controls", () => {
		const contract = flat(PLANNER);
		for (const fragment of [
			"**Acceptance-to-invariant mapping.** Trace each acceptance assertion to an observable invariant at a real seam, then name the positive, negative, and bound controls that exercise it",
			"Name the controls explicitly instead of relying on the happy path: a happy path alone never proves a guard",
			"The six generalized motivating classes to check for are",
			"normalization precedes retrieval",
			"validation precedes merge",
			"the deadline covers the whole lifecycle including cleanup",
			"ranking tolerates missing embeddings",
			"the budget covers the complete serialized request",
			"each success, failure, and timeout outcome carries its own duration evidence",
			"workflow-quality input patterns, not requests to edit the original applications that motivated the audit",
		]) {
			expect(contract).toContain(fragment);
		}
	});

	test("Planner states prerequisite provenance, preparation, and cleanup ownership", () => {
		const contract = flat(PLANNER);
		for (const fragment of [
			"**Environment and prerequisite discipline.** A descriptor that needs a prerequisite states its provenance and how it is obtained",
			"QA commands run with the host process environment, and the Kernel does not judge how dependencies are obtained",
			"Preparation must not hide a production write or system change: authorize it explicitly, or redesign the check to avoid it",
			"Require cleanup on failure and interruption, and restoration of any explicitly authorized setting",
			"An absent dependency, a missing simulator, or a preparation failure is a failed check, not a pass",
			"Zero matched checks and skipped required checks are failures",
			"a required check that selects no test, or that is skipped, must fail the acceptance rather than silently succeed",
			"Separate automated behavioral or geometry evidence from human judgment of motion quality",
			"Textual presence in a contract string is not proof that a provider obeyed it, and structural Enrollment readiness is not proof that a descriptor executed",
		]) {
			expect(contract).toContain(fragment);
		}
		expect(contract).not.toContain("hide a download");
		// The pre-existing descriptor discipline is preserved.
		expect(contract).toContain("environment.prepare");
		expect(contract).toContain("environment.writable_paths");
		// QA runs in place (ADR 0022): a dependency in the working directory is valid provenance.
		expect(contract).toContain("QA runs in the task's working directory after an equality check with the frozen snapshot");
		expect(contract).toContain("a dependency already present in that working directory");
		expect(contract).not.toContain("disposable delivery");
		// A compound command needs no descriptor field of its own.
		expect(contract).toContain('Write a compound command as `executable: "sh"` with `argv: ["-c", "<line>"]`; the exit status of that line decides the result');
		expect(contract).toContain("must not weaken acceptance-specific focused verification descriptors or add a mandatory user confirmation");
		// No new mandatory gate, scheduler, or user confirmation was added.
		expect(contract).not.toContain("browser/simulator subsystem installation");
	});

	test("Planner records the agreed seam of every acceptance without adding a confirmation", () => {
		const contract = flat(PLANNER);
		for (const fragment of [
			"**Agreed seam recording.** Record, for each acceptance, the agreed seam: the existing or new test file and the observable boundary it exercises",
			"Complex work records it in the Spec's verification and acceptance mapping; simple work names it in the acceptance assertion",
			"the native Enrollment gate, and the Initiative review table",
			"Tests the Executor adds exercise the agreed seams",
			"replacing a seam is an acceptance change and follows Enrolled Intent Revision",
		]) {
			expect(contract).toContain(fragment);
		}
		// Bound control (BR-DEC-1 / I1): the pre-existing sentence stays verbatim and
		// no separate seam confirmation gate is introduced.
		expect(contract).toContain(
			"must not weaken acceptance-specific focused verification descriptors or add a mandatory user confirmation",
		);
		expect(contract).not.toContain("seam confirmation gate");
		expect(contract).not.toContain("ask the user to confirm the agreed seam");
	});

	test("QA and Review role prompts carry the same evidence rules, with packaged mirrors", () => {
		const qa = flat(QA);
		for (const fragment of [
			"Judge the recorded execution evidence, not the descriptor text",
			"an absent dependency, a prerequisite preparation failure, a skipped required check, or a check that matched zero tests is a failure, not a pass",
			"Structural \"Enrollment ready\" or \"descriptor valid\" is not execution evidence",
			"a contract string proves nothing about provider behavior",
			"Automated behavioral or geometry evidence cannot stand in for a human motion-quality judgment",
			"Environment, preparation, and cleanup breakdowns are environment findings, not assertion findings",
		]) {
			expect(qa).toContain(fragment);
		}

		const review = flat(REVIEW);
		for (const fragment of [
			"## Invariant and Evidence Coverage",
			"Judge whether the change actually closes the invariant its acceptance names, not only the path the report mentions",
			"a coverage gap in the same class, not a new independent bug",
			"Check the negative and bound behavior, not only the happy path",
			"normalization precedes retrieval, validation precedes merge",
			"A required check that is skipped, that matches zero tests, or whose prerequisite is absent does not prove the acceptance",
			"Full suite coverage reported at a coarse pass count is not per-invariant evidence",
			"Keep automated behavioral or geometry evidence separated from a human quality judgment",
		]) {
			expect(review).toContain(fragment);
		}

		// Packaged mirrors stay byte-identical to their sources.
		expect(QA_MIRROR).toBe(QA);
		expect(REVIEW_MIRROR).toBe(REVIEW);
	});

	test("the Review prompt checks delivered tests against each agreed seam", () => {
		for (const prompt of [REVIEW, REVIEW_MIRROR]) {
			const review = flat(prompt);
			for (const fragment of [
				"When an acceptance assertion, or the Spec it references, names an agreed seam",
				"check that the delivered tests exercise that acceptance at that seam",
				"A missing seam, or a seam silently replaced by a different one, is a finding",
				'`violated.kind` of `acceptance` with `ref` the acceptance id',
				"When no seam is named, its absence is not a finding",
			]) {
				expect(review).toContain(fragment);
			}
			// Negative control (I3): absence of a seam in historical artifacts is never a defect.
			expect(review).not.toContain("every acceptance must name a seam");
			expect(review).not.toContain("an acceptance without a named seam is a finding");
		}
		// No new finding field was invented.
		expect(REVIEW).not.toContain("seam_coverage");
	});

	// T7 of docs/specs/user-acceptance-scenarios.spec.md (source: #186 D13): the
	// Reviewer also checks that delivered tests assert the `Then` of every
	// automated user scenario the referenced Spec maps to an acceptance.
	test("the Review prompt checks automated-scenario Then coverage at the agreed seam", () => {
		for (const prompt of [REVIEW, REVIEW_MIRROR]) {
			const review = flat(prompt);
			for (const fragment of [
				"When the Spec referenced by an acceptance maps an `automated` user scenario to it",
				"check that the delivered tests at that acceptance's agreed seam assert the scenario's `Then`",
				"a scenario whose observable result is asserted nowhere is a finding carrying `violated.kind` of `acceptance` with `ref` the acceptance id",
			]) {
				expect(review).toContain(fragment);
			}
			// Negative control: no scenario, or a manual one, is not a gap.
			expect(review).toContain(
				"A `manual` scenario, and an acceptance with no mapped scenario, produce no such finding",
			);
			// Bound: the check adds no finding kind and no verdict branch.
			expect(review).toContain("adds no finding kind and no verdict branch");
			expect(review).not.toContain("scenario_coverage");
			expect(review).toContain("`kind`: `acceptance` or `security_boundary`");
		}
		// Bound: the pre-existing agreed-seam rule text is unchanged.
		expect(flat(REVIEW)).toContain(
			"When an acceptance assertion, or the Spec it references, names an agreed seam, check that the delivered tests exercise that acceptance at that seam",
		);
		expect(flat(REVIEW)).toContain("When no seam is named, its absence is not a finding");
	});

	test("every motivating invariant class has a complete positive/negative/bound control", () => {
		for (const invariant of SIX) {
			const verdict = judgeDescriptor(complete(invariant));
			expect(verdict.failures).toEqual([]);
			expect(verdict.ok).toBe(true);
		}
	});

	test("an invariant missing any one of the three control kinds fails", () => {
		const verdict = judgeDescriptor({ ...complete("validation_before_merge"), controls: ["positive"] });
		expect(verdict.ok).toBe(false);
		expect(verdict.failures.join("\n")).toContain("no negative control for the invariant");
		expect(verdict.failures.join("\n")).toContain("no bound control for the invariant");

		// A positive + negative pair still lacks the boundary claim.
		const noBound = judgeDescriptor({ ...complete("serialized_request_budget"), controls: ["positive", "negative"] });
		expect(noBound.ok).toBe(false);
		expect(noBound.failures.join("\n")).toContain("no bound control for the invariant");

		// A bound control is distinct from a negative control and cannot replace it.
		const boundOnly = judgeDescriptor({ ...complete("serialized_request_budget"), controls: ["positive", "bound"] });
		expect(boundOnly.ok).toBe(false);
		expect(boundOnly.failures.join("\n")).toContain("no negative control");
	});

	test("zero-match, skipped, and absent-prerequisite checks all fail", () => {
		const zero = judgeDescriptor({ ...complete("normalization_to_retrieval"), required_checks_matched: 0 });
		expect(zero.ok).toBe(false);
		expect(zero.failures.join("\n")).toContain("matched zero tests");

		const skipped = judgeDescriptor({ ...complete("missing_embedding_ranking"), required_checks_skipped: 1 });
		expect(skipped.ok).toBe(false);
		expect(skipped.failures.join("\n")).toContain("was skipped");

		const absent = judgeDescriptor({
			...complete("whole_lifecycle_deadline"),
			prerequisites: ["absent"],
		});
		expect(absent.ok).toBe(false);
		expect(absent.failures.join("\n")).toContain("required prerequisite is absent");

		const unprovenProvenance = judgeDescriptor({
			...complete("duration_evidence"),
			prerequisites: ["tracked_delivery", "absent"],
		});
		expect(unprovenProvenance.ok).toBe(false);
	});

	test("declared preparation requires cleanup, and human judgment is never a descriptor claim", () => {
		const uncleaned = judgeDescriptor({
			...complete("whole_lifecycle_deadline"),
			preparation: "start a local browser fixture",
			cleanup: null,
		});
		expect(uncleaned.ok).toBe(false);
		expect(uncleaned.failures.join("\n")).toContain("has no cleanup");

		const cleaned = judgeDescriptor({
			...complete("whole_lifecycle_deadline"),
			preparation: "start a local browser fixture",
			cleanup: "stop the fixture on success, failure, and interruption",
		});
		expect(cleaned.ok).toBe(true);

		const human = judgeDescriptor({ ...complete("duration_evidence"), evidence: "human_motion_quality" });
		expect(human.ok).toBe(false);
		expect(human.failures.join("\n")).toContain("human motion quality cannot be asserted");

		// Automated geometry is a valid descriptor claim on its own.
		const geometry = judgeDescriptor({ ...complete("duration_evidence"), evidence: "automated_geometry" });
		expect(geometry.ok).toBe(true);
	});

	test("the strict descriptor parser is unchanged", () => {
		const parser = read("plugins/immune-brain/runtime/verification_descriptor.ts");
		expect(parser).toContain("export function parseVerificationDescriptor");
		expect(parser).toContain("export function canonicalDescriptorBytes");
		// This Slice adds no second parser, scheduler, or verifier engine.
		expect(parser).not.toContain("invariant_class");
		expect(PLANNER).not.toContain("invariant_class");
	});

	test("critical-risk non-coverage rides in acceptance[].assertion through strict parsing into the Review brief without reviewer-prompt or schema bloat (#600)", () => {
		const baseDescriptor = canonicalDescriptorBytes(
			parseVerificationDescriptor(
				JSON.stringify({
					contract: "assurance_kernel/verification_descriptor/v2",
					command: {
						executable: "bun",
						argv: ["test", "tests/workflow-verification-invariants.test.ts"],
						cwd: ".",
						timeout_ms: 30_000,
						max_output_bytes: 65_536,
					},
					environment: { prepare: null, writable_paths: [] },
				}),
			),
		);
		const assertion =
			"Strict parsing rejects unknown fields. Does not check: concurrent writers or mid-migration crash rollback.";
		const candidate = {
			contract: "assurance_kernel/task_intent/v1",
			task_id: "critical-non-coverage-probe",
			goal: "verify critical-risk non-coverage carrier",
			acceptance: [{ id: "AC1", assertion, verification: baseDescriptor }],
			scope_hint: ["plugins/immune-brain/runtime/kernel/intent.ts"],
			risk: "routine",
			revision: 1,
			owner: "user",
		};

		// Positive + risk-floor escalation: inner-ring path raises routine -> critical.
		const escalated = parseProjectTaskIntent(ROOT, candidate);
		expect(escalated.risk).toBe("critical");
		const parsed = parseTaskIntentV1({ ...candidate, risk: "critical" });
		expect(parsed.acceptance[0]?.assertion).toContain(
			"Does not check: concurrent writers or mid-migration crash rollback.",
		);

		const snapshot: SnapshotDescriptor = {
			contract: "assurance_kernel/assurance_snapshot/v2",
			task_id: escalated.task_id,
			run_id: "run-1",
			role: "review",
			record_revision: "1",
			workspace_revision: "rev-1",
			intent_revision: escalated.revision,
			intent_content_hash: `sha256:${"0".repeat(64)}`,
			diff_hash: `sha256:${"1".repeat(64)}`,
			lifecycle: "active",
			artifact_state: "frozen",
			risk: escalated.risk,
			fresh_acceptance_ids: ["AC1"],
			missing_acceptance_ids: [],
			stale_attestation_ids: [],
			acceptance: escalated.acceptance,
			dirty_files: ["plugins/immune-brain/runtime/kernel/intent.ts"],
			review_revision: {
				contract: "assurance_kernel/review_revision_identity/v2",
				base_head: "a".repeat(40),
				review_commit: "b".repeat(40),
			},
			root: ROOT,
		};
		const brief = buildReviewBrief(snapshot, {
			beyond_estimate: [],
			outside_routine_allowlist: [],
			outcomes: { AC1: { status: "passed", summary: "ok" } },
		});
		expect(brief).toContain(
			"Acceptance assertions:\n- AC1: Strict parsing rejects unknown fields. Does not check: concurrent writers or mid-migration crash rollback.",
		);

		// Negative schema boundary: unknown fields stay rejected on both schemas.
		expect(() =>
			parseTaskIntentV1({
				...candidate,
				risk: "critical",
				acceptance: [
					{
						id: "AC1",
						assertion,
						verification: baseDescriptor,
						does_not_check: "concurrent writers",
					},
				],
			}),
		).toThrow("unknown field: intent.acceptance[0].does_not_check");
		expect(() =>
			parseVerificationDescriptor(
				JSON.stringify({
					contract: "assurance_kernel/verification_descriptor/v2",
					command: {
						executable: "bun",
						argv: ["test", "tests/workflow-verification-invariants.test.ts"],
						cwd: ".",
						timeout_ms: 30_000,
						max_output_bytes: 65_536,
					},
					environment: { prepare: null, writable_paths: [] },
					non_coverage: "concurrent writers",
				}),
			),
		).toThrow("verification descriptor has an unknown field");

		// Out-of-scope / boundary guard (#600): reviewer prompts stay untouched,
		// and Antigravity draw-up copies stay byte-equal to their sources.
		expect(REVIEW).not.toContain("Does not check:");
		expect(read("plugins/immune-brain/runtime/prompts/authority-review.md")).not.toContain("Does not check:");
		expect(read("plugins/immune-brain-antigravity/dist/draw-up.md")).toBe(PLANNER);
		expect(read("plugins/immune-brain-antigravity/skills/draw-up/SKILL.md")).toBe(
			read("plugins/immune-brain/skills/draw-up/SKILL.md"),
		);
	});
});
