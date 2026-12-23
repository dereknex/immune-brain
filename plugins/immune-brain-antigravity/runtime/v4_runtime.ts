/**
 * Immune-Brain v4-only shipped CLI runtime.
 *
 * This module is the SINGLE shipped CLI entrypoint (`imm-kernel`) after v12 CLI consolidation.
 * It exposes:
 *   - `imm-kernel intent author|validate` (host-neutral TaskIntent drafts)
 *   - `imm-kernel status --json` (read-only TaskRecord status)
 *   - `imm-kernel inspect --json` (read-only Inspect Projection)
 *   - `imm-kernel routing-status --json` (strict Git-owned route projection)
 *   - `imm-kernel session <verb> ...` (Supervised Session Port surface)
 *   - `imm-kernel tracker <verb> ...` (opt-in, one-way GitHub Issue projection)
 *   - `imm-kernel stats [--json]` (committed `.imm/audit/` and local SQLite terminal metrics)
 *   - `imm-kernel audit --legacy` (explicit read-only legacy audit)
 *   - `imm-kernel migrate` / `config` / `approve`
 *
 * Legacy top-level wrappers (`imm-plan`, `imm-session`, `imm-tracker`,
 * `imm-pr-diag`) and `plan_core.ts` are retired.
 */
import { fileURLToPath } from "node:url";
import process from "node:process";
import { runKernelApproveCommand, runKernelCommand, runKernelGrantWorktreeCommand, runKernelReleaseCommand } from "./commands/kernel";
import { resolveConfig } from "./config/layered_config.ts";
import {
	inspectRoutingPolicy,
	type RoutingPolicyProjection,
} from "./managed_task_routing_policy";
import { runGithubTrackerCli } from "./github_issue_tracker";

function jsonOutput(payload: unknown): string {
	return `${JSON.stringify(payload, null, 2)}\n`;
}

function unavailableRoutingProjection(): RoutingPolicyProjection {
	return {
		policy_status: "invalid",
		route: null,
		worktree_sha256: null,
		index_sha256: null,
		ownership: "unavailable",
		reason_code: "policy_read_unavailable",
	};
}

