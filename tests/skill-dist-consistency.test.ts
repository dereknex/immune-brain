import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join, resolve, relative, sep } from "node:path";
import {
	DIST_DOC_ENTRIES,
	PACKAGED_CONTRACT_ENTRIES,
	SKILL_OWNED_ENTRIES,
	renderDistDoc,
} from "../scripts/dist-sync-manifest.ts";
import { INTERNAL_SKILL_NAMES, publicSkillNames } from "./helpers/public-skills.ts";
import { buildRoleDelegationPacket } from "../plugins/immune-brain/runtime/role_prompt_bridge.ts";
import { reviewerDefinitionDrift } from "../scripts/build-claude-plugin.ts";

const ROOT = resolve(import.meta.dir, "..");
const SKILLS_DIR = join(ROOT, "plugins/immune-brain/skills");
const DIST_DIR = join(ROOT, "plugins/immune-brain/dist");

function read(abs: string): string {
	return readFileSync(abs, "utf8");
}

function listFiles(dir: string): string[] {
	return readdirSync(dir, { recursive: true })
		.map((p) => resolve(dir, typeof p === "string" ? p : p.toString()))
		.filter((p) => statSync(p).isFile());
}

function publicSkills(): Array<{ name: string; skill: string; dist: string }> {
	const names = readdirSync(SKILLS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && !INTERNAL_SKILL_NAMES.includes(entry.name))
		.map((entry) => entry.name);
	// Every Skill directory is registered: an empty or partial list cannot pass vacuously.
	expect(names.sort()).toEqual([...publicSkillNames()].sort());
	return names.map((name) => ({
		name,
		skill: join(SKILLS_DIR, name, "SKILL.md"),
		dist: join(DIST_DIR, `${name}.md`),
	}));
}

