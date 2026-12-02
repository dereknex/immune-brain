/**
 * Committed-audit reader and CLI stats projection for `imm-kernel stats`.
 *
 * Reads the terminal audit pairs (`task-record.json` + `terminal-proof.json`) that one project committed at HEAD,
 * through the Kernel's `readAuditTaskPair`, plus local SQLite runs via `readLocalSqliteAuditRuns`,
 * and reduces each pair to raw lifecycle and review counts.
 *
 *   source   = `.imm/audit/**` of the HEAD commit, exported with `git archive` into a fresh temporary directory,
 *              plus local SQLite terminal runs when absent from `.imm/audit/`;
 *              neither `.imm/state/` active records nor the authority write path are mutated
 *   pair     = flat `<task>/` or run-scoped `<task>/run-<id>/`; each goes through `readAuditTaskPair`
 *   skipped  = counted by reason (`incomplete`, `proof_mismatch`, `invalid`, `no_terminal_time`), never guessed at
 *   counts   = raw per-run facts; a field the record's schema cannot carry is `null`, never 0
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAuditTaskPair, readLocalSqliteAuditRuns } from "./kernel/storage.ts";

export type AuditSkipReason = "incomplete" | "proof_mismatch" | "invalid" | "no_terminal_time";
export const SKIP_REASONS: AuditSkipReason[] = ["incomplete", "proof_mismatch", "invalid", "no_terminal_time"];

export type AuditSchema = "v2" | "v3" | "v4";

export type ReviewFinding = {
	id: string;
	acceptanceId: string;
	/** The record's `acceptance_id` exactly, null when the finding carries none (`acceptanceId` renders that as ""). */
	acceptanceKey: string | null;
	/** The `review_round` the record stamped on the finding; null when the schema carries none. */
	round: number | null;
	summary: string;
};

export type AuditRun = {
	/** `<task>` for a flat pair, `<task>/run-<id>` for a run-scoped pair. */
	path: string;
	taskId: string;
	lifecycle: "done" | "stopped";
	schema: AuditSchema;
	terminalizedAt: string;
	terminalizedMs: number;
	qaPass: number;
	qaExecutionFailures: number;
	reviewRework: number;
	reviewPass: number;
	/** `<source>/<status>` → finding count. */
	findings: Map<string, number>;
	/** Findings with `source: "review"`, in record order. */
	reviewFindings: ReviewFinding[];
	/** One entry per review rework event: the `review_round_<n>` it names, else its 1-based position. */
	reworkRounds: number[];
	/** null when the schema's history vocabulary has no such event. */
	compatibleRevisions: number | null;
	breakingRevisions: number;
	authorizedRework: number | null;
	stops: number;
	intentBindings: number;
	diffBindings: number;
};

export type CommittedAudit = {
	projectRoot: string;
	head: string;
	runs: AuditRun[];
	skipped: Record<AuditSkipReason, number>;
};

type Attestation = { kind?: string; intent_content_hash?: string; diff_hash?: string };
type HistoryEntry = { type?: string; reason?: string; authority?: { authority_kind?: string } };
type Finding = {
	id?: string;
	source?: string;
	status?: string;
	acceptance_id?: string;
	review_round?: number;
	summary?: string;
};
type AnyRecord = {
	contract: string;
	approvals?: Attestation[];
	attestations?: Attestation[];
	findings: Finding[];
	history: HistoryEntry[];
};

export class AuditUsageError extends Error {}

