// P3 U2: host-neutral TaskIntent authoring through the canonical
// `imm-kernel intent author <path> --stdin --json` command. Covers bounded
// stdin, routing-policy/ownership gates, strict parsing, deterministic
// canonical bytes, exclusive no-overwrite creation, and destination-only
// byte deltas. Positive authoring tests install the exact active policy only
// inside isolated Git fixtures because the live P3 workspace still has v3
// ownership.

import { afterEach, describe, expect, it } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runKernelCommand } from "../plugins/immune-brain/runtime/commands/kernel";
import { executeKernelCommand } from "../plugins/immune-brain/runtime/commands/kernel_command";
import { StdinInputError, readBoundedStdin } from "../plugins/immune-brain/runtime/commands/kernel_core";
import { INTENT_MAX_BYTES, parseTaskIntentV1 } from "../plugins/immune-brain/runtime/kernel/intent";
import { statusLayoutPreflight, type StorageLayoutInspection } from "../plugins/immune-brain/runtime/kernel/storage_paths";
import { policyV1CanonicalBytes } from "../plugins/immune-brain/runtime/managed_task_routing_policy";
import { intentAuthorHelp } from "../plugins/immune-brain/runtime/v4_runtime";

const roots: string[] = [];

function git(root: string, args: string[]): void {
	const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(result.stderr || `git ${args.join(" ")} failed`);
	}
}

function withRepo<T>(fn: (root: string) => T): T {
	const root = mkdtempSync(join(tmpdir(), "imm-intent-author-"));
	roots.push(root);
	mkdirSync(join(root, "docs", "plans"), { recursive: true });
	writeFileSync(join(root, ".gitignore"), ".imm/\n");
	git(root, ["init", "-q"]);
	git(root, ["config", "user.email", "fixture@example.com"]);
	git(root, ["config", "user.name", "Fixture"]);
	git(root, ["add", "."]);
	git(root, ["commit", "-qm", "fixture baseline"]);
	return fn(root);
}

function activateRetiredPolicy(root: string): void {
	writeFileSync(
		join(root, "docs", "plans", "managed-task-routing-policy.json"),
		policyV1CanonicalBytes(),
	);
	git(root, [
		"add",
		"docs/plans/managed-task-routing-policy.json",
	]);
}

const GOOD_DESCRIPTOR = JSON.stringify({
	contract: "assurance_kernel/verification_descriptor/v2",
	command: { executable: "bun", argv: ["test", "tests/fixture.test.ts"], cwd: ".", timeout_ms: 120000, max_output_bytes: 262144 },
	environment: { prepare: null, writable_paths: [] },
});

function candidate(overrides: Record<string, unknown> = {}): string {
	return JSON.stringify(
		{
			contract: "assurance_kernel/task_intent/v1",
			task_id: "task-001-intent-author",
			owner: "user",
			goal: "Author a host-neutral TaskIntent draft.",
			acceptance: [
				{
					id: "A1",
					assertion: "draft exists",
					verification: GOOD_DESCRIPTOR,
				},
			],
			scope_hint: ["docs/plans/task-001-intent-author.intent.json"],
			risk: "routine",
			revision: 1,
			...overrides,
		},
		null,
		2,
	);
}

const REPO_ROOT = new URL("..", import.meta.url).pathname;
const TS_RUNTIME = join(
	REPO_ROOT,
	"plugins",
	"immune-brain",
	"runtime",
	"v4_runtime.ts",
);

function authorArgs(
	root: string,
	cliArgs: string[],
	stdin: string,
): { stdout: string; stderr: string; returncode: number } {
	// Feed the candidate through a real pipe so fd 0 is bounded and explicit.
	const result = spawnSync(
		"bun",
		[TS_RUNTIME, "cli", "imm-kernel", "intent", "author", ...cliArgs],
		{ cwd: root, encoding: "utf8", input: stdin },
	);
	return { stdout: result.stdout, stderr: result.stderr, returncode: result.status ?? -1 };
}

function author(
	root: string,
	path: string,
	stdin: string,
): { stdout: string; stderr: string; returncode: number } {
	return authorArgs(root, [path, "--stdin", "--json"], stdin);
}

