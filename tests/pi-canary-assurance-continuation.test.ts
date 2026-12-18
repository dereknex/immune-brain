import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { PiRuntime } from "../plugins/immune-brain/.pi-extension/pi-host-runtime";
import type { GithubInitiativeObservation } from "../plugins/immune-brain/runtime/github_issue_tracker";
import type { NativeConfirmationInput } from "../plugins/immune-brain/runtime/host-core/interaction";
import { readSettledTaskEvidence } from "../plugins/immune-brain/runtime/kernel/storage";
import { installCliReviewer, runReservedReview } from "./helpers/cli-reviewer";
import {
	TASK,
	ctx,
	makeAssuranceHarness,
	passVerdict,
	projection,
	snapshot,
} from "./helpers/pi-canary-assurance-harness.ts";


test("terminal stop releases pending Review and rejects late verdicts", async () => {
	const h = makeAssuranceHarness();
	expect((await h.progression.advance(TASK, ctx)).state).toBe("review_ready");
	h.progression.releaseStoppedReview(TASK);
	expect(h.progression.active(TASK)).toBeNull();
	const before = h.counts().applyCount;
	expect((await h.progression.submitReview(TASK, ctx, passVerdict(snapshot("review")))).state).toBe("blocked");
	expect(h.counts().applyCount).toBe(before);
});

test("initial transient read retries once and reports the retry without repeating QA", async () => {
	const h = makeAssuranceHarness();
	const original = h.ports.projectTask;
	let reads = 0;
	h.ports.projectTask = async (...args) => {
		if (++reads === 1) throw Object.assign(new Error("interrupted"), { code: "EINTR" });
		return original(...args);
	};
	const updates: Record<string, unknown>[] = [];
	expect((await h.progression.advance(TASK, ctx, undefined, (update) => updates.push(update.details))).state).toBe("review_ready");
	expect(updates.filter((update) => update.stage === "retrying_projection")).toHaveLength(1);
	expect(h.counts().applyCount).toBe(1);
});

for (const [code, attempts] of [["EAGAIN", 2], ["EACCES", 1]] as const) {
	test(`initial ${code} read failure stops after ${attempts} attempts`, async () => {
		let reads = 0;
		const h = makeAssuranceHarness({ project: async () => {
			reads++;
			throw Object.assign(new Error("read failed"), { code });
		} });
		expect(await h.progression.advance(TASK, ctx)).toMatchObject({ state: "failed", recovery_error: "fresh_kernel_projection_unavailable" });
		expect(reads).toBe(attempts);
		expect(h.counts().applyCount).toBe(0);
	});
}

test("host cancellation prevents the retry read", async () => {
	const controller = new AbortController();
	let reads = 0;
	const h = makeAssuranceHarness({ project: async () => {
		reads++;
		controller.abort();
		throw Object.assign(new Error("interrupted"), { code: "EINTR" });
	} });
	expect((await h.progression.advance(TASK, ctx, controller.signal)).state).toBe("cancelled");
	expect(reads).toBe(1);
	expect(h.counts().applyCount).toBe(0);
});

test("terminal settlement ambiguity reconciles without a second completion write", async () => {
	const h = makeAssuranceHarness({ risk: "routine" });
	const apply = h.ports.applyOrdinaryOperation;
	let completions = 0;
	h.ports.applyOrdinaryOperation = async (...args) => {
		await apply(...args);
		if (args[1].operation.op === "complete") {
			completions++;
			throw new Error("completion response lost");
		}
	};
	expect((await h.progression.advance(TASK, ctx)).state).toBe("settlement_unknown");
	expect(await h.progression.advance(TASK, ctx)).toMatchObject({ state: "completed" });
	expect(completions).toBe(1);
	expect(h.counts().applyCount).toBe(1);
});

test("semantic projection errors are not retried", async () => {
	let reads = 0;
	const h = makeAssuranceHarness({ project: async () => {
		reads++;
		return { ...projection(), error: "authority conflict" };
	} });
	expect(await h.progression.advance(TASK, ctx)).toMatchObject({ state: "blocked", reason: "authority conflict", recovery_error: "fresh_kernel_projection_unavailable" });
	expect(reads).toBe(1);
	expect(h.counts().applyCount).toBe(0);
});

for (const operation of ["advance", "submitReview"] as const) {
	for (const failure of ["EACCES", "semantic", "foreign-claim", "missing-claim"] as const) {
		test(`${operation} with a Review reservation stops after one ${failure} projection`, async () => {
			const h = makeAssuranceHarness();
			expect((await h.progression.advance(TASK, ctx)).state).toBe("review_ready");
			const original = h.ports.projectTask;
			const before = h.counts().applyCount;
			let reads = 0;
			h.ports.projectTask = async (...args) => {
				reads++;
				if (failure === "EACCES") throw Object.assign(new Error("read failed"), { code: failure });
				const fresh = await original(...args);
				if (failure === "semantic") return { ...fresh, error: "authority conflict" };
				return { ...fresh, claim: failure === "missing-claim" ? null : { ...fresh.claim!, task_id: "another-task" } };
			};
			const result = operation === "advance"
				? await h.progression.advance(TASK, ctx)
				: await h.progression.submitReview(TASK, ctx, passVerdict(snapshot("review")));
			expect(result).toMatchObject({ state: "blocked", recovery_error: "fresh_kernel_projection_unavailable" });
			expect(reads).toBe(1);
			expect(h.counts().applyCount).toBe(before);
		});
	}
}

