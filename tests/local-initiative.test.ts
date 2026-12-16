import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { readPersistedSerialInitiative, serialInitiativeStatePath, writePersistedSerialInitiative } from "../plugins/immune-brain/runtime/host-core/runtime_base";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalIntentHash } from "../plugins/immune-brain/runtime/kernel/intent";
import type { GhTransport, GithubInitiativeObservation } from "../plugins/immune-brain/runtime/github_issue_tracker";
import { seedKernelRunForTest } from "./fixtures/mutation-authority-test-seam";
import {
	hasLocalInitiative,
	normalizeInitiativeSlug,
	observeInitiative,
	observeLocalInitiative,
	planSerialInitiativeQueue,
	resolveInitiativeTopologicalOrder,
} from "../plugins/immune-brain/runtime/local_initiative";

const SLUG = "local-batch";
const CONFIRMATION_TIME = "2099-01-01T00:00:00.000Z";
const CARRIER = `# Verify the local carrier

## S1: Alpha exists

Exit criteria: alpha is delivered

Tasks:
- local-alpha

## S2: Beta exists

Exit criteria: beta is delivered

Tasks:
- \`local-beta\`

## S3: Gamma follows alpha

Exit criteria: gamma is delivered

Blocked by: local-alpha

Tasks:
- local-gamma
`;

function writeIntent(root: string, taskId: string, scope: string): string {
	const path = `docs/plans/${taskId}.intent.json`;
	writeFileSync(join(root, path), `${JSON.stringify({
		contract: "assurance_kernel/task_intent/v1",
		task_id: taskId,
		goal: `Deliver ${taskId}`,
		acceptance: [{ id: `acc-${taskId}`, assertion: `Deliver ${taskId}`, verification: "{}" }],
		scope_hint: [scope],
		risk: "material",
		revision: 1,
		owner: "user",
	}, null, 2)}\n`);
	return path;
}

/** A repository whose only Initiative carrier is the Local file; no `gh` is reachable from here. */
function fixtureRoot(carrier: string | null = CARRIER): string {
	const root = mkdtempSync(join(tmpdir(), "imm-local-initiative-"));
	execFileSync("git", ["init", "-q"], { cwd: root });
	mkdirSync(join(root, "docs/plans"), { recursive: true });
	mkdirSync(join(root, "docs/initiatives"), { recursive: true });
	const paths = [
		writeIntent(root, "local-alpha", "alpha/**"),
		writeIntent(root, "local-beta", "beta/**"),
		writeIntent(root, "local-gamma", "gamma/**"),
	];
	if (carrier !== null) writeFileSync(join(root, `docs/initiatives/${SLUG}.md`), carrier);
	execFileSync("git", ["add", ...paths], { cwd: root });
	return root;
}