for (const refused of [false, true]) {
	it(`intent author ${refused ? "reports a hook refusal" : "commits a pending migration and continues"} while preserving unrelated dirt`, () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			mkdirSync(join(root, ".imm/audit/legacy-v3"), { recursive: true });
			const evidence = ".imm/audit/legacy-v3/MEMORY.md";
			writeFileSync(join(root, evidence), "baseline evidence\n");
			writeFileSync(join(root, "notes.txt"), "baseline notes\n");
			// The migration commit is Git integration: auto behavior (ADR 0024).
			mkdirSync(join(root, ".imm"), { recursive: true });
			writeFileSync(join(root, ".imm/config.json"), JSON.stringify({ contract: "immune_brain/project_config/v2", git_integration: "auto" }));
			git(root, ["add", "-f", "--", evidence]);
			git(root, ["add", "-f", "--", "notes.txt", ".imm/config.json"]);
			git(root, ["commit", "-qm", "author migration baseline"]);
			const inspectGit = (...args: string[]) => {
				const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
				expect(result.status).toBe(0);
				return result.stdout;
			};
			const before = inspectGit("rev-parse", "HEAD").trim();
			writeFileSync(join(root, evidence), "pending historical evidence\n");
			writeFileSync(join(root, "notes.txt"), "staged notes\n");
			git(root, ["add", "--", "notes.txt"]);
			writeFileSync(join(root, "notes.txt"), "working notes\n");
			const entry = inspectGit("ls-files", "--stage", "--", "notes.txt");
			if (refused) {
				git(root, ["config", "core.hooksPath", ".git/hooks"]);
				writeFileSync(join(root, ".git/hooks/pre-commit"), "#!/bin/sh\necho author-migration-refused >&2\nexit 1\n", { mode: 0o755 });
			}
			const destination = "docs/plans/task-001-intent-author.intent.json";
			const result = author(root, destination, candidate());
			expect(inspectGit("ls-files", "--stage", "--", "notes.txt")).toBe(entry);
			expect(readFileSync(join(root, "notes.txt"), "utf8")).toBe("working notes\n");
			if (refused) {
				expect(result.returncode).toBe(1);
				expect(result.stdout).toContain("author-migration-refused");
				expect(inspectGit("rev-parse", "HEAD").trim()).toBe(before);
				expect(existsSync(join(root, destination))).toBe(false);
			} else {
				expect(result.returncode).toBe(0);
				expect(existsSync(join(root, destination))).toBe(true);
				expect(inspectGit("rev-list", "--count", `${before}..HEAD`).trim()).toBe("1");
				expect(inspectGit("log", "-1", "--format=%s").trim()).toBe("chore(imm): commit storage-layout migration");
				expect(inspectGit("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD").trim()).toBe(evidence);
				expect(inspectGit("show", `HEAD:${evidence}`)).toBe("pending historical evidence\n");
			}
		});
	});
}

afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

