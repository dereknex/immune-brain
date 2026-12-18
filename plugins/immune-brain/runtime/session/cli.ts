// `imm-kernel session`: the Parent's command surface over the Supervised Session Port.
//
// Every verb names its provider explicitly; nothing is auto-detected and no
// provider stands in for another. Each call admits the provider, probes it,
// then runs one verb and prints one JSON object. Exit 0 on success, 1 on a
// port refusal (the JSON names it), 2 on a usage error. `close` proves exit
// through `closeWithProof(handle, session_key)`; the retired batch-record
// `session_closes` close rule is gone (Spec unified-lane-sessions D11).

import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { extractMarkedResult } from "./marked_result";
import { createHerdrSessionProvider, createHerdrViewer } from "./herdr_provider";
import { createHerdrCoreSessionProvider } from "./herdr_core_provider";
import {
	admitSessionProvider,
	EXECUTOR_HOSTS,
	refuse,
	type ExecutorHostKind,
	type OutputSource,
	type Refusal,
	type AwaitResult,
	type SupervisedSessionPort,
} from "./supervised_session_port";

/**
 * When a bounded `--timeout-ms` await expires while the session is still running,
 * enrich `state` from `observeState` so callers see `working` instead of `unknown`.
 */
async function enrichTimeoutState(
	provider: SupervisedSessionPort,
	handle: string,
	result: AwaitResult,
): Promise<AwaitResult> {
	if (!result.ok || result.transition !== "timeout" || result.state !== "unknown") return result;
	try {
		const observed = await provider.observeState(handle);
		if (observed.ok && observed.state !== "unknown") {
			return { ...result, state: observed.state, provenance: observed.provenance };
		}
	} catch {
		// Best-effort observation; keep the original timeout result on error.
	}
	return result;
}

export interface CliOutcome {
	stdout: string;
	stderr: string;
	returncode: number;
}

export const SESSION_VERBS = ["probe", "create", "run", "send", "await", "observe", "read", "attach", "stop", "close", "reconcile"] as const;

const USAGE = [
	"imm-kernel session <verb> --provider herdr|herdr-core [options]",
	"  probe",
	"  create --cwd <lane_path> --label <name> --host claude-code|pi|antigravity --entry <drive entry> [--resume <handle>] [--meta-out <path>] [--await-out <path>] [--timeout-ms <ms>] [--env KEY=VALUE]... [-- <host arguments>]",
	"  run --cwd <dir> --label <name> [--env KEY=VALUE]... -- <command> [args...]   (waits; prints exit_code)",
	"  send <handle> --text <instruction>",
	"  await <handle>... [--timeout-ms <ms>] [--await-out <path>]   (several handles: the first transition, with its handle)",
	"  observe <handle>",
	"  read <handle> [--source visible|scrollback] [--lines <n>] [--extract advisory]",
	"  attach <handle>   (herdr-core inside Herdr: opens another unfocused tab watching the session)",
	"  stop <handle>",
	"  close <handle> --session-key <session_key>   (proves exit with closeWithProof; no batch record)",
	"  reconcile <handle>...",
].join("\n");

export function resolveSessionProviderByName(name: string | undefined, env: Record<string, string | undefined>): SupervisedSessionPort | Refusal {
	if (name === "herdr") return createHerdrSessionProvider({ env });
	if (name === "herdr-core") return createHerdrCoreSessionProvider({ env, viewer: createHerdrViewer({ env }) ?? undefined });
	return refuse("invalid_input", `unknown session provider ${JSON.stringify(name ?? "")}; name one explicitly (herdr, herdr-core); there is no fallback`);
}

function usage(message: string): CliOutcome {
	return { stdout: "", stderr: `invalid_session_command: ${message}\n${USAGE}\n`, returncode: 2 };
}

function emit<T extends { ok: boolean }>(result: T): CliOutcome {
	return { stdout: `${JSON.stringify(result)}\n`, stderr: "", returncode: result.ok ? 0 : 1 };
}

interface Parsed { positional: string[]; flags: Map<string, string>; env: Record<string, string>; rest: string[] }

const VALUE_FLAGS = new Set(["--provider", "--cwd", "--label", "--host", "--entry", "--resume", "--meta-out", "--await-out", "--text", "--timeout-ms", "--source", "--lines", "--extract", "--session-key"]);

