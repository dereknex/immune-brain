import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveAssuranceAuthorization, projectAssurance } from "../plugins/immune-brain/runtime/kernel/assurance_projection";
import { completionDecision } from "../plugins/immune-brain/runtime/kernel/completion";
import { enrollCanaryTask } from "../plugins/immune-brain/runtime/kernel/enrollment";
import { createEnrollmentAuthorityRegistry, type EnrollmentCapabilityBinding } from "../plugins/immune-brain/runtime/kernel/enrollment_authority";
import { canonicalIntentHash, readTaskIntent } from "../plugins/immune-brain/runtime/kernel/intent";
import { createCanaryApplication } from "../plugins/immune-brain/runtime/kernel/canary_application";
import { createMutationAuthorityRegistry } from "../plugins/immune-brain/runtime/kernel/authority_port";
import * as kernelIndex from "../plugins/immune-brain/runtime/kernel/index";
import { preparePiCanary } from "../plugins/immune-brain/runtime/kernel/pi_canary_prepare";
import { anchorForEvidence } from "../plugins/immune-brain/runtime/kernel/refutation";
import { auditRunTerminalProofPath } from "../plugins/immune-brain/runtime/kernel/storage_paths";
import {
	commitTerminalLocked,
	readAuditTaskPair,
	readCommittedRecord,
	readTaskRecordRaw,
	readWorkspaceStateRaw,
	retryStoreFollowUps,
	revisionForContent,
	serializeWorkspace,
} from "../plugins/immune-brain/runtime/kernel/storage";
import {
	readRunRowByTask,
	updateRunRecord,
	withKernelRead,
	withKernelTransaction,
} from "../plugins/immune-brain/runtime/kernel/sqlite_store";
import { taskDeliveryIdentity, taskDiffIdentity, taskRevisionIdentity } from "../plugins/immune-brain/runtime/workspace_scope";

const TASK = "canary-projection-task";
const INTENT = {
	contract: "assurance_kernel/task_intent/v1",
	task_id: TASK,
	goal: "projection",
	acceptance: [
		{ id: "A1", assertion: "a1", verification: "true" },
		{ id: "A2", assertion: "a2", verification: "true" },
	],
	scope_hint: [
		`docs/specs/archive/${TASK}.spec.md`,
		`docs/specs/${TASK}.spec.md`,
		"plugins/immune-brain/.pi-extension",
	],
	risk: "material",
	revision: 1,
	owner: "user",
} as const;
const INTENT_HASH = canonicalIntentHash(INTENT);

function diffOf(root: string) {
	return taskDiffIdentity(root, INTENT.scope_hint);
}

/** `auditExport: "git"` opts the fixture into writing terminal audit under `.imm/audit/` (ADR 0044: default is "local"). */
function makeEnrolledRoot(options: { auditExport?: "git" } = {}): string {
	const root = mkdtempSync(join(tmpdir(), "assurance-projection-"));
	mkdirSync(join(root, "docs", "plans"), { recursive: true });
	mkdirSync(join(root, ".imm/state"), { recursive: true });
	if (options.auditExport) {
		writeFileSync(join(root, ".imm/config.json"), JSON.stringify({ contract: "immune_brain/project_config/v2", audit_export: options.auditExport }));
	}
	mkdirSync(join(root, "plugins", "immune-brain", ".pi-extension"), { recursive: true });
	execFileSync("git", ["init", "-q"], { cwd: root });
	writeFileSync(join(root, "plugins", "immune-brain", ".pi-extension", "owned.ts"), "baseline\n");
	writeFileSync(join(root, "docs", "plans", `${TASK}.intent.json`), `${JSON.stringify(INTENT, null, 2)}\n`);
	execFileSync("git", ["add", "-A"], { cwd: root });
	execFileSync("git", ["commit", "-qm", "intent"], { cwd: root });
	const registry = createEnrollmentAuthorityRegistry();
	const preparation = preparePiCanary(root, { task_id: TASK, now: "2026-08-12T10:00:00.000Z" });
	const binding: EnrollmentCapabilityBinding = {
		task_id: TASK,
		intent_path: `docs/plans/${TASK}.intent.json`,
		intent_revision: 1,
		intent_content_hash: INTENT_HASH,
		preparation_digest: preparation.digest,
		actor_id: "user",
		confirmation_ref: "c",
		nonce: "n",
	};
	enrollCanaryTask(root, {
		task_id: TASK,
		intent_path: binding.intent_path,
		intent_revision: 1,
		preparation_digest: binding.preparation_digest,
		capability: registry.issue(binding),
		capability_binding: binding,
		now: "2026-08-12T10:00:00.000Z",
	}, registry);
	return root;
}