describe("imm-kernel intent author", () => {
	it("creates exactly one untracked draft with deterministic canonical bytes", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const path = "docs/plans/task-001-intent-author.intent.json";
			const result = author(root, path, candidate());
			expect(result.returncode).toBe(0);
			const output = JSON.parse(result.stdout);
			expect(output.contract).toBe("assurance_kernel/intent_author/v1");
			expect(output.path).toBe(path);
			expect(output.task_id).toBe("task-001-intent-author");
			expect(output.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);
			expect(output.git_tracked).toBe(false);
			expect(output.enrollment_ready).toBe(false);
			const written = JSON.parse(
				readFileSync(join(root, path), "utf8"),
			);
			expect(written.acceptance[0].verification).toBe(
				JSON.stringify(JSON.parse(GOOD_DESCRIPTOR), null, 2) + "\n",
			);
			// No journal, no workflow state, no Git mutation.
			expect(existsSync(join(root, ".imm", "journal.jsonl"))).toBe(false);
			// The layout gate creates only the ignored locks directory; zero
			// authority bytes are written by authoring.
			if (existsSync(join(root, ".imm/state"))) {
				expect(readdirSync(join(root, ".imm/state"))).toEqual(["locks"]);
			}
			// The legacy v3 Ledger is no longer created or read by authoring.
			expect(existsSync(join(root, ".imm/memory/current_iteration.json"))).toBe(false);
			const gitStatus = spawnSync(
				"git",
				["status", "--porcelain"],
				{ cwd: root, encoding: "utf8" },
			).stdout;
			expect(gitStatus).toContain("?? docs/plans/task-001-intent-author.intent.json");
			// The draft must never be staged.
			const staged = spawnSync(
				"git",
				["diff", "--cached", "--name-only"],
				{ cwd: root, encoding: "utf8" },
			).stdout;
			expect(staged).not.toContain(path);
		});
	});

	it("rejects authoring without an active kernel_task_intent policy", () => {
		withRepo((root) => {
			const result = author(
				root,
				"docs/plans/task-001-intent-author.intent.json",
				candidate(),
			);
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe(
				"intent_authoring_not_routed",
			);
			expect(
				existsSync(
					join(root, "docs", "plans", "task-001-intent-author.intent.json"),
				),
			).toBe(false);
		});
	});

	it("rejects invalid routing policy with routing_policy_invalid", () => {
		withRepo((root) => {
			writeFileSync(
				join(root, "docs", "plans", "managed-task-routing-policy.json"),
				"{ not json\n",
			);
			git(root, ["add", "docs/plans/managed-task-routing-policy.json"]);
			const result = author(
				root,
				"docs/plans/task-001-intent-author.intent.json",
				candidate(),
			);
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe(
				"routing_policy_invalid",
			);
		});
	});

	it("rejects a nonterminal v3 owner before opening the destination", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			mkdirSync(join(root, ".imm", "memory"), { recursive: true });
			writeFileSync(
				join(root, ".imm", "memory", "current_iteration.json"),
				JSON.stringify(
					{
						schema_version: 3,
						plan_path: "docs/plans/other.md",
						runtime_status: "running",
						steps: {},
						history: [],
						closed_plan_history: [],
						plan_transition_history: [],
					},
					null,
					2,
				) + "\n",
			);
			const result = author(
				root,
				"docs/plans/task-001-intent-author.intent.json",
				candidate(),
			);
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe(
				"layout_migration_blocked",
			);
		});
	});

	it("separates recovery_required from migration_required in statusLayoutPreflight and intent author guidance", () => {
		const base: Omit<StorageLayoutInspection, "layout" | "pending_marker" | "reason"> = {
			contract: "assurance_kernel/storage_layout_inspection/v1",
			old_authority_present: true,
			dirty_affected_paths: [".imm/tasks/old.json"],
		};
		const recovery = statusLayoutPreflight({
			...base,
			layout: "recovery_required",
			pending_marker: ".imm/state/transactions/storage-layout-migration.json",
			reason: "a retired transaction marker exists; settle it with the runtime that wrote it before importing authority into SQLite",
		});
		const migration = statusLayoutPreflight({
			...base,
			layout: "migration_required",
			pending_marker: null,
			reason: "an owner-free retired file store exists; it must be imported into the SQLite authority store by the supported migration",
		});

		expect(recovery.blocked_by).toBe("layout_recovery_required");
		expect(migration.blocked_by).toBe("layout_migration_required");
		expect(recovery.blocked_by).not.toBe(migration.blocked_by);
		expect(recovery.warnings[0]?.code).toBe("layout_recovery_required");
		expect(migration.warnings[0]?.code).toBe("layout_migration_required");
		expect(recovery.warnings[0]?.code).not.toBe(migration.warnings[0]?.code);
		expect(recovery.warnings[0]?.paths).toContain(".imm/state/transactions/storage-layout-migration.json");
		expect(recovery.storage_layout.pending_marker).toBe(".imm/state/transactions/storage-layout-migration.json");
		expect(migration.recovery_action).toContain("imm-kernel migrate --storage-layout");
		expect(recovery.recovery_action).not.toContain("migrate --storage-layout");
		expect(recovery.recovery_action).toMatch(/settle or recover.*runtime that wrote it/i);

		withRepo((root) => {
			activateRetiredPolicy(root);
			mkdirSync(join(root, ".imm", "state", "transactions"), { recursive: true });
			writeFileSync(
				join(root, ".imm", "state", "transactions", "storage-layout-migration.json"),
				JSON.stringify({ contract: "assurance_kernel/storage_layout_migration/v1" }) + "\n",
			);
			const execution = executeKernelCommand(
				["intent", "author", "docs/plans/task-001-intent-author.intent.json", "--stdin", "--json"],
				root,
			);
			expect(execution.result.returncode).toBe(1);
			const payload = JSON.parse(execution.result.stdout);
			expect(payload.error.code).toBe("layout_recovery_required");
			expect(payload.error.message).not.toContain("migrate --storage-layout");
			expect(payload.error.message).toMatch(/settle or recover.*runtime that wrote it/i);
			expect(execution.journal.recovery_hint).not.toContain("migrate --storage-layout");
			expect(execution.journal.recovery_hint).toMatch(/settle or recover.*runtime that wrote it/i);
		});
	});

	it.each([
		{ count: 15, reason: undefined, succeeds: true },
		{ count: 16, reason: undefined, succeeds: false },
		{ count: 16, reason: "x".repeat(500), succeeds: true },
	])("enforces the candidate scope cap before creating a file: %j", ({ count, reason, succeeds }) => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const path = "docs/plans/task-001-intent-author.intent.json";
			const result = author(root, path, candidate({
				scope_hint: [path, ".changeset/patch.md", "docs/specs/feature.spec.md",
					...Array.from({ length: count }, (_, i) => `src/file-${i}.ts`)],
				...(reason === undefined ? {} : { scope_size_reason: reason }),
			}));
			expect(result.returncode).toBe(succeeds ? 0 : 1);
			expect(existsSync(join(root, path))).toBe(succeeds);
			if (succeeds) {
				const written = JSON.parse(readFileSync(join(root, path), "utf8"));
				if (reason === undefined) expect(written).not.toHaveProperty("scope_size_reason");
				else expect(written.scope_size_reason).toBe(reason);
			} else expect(JSON.parse(result.stdout).error.code).toBe("scope_estimate_too_wide");
		});
	});

	it("rejects strict parser violations", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const result = author(
				root,
				"docs/plans/task-001-intent-author.intent.json",
				candidate({ risk: "unknown" }),
			);
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe("intent_invalid");
		});
	});

	it("rejects task/path mismatch", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const result = author(
				root,
				"docs/plans/wrong-name.intent.json",
				candidate(),
			);
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe(
				"task_path_mismatch",
			);
		});
	});

	it("expands verification shorthands into canonical v2 descriptors and rejects unsafe or malformed verifications", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const cmdResult = author(
				root,
				"docs/plans/task-001-intent-author.intent.json",
				candidate({
					acceptance: [
						{ id: "A1", assertion: "cmd shorthand", verification: "bun test tests/fixture.test.ts" },
						{ id: "A2", assertion: "argv shorthand", verification: ["bun", "test", "tests/other.test.ts"] },
						{
							id: "A3",
							assertion: "v2 object descriptor",
							verification: {
								contract: "assurance_kernel/verification_descriptor/v2",
								command: { executable: "bun", argv: ["test", "tests/obj.test.ts"], cwd: ".", timeout_ms: 120000, max_output_bytes: 65536 },
								environment: { prepare: null, writable_paths: [] },
							},
						},
					],
				}),
			);
			expect(cmdResult.returncode).toBe(0);
			const written = JSON.parse(readFileSync(join(root, "docs/plans/task-001-intent-author.intent.json"), "utf8"));
			expect(JSON.parse(written.acceptance[0].verification)).toEqual({
				contract: "assurance_kernel/verification_descriptor/v2",
				command: { executable: "bun", argv: ["test", "tests/fixture.test.ts"], cwd: ".", timeout_ms: 180000, max_output_bytes: 65536 },
				environment: { prepare: null, writable_paths: [] },
			});
			expect(JSON.parse(written.acceptance[1].verification)).toEqual({
				contract: "assurance_kernel/verification_descriptor/v2",
				command: { executable: "bun", argv: ["test", "tests/other.test.ts"], cwd: ".", timeout_ms: 180000, max_output_bytes: 65536 },
				environment: { prepare: null, writable_paths: [] },
			});
			expect(JSON.parse(written.acceptance[2].verification)).toEqual({
				contract: "assurance_kernel/verification_descriptor/v2",
				command: { executable: "bun", argv: ["test", "tests/obj.test.ts"], cwd: ".", timeout_ms: 120000, max_output_bytes: 65536 },
				environment: { prepare: null, writable_paths: [] },
			});

			const badObject = authorArgs(
				root,
				["--local", "--stdin", "--json"],
				candidate({
					task_id: "task-bad-object-desc",
					scope_hint: ["src/a.ts"],
					acceptance: [{ id: "A1", assertion: "x", verification: { contract: "wrong/v1", command: { executable: "bun", argv: ["test"], cwd: ".", timeout_ms: 1000, max_output_bytes: 1024 } } }],
				}),
			);
			expect(badObject.returncode).toBe(1);
			expect(JSON.parse(badObject.stdout).error.code).toBe("intent_invalid");
			expect(existsSync(join(root, ".imm/state/intents/task-bad-object-desc.intent.json"))).toBe(false);

			const help = intentAuthorHelp();
			expect(help).toContain("15 counted paths");
			expect(help).toContain("scope_size_reason");
			expect(help).toContain("JSON objects or strings");

			const unsafe = authorArgs(
				root,
				["--local", "--stdin", "--json"],
				candidate({
					task_id: "task-unsafe-shorthand",
					scope_hint: ["src/a.ts"],
					acceptance: [{ id: "A1", assertion: "x", verification: "bun test | cat" }],
				}),
			);
			expect(unsafe.returncode).toBe(1);
			expect(JSON.parse(unsafe.stdout).error.code).toBe("verification_shorthand_unsafe");
			expect(existsSync(join(root, ".imm/state/intents/task-unsafe-shorthand.intent.json"))).toBe(false);

			const malformed = authorArgs(
				root,
				["--local", "--stdin", "--json"],
				candidate({
					task_id: "task-bad-json-desc",
					scope_hint: ["src/a.ts"],
					acceptance: [{ id: "A1", assertion: "x", verification: "{not json" }],
				}),
			);
			expect(malformed.returncode).toBe(1);
			expect(JSON.parse(malformed.stdout).error.code).toBe("intent_invalid");
			expect(existsSync(join(root, ".imm/state/intents/task-bad-json-desc.intent.json"))).toBe(false);
		});
	});

	it("authors untracked local intents under .imm/state/intents/ with --local without docs/plans or routing policy", () => {
		const root = mkdtempSync(join(tmpdir(), "imm-intent-local-"));
		roots.push(root);
		writeFileSync(join(root, ".gitignore"), ".imm/\n");
		git(root, ["init", "-q"]);
		git(root, ["config", "user.email", "fixture@example.com"]);
		git(root, ["config", "user.name", "Fixture"]);
		git(root, ["add", ".gitignore"]);
		git(root, ["commit", "-qm", "baseline"]);

		const localCandidate = candidate({
			task_id: "local-inline-001",
			scope_hint: ["src/app.ts"],
			acceptance: [{ id: "A1", assertion: "passes", verification: "bun test" }],
		});
		const created = authorArgs(root, ["--local", "--stdin", "--json"], localCandidate);
		expect(created.returncode).toBe(0);
		const output = JSON.parse(created.stdout);
		expect(output).toMatchObject({
			contract: "assurance_kernel/intent_author/v1",
			path: ".imm/state/intents/local-inline-001.intent.json",
			task_id: "local-inline-001",
			git_tracked: false,
			local: true,
			enrollment_ready: true,
		});
		expect(existsSync(join(root, ".imm/state/intents/local-inline-001.intent.json"))).toBe(true);
		expect(existsSync(join(root, "docs/plans"))).toBe(false);

		// No-overwrite rule applies to --local intents too.
		const overwrite = authorArgs(root, [".imm/state/intents/local-inline-001.intent.json", "--local", "--stdin", "--json"], localCandidate);
		expect(overwrite.returncode).toBe(1);
		expect(JSON.parse(overwrite.stdout).error.code).toBe("destination_exists");

		// Path traversal & mismatched path fail closed.
		const escape = authorArgs(root, [".imm/state/intents/../../../../escape.intent.json", "--local", "--stdin", "--json"], candidate({
			task_id: "local-escape",
			scope_hint: ["src/app.ts"],
		}));
		expect(escape.returncode).toBe(1);
		expect(JSON.parse(escape.stdout).error.code).toBe("destination_invalid");

		const traversal = authorArgs(root, [".imm/state/intents/../../escape.intent.json", "--local", "--stdin", "--json"], candidate({
			task_id: "local-traversal",
			scope_hint: ["src/app.ts"],
		}));
		expect(traversal.returncode).toBe(1);
		expect(JSON.parse(traversal.stdout).error.code).toBe("task_path_mismatch");

		const wrongPath = authorArgs(root, ["docs/plans/local-wrong.intent.json", "--local", "--stdin", "--json"], candidate({
			task_id: "local-wrong",
			scope_hint: ["src/app.ts"],
		}));
		expect(wrongPath.returncode).toBe(1);
		expect(JSON.parse(wrongPath.stdout).error.code).toBe("task_path_mismatch");

		// Invalid routing policy still blocks even with --local.
		mkdirSync(join(root, "docs/plans"), { recursive: true });
		writeFileSync(join(root, "docs/plans/managed-task-routing-policy.json"), "{ invalid\n");
		git(root, ["add", "docs/plans/managed-task-routing-policy.json"]);
		const invalidPolicy = authorArgs(root, ["--local", "--stdin", "--json"], candidate({
			task_id: "local-blocked-policy",
			scope_hint: ["src/app.ts"],
		}));
		expect(invalidPolicy.returncode).toBe(1);
		expect(JSON.parse(invalidPolicy.stdout).error.code).toBe("routing_policy_invalid");
	});

	it("rejects symlinked .imm/state/intents directory under --local", () => {
		withRepo((root) => {
			const outside = mkdtempSync(join(tmpdir(), "imm-intent-outside-"));
			roots.push(outside);
			mkdirSync(join(root, ".imm/state"), { recursive: true });
			symlinkSync(outside, join(root, ".imm/state/intents"));
			const res = authorArgs(root, ["--local", "--stdin", "--json"], candidate({
				task_id: "local-symlink-test",
				scope_hint: ["src/app.ts"],
			}));
			expect(res.returncode).toBe(1);
			expect(JSON.parse(res.stdout).error.code).toBe("layout_not_ready");
			expect(JSON.parse(res.stdout).error.message).toContain("symlink");
			expect(existsSync(join(outside, "local-symlink-test.intent.json"))).toBe(false);
		});
	});

	it("never overwrites an existing destination", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const path = "docs/plans/task-001-intent-author.intent.json";
			writeFileSync(join(root, path), "original bytes\n");
			git(root, ["add", path]);
			const before = readFileSync(join(root, path), "utf8");
			const result = author(root, path, candidate());
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe(
				"destination_exists",
			);
			expect(readFileSync(join(root, path), "utf8")).toBe(before);
		});
	});

	it("rejects stdin oversize before JSON parsing or destination access", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const big = JSON.stringify(
				candidate({ goal: "x".repeat(80 * 1024) }),
			);
			const result = author(
				root,
				"docs/plans/task-001-intent-author.intent.json",
				big,
			);
			expect(result.returncode).toBe(1);
			expect(JSON.parse(result.stdout).error.code).toBe(
				"candidate_oversize",
			);
		});
	});

	it("supports --help on root and subcommands without reading stdin, and rejects unknown subcommands", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const rootHelpRes = spawnSync(
				"bun",
				[TS_RUNTIME, "cli", "imm-kernel", "--help"],
				{ cwd: root, encoding: "utf8", input: "" },
			);
			expect(rootHelpRes.status).toBe(0);
			expect(rootHelpRes.stdout).toContain("imm-kernel <command>");
			expect(rootHelpRes.stdout).toContain("intent author|validate|overlap");

			const authorHelpRes = spawnSync(
				"bun",
				[TS_RUNTIME, "cli", "imm-kernel", "intent", "author", "--help"],
				{ cwd: root, encoding: "utf8", input: "" },
			);
			expect(authorHelpRes.status).toBe(0);
			expect(authorHelpRes.stdout).toContain("--from <file>");
			expect(authorHelpRes.stdout).toContain("<test-runner>");
			expect(authorHelpRes.stdout).not.toContain('"executable": "bun"');

			const statusHelpRes = spawnSync(
				"bun",
				[TS_RUNTIME, "cli", "imm-kernel", "status", "--help"],
				{ cwd: root, encoding: "utf8", input: "" },
			);
			expect(statusHelpRes.status).toBe(0);
			expect(statusHelpRes.stdout).toContain("imm-kernel status --json");

			const unknown = spawnSync(
				"bun",
				[TS_RUNTIME, "cli", "imm-kernel", "nonexistent-subcmd"],
				{ cwd: root, encoding: "utf8", input: "" },
			);
			expect(unknown.status).toBe(2);
			expect(unknown.stderr).toContain("invalid_kernel_command");

			const authorNoStdin = spawnSync(
				"bun",
				[
					TS_RUNTIME,
					"cli",
					"imm-kernel",
					"intent",
					"author",
					"docs/plans/task-001-intent-author.intent.json",
					"--json",
				],
				{ cwd: root, encoding: "utf8", input: "" },
			);
			expect(authorNoStdin.status).toBe(2);
			expect(JSON.parse(authorNoStdin.stdout).error.code).toBe(
				"stdin_required",
			);
		});
	});

	it("supports --from <file> with authoring defaults for owner and revision while strict parsing stays strict", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const minimal = JSON.stringify({
				contract: "assurance_kernel/task_intent/v1",
				task_id: "task-from-file",
				goal: "Author from a JSON file with defaults.",
				acceptance: [
					{
						id: "A1",
						assertion: "draft exists",
						verification: GOOD_DESCRIPTOR,
					},
				],
				scope_hint: ["docs/plans/task-from-file.intent.json"],
				risk: "routine",
			});
			const externalFile = join(tmpdir(), `imm-draft-${Date.now()}.json`);
			writeFileSync(externalFile, minimal);
			try {
				const dest = "docs/plans/task-from-file.intent.json";
				const res = authorArgs(root, [dest, "--from", externalFile, "--json"], "");
				expect(res.returncode).toBe(0);
				const written = JSON.parse(readFileSync(join(root, dest), "utf8"));
				expect(written.owner).toBe("user");
				expect(written.revision).toBe(1);
			} finally {
				rmSync(externalFile, { force: true });
			}

			// Explicit invalid owner/revision are not overwritten by defaults.
			const badOwnerFile = join(root, "bad-owner.json");
			writeFileSync(badOwnerFile, candidate({ task_id: "task-bad-owner", owner: "agent" }));
			const badOwnerRes = authorArgs(
				root,
				["docs/plans/task-bad-owner.intent.json", "--from", "bad-owner.json", "--json"],
				"",
			);
			expect(badOwnerRes.returncode).toBe(1);
			expect(JSON.parse(badOwnerRes.stdout).error.code).toBe("intent_invalid");

			// Direct strict parser still rejects omitted owner or revision.
			expect(() => parseTaskIntentV1(JSON.parse(minimal))).toThrow("intent.owner");
		});
	});

	it("rejects unsafe --from inputs and fails fast on TTY or empty stdin", () => {
		withRepo((root) => {
			activateRetiredPolicy(root);
			const dest = "docs/plans/task-001-intent-author.intent.json";

			// Combining --from and --stdin rejects with invalid_command.
			const both = authorArgs(root, [dest, "--from", "draft.json", "--stdin", "--json"], candidate());
			expect(both.returncode).toBe(2);
			expect(JSON.parse(both.stdout).error.code).toBe("invalid_command");

			// Missing --from file rejects deterministically.
			const missing = authorArgs(root, [dest, "--from", "missing-draft.json", "--json"], "");
			expect(missing.returncode).toBe(1);
			expect(JSON.parse(missing.stdout).error.code).toBe("candidate_file_missing");

			// Oversized --from file rejects with candidate_oversize.
			writeFileSync(join(root, "big.json"), JSON.stringify(candidate({ goal: "x".repeat(80 * 1024) })));
			const oversize = authorArgs(root, [dest, "--from", "big.json", "--json"], "");
			expect(oversize.returncode).toBe(1);
			expect(JSON.parse(oversize.stdout).error.code).toBe("candidate_oversize");

			// Symlink inside workspace escaping root rejects with candidate_path_unsafe.
			const outsideTarget = join(tmpdir(), `imm-outside-${Date.now()}.json`);
			writeFileSync(outsideTarget, candidate());
			symlinkSync(outsideTarget, join(root, "docs/plans/escape-link.json"));
			try {
				const escapeRes = authorArgs(root, [dest, "--from", "docs/plans/escape-link.json", "--json"], "");
				expect(escapeRes.returncode).toBe(1);
				expect(JSON.parse(escapeRes.stdout).error.code).toBe("candidate_path_unsafe");
			} finally {
				rmSync(outsideTarget, { force: true });
			}

			// Empty stdin pipe fails fast with stdin_empty instead of Unexpected EOF.
			const emptyStdin = author(root, dest, "   \n");
			expect(emptyStdin.returncode).toBe(1);
			expect(JSON.parse(emptyStdin.stdout).error.code).toBe("stdin_empty");

			// TTY stdin fails fast without invoking fd 0 read.
			let readCalled = false;
			expect(() =>
				readBoundedStdin(INTENT_MAX_BYTES, {
					isTTY: true,
					readFd: () => {
						readCalled = true;
						return Buffer.from("{}");
					},
				}),
			).toThrow(StdinInputError);
			expect(readCalled).toBe(false);
		});
	});
});
