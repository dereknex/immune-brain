import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const ROOT = resolve(__dirname, "..");
const EXT = join(ROOT, "plugins/immune-brain/.pi-extension");

function loadFactory(file: string): { tools: string[]; commands: string[] } {
	const tools: string[] = [];
	const commands: string[] = [];
	const mod = require(join(EXT, file)) as { default: (pi: ExtensionAPI) => void };
	mod.default({
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		registerCommand: (name: string) => commands.push(name),
		on: () => undefined,
	} as unknown as ExtensionAPI);
	return { tools, commands };
}

describe("Canary Slash Command retirement", () => {
	test("ships only the foreground Tool factories", () => {
		const manifest = JSON.parse(readFileSync(join(EXT, "package.json"), "utf8")) as {
			pi: { extensions: string[] };
		};
		expect(manifest.pi.extensions).toEqual(["./imm-canary-work.ts"]);
		expect(existsSync(join(EXT, "imm-unattended-batch.ts"))).toBe(false);
		expect(existsSync(join(EXT, "imm-canary-new.ts"))).toBe(false);
		expect(existsSync(join(EXT, "imm-canary-succeed.ts"))).toBe(false);
	});

	test("registers foreground Tool and the single read-only /imm-tasks overlay command", () => {
		// Spec drive-always-lanes S7: the in-place Enrollment Tool is retired with its factory.
		// Spec review-dispatch-and-loop-retirement S2: imm_loop_action and runtime/loop_contract.ts are retired.
		expect(existsSync(join(EXT, "imm-canary-enroll.ts"))).toBe(false);
		expect(existsSync(join(ROOT, "plugins/immune-brain/runtime/loop_contract.ts"))).toBe(false);
		expect(loadFactory("imm-canary-work.ts")).toEqual({
			tools: ["imm_kernel_canary"],
			commands: ["imm-tasks"],
		});
	});

	test("production extension sources register only the read-only /imm-tasks command", () => {
		for (const file of ["imm-canary-work.ts"]) {
			const source = readFileSync(join(EXT, file), "utf8");
			expect(source).not.toMatch(/\/imm-canary-(new|enroll|assure|authorize|succeed)/);
			for (const match of source.matchAll(/registerCommand\(\"([^\"]+)\"/g))
				expect(["imm-tasks"]).toContain(match[1]);
		}
	});

	test("public docs route lifecycle actions through natural language and drive", () => {
		for (const file of [
			"README.md",
			"plugins/immune-brain/README.md",
			"plugins/immune-brain/USER_GUIDE.md",
			"docs/user_manual.md",
			"plugins/immune-brain/skills/drive/SKILL.md",
			"plugins/immune-brain/dist/drive.md",
		]) {
			const source = readFileSync(join(ROOT, file), "utf8");
			expect(source, file).not.toMatch(/\/imm-canary-(new|enroll|assure|authorize|succeed)/);
		}
		const releaseNotes = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
		expect(releaseNotes).toContain("2.2.0");
		expect(releaseNotes).toMatch(/Slash Commands.*removed/i);
		// The 2.2.0 release note is a historical record and keeps the Skill's old name.
		expect(releaseNotes).toContain("imm-loop");
	});

	test("V12-S4-A2: collapses CLI surface to imm-kernel routing session/tracker/stats and internalizes imm-pr-diag", () => {
		const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
			bin: Record<string, string>;
			files: string[];
		};
		expect(Object.keys(pkg.bin)).toEqual(["imm-kernel"]);
		expect(pkg.files).not.toContain("plugins/immune-brain/runtime/plan_core.ts");
		expect(pkg.files).not.toContain("plugins/immune-brain/runtime/loop_contract.ts");
		expect(pkg.files).toContain("plugins/immune-brain/runtime/audit_stats.ts");

		for (const retiredBin of ["imm-plan", "imm-session", "imm-tracker", "imm-pr-diag"]) {
			expect(existsSync(join(ROOT, "plugins/immune-brain/bin", retiredBin))).toBe(false);
		}
		expect(existsSync(join(ROOT, "plugins/immune-brain/runtime/plan_core.ts"))).toBe(false);

		const internalDiag = join(ROOT, "plugins/immune-brain/skills/fix-pr/scripts/imm-pr-diag");
		expect(existsSync(internalDiag)).toBe(true);
		expect((statSync(internalDiag).mode & 0o111) !== 0).toBe(true);

		const v4Runtime = readFileSync(join(ROOT, "plugins/immune-brain/runtime/v4_runtime.ts"), "utf8");
		expect(v4Runtime).toContain('sub === "session"');
		expect(v4Runtime).toContain('sub === "tracker"');
		expect(v4Runtime).toContain('sub === "stats"');

		const kernelFiles = [
			"storage.ts",
			"storage_core.ts",
			"storage_commit.ts",
			"storage_reconcile.ts",
			"application.ts",
			"canary_application.ts",
			"enrollment.ts",
			"reducer.ts",
		];
		for (const f of kernelFiles) {
			const src = readFileSync(join(ROOT, "plugins/immune-brain/runtime/kernel", f), "utf8");
			expect(src).not.toMatch(/github_issue_tracker|\.\.\/session\/|audit_stats/);
		}

		const stats = spawnSync(join(ROOT, "plugins/immune-brain/bin/imm-kernel"), ["stats", "--json"], {
			cwd: ROOT,
			encoding: "utf8",
		});
		expect(stats.status).toBe(0);
		expect(JSON.parse(stats.stdout)).toMatchObject({
			contract: "assurance_kernel/audit_stats/v1",
		});
	});
});
