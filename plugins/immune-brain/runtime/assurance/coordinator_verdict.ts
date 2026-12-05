import type { AssuranceProjectionResult } from "../kernel/assurance_projection";
import { anchorForEvidence } from "../kernel/refutation";
import type { FindingEvidence } from "../kernel/types";
import { GIT_OBJECT_ID } from "../kernel/validation";
import type { AssuranceHostPort, HostReviewReservation, ReviewPacketWriter } from "./host_port";
import { createInvocationRegistry } from "./invocations";
import { findingsDigest } from "./verification";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { consumedVerifierReservations, prepareReviewVerificationDispatch, snapshotDigest, type AssuranceCorrelation, type AssuranceVerdict, type ChildReviewResult, type ReviewVerificationPacket, type SnapshotDescriptor } from "./coordinator_support";

export function consumeReviewVerification(input: {
	host: AssuranceHostPort;
	dispatch: ReturnType<typeof prepareReviewVerificationDispatch>;
	root: string;
	reviewerModel: string;
	relayedResult?: string;
	failure?: "timeout";
}): { state: "pending" } | { state: "complete"; attestation: {
	contract: "assurance_kernel/review_verification_attestation/v1";
	task_id: string; snapshot_digest: string; verdict_sha256: string;
	reviewer_model: string; verifier_model: string; model_relation: "different" | "same";
	verifier_actor: string | null; result_sha256: string | null; valid: boolean; results: ReviewVerificationResult[];
	failure?: "dispatch_failed" | "receipt_mismatch" | "malformed_output" | "timeout";
} } {
	const { host, dispatch } = input;
	if (consumedVerifierReservations.has(dispatch.reservation)) throw new Error("verifier reservation already consumed");
	let observation: ReturnType<NonNullable<AssuranceHostPort["inspectVerification"]>> | undefined;
	try { observation = input.failure ? { ok: false, release: true, reason: input.failure } : host.inspectVerification?.(dispatch.reservation); } catch { /* retain all findings on host failure */ }
	if (observation && !observation.ok && !observation.release) return { state: "pending" };
	const receipt = observation?.ok ? observation.receipt : undefined;
	let second: typeof observation;
	try { second = receipt ? host.inspectVerification?.(dispatch.reservation) : undefined; } catch { /* receipt cannot be bound */ }
	const bound = receipt && second?.ok && receipt.actorId === second.receipt.actorId
		&& receipt.result === second.receipt.result && receipt.model === second.receipt.model
		&& receipt.model === dispatch.model && (input.relayedResult === undefined || input.relayedResult === receipt.result)
		&& input.reviewerModel === dispatch.reviewer_model
		&& dispatch.model_relation === (dispatch.model === input.reviewerModel ? "same" : "different");
	let parsed = parseReviewVerification(bound ? receipt.result : null, dispatch.packet, input.root);
	consumedVerifierReservations.add(dispatch.reservation);
	let releaseFailed = false;
	try { host.releaseReview(dispatch.reservation); } catch { releaseFailed = true; }
	if (releaseFailed) parsed = parseReviewVerification(null, dispatch.packet, input.root);
	return { state: "complete", attestation: { contract: "assurance_kernel/review_verification_attestation/v1",
		task_id: dispatch.packet.task_id, snapshot_digest: dispatch.packet.snapshot_digest,
		verdict_sha256: dispatch.packet.verdict_sha256, reviewer_model: dispatch.reviewer_model,
		verifier_model: dispatch.model, model_relation: dispatch.model_relation,
		verifier_actor: bound ? receipt.actorId : null,
		result_sha256: bound ? `sha256:${createHash("sha256").update(receipt.result).digest("hex")}` : null,
		valid: parsed.valid, results: parsed.results,
		...(!parsed.valid ? { failure: input.failure ?? (releaseFailed || !receipt ? "dispatch_failed" as const : !bound ? "receipt_mismatch" as const : "malformed_output" as const) } : {}) } };
}

export interface ReviewVerificationResult {
	finding_id: string;
	anchor: string;
	verdict: "kept" | "refuted";
	counter_path?: string;
}

