// The strict verification_descriptor/v2 parser has exactly one
// implementation, in the shared runtime module
// `plugins/immune-brain/runtime/verification_descriptor.ts`. Pi assurance and
// Kernel intent author/validate both consume it; no second parser exists.

import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = join(__dirname, "..");

describe("shared verification descriptor parser", () => {
	test("runtime module is the single parser implementation", () => {
		const shared = readFileSync(
			join(
				REPO_ROOT,
				"plugins/immune-brain/runtime/verification_descriptor.ts",
			),
			"utf8",
		);
		expect(shared).toContain("export function parseVerificationDescriptor");
		expect(shared).toContain("export function canonicalDescriptorBytes");
	});

	test("Pi extension re-exports the runtime parser and contains no second implementation", () => {
		const extension = readFileSync(
			join(
				REPO_ROOT,
				"plugins/immune-brain/.pi-extension/pi-canary-verification.ts",
			),
			"utf8",
		);
		expect(extension).toContain(
			'from "../runtime/verification_descriptor"',
		);
		const parserBody = extension.match(/export function parseVerificationDescriptor/);
		expect(parserBody).toBeNull();
		// project-owned verification: command descriptors plus optional bounded environment preparation.
		const fieldList = extension.match(/DESCRIPTOR_FIELDS/);
		expect(fieldList).toBeNull();
	});

	test("kernel command surface imports the shared parser, not a local copy", () => {
		// commands/kernel.ts is a facade; check it and every kernel_* split module.
		const dir = join(REPO_ROOT, "plugins/immune-brain/runtime/commands");
		const sources = ["kernel.ts", ...readdirSync(dir).filter((name) => name.startsWith("kernel_") && name.endsWith(".ts")).sort()]
			.map((name) => readFileSync(join(dir, name), "utf8"));
		expect(sources.join("\n")).toContain(
			'from "../verification_descriptor"',
		);
		for (const source of sources) {
			expect(source).not.toContain("export function parseVerificationDescriptor");
		}
	});

	test("runtime and extension resolve to the same module identity", async () => {
		const shared = await import(
			"../plugins/immune-brain/runtime/verification_descriptor"
		);
		const extension = await import(
			"../plugins/immune-brain/.pi-extension/pi-canary-verification"
		);
		expect(extension.parseVerificationDescriptor).toBe(
			shared.parseVerificationDescriptor,
		);
		expect(extension.canonicalDescriptorBytes).toBe(
			shared.canonicalDescriptorBytes,
		);
		expect(extension.VerificationDescriptorError).toBe(
			shared.VerificationDescriptorError,
		);
	});

	test("canonical bytes are deterministic and whitespace-independent parsing", () => {
		const { parseVerificationDescriptor, canonicalDescriptorBytes } =
			require("../plugins/immune-brain/runtime/verification_descriptor");
		const compact = '{"contract":"assurance_kernel/verification_descriptor/v2","command":{"executable":"bun","argv":["test"],"cwd":".","timeout_ms":120000,"max_output_bytes":262144}}';
		const pretty =
			'{\n  "contract": "assurance_kernel/verification_descriptor/v2",\n  "command": {\n    "executable": "bun",\n    "argv": ["test"],\n    "cwd": ".",\n    "timeout_ms": 120000,\n    "max_output_bytes": 262144\n  }\n}';
		const a = parseVerificationDescriptor(compact);
		const b = parseVerificationDescriptor(pretty);
		expect(canonicalDescriptorBytes(a)).toBe(canonicalDescriptorBytes(b));
	});

	test("argv token diagnostics name exact index, byte count, and 512-byte bound", () => {
		const { parseVerificationDescriptor, VerificationDescriptorError } =
			require("../plugins/immune-brain/runtime/verification_descriptor");
		const makeDesc = (argv: unknown[]) => JSON.stringify({
			contract: "assurance_kernel/verification_descriptor/v2",
			command: { executable: "sh", argv, cwd: ".", timeout_ms: 10000, max_output_bytes: 65536 },
		});

		// Exact 512-byte UTF-8 boundary (multi-byte characters) passes cleanly.
		const exact512 = `${"a".repeat(509)}中`;
		expect(Buffer.byteLength(exact512, "utf8")).toBe(512);
		expect(parseVerificationDescriptor(makeDesc(["-c", exact512])).command.argv[1]).toBe(exact512);

		// 513-byte UTF-8 token fails with prefix, argv[1], byte count, and max 512 bytes.
		const over512 = `${"a".repeat(510)}中`;
		expect(Buffer.byteLength(over512, "utf8")).toBe(513);
		expect(() => parseVerificationDescriptor(makeDesc(["-c", over512]))).toThrow(VerificationDescriptorError);
		expect(() => parseVerificationDescriptor(makeDesc(["-c", over512]))).toThrow(
			/verification argv must contain bounded literal strings: argv\[1\] is 513 bytes \(max 512 bytes\)/,
		);

		// Non-string and control-character tokens report exact index.
		expect(() => parseVerificationDescriptor(makeDesc([123]))).toThrow(
			"verification argv must contain bounded literal strings: argv[0] is not a string",
		);
		expect(() => parseVerificationDescriptor(makeDesc(["-c", "echo ok", "bad\nline"]))).toThrow(
			"verification argv must contain bounded literal strings: argv[2] contains control characters",
		);

		// CLI seam: `imm-kernel intent author --stdin --json` surfaces exact argv[1], byte length, and max 512 bytes.
		const tempRoot = mkdtempSync(join(tmpdir(), "imm-vdesc-cli-"));
		try {
			execFileSync("git", ["init", "-q"], { cwd: tempRoot });
			execFileSync("git", ["config", "user.name", "Test"], { cwd: tempRoot });
			execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: tempRoot });
			mkdirSync(join(tempRoot, "docs/plans"), { recursive: true });
			writeFileSync(
				join(tempRoot, "docs/plans/managed-task-routing-policy.json"),
				`${JSON.stringify({
					contract: "immune_brain/managed_task_routing_policy/v1",
					revision: 1,
					new_task_route: "kernel_task_intent",
					v3_new_plan_sync: "retired",
					legacy_v3_mode: "drain_read_only",
					terminal_import: "disabled",
				}, null, 2)}\n`,
			);
			execFileSync("git", ["add", "."], { cwd: tempRoot });
			execFileSync("git", ["commit", "-qm", "policy"], { cwd: tempRoot });
			const candidate = {
				contract: "assurance_kernel/task_intent/v1",
				task_id: "demo",
				goal: "Verify argv diagnostics",
				acceptance: [{ id: "A1", assertion: "Check", verification: makeDesc(["-c", over512]) }],
				scope_hint: ["docs/plans/demo.intent.json"],
				risk: "routine",
				revision: 1,
				owner: "user",
			};
			const res = spawnSync(
				join(REPO_ROOT, "plugins/immune-brain/bin/imm-kernel"),
				["intent", "author", "docs/plans/demo.intent.json", "--stdin", "--json"],
				{ cwd: tempRoot, input: JSON.stringify(candidate), encoding: "utf8" },
			);
			expect(res.status).toBe(1);
			expect(res.stdout).toContain("intent_invalid");
			expect(res.stdout).toContain("argv[1] is 513 bytes (max 512 bytes)");
		} finally {
			rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	test("expandVerificationShorthand rejects non-plain and cyclic objects with VerificationDescriptorError", () => {
		const { expandVerificationShorthand, VerificationDescriptorError } =
			require("../plugins/immune-brain/runtime/verification_descriptor");
		class FakeDescriptor {
			toJSON() {
				return {
					contract: "assurance_kernel/verification_descriptor/v2",
					command: { executable: "bun", argv: ["test"], cwd: ".", timeout_ms: 1000, max_output_bytes: 1024 },
				};
			}
		}
		expect(() => expandVerificationShorthand(new FakeDescriptor())).toThrow(VerificationDescriptorError);
		const cyclic: Record<string, unknown> = { contract: "assurance_kernel/verification_descriptor/v2" };
		cyclic.self = cyclic;
		expect(() => expandVerificationShorthand(cyclic)).toThrow(VerificationDescriptorError);
	});
});