function writeSlotFileAtomically(filePath: string, content: string): void {
	mkdirSync(dirname(filePath), { recursive: true });
	try {
		if (lstatSync(filePath).isSymbolicLink()) {
			throw new Error(`refusing symlinked session output path: ${filePath}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	const tmpPath = `${filePath}.${randomUUID()}.tmp`;
	try {
		writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
		renameSync(tmpPath, filePath);
	} catch (error) {
		try { rmSync(tmpPath, { force: true }); } catch { /* ignore cleanup */ }
		throw error;
	}
}

function parse(args: string[]): Parsed | string {
	const positional: string[] = [];
	const flags = new Map<string, string>();
	const env: Record<string, string> = {};
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === "--") return { positional, flags, env, rest: args.slice(index + 1) };
		if (arg === "--env") {
			const pair = args[index + 1];
			const at = pair?.indexOf("=") ?? -1;
			if (!pair || at <= 0) return "--env needs KEY=VALUE";
			const key = pair.slice(0, at);
			if (key in env) return `--env ${key} given twice`;
			env[key] = pair.slice(at + 1);
			index++;
			continue;
		}
		if (arg.startsWith("--")) {
			if (!VALUE_FLAGS.has(arg)) return `unknown option ${arg}`;
			const value = args[index + 1];
			if (value === undefined) return `${arg} needs a value`;
			if (flags.has(arg)) return `${arg} given twice`;
			flags.set(arg, value);
			index++;
			continue;
		}
		positional.push(arg);
	}
	return { positional, flags, env, rest: [] };
}

export async function runSessionCli(
	args: string[],
	env: Record<string, string | undefined>,
	resolve: typeof resolveSessionProviderByName = resolveSessionProviderByName,
	cwd: string = process.cwd(),
): Promise<CliOutcome> {
	const [verb, ...tail] = args;
	if (!verb || !(SESSION_VERBS as readonly string[]).includes(verb)) return usage(`unknown verb ${JSON.stringify(verb ?? "")}`);
	const parsed = parse(tail);
	if (typeof parsed === "string") return usage(parsed);
	const { positional, flags, env: hostEnv, rest } = parsed;
	if (rest.length > 0 && verb !== "create" && verb !== "run") return usage("only create and run take arguments after --");
	if (Object.keys(hostEnv).length > 0 && verb !== "create" && verb !== "run") return usage("only create and run take --env");
	if (flags.has("--meta-out") && verb !== "create") {
		return usage("only create takes --meta-out");
	}
	if (flags.has("--await-out") && verb !== "create" && verb !== "await") {
		return usage("only create and await take --await-out");
	}

	const port = resolve(flags.get("--provider"), env);
	if ("ok" in port && port.ok === false) return emit(port);
	const provider = port as SupervisedSessionPort;
	const admitted = admitSessionProvider(provider);
	if (!admitted.ok) return emit(admitted);
	const probed = await provider.probe();
	if (!probed.ok) return emit(probed);

	const handle = positional[0];
	const needHandle = () => (positional.length === 1 ? null : usage(`${verb} takes exactly one handle`));
	switch (verb) {
		case "probe":
			if (positional.length > 0) return usage("probe takes no handle");
			return emit({ ok: true, provider: provider.provider, missing_optional: admitted.missing_optional });
		case "create": {
			if (positional.length > 0) return usage("create takes no positional argument");
			const host = flags.get("--host");
			if (!host || !(EXECUTOR_HOSTS as readonly string[]).includes(host)) return usage(`--host must be one of ${EXECUTOR_HOSTS.join(", ")}`);
			const cwd = flags.get("--cwd");
			const label = flags.get("--label");
			const entry = flags.get("--entry");
			if (!cwd || !label || !entry) return usage("create needs --cwd, --label and --entry");
			const resume = flags.get("--resume");
			const metaOut = flags.get("--meta-out");
			const awaitOut = flags.get("--await-out");
			const rawTimeout = flags.get("--timeout-ms");
			if (rawTimeout !== undefined && !/^\d+$/.test(rawTimeout)) return usage("--timeout-ms must be a whole number of milliseconds");
			const created = await provider.createSession({
				cwd, label, host: host as ExecutorHostKind, entry, hostArgs: rest,
				...(resume ? { resume } : {}),
				...(Object.keys(hostEnv).length > 0 ? { env: hostEnv } : {}),
			});
			if (!created.ok) return emit(created);
			if (metaOut) {
				writeSlotFileAtomically(
					metaOut,
					`${JSON.stringify({ provider: provider.provider, handle: created.handle, created_at: new Date().toISOString() })}\n`,
				);
			}
			if (awaitOut && created.entry_submitted !== false) {
				// Record 0-byte await marker immediately before blocking on awaitTransition
				// so continuation hooks observe an active await and yield `wait`.
				writeSlotFileAtomically(awaitOut, "");
				const rawAwaited = await provider.awaitTransition(
					created.handle,
					rawTimeout === undefined ? undefined : { timeoutMs: Number(rawTimeout) },
				);
				const awaited = await enrichTimeoutState(provider, created.handle, rawAwaited);
				if (!awaited.ok || awaited.transition !== "timeout") {
					writeSlotFileAtomically(awaitOut, `${JSON.stringify(awaited)}\n`);
				}
				return emit({
					...awaited,
					handle: created.handle,
					...(created.entry_submitted !== undefined ? { entry_submitted: created.entry_submitted } : {}),
				});
			}
			return emit(created);
		}
		case "run": {
			if (positional.length > 0) return usage("run takes the command after --");
			const cwd = flags.get("--cwd");
			const label = flags.get("--label");
			if (!cwd || !label || rest.length === 0) return usage("run needs --cwd, --label and a command after --");
			if (!provider.runCommand) return emit(refuse("provider_unavailable", `provider ${provider.provider} cannot run a command in a session`));
			return emit(await provider.runCommand({ cwd, label, argv: rest, ...(Object.keys(hostEnv).length > 0 ? { env: hostEnv } : {}) }));
		}
		case "send": {
			const bad = needHandle();
			if (bad) return bad;
			const text = flags.get("--text");
			if (!text) return usage("send needs --text");
			return emit(await provider.sendInstruction(handle, text));
		}
		case "await": {
			if (positional.length === 0) return usage("await needs at least one handle");
			if (new Set(positional).size !== positional.length) return usage("await names each handle once");
			const raw = flags.get("--timeout-ms");
			if (raw !== undefined && !/^\d+$/.test(raw)) return usage("--timeout-ms must be a whole number of milliseconds");
			const awaitOut = flags.get("--await-out");
			if (awaitOut && positional.length !== 1) return usage("--await-out requires a single handle");
			const bound = raw === undefined ? {} : { timeoutMs: Number(raw) };
			if (positional.length === 1) {
				if (awaitOut) {
					// Reset any prior non-empty record (e.g. a resolved `blocked` dialog) to the 0B active-wait marker.
					writeSlotFileAtomically(awaitOut, "");
				}
				const rawResult = await provider.awaitTransition(handle, raw === undefined ? undefined : bound);
				const result = await enrichTimeoutState(provider, handle, rawResult);
				if (awaitOut && (!result.ok || result.transition !== "timeout")) {
					writeSlotFileAtomically(awaitOut, `${JSON.stringify(result)}\n`);
				}
				return emit(result);
			}
			// Several sessions: the first transition wins and names its handle; the
			// other waits are aborted and awaited, so no wait process outlives the call.
			const controller = new AbortController();
			const waits = positional.map(each => provider.awaitTransition(each, { ...bound, signal: controller.signal }).then(result => ({ each, result })));
			const first = await Promise.race(waits);
			controller.abort();
			await Promise.allSettled(waits);
			if (first.result.ok && first.result.transition === "timeout") return emit(first.result);
			return emit({ ...first.result, handle: first.each });
		}
		case "observe": {
			const bad = needHandle();
			if (bad) return bad;
			return emit(await provider.observeState(handle));
		}
		case "read": {
			const bad = needHandle();
			if (bad) return bad;
			const source = flags.get("--source") ?? "visible";
			if (source !== "visible" && source !== "scrollback") return usage("--source must be visible or scrollback");
			const rawLines = flags.get("--lines");
			if (rawLines !== undefined && !/^[1-9]\d{0,4}$/.test(rawLines)) return usage("--lines must be a whole number from 1 to 99999");
			const extract = flags.get("--extract");
			if (extract !== undefined && extract !== "advisory") return usage("--extract supports advisory only");
			const read = await provider.readOutput(handle, source as OutputSource, rawLines ? { lines: Number(rawLines) } : undefined);
			// `result` is the advisory child's marked result; null means result_untrusted.
			if (extract && read.ok) return emit({ ...read, result: extractMarkedResult(read.text) });
			return emit(read);
		}
		case "attach": {
			const bad = needHandle();
			if (bad) return bad;
			if (!provider.attachSession) return emit(refuse("provider_unavailable", `${provider.provider} has no separate viewer; its sessions already show in their own tab`, handle));
			return emit(await provider.attachSession(handle));
		}
		case "stop": {
			const bad = needHandle();
			if (bad) return bad;
			return emit(await provider.stopSession(handle));
		}
		case "close": {
			const bad = needHandle();
			if (bad) return bad;
			const sessionKey = flags.get("--session-key");
			if (!sessionKey) return usage("close needs --session-key");
			if (!provider.closeWithProof) return emit(refuse("provider_unavailable", `provider ${provider.provider} has no close proof`, handle));
			return emit(await provider.closeWithProof(handle, sessionKey));
		}
		case "reconcile":
			if (positional.length === 0) return usage("reconcile needs at least one handle");
			return emit(await provider.reconcile(positional));
	}
	return usage(`unknown verb ${verb}`);
}