test("QA continuation hands one explicit Review session to the Parent turn", async () => {
	const h = makeAssuranceHarness();
	const ready = await h.progression.advance(TASK, ctx);
	expect(ready.state).toBe("review_ready");
	expect(typeof (ready as { review_session?: { create_command?: string } }).review_session?.create_command).toBe("string");
	expect(ready).not.toHaveProperty("agent_params");
});

test("Parent submits a structured reviewer verdict without host event receipts", async () => {
	const h = makeAssuranceHarness();
	expect((await h.progression.advance(TASK, ctx)).state).toBe("review_ready");
	expect(await h.progression.submitReview(TASK, ctx, passVerdict(snapshot("review")))).toMatchObject({ state: "completed" });
	expect(h.counts().applyCount).toBe(2);
});

test("Parent-submitted rework verdict restores execution", async () => {
	const h = makeAssuranceHarness();
	expect((await h.progression.advance(TASK, ctx)).state).toBe("review_ready");
	const reviewSnapshot = snapshot("review");
	const verdict = {
		...passVerdict(reviewSnapshot),
		decision: "rework" as const,
		approval: undefined,
		findings: [{
			id: "review-1",
			kind: "blocking" as const,
			acceptance_id: "A1",
			summary: "repair the regression",
			evidence: {
				trigger: "the repaired path reaches the regression",
				caller_chain: ["runtime/assurance/coordinator.ts"],
				violated: { kind: "acceptance" as const, ref: "A1" },
			},
		}],
	};
	expect(await h.progression.submitReview(TASK, ctx, verdict)).toMatchObject({ state: "rework", summary: "repair the regression" });
	expect(h.counts().applyCount).toBe(2);
});

test("malformed verdict can be corrected without rebuilding Review evidence", async () => {
	const h = makeAssuranceHarness();
	expect((await h.progression.advance(TASK, ctx)).state).toBe("review_ready");
	expect(await h.progression.submitReview(TASK, ctx, { decision: "pass" })).toMatchObject({ state: "blocked" });
	expect(h.progression.active(TASK)?.state).toBe("review_ready");
	expect(await h.progression.submitReview(TASK, ctx, passVerdict(snapshot("review")))).toMatchObject({ state: "completed" });
});

test("snapshot drift discards the verdict without Review authority writes", async () => {
	let stale = false;
	let projectionReads = 0;
	const h = makeAssuranceHarness({ project: async () => {
		projectionReads += 1;
		const current = projection("active", projectionReads === 1 ? "run_qa" : "run_review");
		return stale ? { ...current, projection: { ...current.projection, record_revision: "record-new" } } as never : current;
	} });
	expect((await h.progression.advance(TASK, ctx)).state).toBe("review_ready");
	stale = true;
	expect(await h.progression.submitReview(TASK, ctx, passVerdict(snapshot("review")))).toMatchObject({ state: "blocked", reason: "assurance snapshot changed before Review submission" });
	expect(h.counts()).toMatchObject({ applyCount: 1, removeCount: 1 });
});

