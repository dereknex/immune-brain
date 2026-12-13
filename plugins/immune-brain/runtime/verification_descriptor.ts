// One host-neutral parser for project-owned verification. Historical TaskRecords
// retain their verification strings; only v2 descriptors are executable.
import { isAbsolute } from "node:path";

export const VERIFICATION_DESCRIPTOR_CONTRACT = "assurance_kernel/verification_descriptor/v2" as const;
export const VERIFICATION_DESCRIPTOR_BOUNDS = {
	max_arg_tokens: 64,
	max_arg_token_bytes: 512,
	max_cwd_depth: 32,
	max_timeout_ms: 600_000,
	max_output_bytes: 262_144,
	max_descriptor_bytes: 65_536,
	max_writable_paths: 32,
} as const;

export interface VerificationCommand {
	executable: string;
	argv: string[];
	cwd: string;
	timeout_ms: number;
	max_output_bytes: number;
}
export interface VerificationEnvironment {
	prepare: VerificationCommand | null;
	writable_paths: string[];
}
export interface VerificationDescriptor {
	contract: typeof VERIFICATION_DESCRIPTOR_CONTRACT;
	command: VerificationCommand;
	environment: VerificationEnvironment;
}

export class VerificationDescriptorError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerificationDescriptorError";
	}
}

function object(value: unknown, fields: readonly string[], label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new VerificationDescriptorError(`${label} must be an object`);
	const raw = value as Record<string, unknown>;
	if (Object.keys(raw).some(key => !fields.includes(key)))
		throw new VerificationDescriptorError(`${label} has an unknown field`);
	return raw;
}

export function verificationRelativePath(value: unknown, label: string): string {
	if (typeof value !== "string" || !value || value.length > 512 || /[\x00-\x1f\x7f\\]/.test(value)
		|| isAbsolute(value) || value.startsWith("~") || value.split("/").includes("..")
		|| value.split("/").includes(".git") || value.split("/").length > VERIFICATION_DESCRIPTOR_BOUNDS.max_cwd_depth)
		throw new VerificationDescriptorError(`${label} must stay inside the repository`);
	return value.split("/").filter(part => part && part !== ".").join("/") || ".";
}

function bound(value: unknown, max: number, label: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max)
		throw new VerificationDescriptorError(`${label} exceeds the host bound`);
	return value;
}

function command(value: unknown): VerificationCommand {
	const raw = object(value, ["executable", "argv", "cwd", "timeout_ms", "max_output_bytes"], "verification command");
	if (typeof raw.executable !== "string") throw new VerificationDescriptorError("verification executable is invalid");
	let executable: string = raw.executable;
	if (executable.startsWith("./")) {
		const path = verificationRelativePath(executable, "verification executable");
		if (path === ".") throw new VerificationDescriptorError("verification executable must be a file");
		executable = `./${path}`;
	} else if (!/^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/.test(executable)) {
		throw new VerificationDescriptorError("verification executable must be a host tool name or ./project-file");
	}
	if (!Array.isArray(raw.argv) || raw.argv.length > VERIFICATION_DESCRIPTOR_BOUNDS.max_arg_tokens)
		throw new VerificationDescriptorError("verification argv must be a bounded array");
	for (let index = 0; index < raw.argv.length; index++) {
		const arg = raw.argv[index];
		if (typeof arg !== "string")
			throw new VerificationDescriptorError(`verification argv must contain bounded literal strings: argv[${index}] is not a string`);
		if (/[\x00-\x1f\x7f]/.test(arg))
			throw new VerificationDescriptorError(`verification argv must contain bounded literal strings: argv[${index}] contains control characters`);
		const bytes = Buffer.byteLength(arg, "utf8");
		if (bytes > VERIFICATION_DESCRIPTOR_BOUNDS.max_arg_token_bytes)
			throw new VerificationDescriptorError(`verification argv must contain bounded literal strings: argv[${index}] is ${bytes} bytes (max ${VERIFICATION_DESCRIPTOR_BOUNDS.max_arg_token_bytes} bytes)`);
	}
	return {
		executable,
		argv: raw.argv as string[],
		cwd: verificationRelativePath(raw.cwd, "verification cwd"),
		timeout_ms: bound(raw.timeout_ms, VERIFICATION_DESCRIPTOR_BOUNDS.max_timeout_ms, "verification timeout_ms"),
		max_output_bytes: bound(raw.max_output_bytes, VERIFICATION_DESCRIPTOR_BOUNDS.max_output_bytes, "verification max_output_bytes"),
	};
}

