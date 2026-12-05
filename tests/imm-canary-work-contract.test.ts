// Pi-only Kernel routing Skill contract.

import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { INTERNAL_SKILL_NAMES } from "./helpers/public-skills";

const ROOT = resolve(__dirname, "..");
const SKILLS = join(ROOT, "plugins/immune-brain/skills");

function read(rel: string): string {
	return readFileSync(join(ROOT, rel), "utf8");
}

// commands/kernel.ts is a facade; read it together with its kernel_* split modules.
function kernelCommandSource(): string {
	const dir = join(ROOT, "plugins/immune-brain/runtime/commands");
	return ["kernel.ts", ...readdirSync(dir).filter((name) => name.startsWith("kernel_") && name.endsWith(".ts")).sort()]
		.map((name) => readFileSync(join(dir, name), "utf8"))
		.join("\n");
}

describe("drive Kernel routing contract", () => {
	test("Pi task stop names its native gate separately from interruption", () => {
		// The packaged contract states the stop obligation for both Hosts; the Pi
		// README keeps the Pi tool spelling it documents for Pi users.
		const contract = read("plugins/immune-brain/dist/drive.md");
		expect(contract.replace(/\s+/g, " ")).toContain("Kernel stop operation");
		expect(contract).toContain("not task termination");
		const readme = read("plugins/immune-brain/README.md");
		expect(readme).toContain("request_stop");
		expect(readme).toContain("not task termination");
	});
	test("the Pi loop surface registers the same route targets as the loop contract", () => {
		const piTargets = /const LOOP_TARGETS = \[([^\]]*)\] as const;/.exec(read("plugins/immune-brain/.pi-extension/imm-canary-work.ts"));
		const contractTargets = /export type LoopRouteTarget =([^;]*);/.exec(read("plugins/immune-brain/runtime/loop_contract.ts"));
		expect(piTargets).not.toBeNull();
		expect(contractTargets).not.toBeNull();
		const quoted = (text: string) => [...text.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]!).sort();
		expect(quoted(piTargets![1]!)).not.toContain("lane-supply");
		expect(quoted(piTargets![1]!)).toEqual(quoted(contractTargets![1]!));
	});
	test("descriptor validation never executes a descriptor before QA", () => {
		const guide = read("plugins/immune-brain/USER_GUIDE.md");
		const kernelCommand = kernelCommandSource();
		expect(guide).toContain("只在后置 QA");
		expect(kernelCommand).toContain("parseVerificationDescriptor(item.verification)");
		expect(kernelCommand).not.toContain("descriptor_rehearsal");
	});

	test("the public registry exposes Loop instead of the former canary Skill", () => {
		for (const rel of [
			"plugins/immune-brain/skills/registry.yaml",
			"plugins/immune-brain/dist/registry.yaml",
		]) {
			const registry = read(rel);
			expect(registry).toContain("path: skills/drive/SKILL.md");
			expect(registry).toContain("role: coordinate");
			expect(registry).not.toContain("imm-canary-work");
		}
	});

	test("registry copies are byte-identical", () => {
		expect(read("plugins/immune-brain/skills/registry.yaml")).toBe(
			read("plugins/immune-brain/dist/registry.yaml"),
		);
	});

	test("public Loop loader points to the canonical Kernel contract", () => {
		const entry = read("plugins/immune-brain/skills/drive/SKILL.md");
		const dist = read("plugins/immune-brain/dist/drive.md");
		expect(entry).toContain("dist/drive.md");
		expect(entry).toContain("canonical contract");
		expect(dist).toMatch(/Kernel Canary Routing/i);
		expect(dist).toMatch(/task tombstone|terminal/i);
		expect(dist).toMatch(/fail(s)?\s+closed/i);
	});

	test("every SKILL.md directory is registered", () => {
		const registry = read("plugins/immune-brain/skills/registry.yaml");
		const names = [...registry.matchAll(/^\s{2}-\s+name:\s*(.+?)\s*$/gm)].map((m) => m[1]);
		const { readdirSync } = require("node:fs") as typeof import("node:fs");
		const dirs = readdirSync(SKILLS, { withFileTypes: true })
			.filter((d) => d.isDirectory() && existsSync(join(SKILLS, d.name, "SKILL.md")))
			.map((d) => d.name);
		// Role-internal skills ship without a registry entry (see the helper).
		for (const dir of dirs.filter((name) => !INTERNAL_SKILL_NAMES.includes(name))) expect(names).toContain(dir);
	});
});