function createSerialInitiativeRepo(options: {
	slug?: string;
	riskFloorCritical?: string[];
	slices: Array<{
		slice_id: string;
		task_id: string;
		scope: string;
		risk?: "routine" | "material" | "critical";
		blocked_by?: string[];
		qaExecutable?: string;
	}>;
	writeLocalCarrier?: boolean;
}) {
	const root = mkdtempSync(join(tmpdir(), "imm-serial-init-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }).trim();
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Serial Author");
	git("config", "user.email", "serial@example.test");
	git("config", "core.hooksPath", ".git/hooks");
	mkdirSync(join(root, "docs/plans"), { recursive: true });
	mkdirSync(join(root, "docs/initiatives"), { recursive: true });
	mkdirSync(join(root, ".imm"), { recursive: true });
	mkdirSync(join(root, "app"), { recursive: true });
	writeFileSync(join(root, ".gitignore"), ".imm/state/\n");
	writeFileSync(
		join(root, ".imm/config.json"),
		`${JSON.stringify({
			contract: "immune_brain/project_config/v2",
			git_integration: "manual",
			agents: { reviewer: "pi" },
		})}\n`,
	);
	if (options.riskFloorCritical) {
		writeFileSync(
			join(root, ".imm/risk-floor.json"),
			`${JSON.stringify({
				contract: "assurance_kernel/risk_floor/v1",
				critical: { paths: options.riskFloorCritical },
			})}\n`,
		);
	}
	writeFileSync(join(root, "notes.txt"), "baseline note\n");
	for (const s of options.slices) {
		writeFileSync(join(root, s.scope), `// ${s.task_id} initial\n`);
		writeFileSync(
			join(root, `docs/plans/${s.task_id}.intent.json`),
			`${JSON.stringify(
				{
					contract: "assurance_kernel/task_intent/v1",
					task_id: s.task_id,
					owner: "user",
					goal: `Deliver ${s.task_id}`,
					risk: s.risk ?? "routine",
					revision: 1,
					scope_hint: [s.scope],
					acceptance: [{
						id: "A1",
						assertion: `Deliver ${s.task_id}`,
						verification: JSON.stringify({
							contract: "assurance_kernel/verification_descriptor/v2",
							command: {
								executable: s.qaExecutable ?? "true",
								argv: [],
								cwd: ".",
								timeout_ms: 60_000,
								max_output_bytes: 65_536,
							},
							environment: {
								prepare: null,
								writable_paths: [],
							},
						}),
					}],
				},
				null,
				2,
			)}\n`,
		);
	}
	const slug = options.slug ?? "serial-init";
	if (options.writeLocalCarrier !== false) {
		const md = [
			`# ${slug}`,
			"",
			...options.slices.flatMap((s) => [
				`## ${s.slice_id}: ${s.task_id}`,
				...(s.blocked_by?.length ? [`Blocked by: ${s.blocked_by.join(", ")}`] : []),
				"Tasks:",
				`- ${s.task_id}`,
				"",
			]),
		].join("\n");
		writeFileSync(join(root, `docs/initiatives/${slug}.md`), `${md}\n`);
	}
	git("add", "-A");
	git("commit", "-qm", "initial fixture");
	return { root, slug, git };
}

test("V12-S3-A1/A2: local and GitHub Initiatives run serially in place on one branch with 1 upfront gate and per-slice commits preserving unrelated dirt", async () => {
	const local = createSerialInitiativeRepo({
		slug: "demo-local",
		slices: [
			{ slice_id: "S2", task_id: "slice-two", scope: "app/two.ts", blocked_by: ["slice-one"] },
			{ slice_id: "S1", task_id: "slice-one", scope: "app/one.ts" },
		],
	});
	const gh = createSerialInitiativeRepo({
		slug: "demo-gh",
		writeLocalCarrier: false,
		slices: [
			{ slice_id: "S1", task_id: "gh-one", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "gh-two", scope: "app/two.ts", blocked_by: ["gh-one"] },
		],
	});
	try {
		for (const [label, fixture, readInitiative] of [
			["local", local, undefined],
			[
				"github",
				gh,
				async (_root: string, id: string): Promise<GithubInitiativeObservation> => ({
					contract: "immune_brain/github_initiative_observation/v1",
					initiative_id: id,
					issue_number: 42,
					tasks: [
						{ task_id: "gh-two", slice_id: "S2", issue_number: 44, blocked_by: ["gh-one"] },
						{ task_id: "gh-one", slice_id: "S1", issue_number: 43, blocked_by: [] },
					],
				}),
			],
		] as const) {
			const { root, slug, git } = fixture;
			const startHead = git("rev-parse", "HEAD");
			// Pre-existing unstaged + untracked baseline dirt outside scope.
			writeFileSync(join(root, "notes.txt"), "user WIP note\n");
			writeFileSync(join(root, "scratch.md"), "user scratch\n");
			const gates: NativeConfirmationInput[] = [];
			const runtime = new PiRuntime({
				cwd: root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async (input) => {
					gates.push(input);
					return { decision: "accept", requestId: `req-${gates.length}` };
				},
			});
			const seenHeads: string[] = [];
			const run = await runtime.runSerialInitiative(
				slug,
				{ sessionId: `sess-${label}`, toolCallId: `call-${label}`, workspace: root, interactive: true },
				{
					readInitiative,
					executeSlice: (slice, context) => {
						seenHeads.push(context.head);
						const target = slice.slice_id === "S1" ? "app/one.ts" : "app/two.ts";
						writeFileSync(join(root, target), `// ${slice.task_id} delivered\n`);
						git("add", "--", target);
					},
				},
			);
			await runtime.shutdown();
			expect(run.state).toBe("completed");
			expect(run.carrier).toBe(label);
			expect(gates).toHaveLength(1);
			expect(gates[0]!.initiativeSerial?.queue.map((q) => q.sliceId)).toEqual(["S1", "S2"]);
			expect(run.completed.map((c) => c.slice_id)).toEqual(["S1", "S2"]);
			expect(seenHeads).toEqual([startHead, run.completed[0]!.commit]);
			expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
			expect(git("worktree", "list", "--porcelain").split("\n\n").filter(Boolean)).toHaveLength(1);
			expect(git("log", "-2", "--format=%s").split("\n")).toEqual([
				`imm(${run.completed[1]!.task_id}): settled delivery`,
				`imm(${run.completed[0]!.task_id}): settled delivery`,
			]);
			expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("user WIP note\n");
			expect(readFileSync(join(root, "scratch.md"), "utf8")).toBe("user scratch\n");
			expect(existsSync(join(root, ".imm/audit"))).toBe(false);
		}
	} finally {
		rmSync(local.root, { recursive: true, force: true });
		rmSync(gh.root, { recursive: true, force: true });
	}
}, 60_000);

test("V12-S3-A3: serial execution halts immediately on QA failure, Review rework, commit hook failure, critical Slice, or dirty conflict", async () => {
	// 1. QA failure on Slice 2 preserves Slice 1 commit and never enrolls Slice 3.
	const qaRepo = createSerialInitiativeRepo({
		slug: "qa-halt",
		slices: [
			{ slice_id: "S1", task_id: "qa-one", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "qa-two", scope: "app/two.ts", blocked_by: ["qa-one"], qaExecutable: "false" },
			{ slice_id: "S3", task_id: "qa-three", scope: "app/three.ts", blocked_by: ["qa-two"] },
		],
	});
	// 2. Review rework on material Slice 2 preserves Slice 1 commit and never enrolls Slice 3.
	const revRepo = createSerialInitiativeRepo({
		slug: "rev-halt",
		slices: [
			{ slice_id: "S1", task_id: "rev-one", scope: "app/one.ts", risk: "routine" },
			{ slice_id: "S2", task_id: "rev-two", scope: "app/two.ts", risk: "material", blocked_by: ["rev-one"] },
			{ slice_id: "S3", task_id: "rev-three", scope: "app/three.ts", risk: "routine", blocked_by: ["rev-two"] },
		],
	});
	// 3. Commit hook failure on Slice 1 leaves HEAD untouched and never enrolls Slice 2.
	const hookRepo = createSerialInitiativeRepo({
		slug: "hook-halt",
		slices: [
			{ slice_id: "S1", task_id: "hook-one", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "hook-two", scope: "app/two.ts", blocked_by: ["hook-one"] },
		],
	});
	// 4. Critical Slice (S2 critical) runs S1 only then halts with critical_slice without enrolling S2/S3;
	//    leading critical Slice opens 0 native gates.
	const critMidRepo = createSerialInitiativeRepo({
		slug: "crit-mid",
		slices: [
			{ slice_id: "S1", task_id: "cm-one", scope: "app/one.ts", risk: "routine" },
			{ slice_id: "S2", task_id: "cm-two", scope: "app/two.ts", risk: "critical", blocked_by: ["cm-one"] },
			{ slice_id: "S3", task_id: "cm-three", scope: "app/three.ts", risk: "routine", blocked_by: ["cm-two"] },
		],
	});
	const critLeadRepo = createSerialInitiativeRepo({
		slug: "crit-lead",
		riskFloorCritical: ["app/one.ts"],
		slices: [
			{ slice_id: "S1", task_id: "cl-one", scope: "app/one.ts", risk: "routine" },
			{ slice_id: "S2", task_id: "cl-two", scope: "app/two.ts", risk: "routine", blocked_by: ["cl-one"] },
		],
	});
	// 5. Dirty conflicts: pre-existing staged dirt (0 gates), and mutating baseline file during S1 halts before S2.
	const stagedDirtyRepo = createSerialInitiativeRepo({
		slug: "staged-dirt",
		slices: [
			{ slice_id: "S1", task_id: "sd-one", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "sd-two", scope: "app/two.ts", blocked_by: ["sd-one"] },
		],
	});
	const baselineMutRepo = createSerialInitiativeRepo({
		slug: "baseline-dirt",
		slices: [
			{ slice_id: "S1", task_id: "bd-one", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "bd-two", scope: "app/two.ts", blocked_by: ["bd-one"] },
		],
	});

	try {
		// Case 1: QA fail
		{
			const rt = new PiRuntime({
				cwd: qaRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => ({ decision: "accept", requestId: "r-qa" }),
			});
			const executed: string[] = [];
			const res = await rt.runSerialInitiative(
				qaRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: qaRepo.root, interactive: true },
				{
					executeSlice: (slice) => {
						executed.push(slice.task_id);
						const p = slice.slice_id === "S1" ? "app/one.ts" : slice.slice_id === "S2" ? "app/two.ts" : "app/three.ts";
						writeFileSync(join(qaRepo.root, p), `// ${slice.task_id}\n`);
						qaRepo.git("add", "--", p);
					},
				},
			);
			await rt.shutdown();
			expect(res).toMatchObject({ state: "halted", halt_reason: "qa_failed", halted_task_id: "qa-two" });
			expect(res.completed.map((c) => c.task_id)).toEqual(["qa-one"]);
			expect(executed).toEqual(["qa-one", "qa-two"]);
			expect(readSettledTaskEvidence(qaRepo.root, "qa-three")).toBeNull();
			expect(qaRepo.git("log", "-1", "--format=%s")).toBe("imm(qa-one): settled delivery");
		}

		// Case 2: Review rework on material Slice 2
		{
			const rt = new PiRuntime({
				cwd: revRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => ({ decision: "accept", requestId: "r-rev" }),
			});
			const executed: string[] = [];
			const res = await rt.runSerialInitiative(
				revRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: revRepo.root, interactive: true },
				{
					executeSlice: (slice) => {
						executed.push(slice.task_id);
						const p = slice.slice_id === "S1" ? "app/one.ts" : "app/two.ts";
						writeFileSync(join(revRepo.root, p), `// ${slice.task_id}\n`);
						revRepo.git("add", "--", p);
					},
					reviewSlice: (slice, advanceResult) => {
						const verdict = {
							contract: "assurance_kernel/assurance_verdict/v2",
							role: "review",
							task_id: slice.task_id,
							snapshot_digest: advanceResult.snapshot_digest,
							decision: "rework",
							findings: [
								{
									id: "rev-1",
									kind: "blocking",
									acceptance_id: "A1",
									summary: "blocking review finding",
									evidence: {
										trigger: "edge fails",
										caller_chain: ["app/two.ts"],
										violated: { kind: "acceptance", ref: "A1" },
									},
								},
							],
						};
						runReservedReview(advanceResult, verdict);
						return undefined;
					},
				},
			);
			await rt.shutdown();
			expect(res).toMatchObject({ state: "halted", halt_reason: "review_rework", halted_task_id: "rev-two" });
			expect(res.completed.map((c) => c.task_id)).toEqual(["rev-one"]);
			expect(executed).toEqual(["rev-one", "rev-two"]);
			expect(readSettledTaskEvidence(revRepo.root, "rev-three")).toBeNull();
		}

		// Case 3: pre-commit hook failure on Slice 1
		{
			const baseHead = hookRepo.git("rev-parse", "HEAD");
			const hookPath = join(hookRepo.root, ".git/hooks/pre-commit");
			writeFileSync(hookPath, "#!/bin/sh\necho 'hook rejected' >&2\nexit 1\n");
			chmodSync(hookPath, 0o755);
			const rt = new PiRuntime({
				cwd: hookRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => ({ decision: "accept", requestId: "r-hook" }),
			});
			const executed: string[] = [];
			const res = await rt.runSerialInitiative(
				hookRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: hookRepo.root, interactive: true },
				{
					executeSlice: (slice) => {
						executed.push(slice.task_id);
						writeFileSync(join(hookRepo.root, "app/one.ts"), "// hook-one\n");
						hookRepo.git("add", "--", "app/one.ts");
					},
				},
			);
			await rt.shutdown();
			expect(res).toMatchObject({ state: "halted", halt_reason: "commit_failed", halted_task_id: "hook-one" });
			expect(res.completed).toEqual([]);
			expect(executed).toEqual(["hook-one"]);
			expect(hookRepo.git("rev-parse", "HEAD")).toBe(baseHead);
		}

		// Case 4a: mid critical Slice (S2 critical stops after S1 commits; S2 & S3 never enrolled)
		{
			const rt = new PiRuntime({
				cwd: critMidRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => ({ decision: "accept", requestId: "r-cm" }),
			});
			const executed: string[] = [];
			const res = await rt.runSerialInitiative(
				critMidRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: critMidRepo.root, interactive: true },
				{
					executeSlice: (slice) => {
						executed.push(slice.task_id);
						writeFileSync(join(critMidRepo.root, "app/one.ts"), "// cm-one\n");
						critMidRepo.git("add", "--", "app/one.ts");
					},
				},
			);
			await rt.shutdown();
			expect(res).toMatchObject({ state: "halted", halt_reason: "critical_slice", halted_task_id: "cm-two" });
			expect(res.completed.map((c) => c.task_id)).toEqual(["cm-one"]);
			expect(executed).toEqual(["cm-one"]);
		}

		// Case 4b: leading risk-floor escalated critical Slice opens 0 native gates
		{
			let gates = 0;
			const rt = new PiRuntime({
				cwd: critLeadRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => {
					gates += 1;
					return { decision: "accept", requestId: "r-cl" };
				},
			});
			const res = await rt.runSerialInitiative(
				critLeadRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: critLeadRepo.root, interactive: true },
				{ executeSlice: () => { throw new Error("should not execute"); } },
			);
			await rt.shutdown();
			expect(gates).toBe(0);
			expect(res).toMatchObject({ state: "halted", halt_reason: "critical_slice", halted_task_id: "cl-one" });
			expect(res.completed).toEqual([]);
		}

		// Case 5a: pre-existing staged dirt INSIDE scope_hint refuses before opening gate (non-conflicting staged dirt outside scope does not)
		{
			writeFileSync(join(stagedDirtyRepo.root, "notes.txt"), "staged unrelated\n");
			stagedDirtyRepo.git("add", "--", "notes.txt");
			mkdirSync(join(stagedDirtyRepo.root, "app"), { recursive: true });
			writeFileSync(join(stagedDirtyRepo.root, "app/one.ts"), "// staged conflict\n");
			stagedDirtyRepo.git("add", "--", "app/one.ts");
			let gates = 0;
			const rt = new PiRuntime({
				cwd: stagedDirtyRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => {
					gates += 1;
					return { decision: "accept", requestId: "r-sd" };
				},
			});
			const res = await rt.runSerialInitiative(
				stagedDirtyRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: stagedDirtyRepo.root, interactive: true },
				{ executeSlice: () => { throw new Error("should not execute"); } },
			);
			await rt.shutdown();
			expect(gates).toBe(0);
			expect(res).toMatchObject({ state: "halted", halt_reason: "dirty_conflict", halted_task_id: "sd-one" });
			expect(String(res.detail)).toContain("app/one.ts");
			expect(String(res.detail)).not.toContain("notes.txt");
		}

		// Case 5b: mutating baseline unstaged file during S1 halts with dirty_conflict without enrolling S2
		{
			writeFileSync(join(baselineMutRepo.root, "notes.txt"), "baseline wip\n");
			const rt = new PiRuntime({
				cwd: baselineMutRepo.root,
				interactive: true,
				probeHost: () => ({ ok: true }),
				requestConfirmation: async () => ({ decision: "accept", requestId: "r-bd" }),
			});
			const executed: string[] = [];
			const res = await rt.runSerialInitiative(
				baselineMutRepo.slug,
				{ sessionId: "s", toolCallId: "c", workspace: baselineMutRepo.root, interactive: true },
				{
					executeSlice: (slice) => {
						executed.push(slice.task_id);
						writeFileSync(join(baselineMutRepo.root, "app/one.ts"), "// bd-one\n");
						baselineMutRepo.git("add", "--", "app/one.ts");
						writeFileSync(join(baselineMutRepo.root, "notes.txt"), "corrupted during S1\n");
					},
				},
			);
			await rt.shutdown();
			expect(res).toMatchObject({ state: "halted", halt_reason: "dirty_conflict", halted_task_id: "bd-one" });
			expect(res.completed).toEqual([]);
			expect(executed).toEqual(["bd-one"]);
		}
	} finally {
		for (const f of [qaRepo, revRepo, hookRepo, critMidRepo, critLeadRepo, stagedDirtyRepo, baselineMutRepo]) {
			rmSync(f.root, { recursive: true, force: true });
		}
	}
}, 60_000);

