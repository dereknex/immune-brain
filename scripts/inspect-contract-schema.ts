#!/usr/bin/env bun
/**
 * Generate and validate the machine-readable JSON Schema for
 * `assurance_kernel/inspect/v1` (`docs/reference/inspect-v1.schema.json`).
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";

export const INSPECT_SCHEMA_PATH = "docs/reference/inspect-v1.schema.json";

export const InspectExpectSchema = z.enum(["run", "commit"]);
export const InspectVerdictSchema = z.enum(["pass", "rework", "human_required"]);
export const InspectTaskRiskSchema = z.enum(["routine", "material", "critical"]);

export const InspectDelegationSchema = z.looseObject({
	unattended: z.boolean(),
	no_push: z.boolean(),
	no_tracker: z.boolean(),
	granted_at: z.string().optional(),
	actor: z.string().optional(),
	branch: z.string().nullable().optional(),
	lease_id: z.string().optional(),
});

export const InspectRunSchema = z.looseObject({
	task_id: z.string(),
	run_id: z.string(),
	status: z.string(),
	settled: z.boolean(),
	risk_class: InspectTaskRiskSchema.nullable(),
	intent_hash: z.string().nullable(),
	head_sha: z.string().nullable(),
	diff_hash: z.string().nullable(),
	proof_ref: z.string().nullable(),
	authority_source: z.string().nullable(),
});

export const InspectRiskFloorSchema = z.looseObject({
	base_ref: z.string().nullable(),
	base_valid: z.boolean(),
	highest_risk: InspectTaskRiskSchema.nullable(),
	floor_invalid: z.boolean(),
	floor_prefixes: z.array(z.string()),
	changed_paths: z.array(z.string()),
	covered_by_settled_proof: z.boolean(),
	uncovered_paths: z.array(z.string()),
	coverage_reason: z.string(),
	error: z.string().optional(),
});

export const InspectFailedQaEntrySchema = z.looseObject({
	id: z.string(),
	acceptance_id: z.string().nullable(),
	summary: z.string(),
});

export const InspectBlockingFindingEntrySchema = z.looseObject({
	id: z.string(),
	kind: z.string(),
	acceptance_id: z.string().nullable(),
	summary: z.string(),
});

export const InspectFeedbackSchema = z.looseObject({
	status: z.literal("rework_required"),
	reasons: z.array(z.string()),
	summary: z.string(),
	next_obligation: z.string().nullable(),
	scope_drift_paths: z.array(z.string()),
	failed_qa: z.array(InspectFailedQaEntrySchema),
	blocking_findings: z.array(InspectBlockingFindingEntrySchema),
	uncovered_paths: z.array(z.string()),
});

export const InspectV1Schema = z.looseObject({
	contract: z.literal("assurance_kernel/inspect/v1"),
	expect: InspectExpectSchema,
	verdict: InspectVerdictSchema,
	delegation: InspectDelegationSchema,
	run: InspectRunSchema.nullable(),
	risk_floor: InspectRiskFloorSchema,
	unmet_reasons: z.array(z.string()),
	feedback: InspectFeedbackSchema.nullable(),
});

export function renderInspectContractSchema(): string {
	const jsonSchema = z.toJSONSchema(InspectV1Schema);
	const document = {
		...jsonSchema,
		title: "Immune-Brain Inspect Projection v1",
		description:
			"Generated from scripts/inspect-contract-schema.ts. Consumers should read top-level `expect` and `verdict` and ignore unknown fields so v1 can grow additively.",
	};
	return `${JSON.stringify(document, null, 2)}\n`;
}

function main(): void {
	const root = resolve(import.meta.dir, "..");
	const targetPath = resolve(root, INSPECT_SCHEMA_PATH);
	const rendered = renderInspectContractSchema();
	const isCheck = process.argv.includes("--check");

	if (isCheck) {
		if (!existsSync(targetPath)) {
			console.error(`Missing target file: ${INSPECT_SCHEMA_PATH}`);
			process.exit(1);
		}
		const existing = readFileSync(targetPath, "utf8");
		if (existing !== rendered) {
			console.error(
				`${INSPECT_SCHEMA_PATH} is out of sync with scripts/inspect-contract-schema.ts. Run 'bun scripts/inspect-contract-schema.ts' to regenerate.`,
			);
			process.exit(1);
		}
		console.log(`${INSPECT_SCHEMA_PATH} is in sync.`);
		return;
	}

	writeFileSync(targetPath, rendered, "utf8");
	console.log(`Rendered ${INSPECT_SCHEMA_PATH}`);
}

if (import.meta.main) {
	main();
}