async function runKernelCli(args: string[], root: string): Promise<{
	stdout: string;
	stderr: string;
	returncode: number;
}> {
	// Only the retained kernel surface is reachable: intent author/validate,
	// status --json, and the explicit audit command. All other kernel
	// subcommands (readiness, journal, migrate) are retired.
	const sub = args[0] ?? "";
	const tail = args.slice(1);
	const asksHelp = tail.includes("--help") || tail.includes("-h");
	if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
		return {
			stdout: `${rootHelp()}\n`,
			stderr: "",
			returncode: 0,
		};
	}
	// The canonical author shape is discoverable before any error probing: a
	// caller who does not know the destination/stdin/file contract reads it here
	// instead of discovering it through a failed call.
	if (sub === "intent" && (args[1] === "--help" || args[1] === "-h" || args[1] === "help" || args[1] === undefined || asksHelp))
		return {
			stdout: `${intentAuthorHelp()}\n`,
			stderr: "",
			returncode: 0,
		};
	if (asksHelp && subcommandHelp(sub) !== null) {
		return {
			stdout: `${subcommandHelp(sub)}\n`,
			stderr: "",
			returncode: 0,
		};
	}
	// The explicit claimless storage-layout migration is reachable here: a
	// worktree still on the retired file store has no other entry point, and
	// every mutating subcommand stays fail-closed behind it.
	if (sub === "config" && args.includes("--json") && args.slice(1).every((arg) => arg === "--json")) {
		const config = resolveConfig(root);
		return { stdout: `${JSON.stringify(config, null, 2)}\n`, stderr: "", returncode: config.diagnostics.some((d) => d.severity === "error") ? 1 : 0 };
	}
	if (sub === "config" && args[1] === "migrate") {
		if (!args.slice(2).every((arg) => arg === "--write"))
			return { stdout: "", stderr: "usage: imm-kernel config migrate [--write]\n", returncode: 2 };
		const { migrateConfig } = await import("./config/migrate");
		try {
			const report = migrateConfig(root, { write: args.includes("--write") });
			return { stdout: `${JSON.stringify(report, null, 2)}\n`, stderr: report.written ? "" : "dry run: review the after objects, then rerun with --write\n", returncode: 0 };
		} catch (error) {
			return { stdout: "", stderr: `config migrate: ${(error as Error).message}\n`, returncode: 1 };
		}
	}
	if (sub === "migrate") return runKernelCommand(args, root);
	if (sub === "intent") return runKernelCommand(args, root);
	if (sub === "status" && args.includes("--json")) return runKernelCommand(args, root);
	if (sub === "inspect" && args.includes("--json")) return runKernelCommand(args, root);
	// Opt-in external approval seam (ADR 0043 Slice 2); fails closed unless
	// v2 `external_approval: true`. Managed/Agent sessions never call it.
	if (sub === "approve") return runKernelApproveCommand(args, root);
	// The user's Host-independent exit (ADR 0045); refuses agent sessions.
	if (sub === "release") return runKernelReleaseCommand(args.slice(1), root);
	// Host-only worktree-level unattended sandbox delegation lease.
	if (sub === "grant-worktree") return runKernelGrantWorktreeCommand(args.slice(1), root);
	if (sub === "audit") {
		// Explicit read-only legacy audit: bounded, no symlink, deterministic
		// redacted projection. Never writes journal or workflow state.
		const { projectLegacyAudit } = await import("./kernel/legacy_audit");
		try {
			const projection = projectLegacyAudit(root);
			return {
				stdout: `${JSON.stringify(projection, null, 2)}\n`,
				stderr: "",
				returncode: 0,
			};
		} catch (error) {
			return {
				stdout: "",
				stderr: `legacy_audit_rejected: ${error instanceof Error ? error.message : String(error)}\n`,
				returncode: 1,
			};
		}
	}
	if (sub === "routing-status" && args.slice(1).length === 1 && args[1] === "--json") {
		let projection: RoutingPolicyProjection;
		try {
			projection = inspectRoutingPolicy(root);
		} catch {
			projection = unavailableRoutingProjection();
		}
		return { stdout: jsonOutput(projection), stderr: "", returncode: 0 };
	}
	if (sub === "session") {
		const sessionArgs = args.slice(1);
		if (sessionArgs.includes("--batch")) {
			return {
				stdout: "",
				stderr: `invalid_session_command: imm-kernel session ${sessionArgs[0] ?? ""} --batch is not supported; unattended batch runs are retired\n`,
				returncode: 2,
			};
		}
		const { runSessionCli } = await import("./session/cli");
		return runSessionCli(sessionArgs, process.env);
	}
	if (sub === "tracker") return runGithubTrackerCli(args.slice(1), root);
	if (sub === "stats") {
		const { runStatsCli } = await import("./audit_stats");
		return runStatsCli(args.slice(1), root);
	}
	return {
		stdout: "",
		stderr: "invalid_kernel_command: imm-kernel supports intent author|validate, migrate --storage-layout [--retire-legacy-batches], config [--json|migrate], routing-status --json, status --json, inspect [--task <task-id> [--run <run-id>]] [--base <ref>] [--expect run|commit] --json, session <verb>, tracker <verb>, stats [--json], approve <task-id> --json, release <task-id>, grant-worktree --unattended --json, and audit --legacy only\n",
		returncode: 2,
	};
}

async function runCli(command: string, args: string[], root: string): Promise<{
	stdout: string;
	stderr: string;
	returncode: number;
}> {
	if (command === "imm-kernel") return runKernelCli(args, root);
	return {
		stdout: "",
		stderr: `Unknown Immune-Brain v4 command: ${command}\n`,
		returncode: 2,
	};
}