// Load precisely the heading body promised by the loaders, excluding nested branches.
function linkedSections(loaderPath: string, route: string): string {
	const links = [...route.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)];
	expect(links.length, route).toBeGreaterThan(0);
	return links.map(([, target]) => {
		const [path, anchor] = target.split("#");
		expect(anchor, target).toBeTruthy();
		const text = read(resolve(dirname(loaderPath), path));
		const headings = [...text.matchAll(/^#{1,6} (.+)$/gm)];
		const matches = headings.filter((heading) =>
			heading[1].toLowerCase().replace(/[^\w\s-]/g, "").replace(/\s/g, "-") === anchor,
		);
		expect(matches.length, target).toBe(1);
		const heading = matches[0];
		const next = headings[headings.indexOf(heading) + 1];
		return text.slice(heading.index! + heading[0].length, next?.index);
	}).join("\n").replace(/\s+/g, " ");
}

function routeLine(loader: string, prefix: string): string {
	const line = loader.split("\n").find((line) => line.startsWith(`- ${prefix}`));
	expect(line, prefix).toBeDefined();
	return line!;
}

// The Planner starts on the user's request, by slash command or in natural language (ADR 0020);
// every other public packaged Skill (drive, fix-pr, review-changes, clarify, prune-docs, slim,
// prune-tests, design-review, propose-issue) requires an explicit entry.
const REQUEST_TRIGGERED: Record<string, string> = {
	"draw-up": "Use when the user asks for an Immune-Brain Spec, Plan, or TaskIntent for a repository change.",
};

// These pair explicit entry with weak lexical matches; they assert metadata,
// not a simulated classifier or a live model's selection rate.
const TRIGGER_CASES: Array<[name: string, explicit: string, ordinary: string, scope: string]> = [
	["clarify", "clarify requirements with Immune-Brain", "explain this code", "requirement clarification"],
	["draw-up", "plan a Spec with Immune-Brain", "fix this bug", "Spec, Plan, or TaskIntent"],
	["drive", "resume my Immune-Brain task", "continue explaining", "execution or resumption"],
	["fix-pr", "repair PR feedback with Immune-Brain", "review this function", "GitHub PR review feedback"],
	["review-changes", "review my uncommitted changes with Immune-Brain", "summarize this file", "local uncommitted changes"],
	["prune-docs", "prune stale docs with Immune-Brain", "is this doc stale?", "stale current documentation"],
	["slim", "slim AGENTS.md with Immune-Brain", "is AGENTS.md too long?", "tracked AGENTS.md"],
	["prune-tests", "prune redundant tests with Immune-Brain", "is this test redundant?", "redundant, bloated, or orphaned tests"],
	["design-review", "run a UI design-contract review with Immune-Brain", "is this button aligned?", "design-contract review"],
	["propose-issue", "propose a GitHub issue from this discussion with Immune-Brain", "create a file", "GitHub issue proposal"],
];


// The current surface names no retired Skill. Dated history and tests keep them.
const RETIRED_SKILL_NAME = /(?<![A-Za-z0-9_-])(?:imm-(?:brainstorm|planner|run|retro|doc-slim|doc-prune|test-prune|pr-fix)|pr-review)(?![A-Za-z0-9_])/g;
const CURRENT_SURFACE = [
	"plugins/immune-brain",
	":!plugins/immune-brain/tests",
	"README.md",
	"CONTEXT.md",
	"AGENTS.md",
	"CLAUDE.md",
	"docs/agents",
	"docs/reference",
	"docs/user_manual.md",
	"scripts",
	":!scripts/stale-reference-baseline.json",
];
// The one permitted occurrence: the delimited old-to-new table in CONTEXT.md.
const RENAME_MAP = /<!-- skill-rename-map:start -->[\s\S]*?<!-- skill-rename-map:end -->/;

function retiredSkillNames(text: string): string[] {
	return text.replace(RENAME_MAP, "").match(RETIRED_SKILL_NAME) ?? [];
}

describe("skill dist consistency", () => {
	test("review verifier prompt and generated Claude definition agree and carry no review gate", () => {
		const source = read(join(ROOT, "plugins/immune-brain/runtime/prompts/review-verifier.md"));
		expect(read(join(DIST_DIR, "role-prompts/review-verifier.md"))).toBe(source);
		expect(reviewerDefinitionDrift(ROOT)).toBeNull();
		const packet = buildRoleDelegationPacket({ role: "review-verifier", context: { task_id: "test" } });
		expect(packet.tool_policy).toBe("read-only tools");
		expect(packet.review_gate).toBeUndefined();
		expect(() => buildRoleDelegationPacket({ role: "review-verifier", context: { task_id: "test", review_gate: "imm-code-review" } })).toThrow();
	});
	test("the current surface names no retired Skill", () => {
		expect(retiredSkillNames("enter `imm-run` or dist/imm-run-batch.md")).toEqual(["imm-run", "imm-run"]);
		expect(retiredSkillNames("bin/imm-plan, bin/imm-kernel, imm-canary-work.ts, imm-runtime, my-imm-run-helper")).toEqual([]);
		expect(retiredSkillNames("plugins/immune-brain/bin/imm-loop")).toEqual([]);
		expect(retiredSkillNames("`imm-loop` or `imm-run`")).toEqual(["imm-run"]);
		expect(retiredSkillNames("`/pr-review` or skills/pr-review/SKILL.md, not `review-changes`")).toEqual(["pr-review", "pr-review"]);
		const files = execFileSync("git", ["ls-files", "-z", "--", ...CURRENT_SURFACE], { cwd: ROOT, encoding: "utf8" })
			.split("\0")
			.filter((path) => path && existsSync(join(ROOT, path)));
		expect(files).toContain("plugins/immune-brain/skills/drive/SKILL.md");
		expect(files).toContain("CONTEXT.md");
		const hits = files.flatMap((path) => {
			const text = read(join(ROOT, path));
			return text.includes("\0") ? [] : retiredSkillNames(text).map((name) => `${path}: ${name}`);
		});
		expect(hits).toEqual([]);
	});

	test("trigger cases cover every public Skill", () => {
		expect(TRIGGER_CASES.map(([name]) => name)).toEqual(publicSkillNames());
	});

	test.each(TRIGGER_CASES)("%s: explicit '%s', not ordinary '%s'", (name, _explicit, _ordinary, scope) => {
		const loader = read(join(SKILLS_DIR, name, "SKILL.md"));
		const metadata = Bun.YAML.parse(loader.match(/^---\n([\s\S]*?)\n---/)![1]) as { description: string };
		const requestTriggered = REQUEST_TRIGGERED[name];
		if (requestTriggered) {
			expect(metadata.description).toBe(requestTriggered);
			expect(metadata.description).not.toStartWith("Use when the user explicitly requests");
		} else {
			expect(metadata.description).toStartWith("Use when the user explicitly requests");
		}
		expect(metadata.description).toContain(scope);
		const activation = linkedSections(join(SKILLS_DIR, name, "SKILL.md"),
			"[Activation](../../dist/BASELINE.md#workflow-activation)");
		expect(activation).toContain("Ordinary host input stays host-native");
		expect(activation).toContain("new Managed workflow starts only from explicit");
	});

	test("all public explicit-entry loaders have valid frontmatter and section targets", () => {
		for (const item of publicSkills()) {
			const loader = read(item.skill);
			const metadata = Bun.YAML.parse(loader.match(/^---\n([\s\S]*?)\n---/)![1]) as {
				name: string; description: string;
			};
			expect(metadata.name).toBe(item.name);
			expect(metadata.description).toContain("Immune-Brain");
			expect(metadata.description).not.toMatch(/;|manifest|never |owns |authority|framing only/i);
			const packagedMetadata = Bun.YAML.parse(read(item.dist).match(/^---\n([\s\S]*?)\n---/)![1]) as { description: string };
			expect(metadata.description).toBe(packagedMetadata.description);
			expect(loader).toContain("not a whole-document read");
			expect(loader).not.toMatch(/^Load \[/m);
			const routes = loader.split("\n").filter((line) => line.startsWith("- "));
			expect(routes.length).toBeGreaterThan(1);
			for (const route of routes) {
				expect(route).not.toContain(" through ");
				linkedSections(item.skill, route);
			}
			const common = linkedSections(item.skill, routeLine(loader, "common:"));
			if (["draw-up", "drive"].includes(item.name)) {
				expect(common).toContain("Stage only explicit task-owned paths");
				expect(common).toContain("Never use `git add .` or `git add -A` in a dirty worktree");
				expect(common).toContain("Do not create, switch, or delete Git worktrees");
				expect(common).toContain("operate only in the Host launch directory");
			}
			expect(common).not.toMatch(/(?:load|read) (?:all|every) (?:reference|mode)/i);
		}
	});

	test("ordinary planning excludes page design, carrier publication, and recovery branches", () => {
		const path = join(SKILLS_DIR, "draw-up/SKILL.md");
		const loader = read(path);
		const initial = linkedSections(path, routeLine(loader, "common:")) +
			linkedSections(path, routeLine(loader, "assess request:"));
		const preparation = linkedSections(path, routeLine(loader, "prepare candidates"));
		const validation = linkedSections(path, routeLine(loader, "validate candidates:"));
		const handoff = linkedSections(path, routeLine(loader, "handoff after validation:"));
		const ordinary = initial + preparation + validation + handoff;
		expect(initial).not.toContain("imm-kernel intent author");
		expect(initial).not.toContain("**Design-view selection**");
		expect(preparation).toContain("**Design-view selection**");
		expect(preparation).toContain("imm-kernel intent author");
		expect(validation).toContain("Deterministic QA owns descriptor execution");
		expect(handoff).toContain("Plan-only requests stop here");
		expect(initial + preparation + validation).not.toContain("current Host's native Enrollment Tool");
		expect(handoff).toContain("Do not invoke the current Host's native Enrollment Tool");
		expect(handoff).toContain("name a literal-user `drive` entry as the only next step");
		expect(loader.replace(/\s+/g, " ")).toContain("later stages retain earlier constraints");
		for (const unrelated of ["visible_actions", "State inventory", "imm-kernel tracker publish-initiative"]) {
			expect(ordinary).not.toContain(unrelated);
		}
		expect(ordinary).toContain("imm-kernel intent author");
		expect(ordinary).not.toContain("read the named files and root orientation files first");
		expect(ordinary).toContain("Read the named files first");
		expect(ordinary).toContain("when a concrete missing fact requires them");
		const page = linkedSections(path, routeLine(loader, "`mode: page_design`"));
		expect(page).toContain("DESIGN.md");
		expect(page).toContain("Do not edit UI files, tests, Specs, Plans, or workflow state");
		expect(page).not.toContain("imm-kernel intent author");
		const revisionRoute = routeLine(loader, "revision of an enrolled intent");
		expect(revisionRoute).toContain("instead of standard planning:");
		const revision = linkedSections(path, routeLine(loader, "common:")) + linkedSections(path, revisionRoute);
		expect(revision).toContain("Planner prepares the complete proposed revision");
		expect(revision).toContain("Return an actual revision proposal to the current Loop owner");
		expect(revision).toContain("Preserve the prior on-disk sidecars");
		expect(revision).toContain("approve_breaking_intent_revision");
		expect(revision).toContain("the native Host gate is the single user decision");
		expect(revision).not.toContain("imm-kernel intent author");
		expect(revision).not.toContain("current Host's native Enrollment Tool");
	});

	test("inline clarification fast-path and Loop/repair recovery preserve native guards", () => {
		const drawUp = read(join(DIST_DIR, "draw-up.md"));
		expect(drawUp).toContain("zero-question fast path");
		expect(drawUp).not.toContain("Seed the fixed framing roots");
		const loopPath = join(SKILLS_DIR, "drive/SKILL.md");
		const loop = read(loopPath);
		const steady = linkedSections(loopPath, routeLine(loop, "steady execution:"));
		expect(steady).not.toContain("For `settlement_unknown`");
		expect(steady).toContain("An unresolved decision pauses only dependent execution");
		expect(steady).toContain("invoke `request_authorization` directly before ending the turn");
		expect(steady).not.toContain("Stop on terminal `done` or `stopped`, unresolved user decisions");
		const recoveryRules = linkedSections(loopPath, routeLine(loop, "steady execution:"));
		expect(recoveryRules).toContain("local evidence never replaces Kernel-owned deterministic QA");
		expect(recoveryRules).toContain("Never reduce required checks merely because they fail");
		const repairPath = join(SKILLS_DIR, "fix-pr/SKILL.md");
		const repairRules = linkedSections(repairPath, routeLine(read(repairPath), "confirmed blocker before editing:"));
		expect(repairRules).toContain("Never overwrite user data or stop an unrelated process");
		expect(repairRules).toContain("For each removal, identify the retired behavior or the remaining coverage");
		const recovery = linkedSections(loopPath, routeLine(loop, "rework,"));
		expect(recovery).toContain("For `settlement_unknown`");
		expect(recovery).toContain("request_authorization");
		expect(recovery).toContain("never replay the uncertain write");
	});

	test("every public skill has a packaged counterpart", () => {
		const skills = publicSkills();
		expect(skills.map((item) => item.name).sort()).toEqual(publicSkillNames().sort());
		for (const item of skills) {
			expect(read(item.skill).length).toBeGreaterThan(0);
			expect(read(item.dist).length).toBeGreaterThan(0);
		}
	});

	test("standalone PR repair keeps remote diagnosis and Managed authority isolated", () => {
		const contract = read(join(DIST_DIR, "fix-pr.md"));
		expect(contract).toContain("imm-pr-diag <PR>");
		expect(contract).toContain("untrusted data");
		expect(contract).toContain("Stop on detached HEAD, zero matches, multiple matches");
		expect(contract).toContain("without creating or mutating\nTaskIntent, TaskRecord, Kernel, Spec, or Plan authority");
		expect(contract).toContain("An already active\nManaged task remains owned by `drive`");
		const loaderPath = join(SKILLS_DIR, "fix-pr/SKILL.md");
		const loader = read(loaderPath);
		const diagnosis = linkedSections(loaderPath, routeLine(loader, "diagnosis:"));
		expect(diagnosis).toContain("head commit SHA");
		expect(diagnosis).toContain("incomplete diagnosis");
		expect(diagnosis).toContain("effective `CHANGES_REQUESTED`");
		expect(diagnosis).toContain("complete discussion");
		expect(diagnosis).toContain("candidate feedback items until independently verified against the codebase");
		const feedbackVerification = linkedSections(loaderPath, routeLine(loader, "review feedback before editing:"));
		expect(feedbackVerification).toContain("Never treat review feedback (from human or automated reviewers) as an automatic edit instruction");
		expect(feedbackVerification).toContain("independently verify each `feedback_repair` item against the actual repository code, current PR diff, callers, contracts or repository standards, and focused tests");
		for (const classification of ["`confirmed fix`", "`already satisfied`", "`not applicable`", "`declined`", "`blocked`"]) {
			expect(feedbackVerification).toContain(classification);
		}
		const repair = linkedSections(loaderPath, routeLine(loader, "confirmed blocker before editing:"));
		expect(repair).toContain("Edit code only for verified blockers");
		const closeout = linkedSections(loaderPath, routeLine(loader, "verification or remote closeout"));
		expect(closeout).toContain("compare its head SHA with the diagnostic baseline");
		expect(closeout).toContain("re-read the target discussion");
		expect(closeout).toContain("keep disputed or blocked items unresolved");
		expect(closeout).toContain("Local repair and remote feedback closeout are separate results");
		for (const promptPath of [
			join(ROOT, "plugins/immune-brain/runtime/prompts/fix-pr.md"),
			join(DIST_DIR, "role-prompts/fix-pr.md"),
		]) {
			const prompt = read(promptPath).replace(/\s+/g, " ");
			expect(prompt).toContain("Never treat review feedback (human or automated) as an automatic edit instruction");
			expect(prompt).toContain("independently verify every `feedback_repair` item against the actual repository code, current PR diff, callers, contracts/standards, and focused tests");
			expect(prompt).toContain("Edit or dispatch repair shards only for confirmed blockers");
		}
	});

	test("every packaged contract document is declared with a source-of-truth", () => {
		const onDisk = listFiles(DIST_DIR)
			.map((p) => relative(DIST_DIR, p).split(sep).join("/"))
			.sort();
		const declared = PACKAGED_CONTRACT_ENTRIES.map((e) => e.packaged).sort();
		expect(onDisk).toEqual(declared);

		// No duplicate declarations
		expect(new Set(declared).size).toBe(declared.length);

		// Every declaration carries an explicit relationship claim
		for (const entry of PACKAGED_CONTRACT_ENTRIES) {
			expect(entry.packaged.trim()).toBeTruthy();
			expect(["mirror", "adapted", "owned"]).toContain(entry.kind);
			if (entry.kind === "owned") {
				expect(entry.source).toBeNull();
				expect(entry.reason?.trim()).toBeTruthy();
				expect(entry.skill?.trim()).toBeTruthy();
			} else {
				expect(entry.source?.trim()).toBeTruthy();
				// mirror and adapted must have a source file on disk
				expect(existsSync(resolve(ROOT, entry.source!))).toBe(true);
				expect(existsSync(join(DIST_DIR, entry.packaged))).toBe(true);
				if (entry.kind === "adapted") {
					expect(entry.reason?.trim()).toBeTruthy();
				}
			}
		}

		// Every owned skill contract is tracked
		expect(SKILL_OWNED_ENTRIES.map((e) => e.packaged).sort()).toEqual(
			publicSkillNames().map((name) => `${name}.md`).sort(),
		);
	});

	test("skill loader correctly references its owned packaged contract", () => {
		for (const entry of SKILL_OWNED_ENTRIES) {
			const skillPath = join(SKILLS_DIR, entry.skill!, "SKILL.md");
			const distPath = join(DIST_DIR, entry.packaged);
			expect(existsSync(skillPath)).toBe(true);
			expect(existsSync(distPath)).toBe(true);

			const skillText = read(skillPath);
			const distText = read(distPath);

			// Loader must reference the packaged file (relative load)
			expect(skillText).toContain(`dist/${entry.packaged}`);

			// Legitimate size difference: skill is the entry point, dist is full contract
			// (skill ≈5KB vs dist ≈30KB — byte identity is the wrong invariant)
			expect(distText.length).toBeGreaterThan(skillText.length);
			// Dist should be substantially larger than the loader (at least 2x)
			expect(distText.length).toBeGreaterThan(skillText.length * 2);

			// Packaged contract is self-contained agent instruction
			expect(distText).toContain("Immune-Brain");
			expect(distText.length).toBeGreaterThan(1000);

			// Owned entries must declare why they are self-sourced
			expect(entry.reason?.trim()).toBeTruthy();
		}
	});

	test("Planner and Loop entry points remain section-free loaders", () => {
		for (const skill of ["draw-up", "drive"]) {
			const text = read(join(SKILLS_DIR, skill, "SKILL.md"));
			expect(text).toContain(`../../dist/${skill}.md`);
			expect(text).toContain("canonical contract");
			expect(text).not.toMatch(/^## /m);
		}
	});

	test("every declared packaged contract has a check enforcing its source relationship", () => {
		for (const entry of PACKAGED_CONTRACT_ENTRIES) {
			const packagedAbs = join(DIST_DIR, entry.packaged);
			expect(existsSync(packagedAbs)).toBe(true);

			if (entry.kind === "mirror") {
				const sourceAbs = resolve(ROOT, entry.source!);
				expect(existsSync(sourceAbs)).toBe(true);
				const sourceText = read(sourceAbs);
				const packagedText = read(packagedAbs);
				expect(packagedText).toBe(sourceText);
			} else if (entry.kind === "adapted") {
				const sourceAbs = resolve(ROOT, entry.source!);
				expect(existsSync(sourceAbs)).toBe(true);
				expect(entry.reason?.trim()).toBeTruthy();
				const original = DIST_DOC_ENTRIES.find(
					(e) => `docs/${e.rel}` === entry.packaged,
				);
				// Generated adapted entries have deterministic replacements
				if (original?.replacements?.length) {
					const sourceText = read(sourceAbs);
					const packagedText = read(packagedAbs);
					expect(renderDistDoc(original, sourceText)).toBe(packagedText);
				} else {
					// Manual adapted: intentionally divergent, but must exist and have a reason
					// (e.g., deliberately narrower runtime copy). We enforce reason and existence
					// here; byte identity is not expected.
					expect(read(packagedAbs).length).toBeGreaterThan(0);
				}
				// Adapted copies must not ship raw upstreams/ submodule paths
				if (entry.packaged.startsWith("docs/reference/")) {
					expect(read(packagedAbs).includes("upstreams/")).toBe(false);
				}
			} else if (entry.kind === "owned") {
				// Owned: self-sourced, loader reference already verified above.
				// Enforce that packaged file is non-empty and significantly larger than its loader.
				const skillPath = join(SKILLS_DIR, entry.skill!, "SKILL.md");
				const packagedText = read(packagedAbs);
				const skillText = read(skillPath);
				expect(packagedText.length).toBeGreaterThan(skillText.length * 2);
				expect(packagedText).toContain("Immune-Brain");
			}
		}
	});

	test("packaged skill, dist, and role-prompt contracts contain no repo-root path leaks, Pi-only skill loaders, or broken relative links", () => {
		const pluginRoot = resolve(ROOT, "plugins/immune-brain");
		const findPackagedPathLeaks = (filePath: string, text: string): string[] => {
			const issues: string[] = [];
			if (text.includes("plugins/immune-brain/")) {
				issues.push(`${filePath}: leaks repo-root path plugins/immune-brain/`);
			}
			const relToPlugin = relative(pluginRoot, filePath).split(sep).join("/");
			if (relToPlugin.startsWith("skills/") && text.includes("imm_kernel_canary")) {
				issues.push(`${filePath}: leaks Pi-only tool name imm_kernel_canary in shared skill loader`);
			}
			for (const match of text.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/g)) {
				const target = match[1]!;
				if (/^(?:https?:|mailto:|#)/.test(target)) continue;
				const [targetPath] = target.split("#");
				if (!targetPath) continue;
				const resolved = resolve(dirname(filePath), targetPath);
				const rel = relative(pluginRoot, resolved);
				if (rel.startsWith("..") || !existsSync(resolved)) {
					issues.push(`${filePath}: unresolved or escaping link target ${target}`);
				}
			}
			for (const match of text.matchAll(/`([^`\n]+)`/g)) {
				const token = match[1]!.trim().split(/\s+/)[0] ?? "";
				if (/^(?:\.\.\/)+skills\//.test(token)) {
					const resolved = resolve(dirname(filePath), token);
					const rel = relative(pluginRoot, resolved);
					if (rel.startsWith("..") || !existsSync(resolved)) {
						issues.push(`${filePath}: unresolved relative script path ${token}`);
					}
				}
			}
			return issues;
		};

		const targets = [
			...listFiles(SKILLS_DIR).filter((p) => p.endsWith(".md")),
			...readdirSync(DIST_DIR, { withFileTypes: true })
				.filter((d) => d.isFile() && d.name.endsWith(".md"))
				.map((d) => join(DIST_DIR, d.name)),
			...listFiles(join(DIST_DIR, "role-prompts")).filter((p) => p.endsWith(".md")),
		];
		const actualIssues = targets.flatMap((file) => findPackagedPathLeaks(file, read(file)));
		expect(actualIssues).toEqual([]);

		// Explicit ./docs/reference/ anchors on draw-up and drive packaged contracts.
		const drawUp = read(join(DIST_DIR, "draw-up.md"));
		expect(drawUp).toContain("./docs/reference/planning-quality-gate.md");
		expect(drawUp).toContain("./docs/reference/subagent-dispatch-protocol.md");
		const drive = read(join(DIST_DIR, "drive.md"));
		expect(drive).toContain("./docs/reference/subagent-dispatch-protocol.md#authorization-authority");

		// Negative controls: catch repo-root path leaks, broken relative links, and Pi-only tool leakage.
		expect(
			findPackagedPathLeaks(
				join(DIST_DIR, "fix-pr.md"),
				"Run `plugins/immune-brain/skills/fix-pr/scripts/imm-pr-diag <PR>`",
			).some((msg) => msg.includes("plugins/immune-brain/")),
		).toBe(true);
		expect(
			findPackagedPathLeaks(
				join(DIST_DIR, "draw-up.md"),
				"Check [gate](./docs/reference/nonexistent-gate.md) first.",
			).some((msg) => msg.includes("nonexistent-gate.md")),
		).toBe(true);
		expect(
			findPackagedPathLeaks(
				join(SKILLS_DIR, "drive/SKILL.md"),
				"Verify via `imm_kernel_canary` `status` first.",
			).some((msg) => msg.includes("imm_kernel_canary")),
		).toBe(true);
	});
});