/** Record fixtures are store writes: the run row is the single authority. */
function mutateRecord(root: string, mutate: (record: Record<string, any>) => void): void {
	const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK));
	if (!run) throw new Error("fixture run is missing");
	const record = JSON.parse(run.record_json) as Record<string, any>;
	mutate(record);
	withKernelTransaction(root, (db) => {
		updateRunRecord(db, run.run_id, run.revision, `${JSON.stringify(record, null, 2)}\n`, "2026-08-12T10:00:00.500Z");
	});
}

function freezeRecord(root: string): void {
	mutateRecord(root, (record) => {
		record.artifact_state = "frozen";
		record.intent_ref.path = `docs/plans/archive/${TASK}.intent.json`;
	});
}

function gitHeadOf(root: string): string {
	return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
}

function gitTreeOf(root: string): string {
	return execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: root, encoding: "utf8" }).trim();
}

function seedAttestation(root: string, kind: "qa" | "review" | "user", overrides: Record<string, unknown> = {}): void {
	const diff = diffOf(root).diff_hash;
	const head = gitHeadOf(root);
	mutateRecord(root, (record) => record.attestations.push({
		id: `attestation-${kind}`,
		kind,
		authority_role: kind === "review" ? "reviewer" : kind,
		task_revision: 1,
		intent_content_hash: INTENT_HASH,
		diff_hash: diff,
		actor_id: `${kind}-host`,
		summary: `${kind} approved`,
		acceptance_results: kind === "qa" ? [
			{ acceptance_id: "A1", status: "passed", summary: "A1 passed" },
			{ acceptance_id: "A2", status: "passed", summary: "A2 passed" },
		] : [],
		...(kind === "review" ? {
			review_revision: {
				contract: "assurance_kernel/review_revision_identity/v1",
				base_head: head,
				review_commit: head,
				review_tree: gitTreeOf(root),
				manifest_digest: `sha256:${"a".repeat(64)}`,
			},
		} : {}),
		...overrides,
	}));
}

function seedFinding(root: string, kind: string, id: string): void {
	mutateRecord(root, (record) => record.findings.push({
		id,
		kind,
		status: "open",
		acceptance_id: null,
		source: "kernel",
		review_round: 1,
		summary: kind,
	}));
}

function terminalize(root: string, lifecycle: "done" | "stopped"): void {
	mutateRecord(root, (record) => {
		record.lifecycle = lifecycle;
		record.artifact_state = "frozen";
		record.intent_ref.path = `docs/plans/archive/${TASK}.intent.json`;
	});
	// Settle through the same store transaction the runtime uses: the terminal
	// record, cleared owner and released claim commit together, and the audit
	// pair is exported afterwards.
	const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK))!;
	const bytes = run.record_json;
	const workspace = readWorkspaceStateRaw(root);
	commitTerminalLocked(
		root,
		TASK,
		{
			contract: "assurance_kernel/workspace_transaction/v2",
			task_id: TASK,
			expected_record_hash: revisionForContent(bytes),
			next_record_content: bytes,
			expected_workspace_hash: workspace.revision,
			next_workspace_content: serializeWorkspace({
				contract: "assurance_kernel/workspace/v1",
				current_working: null,
			}),
		},
		{
			contract: "assurance_kernel/task_tombstone/v2",
			task_id: TASK,
			lifecycle_status: "terminal",
			terminal_lifecycle: lifecycle,
			terminal_event_id: `${lifecycle}:${TASK}:fixture`,
			final_record_hash: revisionForContent(bytes),
			terminalized_at: "2026-08-12T10:00:01.000Z",
		},
	);
	// The audit export is a deterministic follow-up of the committed settlement.
	retryStoreFollowUps(root);
}