const SUBCOMMAND_HELP: Record<string, string> = {
	status: [
		"imm-kernel status --json",
		"  Read-only TaskRecord and workspace claim projection.",
	].join("\n"),
	inspect: [
		"imm-kernel inspect [--task <task-id> [--run <run-id>]] [--base <ref>] [--expect run|commit] --json",
		"  Read-only Inspect Projection over layout, claim, assurance, and audit evidence.",
	].join("\n"),
	"routing-status": [
		"imm-kernel routing-status --json",
		"  Read-only Git-owned managed-task routing policy projection.",
	].join("\n"),
	session: [
		"imm-kernel session <probe|create|run|send|await|observe|read|attach|stop|close|reconcile> [options]",
		"  Supervised Session Port CLI. Run `imm-kernel session probe --provider herdr` to check availability.",
	].join("\n"),
	tracker: [
		"imm-kernel tracker <publish-initiative|...> [--stdin --json]",
		"  Opt-in one-way GitHub Issue projection.",
	].join("\n"),
	stats: [
		"imm-kernel stats [--json]",
		"  Read settled audit and SQLite terminal metrics.",
	].join("\n"),
	config: [
		"imm-kernel config --json",
		"imm-kernel config migrate [--write]",
		"  Inspect resolved Immune-Brain configuration or migrate legacy config.",
	].join("\n"),
	migrate: [
		"imm-kernel migrate --storage-layout [--retire-legacy-batches]",
		"  Explicit claimless storage-layout migration to SQLite.",
	].join("\n"),
	approve: [
		"imm-kernel approve <task-id> --json",
		"  Opt-in external approval seam (requires external_approval: true).",
	].join("\n"),
	release: [
		"imm-kernel release <task-id> [--reason <text>]",
		"  User-only exit: type the task id in your own terminal to record the task as stopped. Changes no code.",
	].join("\n"),
	"grant-worktree": [
		"imm-kernel grant-worktree --unattended [--no-push] [--no-tracker] [--force] [--allow-downgrade] [--actor <id>] --json",
		"  Host-only worktree-level unattended sandbox delegation stored in .imm/state/kernel.sqlite.",
	].join("\n"),
	audit: [
		"imm-kernel audit --legacy",
		"  Explicit read-only legacy v3 audit projection.",
	].join("\n"),
};

export function subcommandHelp(sub: string): string | null {
	return SUBCOMMAND_HELP[sub] ?? null;
}

export function rootHelp(): string {
	return [
		"imm-kernel <command> [options]",
		"",
		"Commands:",
		"  intent author|validate|overlap   Author, validate, or check scope overlap of TaskIntent drafts",
		"  status --json                    Read-only Kernel status projection",
		"  inspect [--task <id>] [--base <ref>] [--expect run|commit] --json  Read-only Inspect Projection",
		"  routing-status --json            Read-only routing policy status",
		"  session <verb>                   Supervised Session Port operations",
		"  tracker <verb>                   One-way GitHub Issue tracker operations",
		"  stats [--json]                   Terminal task metrics",
		"  config [--json|migrate]          Inspect or migrate effective configuration",
		"  migrate --storage-layout         Migrate retired storage layout to SQLite",
		"  approve <task-id> --json         Opt-in external approval",
		"  release <task-id>                Stop a stuck task from your own terminal",
		"  grant-worktree --unattended --json  Host-only worktree delegation lease",
		"  audit --legacy                   Read-only legacy v3 audit projection",
		"",
		"Run `imm-kernel <command> --help` for subcommand details and schemas.",
	].join("\n");
}

/**
 * The canonical TaskIntent author contract, printed by `imm-kernel intent`,
 * `imm-kernel intent --help`, and `imm-kernel intent author --help`.
 */
