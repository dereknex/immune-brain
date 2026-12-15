import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readDerivedFiles } from "../plugins/immune-brain/runtime/derived_files";
import { InspectV1Schema, INSPECT_SCHEMA_PATH } from "../scripts/inspect-contract-schema";

const ROOT = resolve(import.meta.dir, "..");
const EXAMPLES_PATH = "docs/reference/inspect-v1.examples.json";
const REFERENCE_PATH = "docs/reference/orchestrator-integration.md";
const SCHEMA_GENERATOR_PATH = "scripts/inspect-contract-schema.ts";
const REGISTRY_PATH = "plugins/immune-brain/skills/registry.yaml";

const FORBIDDEN_ORCHESTRATOR_PATTERN = /takt|gaterequest|gateresponse|\.takt\/|ed25519/i;

function readRegistrySkillNames(): string[] {
	const raw = readFileSync(resolve(ROOT, REGISTRY_PATH), "utf8");
	const names: string[] = [];
	for (const line of raw.split(/\r?\n/)) {
		const match = /^\s*-\s+name:\s+([a-z0-9-]+)\s*$/.exec(line);
		if (match) names.push(match[1]!);
	}
	return names;
}

describe("orchestrator integration contract (AC2 & AC3)", () => {
	test("AC2: generated inspect-v1 JSON Schema is in sync, declared in derived-files, and requires expect and verdict enums", () => {
		const check = spawnSync("bun", [SCHEMA_GENERATOR_PATH, "--check"], {
			cwd: ROOT,
			encoding: "utf8",
		});
		expect(check.status).toBe(0);

		const derived = readDerivedFiles(ROOT).filter((entry) =>
			entry.outputs.includes(INSPECT_SCHEMA_PATH),
		);
		expect(derived).toHaveLength(1);
		expect(derived[0]!.id).toBe("inspect-contract-schema");
		expect(derived[0]!.check).toEqual({
			executable: "bun",
			argv: [SCHEMA_GENERATOR_PATH, "--check"],
		});

		const schema = JSON.parse(readFileSync(resolve(ROOT, INSPECT_SCHEMA_PATH), "utf8")) as {
			required: string[];
			properties: {
				expect: { enum: string[] };
				verdict: { enum: string[] };
			};
		};
		expect(schema.required).toEqual(expect.arrayContaining(["expect", "verdict"]));
		expect(schema.properties.expect.enum).toEqual(["run", "commit"]);
		expect(schema.properties.verdict.enum).toEqual(["pass", "rework", "human_required"]);
	});

	test("AC2: named examples parse with matching expect/verdict and reject missing or unknown verdict", () => {
		const examplesDoc = JSON.parse(readFileSync(resolve(ROOT, EXAMPLES_PATH), "utf8")) as {
			contract: string;
			schema: string;
			examples: Record<string, Record<string, unknown>>;
		};
		expect(examplesDoc.schema).toBe(INSPECT_SCHEMA_PATH);

		const expectedPairs: Array<[string, "run" | "commit", "pass" | "rework" | "human_required"]> = [
			["run_pass", "run", "pass"],
			["run_rework", "run", "rework"],
			["run_human_required", "run", "human_required"],
			["commit_pass", "commit", "pass"],
			["commit_human_required", "commit", "human_required"],
		];
		for (const [name, expectedExpect, expectedVerdict] of expectedPairs) {
			const parsed = InspectV1Schema.parse(examplesDoc.examples[name]);
			expect(parsed.expect).toBe(expectedExpect);
			expect(parsed.verdict).toBe(expectedVerdict);
		}

		const withoutVerdict = { ...examplesDoc.examples.run_pass };
		delete withoutVerdict.verdict;
		expect(InspectV1Schema.safeParse(withoutVerdict).success).toBe(false);

		const unknownVerdict = { ...examplesDoc.examples.run_pass, verdict: "unknown" };
		expect(InspectV1Schema.safeParse(unknownVerdict).success).toBe(false);
	});

	test("AC3: orchestrator integration reference names all registry Skills, verdicts, --expect modes, and grant-worktree precondition", () => {
		const reference = readFileSync(resolve(ROOT, REFERENCE_PATH), "utf8");
		const skillNames = readRegistrySkillNames();
		expect(skillNames.length).toBe(10);
		for (const skill of skillNames) {
			expect(reference).toContain(skill);
		}

		for (const verdict of ["pass", "rework", "human_required"]) {
			expect(reference).toContain(verdict);
		}
		expect(reference).toContain("--expect run");
		expect(reference).toContain("--expect commit");
		expect(reference).toContain("imm-kernel grant-worktree --unattended");
		expect(reference).toContain("agent_self_grant_refused");
		expect(reference.toLowerCase()).toContain("outside");

		// Negative: retired/unpackaged names must not appear as catalog skills
		expect(reference).not.toContain("pr-review");
		expect(reference).not.toContain("revisit");

		// Negative: zero orchestrator-specific coupling across all deliverables
		for (const relPath of [REFERENCE_PATH, INSPECT_SCHEMA_PATH, EXAMPLES_PATH, SCHEMA_GENERATOR_PATH]) {
			const content = readFileSync(resolve(ROOT, relPath), "utf8");
			expect(content).not.toMatch(FORBIDDEN_ORCHESTRATOR_PATTERN);
		}
	});
});