describe("kernel assurance projection v3", () => {
	test("policy changes preserve enrolled identity through freeze and mutation", async () => {
		const root = makeEnrolledRoot();
		try {
			// Emulate an old parser's routine sidecar recorded as material.
			const path = `docs/plans/${TASK}.intent.json`;
			writeFileSync(join(root, path), `${JSON.stringify({ ...INTENT, risk: "routine" }, null, 2)}\n`);
			mkdirSync(join(root, "docs/specs"), { recursive: true });
			const spec = `docs/specs/${TASK}.spec.md`;
			writeFileSync(join(root, spec), "# Bound Spec\n");
			execFileSync("git", ["add", path, spec], { cwd: root });
			const record = readTaskRecordRaw(root, TASK).record!;
			const read = () => readTaskIntent(root, TASK, path, record.intent_snapshot);
			expect(read().content_hash).toBe(record.intent_ref.content_hash);
			const declaration = join(root, ".imm/risk-floor.json");
			writeFileSync(join(root, ".git/info/exclude"), ".imm/risk-floor.json\n");
			writeFileSync(declaration, "[]");
			expect(read().content_hash).toBe(record.intent_ref.content_hash);
			const projection = await projectAssurance(root, TASK);
			expect(projection.error).toBeNull();
			expect(projection.projection.risk).toBe("critical");
			const app = createCanaryApplication(createMutationAuthorityRegistry());
			const frozen = app.execute({ root, task_id: TASK, prior_intent_token: read().token,
				operation: { op: "freeze_artifacts", actor_id: "executor" } });
			expect(frozen.record.intent_ref.content_hash).toBe(record.intent_ref.content_hash);
			const changed = app.execute({ root, task_id: TASK, prior_intent_token: read().token,
				operation: { op: "record_finding", actor_id: "executor", finding: {
					id: "policy-regression", kind: "advisory", acceptance_id: "A1", summary: "identity remains usable",
				} } });
			expect(changed.record.findings.some((finding) => finding.id === "policy-regression")).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("unowned task returns an empty correlated projection", async () => {
		const root = mkdtempSync(join(tmpdir(), "assurance-projection-empty-"));
		try {
			mkdirSync(join(root, ".imm/state"), { recursive: true });
			execFileSync("git", ["init", "-q"], { cwd: root });
			const result = await projectAssurance(root, TASK, diffOf);
			expect(result).toMatchObject({ error: null, claim: null });
			expect(result.projection).toMatchObject({ lifecycle: "", artifact_state: "", next_obligation: "none" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("missing records and mismatched claims fail closed", async () => {
		const root = makeEnrolledRoot();
		try {
			expect((await projectAssurance(root, "no-such-task", diffOf)).error).toBe(`backend claim belongs to ${TASK}, not no-such-task`);
			// A record whose identity contradicts its run row fails closed instead
			// of being projected as authority.
			const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK))!;
			const tampered = JSON.parse(run.record_json) as Record<string, unknown>;
			tampered.task_id = "other-task";
			withKernelTransaction(root, (db) => {
				db.prepare("UPDATE runs SET record_json = ? WHERE run_id = ?").run(
					`${JSON.stringify(tampered, null, 2)}\n`,
					run.run_id,
				);
			});
			expect((await projectAssurance(root, TASK, diffOf)).error).toMatch(
				/inconsistent|other-task|must match/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("exact claimless done and stopped facts remain projectable", async () => {
		for (const lifecycle of ["done", "stopped"] as const) {
			const root = makeEnrolledRoot();
			try {
				terminalize(root, lifecycle);
				// Default audit_export "local": terminal facts stay in the Kernel store, no .imm/audit export.
				const runId = withKernelRead(root, (db) => readRunRowByTask(db, TASK))!.run_id;
				expect(existsSync(join(root, auditRunTerminalProofPath(TASK, runId)))).toBe(false);
				const result = await projectAssurance(root, TASK, diffOf);
				expect(result.error).toBeNull();
				expect(result.claim).toBeNull();
				expect(result.projection).toMatchObject({ lifecycle, artifact_state: "frozen", next_obligation: "none" });
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		}
	});

	for (const source of ["committed", "imported audit"] as const) {
		for (const lifecycle of ["done", "stopped"] as const) {
			test(`${source} ${lifecycle} projects settled evidence without rebinding the current checkout`, async () => {
				const root = makeEnrolledRoot({ auditExport: "git" });
				const consumer = mkdtempSync(join(tmpdir(), "assurance-terminal-consumer-"));
				try {
					freezeRecord(root);
					seedAttestation(root, "qa");
					seedAttestation(root, "review");
					const signedDiff = diffOf(root).diff_hash;
					terminalize(root, lifecycle);
					const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK))!;
					const proofPath = auditRunTerminalProofPath(TASK, run.run_id);
					const proof = readFileSync(join(root, proofPath), "utf8");
					let checkout = root;
					if (source === "imported audit") {
						execFileSync("git", ["clone", "-q", "--local", root, consumer]);
						cpSync(join(root, ".imm/audit"), join(consumer, ".imm/audit"), { recursive: true });
						checkout = consumer;
					}
					// Neither a new absolute checkout path nor later edits reopen settled QA.
					writeFileSync(join(checkout, "plugins/immune-brain/.pi-extension/owned.ts"), "later checkout content\n");
					execFileSync("git", ["add", "plugins/immune-brain/.pi-extension/owned.ts"], { cwd: checkout });
					expect(diffOf(checkout).diff_hash).not.toBe(signedDiff);
					let liveDiffReads = 0;
					const result = await projectAssurance(checkout, TASK, () => {
						liveDiffReads += 1;
						return diffOf(checkout);
					});
					expect(result.error).toBeNull();
					expect(result.claim).toBeNull();
					expect(result.projection).toMatchObject({
						lifecycle,
						completion_ready: lifecycle === "done",
						next_obligation: "none",
						fresh_acceptance_ids: ["A1", "A2"],
						fresh_approval_kinds: ["qa", "review"],
						stale_attestation_ids: [],
					});
					expect(liveDiffReads).toBe(0);
					expect(readFileSync(join(checkout, proofPath), "utf8")).toBe(proof);
				} finally {
					rmSync(consumer, { recursive: true, force: true });
					rmSync(root, { recursive: true, force: true });
				}
			});
		}
	}

	test("a settled run projects its own evidence, never a stale flat pair", async () => {
		const root = makeEnrolledRoot();
		try {
			terminalize(root, "done");
			// A stale flat pair of this same logical task reaches the worktree: its
			// facts disagree with the settled run, and its goal is what a
			// run-blind read would answer.
			const flatDir = join(root, ".imm", "audit", TASK);
			mkdirSync(flatDir, { recursive: true });
			const staleRecord = {
				contract: "assurance_kernel/task_record/v2",
				task_id: TASK,
				intent: null,
				lifecycle_status: "terminal",
				terminal_lifecycle: "stopped",
				terminal_event_id: `stopped:${TASK}:flat`,
				finished_at: "2026-08-12T10:00:00.000Z",
				scope: [],
				evidence: { git_base_commit: "a".repeat(40), git_head_commit: "b".repeat(40) },
			};
			const staleBytes = `${JSON.stringify(staleRecord, null, 2)}\n`;
			writeFileSync(join(flatDir, "task-record.json"), staleBytes);
			writeFileSync(
				join(flatDir, "terminal-proof.json"),
				`${JSON.stringify(
					{
						contract: "assurance_kernel/task_tombstone/v2",
						task_id: TASK,
						lifecycle_status: "terminal",
						terminal_lifecycle: "stopped",
						terminal_event_id: `stopped:${TASK}:flat`,
						final_record_hash: revisionForContent(staleBytes),
						terminalized_at: "2026-08-12T10:00:00.000Z",
					},
					null,
					2,
				)}\n`,
			);
			const run = withKernelRead(root, (db) => readRunRowByTask(db, TASK))!;
			const result = await projectAssurance(root, TASK, diffOf);
			// The settled run's own evidence projects; the flat pair is not consulted.
			expect(result.error).toBeNull();
			expect(result.projection).toMatchObject({
				lifecycle: "done",
				artifact_state: "frozen",
				next_obligation: "none",
				run_id: run.run_id,
			});
			const committed = readCommittedRecord(root, TASK);
			expect(committed).not.toBeNull();
			expect(result.projection.record_revision).toBe(committed!.revision);
			expect(result.projection.record_revision).not.toBe(revisionForContent(staleBytes));
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("incomplete or contradictory terminal proof fails closed", async () => {
		const root = makeEnrolledRoot();
		try {
			// Removing the run removes the claim and the record together.
			withKernelTransaction(root, (db) => {
				db.prepare("DELETE FROM runs WHERE task_id = ?").run(TASK);
			});
			expect((await projectAssurance(root, TASK, diffOf)).error).toMatch(
				/without a backend claim|not active/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}

		// A tampered *export* is refused as evidence while the committed terminal
		// facts keep projecting: the export is retryable output, not authority.
		const contradictory = makeEnrolledRoot({ auditExport: "git" });
		try {
			terminalize(contradictory, "done");
			const runId = withKernelRead(contradictory, (db) => readRunRowByTask(db, TASK))!.run_id;
			const path = join(contradictory, auditRunTerminalProofPath(TASK, runId));
			const tombstone = JSON.parse(readFileSync(path, "utf8"));
			tombstone.final_record_hash = `sha256:${"f".repeat(64)}`;
			writeFileSync(path, `${JSON.stringify(tombstone, null, 2)}\n`);
			expect(() => readAuditTaskPair(contradictory, TASK)).toThrow(
				/terminal audit proof does not match its task record/,
			);
			const projected = await projectAssurance(contradictory, TASK, diffOf);
			expect(projected.error).toBeNull();
			expect(projected.projection).toMatchObject({ lifecycle: "done", artifact_state: "frozen" });
		} finally {
			rmSync(contradictory, { recursive: true, force: true });
		}

		// Corrupted committed proof facts still fail closed.
		const corrupted = makeEnrolledRoot();
		try {
			terminalize(corrupted, "done");
			withKernelTransaction(corrupted, (db) => {
				db.prepare("UPDATE runs SET terminal_proof_json = NULL WHERE task_id = ?").run(TASK);
			});
			expect((await projectAssurance(corrupted, TASK, diffOf)).error).not.toBeNull();
		} finally {
			rmSync(corrupted, { recursive: true, force: true });
		}
	});

	test("attestation freshness and obligations come from one correlation", async () => {
		const root = makeEnrolledRoot();
		try {
			freezeRecord(root);
			seedAttestation(root, "qa", { intent_content_hash: `sha256:${"f".repeat(64)}`, id: "stale-qa" });
			let result = await projectAssurance(root, TASK, diffOf);
			expect(result.projection).toMatchObject({
				fresh_acceptance_ids: [],
				missing_acceptance_ids: ["A1", "A2"],
				stale_attestation_ids: ["stale-qa"],
				next_obligation: "run_qa",
			});
			seedAttestation(root, "qa");
			result = await projectAssurance(root, TASK, diffOf);
			expect(result.projection.fresh_acceptance_ids).toEqual(["A1", "A2"]);
			expect(result.projection.fresh_approval_kinds).toEqual(["qa"]);
			expect(result.projection.next_obligation).toBe("run_review");
			seedAttestation(root, "review");
			result = await projectAssurance(root, TASK, diffOf);
			expect(result.projection).toMatchObject({ completion_ready: true, next_obligation: "complete" });
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("open findings are projected as blockers before assurance work", async () => {
		const root = makeEnrolledRoot();
		try {
			freezeRecord(root);
			seedFinding(root, "blocking", "blocking-1");
			seedFinding(root, "unresolved_user_decision", "decision-1");
			seedFinding(root, "replan_required", "replan-1");
			const projection = (await projectAssurance(root, TASK, diffOf)).projection;
			expect(projection.blocking_finding_ids).toEqual(["blocking-1"]);
			expect(projection.unresolved_user_decision_ids).toEqual(["decision-1"]);
			expect(projection.replan_required_ids).toEqual(["replan-1"]);
			expect(projection.next_obligation).toBe("resolve_user_decision");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a refuted finding blocks again once its counterevidence goes stale", async () => {
		const root = makeEnrolledRoot();
		try {
			freezeRecord(root);
			seedAttestation(root, "qa", { id: "qa-live" });
			const refutedEvidence = {
				trigger: "the claim's call chain was exercised by the descriptor",
				caller_chain: ["runtime/kernel/completion.ts"],
				violated: { kind: "acceptance", ref: "A1" },
			};
			mutateRecord(root, (record) =>
				record.findings.push({
					id: "refuted-1",
					kind: "blocking",
					status: "refuted",
					acceptance_id: "A1",
					source: "review",
					review_round: 1,
					summary: "already refuted with executable evidence",
					anchor: anchorForEvidence(refutedEvidence as never),
					evidence: refutedEvidence,
					counterevidence: { attestation_id: "qa-live", acceptance_id: "A1" },
				}),
			);
			// A live refutation neither blocks completion nor appears in the
			// blocking set; inferred liveness comes from the fresh attestation.
			let projection = (await projectAssurance(root, TASK, diffOf)).projection;
			expect(projection.blocking_finding_ids).toEqual([]);
			expect(projection.next_obligation).toBe("run_review");
			// The caller's current intent hash is part of the same identity
			// `freshAttestations` filters on: a drifted on-disk intent puts the
			// bound attestation outside that set and revives the gate.
			const record = JSON.parse(
				withKernelRead(root, (db) => readRunRowByTask(db, TASK))!.record_json,
			) as Record<string, unknown>;
			const drifted = completionDecision(record.intent_snapshot, record, diffOf(root).diff_hash, `sha256:${"f".repeat(64)}`);
			expect(drifted.blocking_finding_ids).toEqual(["refuted-1"]);
			// A changed diff identity leaves the bound attestation stale, so the
			// derived refutation loses force and the finding blocks again.
			writeFileSync(join(root, "plugins", "immune-brain", ".pi-extension", "owned.ts"), "changed\n");
			execFileSync("git", ["add", "-A"], { cwd: root });
			projection = (await projectAssurance(root, TASK, diffOf)).projection;
			expect(projection.blocking_finding_ids).toEqual(["refuted-1"]);
			expect(projection.stale_attestation_ids).toEqual(["qa-live"]);
			expect(projection.next_obligation).toBe("resolve_findings");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("authorization readiness is derived only from unresolved user decisions", () => {
		expect(deriveAssuranceAuthorization({ next_obligation: "complete", open_user_decision_count: 0 })).toEqual({ state: "none", blocked: null });
		expect(deriveAssuranceAuthorization({ next_obligation: "resolve_user_decision", open_user_decision_count: 1 })).toEqual({ state: "resolve_user_decision", blocked: null });
		expect(deriveAssuranceAuthorization({ next_obligation: "resolve_user_decision", open_user_decision_count: 2 })).toEqual({
			state: "none",
			blocked: "resolve-user-decision requires exactly one open user decision; found 2",
		});
		expect(deriveAssuranceAuthorization({ next_obligation: "run_review", open_user_decision_count: 0 })).toEqual({ state: "none", blocked: null });
	});

	test("host-only assurance projection is absent from the public Kernel index", async () => {
		const index = await import("../plugins/immune-brain/runtime/kernel/index");
		expect((index as Record<string, unknown>).projectAssurance).toBeUndefined();
		expect((index as Record<string, unknown>).deriveAssuranceAuthorization).toBeUndefined();
		expect("projectTask" in kernelIndex).toBe(true);
	});
});

describe("dynamic changed-path review gate", () => {
	const TIER_TASK = "tier-review-gate";
	const TIER_SCOPE = [
		`docs/plans/archive/${TIER_TASK}.intent.json`,
		`docs/plans/${TIER_TASK}.intent.json`,
		`docs/specs/archive/${TIER_TASK}.spec.md`,
		"docs/specs/other.md",
		`docs/specs/${TIER_TASK}.spec.md`,
		"src/app.ts",
	];
	const TIER_INTENT = {
		contract: "assurance_kernel/task_intent/v1",
		task_id: TIER_TASK,
		goal: "tier",
		acceptance: [{ id: "A1", assertion: "a1", verification: "true" }],
		scope_hint: TIER_SCOPE,
		risk: "routine",
		revision: 1,
		owner: "user",
	} as const;
	const TIER_HASH = canonicalIntentHash(TIER_INTENT);

	function tierDiff(root: string) {
		return taskDiffIdentity(root, TIER_SCOPE);
	}

	function enrollTier(): string {
		const root = mkdtempSync(join(tmpdir(), "tier-review-gate-"));
		mkdirSync(join(root, "docs", "plans", "archive"), { recursive: true });
		mkdirSync(join(root, "docs", "specs", "archive"), { recursive: true });
		mkdirSync(join(root, ".imm/state"), { recursive: true });
		mkdirSync(join(root, "src"), { recursive: true });
		execFileSync("git", ["init", "-q"], { cwd: root });
		writeFileSync(join(root, "src", "app.ts"), "export const value = 1;\n");
		writeFileSync(join(root, "docs", "specs", `${TIER_TASK}.spec.md`), "# spec\n");
		writeFileSync(join(root, "docs", "specs", "archive", `${TIER_TASK}.spec.md`), "# spec\n");
		writeFileSync(join(root, "docs", "specs", "other.md"), "# other\n");
		// The project declares the floor; a changed path under docs/specs raises the task.
		writeFileSync(join(root, ".imm", "risk-floor.json"), readFileSync(join(process.cwd(), ".imm", "risk-floor.json"), "utf8"));
		writeFileSync(join(root, "docs", "plans", `${TIER_TASK}.intent.json`), `${JSON.stringify(TIER_INTENT, null, 2)}\n`);
		writeFileSync(join(root, "docs", "plans", "archive", `${TIER_TASK}.intent.json`), `${JSON.stringify(TIER_INTENT, null, 2)}\n`);
		execFileSync("git", ["add", "-A"], { cwd: root });
		execFileSync("git", ["commit", "-qm", "intent"], { cwd: root });
		const registry = createEnrollmentAuthorityRegistry();
		const preparation = preparePiCanary(root, { task_id: TIER_TASK, now: "2026-08-12T10:00:00.000Z" });
		const binding: EnrollmentCapabilityBinding = {
			task_id: TIER_TASK,
			intent_path: `docs/plans/${TIER_TASK}.intent.json`,
			intent_revision: 1,
			intent_content_hash: TIER_HASH,
			preparation_digest: preparation.digest,
			actor_id: "user",
			confirmation_ref: "c",
			nonce: "n",
		};
		enrollCanaryTask(root, {
			task_id: TIER_TASK,
			intent_path: binding.intent_path,
			intent_revision: 1,
			preparation_digest: binding.preparation_digest,
			capability: registry.issue(binding),
			capability_binding: binding,
			now: "2026-08-12T10:00:00.000Z",
		}, registry);
		return root;
	}

	function mutateTier(root: string, mutate: (record: Record<string, any>) => void): void {
		const run = withKernelRead(root, (db) => readRunRowByTask(db, TIER_TASK));
		if (!run) throw new Error("tier fixture run is missing");
		const record = JSON.parse(run.record_json) as Record<string, any>;
		mutate(record);
		withKernelTransaction(root, (db) => {
			updateRunRecord(db, run.run_id, run.revision, `${JSON.stringify(record, null, 2)}\n`, "2026-08-12T10:00:00.500Z");
		});
	}

	function freezeTier(root: string): void {
		mutateTier(root, (record) => {
			record.artifact_state = "frozen";
			record.intent_ref.path = `docs/plans/archive/${TIER_TASK}.intent.json`;
		});
	}

	function seedTierQa(root: string): void {
		const diff = tierDiff(root).diff_hash;
		mutateTier(root, (record) => record.attestations.push({
			id: `attestation-qa-${diff.slice(-8)}`,
			kind: "qa",
			authority_role: "qa",
			task_revision: 1,
			intent_content_hash: TIER_HASH,
			diff_hash: diff,
			actor_id: "qa-host",
			summary: "qa approved",
			acceptance_results: [{ acceptance_id: "A1", status: "passed", summary: "A1 passed" }],
		}));
	}

	function stage(root: string, relative: string, content: string): void {
		writeFileSync(join(root, relative), content);
		execFileSync("git", ["add", "--", relative], { cwd: root });
	}

	test("routine-path-only work completes after QA without Review", async () => {
		const root = enrollTier();
		try {
			stage(root, "src/app.ts", "export const value = 2;\n");
			stage(root, `docs/specs/${TIER_TASK}.spec.md`, "# spec updated\n");
			freezeTier(root);
			seedTierQa(root);
			const projection = (await projectAssurance(root, TIER_TASK, tierDiff)).projection;
			expect(projection.risk).toBe("routine");
			expect(projection.next_obligation).toBe("complete");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a listed path raises Review even when declared risk is routine", async () => {
		const root = enrollTier();
		try {
			stage(root, "docs/specs/other.md", "# other changed\n");
			freezeTier(root);
			seedTierQa(root);
			const projection = (await projectAssurance(root, TIER_TASK, tierDiff)).projection;
			expect(projection.risk).toBe("material");
			expect(projection.next_obligation).toBe("run_review");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("mid-lifecycle listed path invalidates QA and raises Review before completion", async () => {
		const root = enrollTier();
		try {
			stage(root, "src/app.ts", "export const value = 2;\n");
			freezeTier(root);
			seedTierQa(root);
			let projection = (await projectAssurance(root, TIER_TASK, tierDiff)).projection;
			expect(projection.risk).toBe("routine");
			expect(projection.next_obligation).toBe("complete");
			stage(root, "docs/specs/other.md", "# other changed\n");
			projection = (await projectAssurance(root, TIER_TASK, tierDiff)).projection;
			expect(projection.risk).toBe("material");
			expect(projection.next_obligation).toBe("run_qa");
			expect(projection.stale_attestation_ids.length).toBeGreaterThan(0);
			seedTierQa(root);
			projection = (await projectAssurance(root, TIER_TASK, tierDiff)).projection;
			expect(projection.risk).toBe("material");
			expect(projection.next_obligation).toBe("run_review");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("shared delivery identity selector (deepen-authority-seams D2)", () => {
	test("a v4 record with git_base_head yields the revision-family identity", () => {
		const root = makeEnrolledRoot();
		try {
			const record = readTaskRecordRaw(root, TASK).record;
			if (!record) throw new Error("fixture TaskRecord did not parse");
			expect(taskDeliveryIdentity(root, record)).toEqual(
				taskRevisionIdentity(root, INTENT.scope_hint, record.git_base_head, TASK),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a pre-v4 record yields the index-family identity", () => {
		const root = makeEnrolledRoot();
		try {
			const record = readTaskRecordRaw(root, TASK).record;
			if (!record) throw new Error("fixture TaskRecord did not parse");
			const { git_base_head: _base, ...rest } = record;
			const preV4 = { ...rest, contract: "assurance_kernel/task_record/v3" };
			expect(taskDeliveryIdentity(root, preV4)).toEqual(
				taskDiffIdentity(root, INTENT.scope_hint),
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a v4 record without git_base_head throws", () => {
		const root = makeEnrolledRoot();
		try {
			const record = readTaskRecordRaw(root, TASK).record;
			if (!record) throw new Error("fixture TaskRecord did not parse");
			expect(() => taskDeliveryIdentity(root, { ...record, git_base_head: undefined })).toThrow(
				/TaskRecord v4 is missing git_base_head/,
			);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("projectAssurance uses the shared selector when no provider is supplied; a supplied provider overrides it", async () => {
		const root = makeEnrolledRoot();
		try {
			const record = readTaskRecordRaw(root, TASK).record;
			if (!record) throw new Error("fixture TaskRecord did not parse");
			const shared = await projectAssurance(root, TASK);
			expect(shared.error).toBeNull();
			expect(shared.projection.diff_hash).toBe(taskDeliveryIdentity(root, record).diff_hash);
			const overrideHash = `sha256:${"e".repeat(64)}`;
			const overridden = await projectAssurance(root, TASK, () => ({
				diff_hash: overrideHash,
				changed_paths: [] as const,
			}));
			expect(overridden.projection.diff_hash).toBe(overrideHash);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
