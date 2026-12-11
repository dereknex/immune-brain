import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildRoleDelegationPacket,
	INTERNAL_ROLE_PROMPTS,
	loadRolePrompt,
	type InternalRole,
} from "../plugins/immune-brain/runtime/role_prompt_bridge";
import { ROLE_PROMPT_FILES } from "../scripts/dist-sync-manifest";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROLES: InternalRole[] = [
	"qa",
	"code-review",
	"review-verifier",
	"ui-review",
	"executor",
	"test-fixer",
	"fix-pr",
	"arch-explorer",
	"advisory-reviewer",
	"compounder",
];

function read(path: string): string {
	return readFileSync(resolve(ROOT, path), "utf8");
}

describe("internal role-prompt bridge", () => {
	it("keeps canonical and packaged prompt bytes identical for every Loop role", () => {
		expect([...ROLE_PROMPT_FILES].filter((file) => file !== "authority-review.md")).toEqual(ROLES.map((role) => `${role}.md`));
		expect(ROLE_PROMPT_FILES).toContain("authority-review.md");
		expect(read("plugins/immune-brain/dist/role-prompts/authority-review.md")).toBe(read("plugins/immune-brain/runtime/prompts/authority-review.md"));
		for (const role of ROLES) {
			const source = read(`plugins/immune-brain/runtime/prompts/${role}.md`);
			const packaged = read(`plugins/immune-brain/dist/role-prompts/${role}.md`);
			expect(packaged).toBe(source);
			expect(INTERNAL_ROLE_PROMPTS[role].file).toBe(`${role}.md`);
		}
	});

	it("loads a packaged role contract without discovering a public Skill", () => {
		for (const role of ROLES) {
			const prompt = loadRolePrompt(role);
			expect(prompt.toLowerCase()).toContain(`internal role: ${role}`);
			expect(prompt).not.toMatch(/skills\/[^/\s]+\/SKILL\.md/);
			if (role !== "fix-pr") expect(prompt).not.toContain("skills/");
		}
	});

	it("builds bounded delegation packets for every internal role", () => {
		for (const role of ROLES) {
			const packet = buildRoleDelegationPacket({
				role,
				context: { task_id: "task-5", target_id: "step-1" },
			});
			expect(packet.role).toBe(role);
			expect(packet.tool_policy).toBe(INTERNAL_ROLE_PROMPTS[role].tool_policy);
			expect(packet.authority).toBe(INTERNAL_ROLE_PROMPTS[role].authority);
			expect(packet.prompt).toContain(`tool_policy: ${INTERNAL_ROLE_PROMPTS[role].tool_policy}`);
			expect(packet.prompt_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
		}
		const archPacket = buildRoleDelegationPacket({
			role: "arch-explorer",
			context: { task_id: "task-7", focus_delta: { directories: ["plugins/"] } },
		});
		expect(archPacket.tool_policy).toBe("read-only tools");

		const advisoryPacket = buildRoleDelegationPacket({
			role: "advisory-reviewer",
			context: { task_id: "task-7", lens: "reliability" },
		});
		expect(advisoryPacket.tool_policy).toBe("no tools");
		expect(advisoryPacket.prompt).toContain('"lens": "reliability"');
	});

	it("injects deterministic Parent context and preserves stable Review Gate identifiers", () => {
		const code = buildRoleDelegationPacket({
			role: "code-review",
			context: {
				task_id: "task-5",
				target_id: "step-1",
				changed_files_signature: "sha256:files",
			},
		});
		const ui = buildRoleDelegationPacket({
			role: "ui-review",
			context: {
				task_id: "task-5",
				target_id: "step-1",
				review_gate: "imm-ui-review",
				changed_files_signature: "sha256:files",
			},
		});
		const qa = buildRoleDelegationPacket({
			role: "qa",
			context: { task_id: "task-5", target_id: "step-1" },
		});

		expect(code.review_gate).toBe("imm-code-review");
		expect(ui.review_gate).toBe("imm-ui-review");
		expect(qa.review_gate).toBeUndefined();
		expect(code.prompt).toContain('"task_id": "task-5"');
		expect(code.tool_policy).toBe("read-only tools");
		expect(code.prompt).toContain("tool_policy: read-only tools");
		expect(code.prompt).toContain("do not discover or load Pi Skills");
		expect(code.prompt_digest).toMatch(/^sha256:[0-9a-f]{64}$/);
	});

	it("injects the interaction language convention only when provided", () => {
		const plain = buildRoleDelegationPacket({
			role: "code-review",
			context: { task_id: "task-5", review_gate: "imm-code-review" },
		});
		expect(plain.prompt).not.toContain("interaction language:");

		const localized = buildRoleDelegationPacket({
			role: "code-review",
			context: {
				task_id: "task-5",
				review_gate: "imm-code-review",
				interaction_language: "中文",
			},
		});
		expect(localized.prompt).toContain("interaction language: 中文");
		expect(localized.prompt).toContain("keep machine contracts");
		expect(localized.prompt_digest).not.toBe(plain.prompt_digest);

		const blank = buildRoleDelegationPacket({
			role: "code-review",
			context: {
				task_id: "task-5",
				review_gate: "imm-code-review",
				interaction_language: "  ",
			},
		});
		expect(blank.prompt).not.toContain("interaction language:");
	});

	it("rejects a Review packet with a mismatched stable gate", () => {
		expect(() =>
			buildRoleDelegationPacket({
				role: "code-review",
				context: { task_id: "task-5", review_gate: "imm-ui-review" },
			}),
		).toThrow("review gate imm-ui-review does not match code-review");
	});
	it("supersedes the standalone explorer decision with the internal routing ADR", () => {
		const retired = read("docs/adr/0001-dedicated-architecture-explorer-skill.md");
		expect(retired).toContain("status: superseded");
		expect(retired).toContain("superseded_by: docs/adr/0003-internal-role-prompt-routing.md");
		const current = read("docs/adr/0003-internal-role-prompt-routing.md");
		expect(current).toContain("read-only `arch-explorer`");
		expect(current).toContain("reusable Learning");
	});

	it("ships the bridge source and packaged prompts without retired loop_contract.ts", () => {
		const pkg = JSON.parse(read("package.json")) as { files: string[] };
		expect(pkg.files).toContain("plugins/immune-brain/runtime/role_prompt_bridge.ts");
		expect(pkg.files).not.toContain("plugins/immune-brain/runtime/loop_contract.ts");
		expect(pkg.files).toContain("plugins/immune-brain/runtime/prompts");
		expect(pkg.files).toContain("plugins/immune-brain/dist");
	});
	it("keeps canonical Loop docs free of retired imm_loop_action and loop_contract references", () => {
		const content = read("plugins/immune-brain/dist/drive.md");
		expect(content.replace(/\s+/g, " ")).toContain("standalone `fix-pr` is a host-native repair entry");
		expect(content).toContain("never dispatched as the Loop role");
		expect(content).toContain('"interaction_language"');
		expect(content).not.toMatch(/public\s+Skills\s+remain available as rollback shims/);
		expect(content).not.toContain("dispatch an isolated read-only `imm-qa`");
		for (const docPath of [
			"plugins/immune-brain/dist/drive.md",
			"CONTEXT.md",
			"docs/reference/immune-brain-skills-guide.md",
		]) {
			const doc = read(docPath);
			for (const retired of ["imm_loop_action", "loop_contract.ts", "buildLoopAction", "buildLoopRoleDispatch", "dispatch_role"]) {
				expect({ docPath, retired, present: doc.includes(retired) }).toEqual({ docPath, retired, present: false });
			}
		}
	});
	it("loads internal role prompts independently from public Skill entries", () => {
		for (const role of [
			"qa",
			"code-review",
			"ui-review",
			"executor",
			"test-fixer",
			"fix-pr",
			"arch-explorer",
			"advisory-reviewer",
			"compounder",
		]) {
			expect(read(`plugins/immune-brain/runtime/prompts/${role}.md`)).toContain(
				"Internal role",
			);
			if (role !== "fix-pr") {
				expect(existsSync(resolve(ROOT, `plugins/immune-brain/skills/imm-${role}/SKILL.md`))).toBe(false);
			}
		}
		expect(existsSync(resolve(ROOT, "plugins/immune-brain/skills/fix-pr/SKILL.md"))).toBe(true);
	});
	// Spec batch-resource-safety-s2 AC4: without trusted Executor exit evidence no contract
	// promises automatic Lane deletion or recreation, and the restoration gate stays recorded.
	it("keeps lane preferences out of tracked instruction files and ignores the preset", () => {
		expect(read(".gitignore").split("\n")).toContain(".imm/lanes.local.json");
		for (const file of ["AGENTS.md", "README.md", "docs/README.zh-CN.md"]) {
			const content = read(file);
			for (const retired of ["Lane max parallel", "Lane Executor Host:", "Lane Executor model:", "Lane Executor effort:", "Batch final verification"])
				expect({ file, retired, present: content.includes(retired) }).toEqual({ file, retired, present: false });
		}
		expect(read("AGENTS.md")).not.toContain("Initiative carrier default");
		// The project config is local-only: gitignored and untracked, so a fresh
		// clone resolves the carrier from the user config, then asks.
		expect(read(".gitignore").split("\n")).toContain(".imm/config.json");
		expect(spawnSync("git", ["ls-files", "--error-unmatch", ".imm/config.json"], { cwd: ROOT }).status).not.toBe(0);
	});
});