/** Invalid verifier output is discarded in its entirety; it never weakens Review. */
export function parseReviewVerification(input: unknown, packet: ReviewVerificationPacket, root: string): { valid: boolean; results: ReviewVerificationResult[] } {
	const kept = () => ({ valid: false, results: packet.findings.map(f => ({ finding_id: f.id, anchor: f.anchor, verdict: "kept" as const })) });
	let raw: Record<string, unknown>;
	try { raw = readChildVerdict(input); } catch { return kept(); }
	if (!raw || typeof raw !== "object" || Array.isArray(raw)
		|| Object.keys(raw).some(k => !["contract", "task_id", "snapshot_digest", "verdict_sha256", "results"].includes(k))
		|| raw.contract !== "assurance_kernel/review_verification/v1" || raw.task_id !== packet.task_id
		|| raw.snapshot_digest !== packet.snapshot_digest || raw.verdict_sha256 !== packet.verdict_sha256
		|| !Array.isArray(raw.results) || raw.results.length !== packet.findings.length) return kept();
	const seen = new Set<string>();
	const results: ReviewVerificationResult[] = [];
	for (const value of raw.results) {
		if (!value || typeof value !== "object" || Array.isArray(value)) return kept();
		const item = value as Record<string, unknown>;
		const finding = packet.findings.find(f => f.id === item.finding_id && f.anchor === item.anchor);
		if (Object.keys(item).some(k => !["finding_id", "anchor", "verdict", "counter_path"].includes(k))
			|| typeof item.finding_id !== "string" || typeof item.anchor !== "string"
			|| seen.has(item.finding_id) || !finding
			|| (item.verdict !== "kept" && item.verdict !== "refuted")) return kept();
		if (item.verdict === "refuted") {
			if (typeof item.counter_path !== "string" || item.counter_path.trim().length < 30) return kept();
			const counterPath = item.counter_path;
			const citations = counterPath.match(/(?:^|[\s`('"\[])((?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.[A-Za-z0-9_-]+)(?=$|[\s`)'":,;\]#])/g) ?? [];
			const revision = packet.review_revision;
			if (!GIT_OBJECT_ID.test(revision.review_commit)) return kept();
			try {
				execFileSync("git", ["rev-parse", "--verify", `${revision.review_commit}^{commit}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
				let present = citations.some(citation => {
					const path = citation.replace(/^[\s`('"\[]+/, "");
					if (path.split("/").some(part => part === "." || part === "..")) return false;
					try { return execFileSync("git", ["cat-file", "-t", `${revision.review_commit}:${path}`], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "blob"; }
					catch { return false; }
				});
				if (!present) {
					const symbols = [...new Set(counterPath.match(/\b[A-Za-z_$][A-Za-z0-9_$]{2,}\b/g) ?? [])];
					const paths = [...new Set(finding.evidence.caller_chain.map(callerChainPath))]
						.filter(path => path.includes("/") && !path.split("/").some(part => part === "." || part === ".."));
					present = paths.some(path => {
						try {
							const source = execFileSync("git", ["show", `${revision.review_commit}:${path}`], { cwd: root, encoding: "utf8", maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
							return symbols.some(symbol => new RegExp(`\\b(?:function|class|const|let|var|interface|type|enum|def|fn|struct)\\s+${symbol.replace(/\$/g, "\\$")}\\b`).test(source));
						} catch { return false; }
					});
				}
				if (!present) return kept();
			} catch { return kept(); }
		}
		if (item.verdict === "kept" && item.counter_path !== undefined) return kept();
		seen.add(item.finding_id);
		results.push({ finding_id: item.finding_id, anchor: item.anchor, verdict: item.verdict,
			...(item.verdict === "refuted" ? { counter_path: item.counter_path as string } : {}) });
	}
	return { valid: true, results };
}

export function parseVerdictEvidence(value: unknown, index: number): FindingEvidence {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`finding ${index} evidence is required`);
	const evidence = value as Record<string, unknown>;
	if (typeof evidence.trigger !== "string" || !evidence.trigger.trim())
		throw new Error(`finding ${index} evidence.trigger must be a non-empty string`);
	const chain = evidence.caller_chain;
	if (
		!Array.isArray(chain) ||
		chain.length === 0 ||
		chain.some((entry) => typeof entry !== "string" || !entry.trim())
	)
		throw new Error(
			`finding ${index} evidence.caller_chain must be a non-empty list of paths or symbols`,
		);
	const violated = evidence.violated;
	if (!violated || typeof violated !== "object" || Array.isArray(violated))
		throw new Error(`finding ${index} evidence.violated is required`);
	const violatedRecord = violated as Record<string, unknown>;
	if (violatedRecord.kind !== "acceptance" && violatedRecord.kind !== "security_boundary")
		throw new Error(
			`finding ${index} evidence.violated.kind must be acceptance or security_boundary`,
		);
	if (typeof violatedRecord.ref !== "string" || !violatedRecord.ref.trim())
		throw new Error(`finding ${index} evidence.violated.ref must be a non-empty string`);
	return {
		trigger: evidence.trigger,
		caller_chain: chain as string[],
		violated: {
			kind: violatedRecord.kind,
			ref: violatedRecord.ref,
		},
	};
}

export function readChildVerdict(input: unknown): Record<string, unknown> {
	let raw: Record<string, unknown>;
	if (typeof input === "string") {
		// Agent transport prefixes a status line to the strict JSON verdict.
		const first = input.indexOf("{");
		const last = input.lastIndexOf("}");
		const cleaned = first >= 0 && last >= first ? input.slice(first, last + 1) : "";
		if (!cleaned) throw new Error("reviewer returned no strict JSON verdict");
		try { raw = JSON.parse(cleaned) as Record<string, unknown>; } catch { throw new Error("reviewer verdict is not valid JSON"); }
	} else if (typeof input === "object" && input !== null && !Array.isArray(input)) {
		raw = input as Record<string, unknown>;
	} else {
		throw new Error("reviewer verdict must be a JSON object");
	}
	return raw;
}

export function parseChildVerdict(input: unknown, snapshot: SnapshotDescriptor): ChildReviewResult {
	const raw = readChildVerdict(input);
	if (raw.decision !== "incomplete") return parseAssuranceVerdict(raw, snapshot);
	if (snapshot.role !== "review" || raw.role !== "review") throw new Error("incomplete is only valid for Review");
	if (raw.contract !== "assurance_kernel/assurance_verdict/v2" || raw.task_id !== snapshot.task_id || raw.snapshot_digest !== snapshotDigest(snapshot)) throw new Error("incomplete snapshot identity mismatch");
	if (typeof raw.reason !== "string" || !raw.reason.trim() || /[\r\n\u2028\u2029]/.test(raw.reason)) throw new Error("incomplete reason must be a non-empty single line");
	const paths = raw.inspected_paths;
	if (!Array.isArray(paths) || paths.some(path => typeof path !== "string" || !snapshot.dirty_files.includes(path)) || new Set(paths).size !== paths.length) throw new Error("incomplete inspected_paths must be a unique subset of changed paths");
	return { contract: "assurance_kernel/assurance_verdict/v2", role: "review", task_id: snapshot.task_id, snapshot_digest: snapshotDigest(snapshot), decision: "incomplete", inspected_paths: paths, reason: raw.reason };
}

export function parseAssuranceVerdict(input: unknown, snapshot: SnapshotDescriptor): AssuranceVerdict {
	const raw = readChildVerdict(input);
	const allowed = ["contract", "role", "task_id", "snapshot_digest", "decision", "approval", "findings"];
	const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
	if (unknown) throw new Error(`child verdict has unknown field: ${unknown}`);
	if (raw.contract !== "assurance_kernel/assurance_verdict/v2") throw new Error("assurance verdict contract is invalid");
	if (raw.role !== snapshot.role) throw new Error("child verdict role mismatch");
	if (raw.task_id !== snapshot.task_id) throw new Error("child verdict task mismatch");
	if (raw.snapshot_digest !== snapshotDigest(snapshot)) throw new Error("child verdict snapshot digest mismatch");
	if (raw.decision !== "pass" && raw.decision !== "rework") throw new Error("child verdict decision must be pass or rework");
	if (raw.decision === "pass") {
		const approval = raw.approval as Record<string, unknown> | undefined;
		const expectedKind = snapshot.role === "qa" ? "qa" : "review";
		const expectedRole = snapshot.role === "qa" ? "qa" : "reviewer";
		if (!approval || typeof approval.summary !== "string" || !approval.summary.trim()) throw new Error("pass verdict approval is invalid");
		// A Review pass must claim the paths it inspected: BR-DEC-3 converts silent
		// partial coverage into an explicit false statement. The list is checked
		// here against the reviewed change set and removed before settlement, so
		// the Kernel approval and TaskRecord never see it. QA verdicts treat the
		// field as unknown, exactly as before.
		if (snapshot.role === "review") {
			const required = snapshot.dirty_files;
			const listed = approval.inspected_paths;
			if (listed === undefined) throw new Error(`review pass verdict approval.inspected_paths is required; it must list every reviewed changed path${required.length ? `: ${required.join(", ")}` : " (none for this change set)"}`);
			if (!Array.isArray(listed) || listed.some((entry) => typeof entry !== "string" || !entry.trim())) throw new Error("review pass verdict approval.inspected_paths must be an array of repository-relative path strings");
			const seen = new Set<string>();
			for (const entry of listed as string[]) {
				if (seen.has(entry)) throw new Error(`review pass verdict approval.inspected_paths lists a duplicate path: ${entry}`);
				seen.add(entry);
			}
			const foreign = (listed as string[]).filter((entry) => !required.includes(entry));
			if (foreign.length) throw new Error(`review pass verdict approval.inspected_paths lists a path outside the reviewed change set: ${foreign.join(", ")}`);
			const missing = required.filter((entry) => !seen.has(entry));
			if (missing.length) throw new Error(`review pass verdict approval.inspected_paths omits reviewed changed paths: ${missing.join(", ")}`);
		}
		const passFindings = raw.findings === undefined ? [] : parseVerdictFindings(raw.findings as unknown[], snapshot);
		if (passFindings.some((finding) => finding.kind !== "advisory")) throw new Error("pass verdict findings must all be advisory");
		return {
			contract: "assurance_kernel/assurance_verdict/v2",
			role: snapshot.role,
			task_id: snapshot.task_id,
			snapshot_digest: snapshotDigest(snapshot),
			decision: "pass",
			approval: { kind: expectedKind, authority_role: expectedRole, summary: approval.summary },
			...(passFindings.length > 0 ? { findings: passFindings } : {}),
		};
	}
	if (!Array.isArray(raw.findings) || raw.findings.length === 0) throw new Error("rework verdict findings are invalid");
	const findings = parseVerdictFindings(raw.findings, snapshot);
	// The verdict bytes stay the Reviewer's: a Review rework that mixes in
	// advisory notes, or blocks on nothing, is rejected for resubmission and
	// never demoted, filtered or synthesized here.
	if (snapshot.role === "review") {
		const outOfDelta = outOfDeltaBlockingFindings(findings, snapshot);
		if (outOfDelta.length > 0)
			throw new Error(`review round ${snapshot.review_delta!.round} admits a blocking finding only when a caller_chain path is in the rework delta or it is a security_boundary violation; finding(s) ${outOfDelta.map((finding) => finding.id).join(", ")} are outside the delta (${(snapshot.review_delta as { delta_paths: string[] }).delta_paths.join(", ") || "no changed paths"}); resubmit each as an advisory finding on a pass verdict, or justify it with violated.kind "security_boundary"`);
		const advisory = findings.filter((finding) => finding.kind === "advisory");
		if (advisory.length > 0 || !findings.some((finding) => finding.kind === "blocking"))
			throw new Error(`review rework verdict must contain only blocking findings and at least one: ${advisory.length > 0 ? `advisory finding(s) ${advisory.map((finding) => finding.id).join(", ")} are not allowed on rework; ` : "it has no blocking finding; "}resubmit decision "pass" with approval.inspected_paths listing every reviewed changed path when nothing blocks, carrying any non-blocking notes as advisory findings`);
	}
	return { contract: "assurance_kernel/assurance_verdict/v2", role: snapshot.role, task_id: snapshot.task_id, snapshot_digest: snapshotDigest(snapshot), decision: "rework", findings };
}

/**
 * Review round 3 and later admits a blocking finding only when it touches the
 * latest rework delta or crosses a security boundary. The rule is skipped, never
 * blocking, when no delta was computed for the round.
 */
export function outOfDeltaBlockingFindings(
	findings: ReturnType<typeof parseVerdictFindings>,
	snapshot: SnapshotDescriptor,
): Array<{ id: string }> {
	const delta = snapshot.review_delta;
	if (!delta || !("delta_paths" in delta)) return [];
	const changed = new Set(delta.delta_paths);
	return findings.filter((finding) => {
		if (finding.kind !== "blocking") return false;
		const evidence = (finding as { evidence?: { violated: { kind: string }; caller_chain: string[] } }).evidence;
		if (!evidence) return false;
		if (evidence.violated.kind === "security_boundary") return false;
		return !evidence.caller_chain.some((entry) => changed.has(callerChainPath(entry)));
	});
}

/** The path component of a caller_chain entry: drops a `:line`, `#symbol` or `(` suffix. */
export function callerChainPath(entry: string): string {
	return entry.trim().replace(/^\.\//, "").split(/[:#(\s]/, 1)[0] ?? "";
}

/**
 * Parse one verdict's findings. Review findings carry evidence and derive their
 * anchor here so a capability minted for one anchor set cannot be spent on
 * another; QA findings stay identifier-only.
 */
export function parseVerdictFindings(rawFindings: unknown[], snapshot: SnapshotDescriptor) {
	return rawFindings.map((item, index) => {
		const finding = item as Record<string, unknown>;
		if (typeof finding.id !== "string" || (finding.kind !== "blocking" && finding.kind !== "advisory") || (finding.acceptance_id !== null && typeof finding.acceptance_id !== "string") || typeof finding.summary !== "string" || !finding.summary.trim()) throw new Error(`finding ${index} is invalid`);
		const id = `review-${snapshotDigest(snapshot).slice(7, 19)}-${index + 1}-${finding.id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 48)}`;
		const normalized = { id, kind: finding.kind as "blocking" | "advisory", acceptance_id: finding.acceptance_id as string | null, summary: finding.summary as string };
		if (snapshot.role !== "review")
			return { ...normalized, findings_digest: findingsDigest([normalized]) };
		// Review findings must carry evidence; the anchor is derived here so a
		// capability minted for one anchor set cannot be spent on another and
		// the reviewer can never assert the anchor directly.
		const evidence = parseVerdictEvidence(finding.evidence, index);
		// The digest that decides refutation inheritance is derived here so the
		// reviewer can never assert the anchor directly; the Kernel recomputes it
		// from the same evidence before admitting the finding.
		const anchor = anchorForEvidence(evidence);
		return {
			...normalized,
			anchor,
			evidence,
			findings_digest: findingsDigest([normalized]),
		};
	});
}

/**
 * The five snapshot fields one Review reservation binds. A reservation is only
 * reusable while all five still match the live projection; each call site adds
 * its own conditions on top of this comparison.
 */
export interface ReservationSnapshot {
	record_revision: string;
	workspace_revision: string;
	intent_revision: number;
	intent_content_hash: string;
	diff_hash: string;
}

/**
 * Field names where the reserved snapshot differs from the live projection;
 * an empty result is an exact match on all five. BR-DEC-06 keeps the five
 * fields distinct, so this compares each one instead of a merged digest.
 */
export function compareReservationSnapshot(
	snapshot: ReservationSnapshot,
	current: ReservationSnapshot,
): string[] {
	const fields: Array<keyof ReservationSnapshot> = [
		"record_revision",
		"workspace_revision",
		"intent_revision",
		"intent_content_hash",
		"diff_hash",
	];
	return fields.filter((field) => snapshot[field] !== current[field]);
}

/**
 * `advance()`'s complete Review-ready predicate: claim identity, an active task
 * still awaiting Review, and an exactly matching reservation snapshot. The
 * release-on-mismatch cleanup that follows stays with the caller, because it is
 * a side effect rather than part of this pure decision.
 */
export function reservationStillValid(
	reservation: { snapshot: ReservationSnapshot } | undefined,
	projection: AssuranceProjectionResult,
	taskId: string,
): boolean {
	if (projection.error) return false;
	if (projection.claim?.task_id !== taskId) return false;
	const current = projection.projection;
	if (current.lifecycle !== "active" || current.next_obligation !== "run_review") return false;
	if (!reservation) return false;
	return compareReservationSnapshot(reservation.snapshot, current).length === 0;
}

export interface ReviewReservation {
	taskId: string;
	operationId: string;
	correlation: AssuranceCorrelation;
	snapshot: SnapshotDescriptor;
	hostReservation: HostReviewReservation;
	reviewStartedAt: string;
	turnBudget: number;
	verificationTimeoutMs: number;
	reviewContractHash: string;
	verdictCorrectionRequired: boolean;
	/** Packets for an in-process verifier Host; removed on release. */
	evidence: ReviewPacketWriter;
}

export interface VerificationReservation {
	review: ReviewReservation;
	verdict: AssuranceVerdict;
	verdictSha256: string;
	dispatch: ReturnType<typeof prepareReviewVerificationDispatch>;
	dispatchedAt: string;
	deadline: number;
}

export const invocationRegistry = createInvocationRegistry();

export function boundedAssuranceError(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	const normalized = raw.replace(/\s+/g, " ").trim() || "unknown error";
	return normalized.length <= 300 ? normalized : `${normalized.slice(0, 299)}...`;
}