function withRoot<T>(carrier: string | null, run: (root: string) => T): T {
	const root = fixtureRoot(carrier);
	try {
		return run(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("Local Initiative carrier", () => {
	it("reads each Slice's Task and its Blocked by line", () => {
		withRoot(CARRIER, (root) => {
			expect(observeLocalInitiative(root, SLUG)).toEqual({
				contract: "immune_brain/local_initiative_observation/v1",
				initiative_id: SLUG,
				path: `docs/initiatives/${SLUG}.md`,
				tasks: [
					{ task_id: "local-alpha", slice_id: "S1", blocked_by: [] },
					{ task_id: "local-beta", slice_id: "S2", blocked_by: [] },
					{ task_id: "local-gamma", slice_id: "S3", blocked_by: ["local-alpha"] },
				],
			});
		});
	});

	it("ignores Slice-shaped text inside a fenced block", () => {
		const fenced = `${CARRIER}\n\`\`\`markdown\n## S9: Example only\n\nTasks:\n- not-a-task\n\`\`\`\n`;
		withRoot(fenced, (root) => {
			expect(observeLocalInitiative(root, SLUG).tasks.map((task) => task.slice_id)).toEqual(["S1", "S2", "S3"]);
		});
	});

	it("refuses a Slice that names no Task or several, a file with no Slice, and a symlinked carrier", () => {
		withRoot("# Goal\n\n## S1: Two tasks\n\nTasks:\n- local-alpha\n- local-beta\n", (root) => {
			expect(() => observeLocalInitiative(root, SLUG)).toThrow("Slice S1 must name exactly one Task");
		});
		withRoot("# Goal\n\n## S1: No task\n\nExit criteria: nothing\n", (root) => {
			expect(() => observeLocalInitiative(root, SLUG)).toThrow("Slice S1 must name exactly one Task");
		});
		withRoot("# Goal only\n", (root) => {
			expect(() => observeLocalInitiative(root, SLUG)).toThrow("declares no Slice");
		});
		withRoot(null, (root) => {
			expect(hasLocalInitiative(root, SLUG)).toBe(false);
			expect(() => observeLocalInitiative(root, SLUG)).toThrow("does not exist");
			writeFileSync(join(root, "elsewhere.md"), CARRIER);
			symlinkSync(join(root, "elsewhere.md"), join(root, `docs/initiatives/${SLUG}.md`));
			expect(() => hasLocalInitiative(root, SLUG)).toThrow("must be a regular file");
		});
	});
});

describe("draw-up Local carrier shape", () => {
	it("documents an example carrier that drive's parser reads", () => {
		const contract = readFileSync(join(import.meta.dir, "../plugins/immune-brain/dist/draw-up.md"), "utf8");
		const example = /A Local carrier is written[\s\S]*?```markdown\n([\s\S]*?)```/.exec(contract)?.[1];
		expect(example).toBeDefined();
		const root = mkdtempSync(join(tmpdir(), "drawup-carrier-"));
		try {
			mkdirSync(join(root, "docs/initiatives"), { recursive: true });
			writeFileSync(join(root, "docs/initiatives/example.md"), example!);
			expect(observeLocalInitiative(root, "example").tasks).toEqual([
				{ task_id: "initiative-alpha", slice_id: "A", blocked_by: [] },
				{ task_id: "initiative-beta", slice_id: "B", blocked_by: ["initiative-alpha"] },
			]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("serial Initiative topological order and queue planning (V12-S3-A1, V12-S3-A3)", () => {
	it("normalizes slugs/paths and resolves deterministic topological order across local and GitHub carriers", async () => {
		expect(normalizeInitiativeSlug("my-init")).toBe("my-init");
		expect(normalizeInitiativeSlug("docs/initiatives/my-init.md")).toBe("my-init");
		expect(normalizeInitiativeSlug("./docs/initiatives/my-init.md")).toBe("my-init");
		expect(() => normalizeInitiativeSlug("../escape")).toThrow("invalid");
		expect(() => normalizeInitiativeSlug("docs/initiatives/sub/my-init.md")).toThrow("invalid");

		const localObs = {
			contract: "immune_brain/local_initiative_observation/v1" as const,
			initiative_id: "diamond",
			path: "docs/initiatives/diamond.md",
			tasks: [
				{ task_id: "t-d", slice_id: "S4", blocked_by: ["t-b", "t-c"] },
				{ task_id: "t-b", slice_id: "S2", blocked_by: ["t-a"] },
				{ task_id: "t-c", slice_id: "S3", blocked_by: ["t-a"] },
				{ task_id: "t-a", slice_id: "S1", blocked_by: [] },
			],
		};
		expect(resolveInitiativeTopologicalOrder(localObs).map((t) => t.task_id)).toEqual([
			"t-a",
			"t-b",
			"t-c",
			"t-d",
		]);

		const githubObs: GithubInitiativeObservation = {
			contract: "immune_brain/github_initiative_observation/v1",
			initiative_id: "gh-init",
			issue_number: 10,
			tasks: [
				{ task_id: "gh-2", slice_id: "S2", issue_number: 12, blocked_by: ["gh-1"] },
				{ task_id: "gh-1", slice_id: "S1", issue_number: 11, blocked_by: [] },
			],
		};
		expect(resolveInitiativeTopologicalOrder(githubObs).map((t) => t.task_id)).toEqual(["gh-1", "gh-2"]);

		// observeInitiative resolves local carrier before GitHub.
		await withRoot(CARRIER, async (root) => {
			const obs = await observeInitiative(root, `docs/initiatives/${SLUG}.md`);
			expect(obs.contract).toBe("immune_brain/local_initiative_observation/v1");
		});

		// Falls back to GitHub observation when local initiative file does not exist.
		await withRoot(null, async (root) => {
			const fakeGh: GhTransport = {
				async run(args) {
					const joined = args.join(" ");
					if (joined.includes("repos/{owner}/{repo}")) {
						return { exit_code: 0, stdout: JSON.stringify({ id: 1, full_name: "o/r" }), stderr: "", timed_out: false, output_exceeded: false };
					}
					if (joined.includes("/issues?state=all")) {
						return {
							exit_code: 0,
							stdout: JSON.stringify([
								{
									id: 100,
									number: 1,
									html_url: "https://example.test/1",
									title: "Parent",
									body: "<!-- immune-brain-tracker:v1 --><!-- immune-brain:kind=initiative --><!-- immune-brain:repo-id=1 --><!-- immune-brain:initiative-id=gh-only -->",
									state: "open",
									state_reason: null,
									labels: [],
								},
								{
									id: 101,
									number: 2,
									html_url: "https://example.test/2",
									title: "Child",
									body: "<!-- immune-brain-tracker:v1 --><!-- immune-brain:kind=task --><!-- immune-brain:repo-id=1 --><!-- immune-brain:initiative-id=gh-only --><!-- immune-brain:slice-id=S1 --><!-- immune-brain:task-id=t-gh-1 -->",
									state: "open",
									state_reason: null,
									labels: [],
								},
							]),
							stderr: "",
							timed_out: false,
							output_exceeded: false,
						};
					}
					if (joined.includes("/sub_issues")) {
						return { exit_code: 0, stdout: JSON.stringify([{ number: 2 }]), stderr: "", timed_out: false, output_exceeded: false };
					}
					return { exit_code: 0, stdout: "[]", stderr: "", timed_out: false, output_exceeded: false };
				},
			};
			const obs = await observeInitiative(root, "gh-only", { gh: fakeGh });
			expect(obs.contract).toBe("immune_brain/github_initiative_observation/v1");
			expect(obs.tasks).toEqual([{ task_id: "t-gh-1", slice_id: "S1", issue_number: 2, blocked_by: [] }]);
		});
	});

	it("rejects dependency cycles, self-dependencies, unknown blockers, and duplicate IDs fail-closed", () => {
		expect(() =>
			resolveInitiativeTopologicalOrder({
				contract: "immune_brain/local_initiative_observation/v1",
				initiative_id: "cyc",
				path: "docs/initiatives/cyc.md",
				tasks: [
					{ task_id: "a", slice_id: "S1", blocked_by: ["b"] },
					{ task_id: "b", slice_id: "S2", blocked_by: ["a"] },
				],
			}),
		).toThrow("dependency cycle");
		expect(() =>
			resolveInitiativeTopologicalOrder({
				contract: "immune_brain/local_initiative_observation/v1",
				initiative_id: "self",
				path: "docs/initiatives/self.md",
				tasks: [{ task_id: "a", slice_id: "S1", blocked_by: ["a"] }],
			}),
		).toThrow("cannot depend on itself");
		expect(() =>
			resolveInitiativeTopologicalOrder({
				contract: "immune_brain/local_initiative_observation/v1",
				initiative_id: "unk",
				path: "docs/initiatives/unk.md",
				tasks: [{ task_id: "a", slice_id: "S1", blocked_by: ["missing"] }],
			}),
		).toThrow("unknown task missing");
		expect(() =>
			resolveInitiativeTopologicalOrder({
				contract: "immune_brain/local_initiative_observation/v1",
				initiative_id: "dup",
				path: "docs/initiatives/dup.md",
				tasks: [
					{ task_id: "a", slice_id: "S1", blocked_by: [] },
					{ task_id: "a", slice_id: "S2", blocked_by: [] },
				],
			}),
		).toThrow("duplicate Task");
	});

	it("skips already-settled slices, queues ready slices, stops at critical slices (including risk-floor escalated), and blocks downstream", () => {
		withRoot(null, (root) => {
			execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
			execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
			mkdirSync(join(root, ".imm"), { recursive: true });
			writeFileSync(
				join(root, ".imm/risk-floor.json"),
				JSON.stringify({
					contract: "assurance_kernel/risk_floor/v1",
					critical: { paths: ["plugins/immune-brain/runtime/kernel"] },
				}),
			);
			execFileSync("git", ["add", "--", ".imm/risk-floor.json"], { cwd: root });
			execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
			const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
			const intentFor = (taskId: string, scope: string, risk: "routine" | "material" | "critical" = "routine") => ({
				contract: "assurance_kernel/task_intent/v1" as const,
				task_id: taskId,
				goal: `Deliver ${taskId}`,
				acceptance: [{ id: "A1", assertion: `Deliver ${taskId}`, verification: "{}" }],
				scope_hint: [scope],
				risk,
				revision: 1,
				owner: "user" as const,
			});
			// Mark local-alpha as settled done.
			const alphaIntent = intentFor("local-alpha", "alpha/**", "routine");
			seedKernelRunForTest(root, {
				task_id: "local-alpha",
				terminal: { lifecycle: "done" },
				record: {
					contract: "assurance_kernel/task_record/v4",
					task_id: "local-alpha",
					intent_snapshot: alphaIntent,
					intent_ref: { path: "docs/plans/local-alpha.intent.json", content_hash: canonicalIntentHash(alphaIntent) },
					lifecycle: "done",
					artifact_state: "frozen",
					git_base_head: baseHead,
					baseline: `sha256:${"b".repeat(64)}`,
					attestations: [],
					findings: [],
					history: [],
				},
			});
			// local-gamma touches critical floor path even with declared routine.
			const floorCritPath = "docs/plans/local-floor-crit.intent.json";
			writeFileSync(join(root, floorCritPath), `${JSON.stringify(intentFor("local-floor-crit", "plugins/immune-brain/runtime/kernel/x.ts", "routine"), null, 2)}\n`);
			execFileSync("git", ["add", "--", floorCritPath], { cwd: root });

			const plan = planSerialInitiativeQueue(root, {
				contract: "immune_brain/local_initiative_observation/v1",
				initiative_id: SLUG,
				path: `docs/initiatives/${SLUG}.md`,
				tasks: [
					{ task_id: "local-alpha", slice_id: "S1", blocked_by: [] },
					{ task_id: "local-beta", slice_id: "S2", blocked_by: ["local-alpha"] },
					{ task_id: "local-floor-crit", slice_id: "S3", blocked_by: ["local-beta"] },
					{ task_id: "local-gamma", slice_id: "S4", blocked_by: ["local-floor-crit"] },
				],
			});
			expect(plan.queue.map((item) => item.task_id)).toEqual(["local-beta"]);
			expect(plan.ordered.map((item) => [item.task_id, item.status])).toEqual([
				["local-alpha", "already_settled"],
				["local-beta", "ready"],
				["local-floor-crit", "critical_stop"],
				["local-gamma", "blocked"],
			]);
			expect(plan.halted_at).toEqual({
				task_id: "local-floor-crit",
				slice_id: "S3",
				status: "critical_stop",
				reason: "critical",
			});
			expect(plan.plan_digest).toMatch(/^sha256:[a-f0-9]{64}$/);
		});
	});

	it("persists and rehydrates serial Initiative state fail-closed across workspace/hash/critical/symlink checks (S5-AC2)", () => {
		withRoot(null, (root) => {
			const queue = [
				{
					task_id: "local-a",
					slice_id: "S1",
					blocked_by: [],
					risk: "material" as const,
					intent_path: "docs/plans/local-a.intent.json",
					intent_revision: 1,
					intent_content_hash: "sha256:aaa",
				},
				{
					task_id: "local-b",
					slice_id: "S2",
					blocked_by: ["local-a"],
					risk: "routine" as const,
					intent_path: "docs/plans/local-b.intent.json",
					intent_revision: 1,
					intent_content_hash: "sha256:bbb",
				},
			];
			const digest = `sha256:${createHash("sha256").update(JSON.stringify({
				initiative_id: "serial-persist",
				carrier: "local",
				queue: queue.map(({ task_id, slice_id, intent_path, intent_revision, intent_content_hash, risk }) => ({
					task_id, slice_id, intent_path, intent_revision, intent_content_hash, risk,
				})),
			})).digest("hex")}`;
			const session = {
				initiative_id: "serial-persist",
				carrier: "local" as const,
				workspace: realpathSync(root),
				request_id: "req-1",
				plan_digest: digest,
				queue,
				ordered: [],
				halted_at: null,
				cursor: 1,
				completed: [{ task_id: "local-a", slice_id: "S1", commit: "deadbeef", paths: ["a.ts"] }],
				halted: null,
			};
			writePersistedSerialInitiative(root, session);
			expect(readPersistedSerialInitiative(root)).toMatchObject({
				initiative_id: "serial-persist",
				cursor: 1,
				completed: [{ task_id: "local-a", slice_id: "S1", commit: "deadbeef" }],
			});

			// Rejects workspace mismatch.
			const target = serialInitiativeStatePath(root);
			const saved = JSON.parse(readFileSync(target, "utf8"));
			writeFileSync(target, JSON.stringify({ ...saved, workspace: "/tmp/other-workspace" }));
			expect(readPersistedSerialInitiative(root)).toBeNull();

			// Rejects tampered intent_content_hash (plan_digest mismatch).
			writeFileSync(target, JSON.stringify({
				...saved,
				queue: [queue[0], { ...queue[1], intent_content_hash: "sha256:tampered" }],
			}));
			expect(readPersistedSerialInitiative(root)).toBeNull();

			// Rejects critical risk smuggled into non-entry/non-delegated session queue.
			writeFileSync(target, JSON.stringify({
				...saved,
				queue: [{ ...queue[0], risk: "critical" }, queue[1]],
			}));
			expect(readPersistedSerialInitiative(root)).toBeNull();

			// Rehydrates entry-token session carrying a critical Slice when plan_digest matches (S2-A1).
			const entryQueue = [{ ...queue[0], risk: "critical" as const }, queue[1]];
			const entryDigest = `sha256:${createHash("sha256").update(JSON.stringify({
				initiative_id: "serial-persist",
				carrier: "local",
				queue: entryQueue.map(({ task_id, slice_id, intent_path, intent_revision, intent_content_hash, risk }) => ({
					task_id, slice_id, intent_path, intent_revision, intent_content_hash, risk,
				})),
			})).digest("hex")}`;
			writePersistedSerialInitiative(root, {
				...session,
				request_id: "entry-token:tok-1",
				plan_digest: entryDigest,
				queue: entryQueue,
			});
			expect(readPersistedSerialInitiative(root)).toMatchObject({
				initiative_id: "serial-persist",
				request_id: "entry-token:tok-1",
				queue: [{ task_id: "local-a", risk: "critical" }, { task_id: "local-b", risk: "routine" }],
			});

			// Rejects symlinked persistence file.
			rmSync(target, { force: true });
			const outside = join(tmpdir(), `serial-outside-${Date.now()}.json`);
			writeFileSync(outside, JSON.stringify(saved));
			symlinkSync(outside, target);
			try {
				expect(readPersistedSerialInitiative(root)).toBeNull();
			} finally {
				rmSync(outside, { force: true });
			}
		});
	});

	it("S2-A1: allowCritical queues ready routine, material, and critical Slices without critical_stop, respects stops, and matches ADR 0044 amendment", () => {
		withRoot(null, (root) => {
			execFileSync("git", ["config", "user.name", "Test"], { cwd: root });
			execFileSync("git", ["config", "user.email", "t@t"], { cwd: root });
			mkdirSync(join(root, ".imm"), { recursive: true });
			writeFileSync(
				join(root, ".imm/risk-floor.json"),
				JSON.stringify({
					contract: "assurance_kernel/risk_floor/v1",
					critical: { paths: ["plugins/immune-brain/runtime/kernel"] },
				}),
			);
			execFileSync("git", ["add", "--", ".imm/risk-floor.json"], { cwd: root });
			execFileSync("git", ["commit", "-qm", "init"], { cwd: root });
			const intentFor = (taskId: string, scope: string, risk: "routine" | "material" | "critical") => ({
				contract: "assurance_kernel/task_intent/v1" as const,
				task_id: taskId,
				goal: `Deliver ${taskId}`,
				acceptance: [{ id: "A1", assertion: `Deliver ${taskId}`, verification: "{}" }],
				scope_hint: [scope],
				risk,
				revision: 1,
				owner: "user" as const,
			});
			const writeAddIntent = (taskId: string, scope: string, risk: "routine" | "material" | "critical") => {
				const rel = `docs/plans/${taskId}.intent.json`;
				writeFileSync(join(root, rel), `${JSON.stringify(intentFor(taskId, scope, risk), null, 2)}\n`);
				execFileSync("git", ["add", "--", rel], { cwd: root });
			};
			writeAddIntent("s2-a-crit", "plugins/immune-brain/runtime/kernel/x.ts", "routine");
			writeAddIntent("s2-a-decl-crit", "crit/**", "critical");
			writeAddIntent("s2-a-done", "done/**", "routine");
			const obs = {
				contract: "immune_brain/local_initiative_observation/v1" as const,
				initiative_id: SLUG,
				path: `docs/initiatives/${SLUG}.md`,
				tasks: [
					{ task_id: "local-alpha", slice_id: "S1", blocked_by: [] },
					{ task_id: "s2-a-crit", slice_id: "S2", blocked_by: ["local-alpha"] },
					{ task_id: "s2-a-decl-crit", slice_id: "S3", blocked_by: ["s2-a-crit"] },
					{ task_id: "s2-a-done", slice_id: "S4", blocked_by: ["s2-a-decl-crit"] },
				],
			};
			const plan = planSerialInitiativeQueue(root, obs, { allowCritical: true });
			expect(plan.halted_at).toBeNull();
			expect(plan.queue.map((item) => [item.task_id, item.risk])).toEqual([
				["local-alpha", "material"],
				["s2-a-crit", "critical"],
				["s2-a-decl-crit", "critical"],
				["s2-a-done", "routine"],
			]);
			expect(plan.ordered.some((item) => item.status === "critical_stop")).toBe(false);

			// Negative controls under allowCritical: stopped Slice & invalid/untracked Slice still halt planning cleanly.
			const baseHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
			const stoppedIntent = intentFor("s2-a-stopped", "stopped/**", "routine");
			seedKernelRunForTest(root, {
				task_id: "s2-a-stopped",
				terminal: { lifecycle: "stopped" },
				record: {
					contract: "assurance_kernel/task_record/v4",
					task_id: "s2-a-stopped",
					intent_snapshot: stoppedIntent,
					intent_ref: { path: "docs/plans/s2-a-stopped.intent.json", content_hash: canonicalIntentHash(stoppedIntent) },
					lifecycle: "stopped",
					artifact_state: "frozen",
					git_base_head: baseHead,
					baseline: `sha256:${"c".repeat(64)}`,
					attestations: [],
					findings: [],
					history: [],
				},
			});
			const stoppedPlan = planSerialInitiativeQueue(
				root,
				{
					...obs,
					tasks: [
						{ task_id: "local-alpha", slice_id: "S1", blocked_by: [] },
						{ task_id: "s2-a-stopped", slice_id: "S2", blocked_by: ["local-alpha"] },
						{ task_id: "s2-a-crit", slice_id: "S3", blocked_by: ["s2-a-stopped"] },
					],
				},
				{ allowCritical: true },
			);
			expect(stoppedPlan.queue.map((item) => item.task_id)).toEqual(["local-alpha"]);
			expect(stoppedPlan.halted_at).toMatchObject({ task_id: "s2-a-stopped", status: "stopped" });

			const missingPlan = planSerialInitiativeQueue(
				root,
				{
					...obs,
					tasks: [
						{ task_id: "local-alpha", slice_id: "S1", blocked_by: [] },
						{ task_id: "s2-a-missing", slice_id: "S2", blocked_by: ["local-alpha"] },
					],
				},
				{ allowCritical: true },
			);
			expect(missingPlan.queue.map((item) => item.task_id)).toEqual(["local-alpha"]);
			expect(missingPlan.halted_at).toMatchObject({ task_id: "s2-a-missing", status: "invalid_intent" });
		});

		const adr = readFileSync(join(import.meta.dir, "../docs/adr/0044-v12-foreground-simplification.md"), "utf8");
		expect(adr).toContain("Amendment (2026-12-16): Entry-authorized serial `/drive <Initiative>` across all risk rings");
	});
});