export function parseVerificationDescriptor(text: string): VerificationDescriptor {
	if (Buffer.byteLength(text) > VERIFICATION_DESCRIPTOR_BOUNDS.max_descriptor_bytes)
		throw new VerificationDescriptorError("verification descriptor exceeds the byte bound");
	let value: unknown;
	try { value = JSON.parse(text); }
	catch { throw new VerificationDescriptorError("verification string is not valid JSON"); }
	if (value && typeof value === "object" && "contract" in value
		&& value.contract === "assurance_kernel/verification_descriptor/v1")
		throw new VerificationDescriptorError("verification_contract_migration_required: revise the verification definition to v2 before execution");
	const raw = object(value, ["contract", "command", "environment"], "verification descriptor");
	if (raw.contract !== VERIFICATION_DESCRIPTOR_CONTRACT)
		throw new VerificationDescriptorError("verification descriptor contract is invalid");
	const env = raw.environment === undefined ? {} : object(raw.environment, ["prepare", "writable_paths"], "verification environment");
	const writable = env.writable_paths ?? [];
	if (!Array.isArray(writable) || writable.length > VERIFICATION_DESCRIPTOR_BOUNDS.max_writable_paths)
		throw new VerificationDescriptorError("verification writable_paths exceeds the host bound");
	const paths = writable.map(path => verificationRelativePath(path, "verification writable path")).sort();
	if (paths.includes(".") || new Set(paths).size !== paths.length
		|| paths.some((path, i) => paths.some((other, j) => j !== i && path.startsWith(`${other}/`))))
		throw new VerificationDescriptorError("verification writable paths must be distinct non-overlapping directories");
	return {
		contract: VERIFICATION_DESCRIPTOR_CONTRACT,
		command: command(raw.command),
		environment: { prepare: env.prepare === undefined || env.prepare === null ? null : command(env.prepare), writable_paths: paths },
	};
}

export const VERIFICATION_SHORTHAND_DEFAULTS = {
	cwd: ".",
	timeout_ms: 180_000,
	max_output_bytes: 65_536,
	environment: { prepare: null, writable_paths: [] as string[] },
} as const;

const UNSAFE_SHORTHAND_PATTERN = /[|;&$><`"'\\\x00-\x1f\x7f]/;

/**
 * Expand a canonical v2 descriptor object or JSON string, an argv string array,
 * or a shell-metacharacter-free command string into a validated v2 descriptor.
 * Used at authoring time (`imm-kernel intent author`); execution-time parsing
 * continues to accept canonical v2 JSON only via `parseVerificationDescriptor`.
 */
export function expandVerificationShorthand(input: unknown): VerificationDescriptor {
	if (typeof input === "object" && input !== null && !Array.isArray(input)) {
		const proto = Object.getPrototypeOf(input);
		if (proto !== Object.prototype && proto !== null)
			throw new VerificationDescriptorError("verification must be a plain v2 descriptor object/JSON string, argv array, or command string");
		let serialized: string;
		try {
			serialized = JSON.stringify(input);
		} catch {
			throw new VerificationDescriptorError("verification descriptor object must be JSON-serializable");
		}
		if (Buffer.byteLength(serialized, "utf8") > VERIFICATION_DESCRIPTOR_BOUNDS.max_descriptor_bytes)
			throw new VerificationDescriptorError("verification descriptor exceeds the byte bound");
		return parseVerificationDescriptor(serialized);
	}
	if (typeof input === "string") {
		if (Buffer.byteLength(input, "utf8") > VERIFICATION_DESCRIPTOR_BOUNDS.max_descriptor_bytes)
			throw new VerificationDescriptorError("verification descriptor exceeds the byte bound");
		if (input.trimStart().startsWith("{"))
			return parseVerificationDescriptor(input);
		if (UNSAFE_SHORTHAND_PATTERN.test(input))
			throw new VerificationDescriptorError(
				"verification_shorthand_unsafe: verification command shorthand must not contain shell metacharacters or control characters",
			);
		const trimmed = input.trim();
		if (!trimmed)
			throw new VerificationDescriptorError(
				"verification_shorthand_unsafe: verification command shorthand must not be empty",
			);
		const tokens = trimmed.split(/ +/);
		return parseVerificationDescriptor(
			JSON.stringify({
				contract: VERIFICATION_DESCRIPTOR_CONTRACT,
				command: {
					executable: tokens[0],
					argv: tokens.slice(1),
					cwd: VERIFICATION_SHORTHAND_DEFAULTS.cwd,
					timeout_ms: VERIFICATION_SHORTHAND_DEFAULTS.timeout_ms,
					max_output_bytes: VERIFICATION_SHORTHAND_DEFAULTS.max_output_bytes,
				},
				environment: VERIFICATION_SHORTHAND_DEFAULTS.environment,
			}),
		);
	}
	if (Array.isArray(input)) {
		if (input.length === 0 || !input.every((item) => typeof item === "string"))
			throw new VerificationDescriptorError("verification argv shorthand must be a non-empty array of strings");
		return parseVerificationDescriptor(
			JSON.stringify({
				contract: VERIFICATION_DESCRIPTOR_CONTRACT,
				command: {
					executable: input[0],
					argv: input.slice(1),
					cwd: VERIFICATION_SHORTHAND_DEFAULTS.cwd,
					timeout_ms: VERIFICATION_SHORTHAND_DEFAULTS.timeout_ms,
					max_output_bytes: VERIFICATION_SHORTHAND_DEFAULTS.max_output_bytes,
				},
				environment: VERIFICATION_SHORTHAND_DEFAULTS.environment,
			}),
		);
	}
	throw new VerificationDescriptorError("verification must be a v2 descriptor object/JSON string, argv array, or command string");
}

export function canonicalDescriptorBytes(descriptor: VerificationDescriptor): string {
	return `${JSON.stringify(descriptor, null, 2)}\n`;
}