function git(root: string, args: string[]): string {
	return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Resolve the project root's HEAD commit; throws `AuditUsageError` unless the root is a Git work tree top level. */
function resolveHead(root: string): string {
	try {
		if (git(root, ["rev-parse", "--is-inside-work-tree"]) !== "true") throw new Error("not a work tree");
		if (git(root, ["rev-parse", "--show-prefix"]) !== "") throw new Error("not the work tree root");
		return git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
	} catch {
		throw new AuditUsageError(
			`usage error: --audit ${root} must be the root of a Git work tree with a HEAD commit`,
		);
	}
}

function schemaOf(contract: string): AuditSchema {
	if (contract.endsWith("/v2")) return "v2";
	return contract.endsWith("/v3") ? "v3" : "v4";
}

function skipReason(err: unknown): AuditSkipReason {
	const message = err instanceof Error ? err.message : "";
	if (
		message.includes("terminal audit pair is incomplete") ||
		message.includes("without a committed terminal proof")
	)
		return "incomplete";
	if (
		message.includes("terminal audit proof does not match its task record") ||
		message.includes("settled run proof does not match its task record")
	)
		return "proof_mismatch";
	return "invalid";
}

function count<T>(items: T[], pred: (item: T) => boolean): number {
	return items.filter(pred).length;
}

function toRun(path: string, taskId: string, pair: {
	recordRevision: string;
	record: NonNullable<ReturnType<typeof readAuditTaskPair>>["record"];
	proof: NonNullable<ReturnType<typeof readAuditTaskPair>>["proof"];
}): AuditRun | null {
	const terminalizedMs = Date.parse(pair.proof.terminalized_at);
	if (!Number.isFinite(terminalizedMs)) return null;
	const record = pair.record as unknown as AnyRecord;
	const schema = schemaOf(record.contract);
	const attestations = (schema === "v2" ? record.approvals : record.attestations) ?? [];
	const history = record.history;
	const findings = new Map<string, number>();
	for (const f of record.findings) {
		const key = `${f.source}/${f.status}`;
		findings.set(key, (findings.get(key) ?? 0) + 1);
	}
	const events = (type: string) => count(history, (h) => h.type === type);
	const reviewFindings = record.findings
		.filter((f) => f.source === "review")
		.map((f) => ({
			id: String(f.id ?? ""),
			acceptanceId: String(f.acceptance_id ?? ""),
			acceptanceKey: typeof f.acceptance_id === "string" ? f.acceptance_id : null,
			round: typeof f.review_round === "number" ? f.review_round : null,
			summary: String(f.summary ?? ""),
		}));
	const reworkRounds = history
		.filter((h) => h.type === "request_rework" && h.authority?.authority_kind === "review")
		.map((h, i) => Number(/^review_round_(\d+)/.exec(h.reason ?? "")?.[1] ?? i + 1));
	return {
		path,
		taskId,
		lifecycle: pair.proof.terminal_lifecycle as "done" | "stopped",
		schema,
		terminalizedAt: pair.proof.terminalized_at,
		terminalizedMs,
		qaPass: count(attestations, (a) => a.kind === "qa"),
		qaExecutionFailures: count(record.findings, (f) => f.source === "execution"),
		reviewRework: reworkRounds.length,
		reviewPass: count(attestations, (a) => a.kind === "review"),
		findings,
		reviewFindings,
		reworkRounds,
		compatibleRevisions: schema === "v2" ? null : events("revise_intent"),
		breakingRevisions: events("approve_breaking_intent_revision"),
		authorizedRework: schema === "v2" ? null : events("authorize_rework"),
		stops: events("stop"),
		intentBindings: new Set(attestations.map((a) => a.intent_content_hash)).size,
		diffBindings: new Set(attestations.map((a) => a.diff_hash)).size,
	};
}

function subdirs(dir: string): string[] {
	return readdirSync(dir).filter((name) => statSync(join(dir, name)).isDirectory());
}

/** Read every committed terminal pair of `projectRoot` at HEAD, plus local SQLite runs when absent from `.imm/audit/`. The temporary export is removed on success and failure. */
export function readCommittedAudit(projectRoot: string): CommittedAudit {
	const head = resolveHead(projectRoot);
	const out: CommittedAudit = {
		projectRoot,
		head,
		runs: [],
		skipped: { incomplete: 0, proof_mismatch: 0, invalid: 0, no_terminal_time: 0 },
	};
	const seen = new Set<string>();

	if (git(projectRoot, ["ls-tree", "--name-only", head, "--", ".imm/audit"]) !== "") {
		const tmp = mkdtempSync(join(tmpdir(), "revisit-audit-"));
		try {
			const tar = join(tmp, "audit.tar");
			const exported = join(tmp, "export");
			git(projectRoot, ["archive", "--format=tar", "-o", tar, head, "--", ".imm/audit"]);
			mkdirSync(exported);
			execFileSync("tar", ["-xf", tar, "-C", exported], { stdio: "ignore" });
			const auditDir = join(exported, ".imm", "audit");
			if (existsSync(auditDir)) {
				const read = (taskId: string, runId?: string) => {
					const path = runId ? `${taskId}/${runId}` : taskId;
					seen.add(path);
					try {
						const pair = readAuditTaskPair(exported, taskId, runId);
						const run = pair ? toRun(path, taskId, pair) : null;
						if (run) out.runs.push(run);
						else out.skipped[pair ? "no_terminal_time" : "incomplete"] += 1;
					} catch (err) {
						out.skipped[skipReason(err)] += 1;
					}
				};
				for (const taskId of subdirs(auditDir)) {
					const taskDir = join(auditDir, taskId);
					const runs = subdirs(taskDir).filter((name) => name.startsWith("run-"));
					for (const runId of runs) read(taskId, runId);
					const flat = ["task-record.json", "terminal-proof.json"].some((name) => existsSync(join(taskDir, name)));
					// A lone run directory shadows flat files in `readAuditTaskPair`, so such a flat pair cannot be read unambiguously.
					if (flat && runs.length === 1) out.skipped.invalid += 1;
					else if (flat || runs.length === 0) read(taskId);
				}
			}
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	}

	// Read-only SQLite fallback for `audit_export: "local"` terminal runs not committed under `.imm/audit/`.
	for (const entry of readLocalSqliteAuditRuns(projectRoot)) {
		const path = `${entry.task_id}/${entry.run_id}`;
		if (seen.has(path) || seen.has(entry.task_id)) continue;
		seen.add(path);
		if (!entry.ok) {
			out.skipped[skipReason(new Error(entry.error))] += 1;
			continue;
		}
		const run = toRun(path, entry.task_id, {
			recordRevision: entry.recordRevision,
			record: entry.record,
			proof: entry.proof,
		});
		if (run) out.runs.push(run);
		else out.skipped.no_terminal_time += 1;
	}
	return out;
}

/** CLI runner for `imm-kernel stats [--json]`: projects committed `.imm/audit/` and local SQLite terminal metrics. */
export function runStatsCli(args: string[], root: string): {
	stdout: string;
	stderr: string;
	returncode: number;
} {
	if (!args.every((arg) => arg === "--json")) {
		return {
			stdout: "",
			stderr: "usage: imm-kernel stats [--json]\n",
			returncode: 2,
		};
	}
	const json = args.includes("--json");
	try {
		const audit = readCommittedAudit(root);
		const done = audit.runs.filter((run) => run.lifecycle === "done").length;
		const stopped = audit.runs.filter((run) => run.lifecycle === "stopped").length;
		if (json) {
			return {
				stdout: `${JSON.stringify({
					contract: "assurance_kernel/audit_stats/v1",
					project_root: audit.projectRoot,
					head: audit.head,
					total_runs: audit.runs.length,
					done,
					stopped,
					skipped: audit.skipped,
					runs: audit.runs.map((run) => ({
						path: run.path,
						task_id: run.taskId,
						lifecycle: run.lifecycle,
						schema: run.schema,
						terminalized_at: run.terminalizedAt,
						qa_pass: run.qaPass,
						qa_execution_failures: run.qaExecutionFailures,
						review_rework: run.reviewRework,
						review_pass: run.reviewPass,
						findings: Object.fromEntries(run.findings),
					})),
				}, null, 2)}\n`,
				stderr: "",
				returncode: 0,
			};
		}
		return {
			stdout: `Audit stats (${audit.head.slice(0, 8)}): ${audit.runs.length} runs (${done} done, ${stopped} stopped)\n`,
			stderr: "",
			returncode: 0,
		};
	} catch (error) {
		if (error instanceof AuditUsageError) {
			return { stdout: "", stderr: `${error.message}\n`, returncode: 2 };
		}
		return {
			stdout: "",
			stderr: `audit_stats_failed: ${error instanceof Error ? error.message : String(error)}\n`,
			returncode: 1,
		};
	}
}