export function intentAuthorHelp(): string {
	return [
		"imm-kernel intent author [<destination>] [--local] (--from <file> | --stdin) --json",
		"imm-kernel intent author [<destination>] [--local] --stdin --json",
		"  destination: docs/plans/<task-id>.intent.json, or .imm/state/intents/<task-id>.intent.json with --local (created exclusively; never overwritten)",
		"  --from:      path to a file containing the complete candidate TaskIntent JSON",
		"  --stdin:     the complete candidate TaskIntent JSON on file descriptor 0 (heredoc <<'EOF'; interactive TTY or empty stdin fails fast)",
		"  defaults:    authoring supplies owner=\"user\" and revision=1 when omitted; strict validate/parse still requires them in persisted files",
		"               acceptance[i].verification accepts canonical verification_descriptor/v2 JSON objects or strings, argv string arrays, or metacharacter-free command strings",
		"               scope_hint is capped at 15 counted paths; split the Slice or supply scope_size_reason (1-500 chars) explaining why the paths stay together",
		"  stdout:      { contract, path, task_id, content_hash, revision, git_tracked, enrollment_ready, ... }",
		"",
		"imm-kernel intent validate <path> --json",
		"imm-kernel intent overlap <path> <path>... [--blocked-by <task-id>=<task-id>,...] --json",
		"",
		"Candidate shape (assurance_kernel/task_intent/v1):",
		JSON.stringify(
			{
				contract: "assurance_kernel/task_intent/v1",
				task_id: "<task-id>",
				owner: "user",
				goal: "<one closable outcome>",
				risk: "routine|material|critical",
				revision: 1,
				scope_hint: ["<every file the slice touches>"],
				acceptance: [
					{
						id: "<ID>",
						assertion: "<observable invariant>",
						verification: JSON.stringify({
							contract: "assurance_kernel/verification_descriptor/v2",
							command: { executable: "<test-runner>", argv: ["<focused-test-target>"], cwd: ".", timeout_ms: 180000, max_output_bytes: 196608 },
							environment: { prepare: null, writable_paths: [] },
						}),
					},
				],
			},
			null,
			2,
		),
		"",
		"Examples:",
		"  imm-kernel intent author docs/plans/<task-id>.intent.json --from /tmp/draft.intent.json --json",
		"  imm-kernel intent author --local --stdin --json <<'EOF'",
		"",
		"Unknown fields are rejected; the descriptor parser is strict v2 and never infers a runner.",
		"A v1 descriptor is historical-only and needs an explicit Intent revision before execution.",
	].join("\n");
}

async function main(argv: string[]): Promise<number> {
	const mode = argv[0];
	const root = process.cwd();
	if (mode === "list-commands") {
		process.stdout.write(
			`${JSON.stringify(
				{
					commands: [
						{
							name: "imm-kernel",
							description:
								"Unified v4 Kernel CLI: intent author/validate, status, inspect, routing-status, session, tracker, stats, and explicit legacy audit.",
							json_output: true,
							examples: [
								"imm-kernel intent author docs/plans/<task-id>.intent.json --stdin --json",
								"imm-kernel intent validate docs/plans/<task-id>.intent.json --json",
								"imm-kernel status --json",
								"imm-kernel inspect --json",
								"imm-kernel routing-status --json",
								"imm-kernel session probe --provider herdr",
								"imm-kernel tracker publish-initiative --stdin --json",
								"imm-kernel stats --json",
								"imm-kernel audit --legacy",
							],
						},
					],
				},
				null,
				2,
			)}\n`,
		);
		return 0;
	}
	if (mode === "cli") {
		const command = argv[1];
		const completed = await runCli(command, argv.slice(2), root);
		if (completed.stdout) process.stdout.write(completed.stdout);
		if (completed.stderr) process.stderr.write(completed.stderr);
		return completed.returncode;
	}
	process.stderr.write(
		`Usage: v4_runtime.ts <list-commands|cli <command> [args...]>\n`,
	);
	return 2;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
	const code = await main(process.argv.slice(2));
	process.exit(code);
}

export { main, runCli, runKernelCli, runGithubTrackerCli };