test("V12-S3-A3: the serial queue stops at the first critical Slice even when a later Slice does not depend on it", async () => {
	const repo = createSerialInitiativeRepo({
		slug: "crit-indep",
		slices: [
			{ slice_id: "S1", task_id: "ci-a", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "ci-b", scope: "app/two.ts", risk: "critical" },
			{ slice_id: "S3", task_id: "ci-c", scope: "app/three.ts" },
		],
	});
	try {
		const gates: NativeConfirmationInput[] = [];
		const rt = new PiRuntime({
			cwd: repo.root,
			interactive: true,
			probeHost: () => ({ ok: true }),
			requestConfirmation: async (input) => { gates.push(input); return { decision: "accept", requestId: "r-ci" }; },
		});
		const executed: string[] = [];
		const res = await rt.runSerialInitiative(
			repo.slug,
			{ sessionId: "s", toolCallId: "c", workspace: repo.root, interactive: true },
			{
				executeSlice: (slice) => {
					executed.push(slice.task_id);
					writeFileSync(join(repo.root, "app/one.ts"), `// ${slice.task_id}\n`);
					repo.git("add", "--", "app/one.ts");
				},
			},
		);
		await rt.shutdown();
		expect(gates[0]!.initiativeSerial?.queue.map((q) => q.taskId)).toEqual(["ci-a"]);
		expect(res).toMatchObject({ state: "halted", halt_reason: "critical_slice", halted_task_id: "ci-b" });
		expect(executed).toEqual(["ci-a"]);
		expect(readSettledTaskEvidence(repo.root, "ci-c")).toBeNull();
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
}, 60_000);

test("V12-S3-A3: a serial run refuses to start while another serial Initiative session is live", async () => {
	const repo = createSerialInitiativeRepo({
		slug: "live-owner",
		slices: [{ slice_id: "S1", task_id: "lo-one", scope: "app/one.ts" }],
	});
	try {
		const rt = new PiRuntime({
			cwd: repo.root,
			interactive: true,
			probeHost: () => ({ ok: true }),
			requestConfirmation: async () => ({ decision: "accept", requestId: "r-lo" }),
		});
		let nested: unknown = null;
		const res = await rt.runSerialInitiative(
			repo.slug,
			{ sessionId: "s", toolCallId: "c", workspace: repo.root, interactive: true },
			{
				executeSlice: async () => {
					nested = await rt.runSerialInitiative("other-initiative", { sessionId: "s", toolCallId: "c2", workspace: repo.root, interactive: true }, { executeSlice: () => {} })
						.then(() => "started", (error: Error) => error.message);
					writeFileSync(join(repo.root, "app/one.ts"), "// lo-one\n");
					repo.git("add", "--", "app/one.ts");
				},
			},
		);
		await rt.shutdown();
		expect(String(nested)).toContain("serial_initiative_conflict");
		expect(res.state).toBe("completed");
		expect(repo.git("log", "-1", "--format=%s")).toBe("imm(lo-one): settled delivery");
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
}, 60_000);

test("V12-S3-A3: a halted tool-path serial session can be re-confirmed instead of refusing forever", async () => {
	const repo = createSerialInitiativeRepo({
		slug: "re-confirm",
		slices: [
			{ slice_id: "S1", task_id: "rc-one", scope: "app/one.ts" },
			{ slice_id: "S2", task_id: "rc-two", scope: "app/two.ts", blocked_by: ["rc-one"] },
		],
	});
	try {
		const gates: NativeConfirmationInput[] = [];
		const rt = new PiRuntime({
			cwd: repo.root,
			interactive: true,
			probeHost: () => ({ ok: true }),
			requestConfirmation: async (input) => { gates.push(input); return { decision: "accept", requestId: `r-rc-${gates.length}` }; },
		});
		const meta = (taskId: string, call: string) => ({ sessionId: "s", toolCallId: call, workspace: repo.root, interactive: true, taskId, initiativeSlug: repo.slug });
		await rt.enroll("rc-one", meta("rc-one", "c1"));
		writeFileSync(join(repo.root, "app/one.ts"), "// rc-one\n");
		repo.git("add", "--", "app/one.ts");
		expect((await rt.advance("rc-one")) as Record<string, unknown>).toMatchObject({ state: "completed" });
		// Changing Slice 2's TaskIntent after the upfront confirmation halts the session.
		const intentPath = join(repo.root, "docs/plans/rc-two.intent.json");
		writeFileSync(intentPath, readFileSync(intentPath, "utf8").replace("Deliver rc-two", "Deliver rc-two revised"));
		repo.git("commit", "-qam", "revise rc-two");
		await expect(rt.enroll("rc-two", meta("rc-two", "c2"))).rejects.toThrow("changed after upfront serial Initiative confirmation");
		// The next enroll re-plans and opens a fresh upfront gate.
		const enrolled = (await rt.enroll("rc-two", meta("rc-two", "c3"))) as Record<string, unknown>;
		await rt.shutdown();
		expect(enrolled).toMatchObject({ state: "enrolled", task_id: "rc-two" });
		expect(gates).toHaveLength(2);
		expect(gates[1]!.initiativeSerial?.queue.map((q) => q.taskId)).toEqual(["rc-two"]);
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
}, 60_000);

test("S2-A2: entry-authorized PiRuntime runSerialInitiative executes material and critical Slices with zero secondary popups and halts downstream on QA failure", async () => {
	const okRepo = createSerialInitiativeRepo({
		slug: "pi-s2-ok",
		riskFloorCritical: ["app/two.ts"],
		slices: [
			{ slice_id: "S1", task_id: "ps2-one", scope: "app/one.ts", risk: "material" },
			{ slice_id: "S2", task_id: "ps2-two", scope: "app/two.ts", risk: "routine", blocked_by: ["ps2-one"] },
		],
	});
	const failRepo = createSerialInitiativeRepo({
		slug: "pi-s2-fail",
		slices: [
			{ slice_id: "S1", task_id: "pf-one", scope: "app/one.ts", risk: "critical", qaExecutable: "false" },
			{ slice_id: "S2", task_id: "pf-two", scope: "app/two.ts", risk: "material", blocked_by: ["pf-one"] },
		],
	});
	try {
		// 1. Live entryToken authorizes material + risk-floor critical Slices with 0 native gates while preserving per-slice Review & commits.
		installCliReviewer();
		let okGates = 0;
		const rtOk = new PiRuntime({
			cwd: okRepo.root,
			interactive: true,
			probeHost: () => ({ ok: true }),
			requestConfirmation: async () => {
				okGates += 1;
				return { decision: "accept", requestId: `r-ok-${okGates}` };
			},
		});
		const reviewed: string[] = [];
		const okRes = await rtOk.runSerialInitiative(
			okRepo.slug,
			{ sessionId: "s-ok", toolCallId: "c-ok", workspace: okRepo.root, interactive: true, entryToken: "tok-pi-s2-ok" },
			{
				executeSlice: (slice) => {
					const target = slice.task_id === "ps2-one" ? "app/one.ts" : "app/two.ts";
					writeFileSync(join(okRepo.root, target), `// ${slice.task_id}\n`);
					okRepo.git("add", "--", target);
				},
				reviewSlice: (slice, adv) => {
					reviewed.push(slice.task_id);
					const verdict = {
						contract: "assurance_kernel/assurance_verdict/v2",
						role: "review",
						task_id: slice.task_id,
						snapshot_digest: adv.snapshot_digest,
						decision: "pass",
						approval: {
							kind: "review",
							authority_role: "reviewer",
							summary: `Reviewed ${slice.task_id}`,
							inspected_paths: [slice.task_id === "ps2-one" ? "app/one.ts" : "app/two.ts"],
						},
					};
					runReservedReview(adv, verdict);
					return verdict;
				},
			},
		);
		await rtOk.shutdown();
		expect(okGates).toBe(0);
		expect(okRes.state).toBe("completed");
		expect(reviewed).toEqual(["ps2-one", "ps2-two"]);
		expect(okRes.completed.map((c) => c.task_id)).toEqual(["ps2-one", "ps2-two"]);
		expect(okRepo.git("log", "-2", "--format=%s").split("\n")).toEqual([
			"imm(ps2-two): settled delivery",
			"imm(ps2-one): settled delivery",
		]);

		// 2. QA failure on critical S1 still halts downstream S2 immediately.
		let failGates = 0;
		const executedFail: string[] = [];
		const rtFail = new PiRuntime({
			cwd: failRepo.root,
			interactive: true,
			probeHost: () => ({ ok: true }),
			requestConfirmation: async () => {
				failGates += 1;
				return { decision: "accept", requestId: `r-fail-${failGates}` };
			},
		});
		const failRes = await rtFail.runSerialInitiative(
			failRepo.slug,
			{ sessionId: "s-fail", toolCallId: "c-fail", workspace: failRepo.root, interactive: true, entryToken: "tok-pi-s2-fail" },
			{
				executeSlice: (slice) => {
					executedFail.push(slice.task_id);
					writeFileSync(join(failRepo.root, "app/one.ts"), `// ${slice.task_id}\n`);
					failRepo.git("add", "--", "app/one.ts");
				},
			},
		);
		await rtFail.shutdown();
		expect(failGates).toBe(0);
		expect(failRes).toMatchObject({ state: "halted", halt_reason: "qa_failed", halted_task_id: "pf-one" });
		expect(executedFail).toEqual(["pf-one"]);
	} finally {
		rmSync(okRepo.root, { recursive: true, force: true });
		rmSync(failRepo.root, { recursive: true, force: true });
	}
}, 60_000);

test("ADR 0044 (2026-12-18): repairable in-slice rework does not halt interactive serial Initiatives, while escalated rework still halts", async () => {
	const { classifySerialHaltFromResult } = await import("../plugins/immune-brain/runtime/host-core/runtime_support");
	const ordinaryRework = {
		state: "rework",
		operation: "review",
		summary: "legacy test still asserts retired guard",
		task_state: { replan_required_ids: [], unresolved_user_decision_ids: [] },
	};
	expect(classifySerialHaltFromResult("slice-1", ordinaryRework)).toBeNull();
	expect(classifySerialHaltFromResult("slice-1", ordinaryRework, { haltOnRepairableRework: true })).toMatchObject({
		reason: "review_rework",
		task_id: "slice-1",
	});
	expect(
		classifySerialHaltFromResult("slice-1", {
			...ordinaryRework,
			convergence: [{ acceptance_id: "S1-AC2", streak: 2, obligation: "generalize_or_refute" }],
		}),
	).toMatchObject({ reason: "review_rework", task_id: "slice-1" });
	expect(
		classifySerialHaltFromResult("slice-1", {
			...ordinaryRework,
			operation: "qa",
			task_state: { replan_required_ids: ["finding-1"], unresolved_user_decision_ids: [] },
		}),
	).toMatchObject({ reason: "qa_failed", task_id: "slice-1" });

	// End-to-end interactive PiRuntime path: raw coordinator rework omits `task_state`;
	// round 1 repairable rework keeps serial_initiative unhalted, while round 2 repeated
	// security boundary commits `replan_required` (with no `convergence`) and halts the queue.
	const repo = createSerialInitiativeRepo({
		slug: "pi-rework-escalation",
		slices: [
			{ slice_id: "S1", task_id: "rwe-one", scope: "app/one.ts", risk: "material" },
			{ slice_id: "S2", task_id: "rwe-two", scope: "app/two.ts", risk: "routine", blocked_by: ["rwe-one"] },
		],
	});
	try {
		installCliReviewer();
		const rt = new PiRuntime({
			cwd: repo.root,
			interactive: true,
			probeHost: () => ({ ok: true }),
			requestConfirmation: async () => ({ decision: "accept", requestId: "r-rwe" }),
		});
		const meta = (call: string) => ({
			sessionId: "s-rwe",
			toolCallId: call,
			workspace: repo.root,
			interactive: true,
			taskId: "rwe-one",
			initiativeSlug: repo.slug,
			entryToken: "tok-pi-rwe",
		});
		await rt.enroll("rwe-one", meta("c-enroll"));
		const submitSecurityRework = async (round: number) => {
			writeFileSync(join(repo.root, "app/one.ts"), `// rwe-one round ${round}\n`);
			repo.git("add", "--", "app/one.ts");
			const adv = (await rt.advance("rwe-one")) as Record<string, unknown>;
			expect(adv.state).toBe("review_ready");
			const verdict = {
				contract: "assurance_kernel/assurance_verdict/v2",
				role: "review",
				task_id: "rwe-one",
				snapshot_digest: adv.snapshot_digest,
				decision: "rework",
				findings: [{
					id: `sec-r${round}`,
					kind: "blocking",
					acceptance_id: null,
					summary: `Security boundary finding round ${round}`,
					evidence: {
						trigger: "unauthenticated call reaches app/one.ts",
						caller_chain: ["app/one.ts"],
						violated: { kind: "security_boundary", ref: "auth-boundary" },
					},
				}],
			};
			runReservedReview(adv, verdict);
			return (await rt.submitReview("rwe-one", verdict, meta(`c-review-${round}`))) as Record<string, unknown>;
		};

		const firstRework = await submitSecurityRework(1);
		expect(firstRework.state).toBe("rework");
		expect((firstRework.serial_initiative as { halted: unknown } | undefined)?.halted).toBeNull();
		const { readTaskRecordRaw } = await import("../plugins/immune-brain/runtime/kernel/storage");
		const openFindingId = readTaskRecordRaw(repo.root, "rwe-one").record!.findings.find((f) => f.status === "open")!.id;
		await rt.resolveFinding("rwe-one", openFindingId);

		const escalatedRework = await submitSecurityRework(2);
		expect(escalatedRework.state).toBe("rework");
		expect(escalatedRework.convergence).toBeUndefined();
		expect((escalatedRework.serial_initiative as { halted: unknown } | undefined)?.halted).toMatchObject({
			reason: "review_rework",
			task_id: "rwe-one",
		});
		await rt.shutdown();
	} finally {
		rmSync(repo.root, { recursive: true, force: true });
	}
}, 60_000);
