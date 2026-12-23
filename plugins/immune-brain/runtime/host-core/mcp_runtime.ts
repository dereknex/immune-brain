// Host-neutral MCP stdio runtime (Issue #414 slice S4, Spec
// docs/specs/host-neutral-adapter-core.spec.md D8). One server, one JSON-RPC
// transport and one per-call workspace resolution serve both Hosts; each adapter
// supplies an `McpHostProfile` and keeps only its profile, entrypoint and hook
// dispatch.
//
// Interface: `createMcpRuntime`, `handleJsonRpc`, `serveStdio`, `runMcpEntry`,
// `McpHostProfile`, `McpRuntimeOptions`, `ServeStdioOptions`, `JsonRpc`, `TOOLS`,
// `listMcpTools`, `MCP_PROTOCOL_VERSION`, `elicitationParams`,
// `supportsElicitationProtocol`, `withCompletionDelivery`.
// Invariants: every Host-specific fact arrives through the profile; this module
// imports no adapter; #429 workspace resolution runs once per tool call.
// Side Effects: the Kernel store and Host private files through the runtime, and
// the stdio streams once `serveStdio` starts.
// Verification: `bun test tests/dual-host-assurance-conformance.test.ts -t 'MCP host profile'`.

import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stdin, stdout } from "node:process";
import type { Readable, Writable } from "node:stream";
import { PLUGIN_VERSION } from "../plugin_version";
import {
	isPrivilegedOperation,
	NativeAuthorityError,
	privilegedAnnotations,
	type NativeConfirmationInput,
	type NativeConfirmationPort,
} from "./interaction";
import { HostRuntime, type GateWaitNotice, type HostRuntimeOptions, type HostRuntimeProfile, type ToolMeta } from "./runtime";
import { RISK_FLOOR_DECLARATION_PATH } from "../kernel/risk_floor";
import { humanExitHint } from "../assurance/human_exit";
import type { AssuranceHostPort } from "../assurance/host_port";
import { deliveryOf, type AssuranceCoordinatorPorts } from "../assurance/coordinator";
import type { VerdictAuthority } from "../assurance/verdict_authority";
import type { SettleCommitResult } from "../assurance/workflow_autocommit";
import { readSettledTaskEvidence } from "../kernel/storage";
import { inspectStorageLayout, listLocalCandidateIntents, statusLayoutPreflight } from "../kernel/storage_paths";
import { writeSlotResult } from "../session_result_slot";
import { watchBundleIdentity, type BundleIdentityWatch } from "../plugin_source_skew";
import { parseReworkChoice, reworkExitLines, type ReworkChoice } from "../kernel/assurance_projection";
import { normalizeSettlementDisclosure } from "../kernel/validation";
import { markInSessionAgentHostProcess } from "../kernel/worktree_delegation";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

/** The MCP tools whose PreToolUse admission decides the call. */
export type GatedTool = "enroll";

/** A consumed admission, with the entry token the hook saw and the workspace it was minted for. */
export interface PhaseAdmissionGrant {
	entry_token: string | null;
	workspace: string | null;
	/** The Hook session the admission was recorded under; it becomes the run's Hook session (D5). */
	session_id: string;
}

/** One `tools/call`'s Host identity: the display/audit call id and the admission key. */
export interface HostCallIdentity {
	toolCallId: string;
	admissionId?: string;
}

/** What only a Host knows about its MCP connection; each adapter's composition root supplies one. */
export type McpHostProfile = McpHostProfileBase & McpHostCallIdentity & McpHostConfirmation;

/**
 * How one `tools/call` names its Host call: either one `_meta` key carries the
 * call id, which is also the admission key, or the Host's own identity rule
 * (D4) derives both. A Host supplies exactly one of them.
 */
type McpHostCallIdentity =
	| {
		/** The `_meta` key carrying this Host's tool-call id. */
		readonly toolCallIdMetaKey: string;
		readonly resolveHostCall?: undefined;
	}
	| {
		readonly toolCallIdMetaKey?: undefined;
		/**
		 * D4: the Host's identity rule for one `tools/call`, when the call id alone
		 * is not the admission key. `undefined` means the call names no Host
		 * session, so a privileged call refuses.
		 */
		readonly resolveHostCall: (operation: string, meta: Record<string, unknown> | undefined, messageId: string | number | null) => HostCallIdentity | undefined;
	};

/**
 * How a literal-user confirmation opens: a Host-native port (e.g. Antigravity's
 * `PreToolUse` `force_ask` grant consumer, ADR 0004), or server-initiated MCP
 * `elicitation/create`, which alone can be rejected by the Host.
 */
type McpHostConfirmation =
	| {
		/**
		 * When present, `initialize` treats a trusted versioned client as
		 * interactive without requiring MCP `capabilities.elicitation`, and
		 * `serveStdio` preserves this port instead of binding `elicitation/create`.
		 */
		readonly requestConfirmation: NativeConfirmationPort;
		readonly elicitationRejectedRefusal?: undefined;
	}
	| {
		readonly requestConfirmation?: undefined;
		/** The refusal when the Host rejects `elicitation/create`. */
		readonly elicitationRejectedRefusal: string;
	};

interface McpHostProfileBase {
	/** The `serverInfo` this server answers `initialize` with, and the Host floor it reports. */
	readonly serverInfo: { name: string; minimumHostVersion: string };
	/** The Host-adapter contract this server answers `initialize` with. */
	readonly contract: string;
	/** Client names whose `initialize` handshake may bind a trusted host version. */
	readonly trustedClientNames: ReadonlyArray<string>;
	/** The refusal when a privileged call carries no tool-call id. */
	readonly correlationMissingRefusal: string;
	/** The refusal when the connected client offers no interactive confirmation. */
	readonly elicitationUnavailableRefusal: string;
	/** The Host probe; the shared runtime never selects one. */
	readonly probeHost: HostRuntimeProfile["probeHost"];
	/** The adapter's AssuranceHostPort, built when the runtime needs its default. */
	readonly createHost: () => AssuranceHostPort & { observe(event: any): void };
	/** Builds this adapter's runtime; the MCP server never names an adapter class. */
	readonly createRuntime: (options: HostRuntimeOptions) => HostRuntime;
	/** Takes the admission the PreToolUse hook wrote for one gated call. */
	readonly consumePhaseAdmission: (toolCallId: string, operation: GatedTool) => PhaseAdmissionGrant | false | null;
	/** The Hook session correlated with one tool call in this workspace, for run continuation. */
	readonly readRunToolSession: (toolCallId: string, operation: string, workspace: string) => string | null;
	/** Runs this Host's `--hook` entry. */
	readonly dispatchHook: () => Promise<void>;
	/** This adapter module's own bundle, watched for staleness. */
	readonly bundlePath: string;
}

export const TOOLS = [
	{ name: "status", description: "Read the Kernel Assurance Projection for an exact task, or omit task_id to inspect the active workspace task.", privileged: false },
	{ name: "advance_assurance", description: "Advance frozen Assurance through deterministic QA and Review reservation. Stage in-scope task changes before calling.", privileged: false },
	{ name: "submit_review", description: "Submit the Review verdict; omit the verdict to apply the correlated reviewer receipt, or relay the reviewer's structured verdict for fingerprint comparison.", privileged: false },
	{ name: "submit_verification", description: "Submit the reserved verifier result; omit result to use the Host-observed receipt.", privileged: false },
	{ name: "enroll", description: "Enroll one validated TaskIntent in place in this workspace under the literal-user drive entry. Provide task_id, or initiative_slug alone to enroll the first queued Slice.", privileged: true },
	{ name: "request_authorization", description: "Apply exact literal-user authorization.", privileged: true },
	{ name: "revise_intent", description: "Apply a compatible TaskIntent revision.", privileged: false },
	{ name: "approve_breaking_intent_revision", description: "Approve a breaking TaskIntent revision.", privileged: true },
	{ name: "stop", description: "Stop the active task with literal-user authority.", privileged: true },
	{ name: "repair_authority_state", description: "Repair a proven recoverable stale backend claim.", privileged: false },
	{ name: "resolve_finding", description: "Resolve one open blocking or advisory finding whose cause is fixed and verified.", privileged: false },
	{ name: "refute_finding", description: "Refute one open finding by binding the fresh passing QA attestation that contradicts it.", privileged: false },
	// Spec review-receipt-mcp-submission D4: the reviewer's own receipt channel, appended after every pre-existing Tool.
	{ name: "submit_session_result", description: "Write one supervised session's JSON result into its allocated result slot.", privileged: false },
] as const;

const NEXT_INTENT_SCHEMA = {
	type: "object",
	additionalProperties: false,
	required: ["contract", "task_id", "owner", "goal", "acceptance", "scope_hint", "risk", "revision"],
	properties: {
		contract: { type: "string", enum: ["assurance_kernel/task_intent/v1"] },
		task_id: { type: "string" },
		owner: { type: "string", enum: ["user"] },
		goal: { type: "string" },
		risk: { type: "string", enum: ["routine", "material", "critical"] },
		revision: { type: "integer", minimum: 1 },
		scope_hint: { type: "array", items: { type: "string" } },
		scope_size_reason: { type: "string" },
		acceptance: {
			type: "array",
			items: {
				type: "object",
				required: ["id", "assertion", "verification"],
				properties: {
					id: { type: "string" },
					assertion: { type: "string" },
					verification: { type: "string" },
				},
			},
		},
	},
} as const;

const REVIEW_VERDICT_SCHEMA = {
	type: "object",
	required: ["contract", "role", "task_id", "snapshot_digest", "decision"],
	properties: {
		contract: { type: "string", enum: ["assurance_kernel/assurance_verdict/v2"] },
		role: { type: "string", enum: ["review"] },
		task_id: { type: "string" },
		snapshot_digest: { type: "string" },
		decision: { type: "string", enum: ["pass", "rework"] },
		approval: {
			type: "object",
			properties: {
				kind: { type: "string" },
				authority_role: { type: "string" },
				summary: { type: "string" },
				inspected_paths: { type: "array", items: { type: "string" } },
			},
		},
		findings: {
			type: "array",
			items: {
				type: "object",
				required: ["id", "kind", "summary", "evidence"],
				properties: {
					id: { type: "string" },
					kind: { type: "string", enum: ["blocking", "advisory"] },
					acceptance_id: { type: ["string", "null"] },
					summary: { type: "string" },
					evidence: { type: "object" },
				},
			},
		},
	},
} as const;

export function listMcpTools() {
	return TOOLS.map((tool) => ({
		name: tool.name,
		description: tool.description,
		inputSchema: {
			type: "object",
			properties: {
				...(tool.name === "submit_session_result" ? {} : { task_id: { type: "string" } }),
				...(tool.name === "enroll" || tool.name === "status" ? { initiative_slug: { type: "string" } } : {}),
				...(tool.name === "enroll" ? { intent: { type: "object" } } : {}),
				...(tool.name === "submit_session_result" ? { slot_id: { type: "string" }, result: { type: "string" } } : {}),
				...(tool.name === "approve_breaking_intent_revision" || tool.name === "revise_intent" ? { next_intent: NEXT_INTENT_SCHEMA } : {}),
				...(tool.name === "stop" || tool.name === "request_authorization" ? { reason: { type: "string" } } : {}),
				...(tool.name === "request_authorization"
					? {
							choice: { type: "string", enum: ["accept_verifier_dispute", "dismiss_verifier_dispute"] },
							exit: { type: "string", enum: ["grant_rounds", "accept_residual_risk", "replan"] },
							rounds: { type: "integer", minimum: 1 },
						}
					: {}),
				// An optional TaskRecord revision; a record that moved since is refused as stale.
				...(tool.name === "request_authorization" || tool.name === "approve_breaking_intent_revision" || tool.name === "stop" ? { record_revision: { type: "string" } } : {}),
				...(tool.name === "submit_review" ? { verdict: REVIEW_VERDICT_SCHEMA } : {}),
				...(tool.name === "advance_assurance"
					? {
							settlement_disclosure: {
								type: "array",
								items: { type: "string" },
								description: "Optional 3-5 concise Executor decisions and assumptions (defaults chosen, out-of-scope trade-offs, requirement reinterpretations on conflict) persisted in the durable settlement record alongside QA evidence and forwarded to Review.",
							},
						}
					: {}),
				...(tool.name === "submit_verification" ? { result: { type: "string" } } : {}),
				...(tool.name === "resolve_finding" ? { finding_id: { type: "string" } } : {}),
				...(tool.name === "refute_finding" ? { finding_id: { type: "string" }, attestation_id: { type: "string" } } : {}),
			},
			required: tool.name === "submit_session_result"
				? ["slot_id", "result"]
				: tool.name === "resolve_finding"
					? ["finding_id"]
					: tool.name === "refute_finding"
						? ["finding_id", "attestation_id"]
						: tool.name === "revise_intent"
							? ["next_intent"]
							: [],
		},
		annotations: tool.privileged ? privilegedAnnotations() : { readOnlyHint: tool.name === "status" },
	}));
}

export function supportsElicitationProtocol(value: unknown): boolean {
	return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && value >= MCP_PROTOCOL_VERSION;
}

export interface McpRuntimeOptions {
	cwd?: string;
	env?: Record<string, string | undefined>;
	parentHost?: HostRuntimeOptions["parentHost"];
	/** The Host probe this adapter's composition root chose; defaults to the profile's. */
	probeHost?: McpHostProfile["probeHost"];
	ports?: AssuranceCoordinatorPorts;
	authorityOverrides?: Partial<VerdictAuthority>;
	host?: AssuranceHostPort & { observe(event: any): void };
	interactive?: boolean;
	requestConfirmation?: NativeConfirmationPort;
	/**
	 * Takes the admission the PreToolUse hook wrote for one
	 * `enroll` call. Defaults to the
	 * profile's private file store.
	 */
	consumePhaseAdmission?: (toolCallId: string, operation: GatedTool) => PhaseAdmissionGrant | false | null;
	/**
	 * Reads the Hook session for one tool call. Defaults to the profile's implementation.
	 */
	readRunToolSession?: (toolCallId: string, operation: string, workspace: string) => string | null;
	/** The startup identity of this server's own bundle; defaults to the profile's module file. */
	bundleIdentity?: BundleIdentityWatch;
	/** Client names whose `initialize` handshake may bind a trusted host version; defaults to the profile's. */
	trustedClientNames?: ReadonlyArray<string>;
	/** The `serverInfo` this server answers `initialize` with; defaults to the profile's. */
	serverInfo?: { name: string; minimumHostVersion: string };
	/** Queries `roots/list` on a client that advertised the roots capability. */
	rootsProvider?: (signal?: AbortSignal) => Promise<ReadonlyArray<{ uri?: unknown }> | undefined>;
	/** Optional listener notified right before blocking on a native confirmation gate. */
	onGateWait?: (notice: GateWaitNotice) => void;
}

/**
 * Content-delivery-authority D7: a completed Task names the scoped content hash
 * its final attestation bound, and reports any auto settle commit. Read from
 * settled evidence after completion, so the shared coordinator result is unchanged.
 */
export function withCompletionDelivery<T>(taskId: string, result: T, root: string): T {
	if ((result as { state?: unknown })?.state !== "completed") return result;
	try {
		const record = readSettledTaskEvidence(root, taskId)?.record as { attestations?: Array<{ diff_hash?: unknown }> } | undefined;
		const diffHash = record?.attestations?.at(-1)?.diff_hash;
		const settle = (result as { settle_commit?: SettleCommitResult }).settle_commit;
		return typeof diffHash === "string" ? { ...result, delivery: deliveryOf(diffHash, settle?.committed ? settle.commit : undefined) } : result;
	} catch {
		return result;
	}
}

function deduplicateWarnings(warnings: unknown): Array<Record<string, unknown>> {
	if (!Array.isArray(warnings)) return [];
	const seen = new Set<string>();
	const out: Array<Record<string, unknown>> = [];
	for (const entry of warnings) {
		if (!entry || typeof entry !== "object") continue;
		const w = entry as Record<string, unknown>;
		const key = `${String(w.code ?? "")}:${String(w.message ?? "")}:${JSON.stringify(w.paths ?? [])}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(w);
	}
	return out;
}

function compactStatusResult(raw: Record<string, unknown>): Record<string, unknown> {
	const next: Record<string, unknown> = { ...raw };
	if (Array.isArray(next.warnings)) {
		next.warnings = deduplicateWarnings(next.warnings);
	}
	const config = next.config;
	if (config && typeof config === "object" && !Array.isArray(config)) {
		const cfg = { ...(config as Record<string, unknown>) };
		const agents = cfg.agents;
		if (agents && typeof agents === "object" && !Array.isArray(agents)) {
			const agentsObj = { ...(agents as Record<string, unknown>) };
			const profiles = agentsObj.profiles;
			if (profiles && typeof profiles === "object" && !Array.isArray(profiles)) {
				const prof = profiles as { value?: unknown; source?: unknown };
				if (prof.value && typeof prof.value === "object" && !Array.isArray(prof.value)) {
					const names = Object.keys(prof.value as Record<string, unknown>).sort();
					agentsObj.profiles = {
						count: names.length,
						names,
						...(prof.source !== undefined ? { source: prof.source } : {}),
					};
				}
			}
			cfg.agents = agentsObj;
		}
		next.config = cfg;
	}
	return next;
}

function compactAdvanceResult<T>(raw: T): T {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
	const obj = { ...(raw as Record<string, unknown>) };
	if (Array.isArray(obj.warnings)) {
		obj.warnings = deduplicateWarnings(obj.warnings);
	}
	if (Array.isArray(obj.diagnostics)) {
		obj.diagnostics = obj.diagnostics.map((entry) => {
			if (!entry || typeof entry !== "object" || Array.isArray(entry)) return entry;
			const diag = entry as Record<string, unknown>;
			if (diag.outcome !== "passed") return diag;
			const { descriptor_ref: _ref, descriptor_digest: _digest, ...compact } = diag;
			return compact;
		});
	}
	return obj as T;
}

export function createMcpRuntime(profile: McpHostProfile, options: McpRuntimeOptions = {}) {
	const host = options.host ?? profile.createHost();
	const defaultWorkspace = options.cwd ?? process.cwd();
	const trustedClientNames = options.trustedClientNames ?? profile.trustedClientNames;
	const serverInfo = options.serverInfo ?? profile.serverInfo;
	const runtime = profile.createRuntime({
		cwd: defaultWorkspace,
		env: options.env ?? process.env,
		parentHost: options.parentHost,
		probeHost: options.probeHost,
		host,
		ports: options.ports,
		authorityOverrides: options.authorityOverrides,
		interactive: options.interactive,
		requestConfirmation: options.requestConfirmation ?? profile.requestConfirmation,
	});
	runtime.bindGateWaitListener(
		options.onGateWait ??
			((notice) => {
				process.stderr.write(`[immune-brain] ${notice.message}\n`);
			}),
	);
	// Trusted Host evidence negotiated on this JSON-RPC connection. Absent
	// handshake evidence means unversioned and non-interactive: fail closed.
	let negotiatedVersion: string | undefined;
	let negotiatedInteractive = false;
	let negotiatedRoots = false;
	// One `roots/list` answer per initialized connection: `undefined` means it
	// was never queried, `null` means it was queried with no usable file root.
	let rootsWorkspace: string | null | undefined;
	let rootsProvider = options.rootsProvider;
	const connectionId = randomUUID();
	/**
	 * Resolve and bind this call's workspace (Spec antigravity-mcp-workspace-resolution
	 * D1): explicit Host `_meta` path, then the MCP roots answer, then this
	 * server's own workspace. Every workspace-scoped helper below reads the
	 * binding, never a value cached from a previous call.
	 */
	const resolveWorkspace = async (meta: Partial<ToolMeta>, signal?: AbortSignal): Promise<string> => {
		let workspace = typeof meta.workspace === "string" && isAbsolute(meta.workspace) ? meta.workspace : undefined;
		if (!workspace && rootsProvider && (negotiatedRoots || options.rootsProvider)) {
			if (rootsWorkspace === undefined) {
				let roots: ReadonlyArray<{ uri?: unknown }> | undefined;
				try {
					roots = await rootsProvider(signal);
				} catch {
					roots = undefined;
				}
				rootsWorkspace = firstFileRootPath(roots) ?? null;
			}
			workspace = rootsWorkspace ?? undefined;
		}
		if (!workspace) workspace = defaultWorkspace;
		runtime.bindWorkspace(workspace);
		return workspace;
	};
	// Spec branch-boundary D3: hooks run every new build in a fresh process, but
	// this long-lived server keeps the bundle it started with. Once that file
	// changes, authority calls refuse with a reconnect action instead of failing
	// later as an unrelated refusal such as run_entry_required.
	const bundle = options.bundleIdentity ?? watchBundleIdentity(profile.bundlePath);
	const kernelCliCandidate = resolve(dirname(profile.bundlePath), "../../bin/imm-kernel");
	const kernelCliPath = existsSync(kernelCliCandidate) ? kernelCliCandidate : null;
	const staleBundleMessage = () => `this MCP server started from ${bundle.path}, which changed on disk after startup; it still runs the old bundle`;
	const consumeAdmission = options.consumePhaseAdmission ?? ((toolCallId: string, operation: GatedTool) => profile.consumePhaseAdmission(toolCallId, operation));
	// The environment version fallback stays disabled on this connection: these
	// gates judge only a version bound from the trusted handshake, so the probe
	// never reads the environment here. A session without one is refused with
	// the injected probe's own reason.
	const sessionProbe = options.probeHost ?? profile.probeHost;
	const probeNegotiatedHost = (version = negotiatedVersion) => sessionProbe({}, process.platform, version);
	/** Trusted Host evidence first, then the native interaction capability when the tool needs one. */
	const requireTrustedHost = (needsInteraction: boolean): void => {
		const probe = probeNegotiatedHost();
		if (!probe.ok) throw new NativeAuthorityError("unsupported_host", probe.reason);
		if (needsInteraction && !negotiatedInteractive)
			throw new NativeAuthorityError("unsupported_host", profile.elicitationUnavailableRefusal);
	};
	// The phase entry gate, before any preparation or native dialog. The hook
	// decided on the session's literal entry; no admission for this exact call
	// means no hook saw it, which refuses. The admission is single-use and bound
	// to its call, operation, Hook session and live entry, so it is this call's
	// session correlation on every Host. ADR 0025: its entry token stands in for
	// the native gate only in the workspace the token was minted for; a token-less
	// admission still needs the native gate.
	let hookSessionId: string | null = null;
	const requireRunEntry = (operation: GatedTool, workspace: string, admissionId: string): string | undefined => {
		const grant = consumeAdmission(admissionId, operation);
		if (!grant) throw new NativeAuthorityError("run_entry_required", `${operation} needs a literal-user drive entry in this session`);
		// D5: the admission's own session is this run's Hook session, not the transport connection.
		hookSessionId = grant.session_id;
		if (!grant.entry_token) return undefined;
		let current: string | null = null;
		try { current = realpathSync(workspace); } catch { /* an unresolvable workspace refuses */ }
		if (!current || grant.workspace !== current)
			throw new NativeAuthorityError("run_entry_required", `${operation} runs in a workspace other than the one drive was entered in`);
		return grant.entry_token;
	};
	/** The gate of `enroll`: Host evidence, then the run entry. */
	const gatedToolMeta = (name: GatedTool, taskId: string, workspace: string, meta: Partial<ToolMeta>): ToolMeta => {
		requireTrustedHost(true);
		const toolCallId = meta.toolCallId ?? `call-${name}`;
		const entryToken = requireRunEntry(name, workspace, meta.admissionId ?? toolCallId);
		return {
			sessionId: hookSessionId ?? meta.sessionId ?? connectionId,
			toolCallId,
			...(meta.admissionId ? { admissionId: meta.admissionId } : {}),
			workspace,
			taskId,
			...(meta.initiativeSlug ? { initiativeSlug: meta.initiativeSlug } : {}),
			...(entryToken ? { entryToken } : {}),
			interactive: meta.interactive ?? options.interactive ?? negotiatedInteractive,
			signal: meta.signal,
		};
	};
	const refuseSuppliedAuthority = (args: Record<string, unknown>) => {
		if ("native_decision" in args) throw new Error("native_decision cannot be supplied in tool arguments");
		if ("entry_token" in args) throw new Error("entry_token cannot be supplied in tool arguments");
	};
	return {
		profile,
		runtime,
		host,
		connectionId,
		listTools: listMcpTools,
		trustedClientNames,
		serverInfo,
		bindClientHandshake(identity: { version: string; interactive: boolean; protocolVersion?: string; roots?: boolean }) {
			negotiatedVersion = identity.version || undefined;
			negotiatedInteractive = identity.interactive && (Boolean(profile.requestConfirmation) || supportsElicitationProtocol(identity.protocolVersion));
			negotiatedRoots = identity.roots === true;
			// A re-initialize re-negotiates the connection: a cached root answer no longer applies.
			rootsWorkspace = undefined;
			runtime.bindHostVersion(negotiatedVersion);
		},
		bindRootsProvider(provider: NonNullable<McpRuntimeOptions["rootsProvider"]>) {
			rootsProvider = provider;
		},
		/** `notifications/roots/list_changed`: the next call queries `roots/list` again. */
		clearRootsWorkspace() {
			rootsWorkspace = undefined;
		},
		bindNativeConfirmation(port: NativeConfirmationPort) {
			runtime.bindNativeConfirmation(port);
		},
		sessionInteractive: () => negotiatedInteractive,
		async callTool(name: string, args: Record<string, unknown>, meta: Partial<ToolMeta> = {}) {
			const workspace = await resolveWorkspace(meta, meta.signal);
			if (name !== "status" && bundle.stale()) throw new NativeAuthorityError("plugin_bundle_stale", staleBundleMessage());
			const readToolSession = options.readRunToolSession ?? profile.readRunToolSession;
			const observedSession = readToolSession(meta.toolCallId ?? `call-${name}`, name, workspace);
			if (observedSession) hookSessionId = observedSession;
			// Spec review-receipt-mcp-submission D4: the reviewer's receipt. Workspace
			// scoped, never privileged (a native gate would be denied under `dontAsk`),
			// so it names no task and dispatches before the trusted-host check.
			if (name === "submit_session_result") {
				refuseSuppliedAuthority(args);
				if (typeof args.slot_id !== "string") throw new Error("slot_id is required");
				if (typeof args.result !== "string") throw new Error("result is required");
				return { contract: "immune_brain/session_result/v1", slot_id: args.slot_id, sha256: writeSlotResult(workspace, args.slot_id, args.result) };
			}
			// Read-only status must stay usable without trusted Host evidence, so it
			// is dispatched before the capability probe rejects unversioned hosts.
			// Omitted task_id resolves the active workspace task or reports idle.
			if (name === "status") {
				refuseSuppliedAuthority(args);
				const explicitTaskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
				const initiativeSlug = typeof args.initiative_slug === "string" ? args.initiative_slug.trim() : "";
				const layoutPreflight = statusLayoutPreflight(await inspectStorageLayout(workspace));
				const localIntents = listLocalCandidateIntents(workspace);
				const activeTaskId = layoutPreflight.blocked_by || explicitTaskId ? null : runtime.resolveActiveTaskId();
				const targetTaskId = explicitTaskId || activeTaskId;
				const baseResult = !layoutPreflight.blocked_by && targetTaskId
					? await runtime.status(targetTaskId)
					: {
							contract: "assurance_kernel/assurance_projection/v1",
							task_id: explicitTaskId || null,
							active_task: null,
							error: null,
							claim: null,
							projection: null,
						};
				const enrollmentBlockers = !layoutPreflight.blocked_by && (explicitTaskId || initiativeSlug)
					? await runtime.preflightEnrollmentBlockers({
							...(explicitTaskId ? { taskId: explicitTaskId } : {}),
							...(initiativeSlug ? { initiativeSlug } : {}),
						})
					: null;
				const baseWarnings = deduplicateWarnings([
					...("warnings" in baseResult && Array.isArray(baseResult.warnings) ? baseResult.warnings : []),
					...layoutPreflight.warnings,
				]);
				const result = compactStatusResult({
					plugin_version: PLUGIN_VERSION,
					...baseResult,
					...(!explicitTaskId && activeTaskId ? { active_task: activeTaskId } : {}),
					...(enrollmentBlockers !== null ? { enrollment_blockers: enrollmentBlockers } : {}),
					risk_floor: {
						present: existsSync(join(workspace, RISK_FLOOR_DECLARATION_PATH)),
						path: RISK_FLOOR_DECLARATION_PATH,
					},
					storage_layout: layoutPreflight.storage_layout,
					local_intents: localIntents,
					...(kernelCliPath ? { kernel_cli_path: kernelCliPath } : {}),
					loaded_bundle: { path: bundle.path, sha256_prefix: bundle.sha256?.slice(0, 12) ?? null },
					...(baseWarnings.length > 0 ? { warnings: baseWarnings } : {}),
				});
				if (bundle.stale()) {
					const warnings = deduplicateWarnings(result.warnings);
					const recoveryAction = "reconnect the immune-brain MCP server (/mcp, then reconnect immune-brain) so it loads the current bundle, then retry in the current Host";
					return {
						...result,
						blocked_by: "plugin_bundle_stale",
						recovery_action: recoveryAction,
						warnings: [...warnings, { code: "plugin_bundle_stale", paths: [bundle.path], message: `${staleBundleMessage()}; authority calls refuse until the immune-brain MCP server is reconnected` }],
					};
				}
				if (layoutPreflight.blocked_by) {
					return {
						...result,
						blocked_by: layoutPreflight.blocked_by,
						recovery_action: layoutPreflight.recovery_action,
					};
				}
				return result;
			}
			// Enrollment accepts task_id, or initiative_slug alone (auto-resolving the first queued Slice).
			if (name === "enroll") {
				refuseSuppliedAuthority(args);
				if (args.initiative_slug !== undefined && (typeof args.initiative_slug !== "string" || !args.initiative_slug.trim())) {
					throw new Error("initiative_slug must be a non-empty string");
				}
				const initiativeSlug = typeof args.initiative_slug === "string" ? args.initiative_slug.trim() : undefined;
				const rawTaskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
				const taskId = rawTaskId || (initiativeSlug ? await runtime.resolveInitiativeFirstTaskId(initiativeSlug) : "");
				if (!taskId) throw new Error("task_id or initiative_slug is required");
				return runtime.enroll(
					taskId,
					gatedToolMeta(name, taskId, workspace, {
						...meta,
						...(initiativeSlug ? { initiativeSlug } : {}),
						...(args.intent !== undefined ? { inlineIntent: args.intent } : {}),
					}),
				);
			}
			const explicitTaskId = typeof args.task_id === "string" ? args.task_id.trim() : "";
			const taskId = explicitTaskId || (runtime.resolveActiveTaskId() ?? "");
			if (!taskId) throw new Error("task_id is required");
			refuseSuppliedAuthority(args);
			// The environment version fallback is disabled on this connection:
			// only a version bound from the trusted initialize handshake may
			// reach authority-mutating tools. Automatic stale-claim repair is
			// deterministic and needs no native interaction.
			requireTrustedHost(name !== "repair_authority_state");
			const toolMeta: ToolMeta = {
				sessionId: hookSessionId ?? meta.sessionId ?? connectionId,
				toolCallId: meta.toolCallId ?? `call-${name}`,
				...(meta.admissionId ? { admissionId: meta.admissionId } : {}),
				workspace,
				taskId,
				interactive: meta.interactive ?? options.interactive ?? negotiatedInteractive,
				signal: meta.signal,
			};
			if (name === "advance_assurance") {
				const settlementDisclosure = args.settlement_disclosure !== undefined
					? normalizeSettlementDisclosure(args.settlement_disclosure)
					: undefined;
				return compactAdvanceResult(withCompletionDelivery(taskId, await runtime.advance(taskId, toolMeta.signal, toolMeta, settlementDisclosure), workspace));
			}
			if (name === "submit_review") {
				// ADR 0017: an absent verdict is the receipt-bound submission.
				return withCompletionDelivery(taskId, await runtime.submitReview(taskId, Object.hasOwn(args, "verdict") ? args.verdict : undefined, toolMeta), workspace);
			}
			if (name === "submit_verification") {
				if (args.result !== undefined && typeof args.result !== "string") throw new Error("result must be a string");
				return withCompletionDelivery(taskId, await runtime.submitVerification(taskId, args.result as string | undefined, toolMeta), workspace);
			}
			if (name === "revise_intent") {
				if (!Object.hasOwn(args, "next_intent")) throw new Error("next_intent is required");
				return runtime.reviseIntent(taskId, args.next_intent);
			}
			if (name === "resolve_finding") {
				// Structural only. Which findings may be resolved, and when, stays
				// the reducer's decision; duplicating it here would create a second
				// authority that could drift from the Kernel.
				if (typeof args.finding_id !== "string" || !args.finding_id) throw new Error("finding_id is required");
				return runtime.resolveFinding(taskId, args.finding_id);
			}
			if (name === "refute_finding") {
				// Structural only, exactly like resolve_finding: the reducer owns
				// which findings may be refuted and with which evidence.
				if (typeof args.finding_id !== "string" || !args.finding_id) throw new Error("finding_id is required");
				if (typeof args.attestation_id !== "string" || !args.attestation_id) throw new Error("attestation_id is required");
				return runtime.refuteFinding(taskId, args.finding_id, args.attestation_id);
			}
			if (name === "request_authorization" || name === "approve_breaking_intent_revision" || name === "stop" || name === "repair_authority_state") {
				return runtime.authorize(taskId, name, toolMeta, args);
			}
			throw new Error(`unknown tool ${name}`);
		},
		observe: (event: unknown) => host.observe(event),
		shutdown: () => runtime.shutdown(),
		aborts: new Map<string | number, AbortController>(),
	};
}

export interface JsonRpc {
	jsonrpc: "2.0";
	id?: string | number | null;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: { code: number; message: string; data?: Record<string, unknown> };
}

function hostCallIdentity(meta: Record<string, unknown> | undefined, key: string): HostCallIdentity | undefined {
	if (!meta) return undefined;
	const toolCallId = meta[key];
	return typeof toolCallId === "string" && toolCallId ? { toolCallId, admissionId: toolCallId } : undefined;
}

/**
 * The workspace Antigravity names on every `tools/call` (E2). A relative, empty
 * or non-string entry is not a workspace and never binds.
 */
function metaWorkspacePath(meta: Record<string, unknown> | undefined): string | undefined {
	const paths = meta?.["antigravity.google/workspace_paths"];
	if (!Array.isArray(paths) || typeof paths[0] !== "string") return undefined;
	const first = paths[0].trim();
	return first && isAbsolute(first) ? first : undefined;
}

/** The first `roots/list` root that is a usable local directory URI. */
function firstFileRootPath(roots: ReadonlyArray<{ uri?: unknown }> | undefined): string | undefined {
	for (const root of roots ?? []) {
		const uri = root?.uri;
		if (typeof uri !== "string" || !uri.startsWith("file://")) continue;
		try {
			const path = fileURLToPath(uri);
			if (isAbsolute(path)) return path;
		} catch {
			// A URI that is not a local file path is not a workspace.
		}
	}
	return undefined;
}

const BLOCKED_RESULT_STATES = new Set(["blocked", "rejected", "failed", "authority_conflict", "settlement_unknown", "review_preparation_failed"]);

function isBlockedResult(result: unknown): result is Record<string, unknown> {
	if (result === null || typeof result !== "object") return false;
	const { state, blocked_by, error } = result as { state?: unknown; blocked_by?: unknown; error?: unknown };
	return BLOCKED_RESULT_STATES.has(String(state)) || Boolean(blocked_by) || Boolean(error);
}

/** The way out of the active run (ADR 0045), or null when no run holds this workspace. */
function activeRunExit(mcp: McpRuntime, name: string): string | null {
	// The reviewer's own receipt tool answers to a reviewer, not to the run's user.
	if (name === "submit_session_result") return null;
	const taskId = mcp.runtime.resolveActiveTaskId();
	return taskId ? humanExitHint(taskId) : null;
}

function rpcError(error: unknown, exit: string | null): { code: number; message: string; data?: Record<string, unknown> } {
	const native = error instanceof NativeAuthorityError ? error : null;
	const message = error instanceof Error ? error.message : String(error);
	// A user who just declined a dialog needs no reminder of the other ones.
	const human_exit = native?.reasonCode === "user_denied" || native?.reasonCode === "user_cancelled" ? null : exit;
	const data = {
		...(native ? { reason_code: native.reasonCode, recovery_action: native.recoveryAction } : {}),
		...(human_exit ? { human_exit } : {}),
	};
	return {
		code: -32000,
		message: human_exit ? `${message}; ${human_exit}` : message,
		...(Object.keys(data).length > 0 ? { data } : {}),
	};
}

function encodeMessage(message: JsonRpc): Buffer {
	return Buffer.from(`${JSON.stringify(message)}\n`);
}

/** One connected MCP server: the shared transport plus this Host's profile and runtime. */
export type McpRuntime = ReturnType<typeof createMcpRuntime>;

export async function handleJsonRpc(message: JsonRpc, mcp: McpRuntime): Promise<JsonRpc | null> {
	if (message.method === "initialize") {
		const params = (message.params ?? {}) as {
			protocolVersion?: unknown;
			clientInfo?: { name?: unknown; version?: unknown };
			capabilities?: Record<string, unknown>;
		};
		// Trust binds to the trusted client identity for this server: name,
		// parseable version at the floor, plus the negotiated capabilities. Any
		// other client name stays unversioned and non-interactive; read-only status
		// remains usable.
		const trustedClient = mcp.trustedClientNames.includes(String(params.clientInfo?.name ?? ""));
		const elicitation = params.capabilities?.elicitation;
		const roots = params.capabilities?.roots;
		mcp.bindClientHandshake({
			version: trustedClient && typeof params.clientInfo?.version === "string" ? params.clientInfo.version : "",
			protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : undefined,
			interactive:
				trustedClient &&
				(Boolean(mcp.profile.requestConfirmation) || (elicitation !== null && typeof elicitation === "object" && !Array.isArray(elicitation))),
			roots: trustedClient && roots !== null && typeof roots === "object" && !Array.isArray(roots),
		});
		return {
			jsonrpc: "2.0",
			id: message.id ?? null,
			result: {
				protocolVersion: MCP_PROTOCOL_VERSION,
					serverInfo: {
						name: mcp.serverInfo.name,
						version: PLUGIN_VERSION,
						contract: mcp.profile.contract,
						minimumHostVersion: mcp.serverInfo.minimumHostVersion,
					},
				capabilities: { tools: {} },
			},
		};
	}
	if (message.method === "notifications/initialized") return null;
	// The client's root list moved: the next call queries `roots/list` again.
	if (message.method === "notifications/roots/list_changed") {
		mcp.clearRootsWorkspace();
		return null;
	}
	if (message.method === "notifications/cancelled") {
		const requestId = (message.params as { requestId?: string | number } | undefined)?.requestId;
		if (requestId !== undefined) mcp.aborts.get(requestId)?.abort(new Error("notifications/cancelled"));
		return null;
	}
	if (message.method === "tools/list") {
		return { jsonrpc: "2.0", id: message.id ?? null, result: { tools: mcp.listTools() } };
	}
	if (message.method === "tools/call") {
		const params = (message.params ?? {}) as { name?: string; arguments?: Record<string, unknown>; _meta?: Record<string, unknown> };
		const requestId = message.id ?? `anon-${Date.now()}`;
		const ac = new AbortController();
		mcp.aborts.set(requestId, ac);
		const name = String(params.name ?? "");
		try {
			const interactive = mcp.sessionInteractive();
			// An untrusted or non-interactive client is refused as such before its
			// call identity is judged, so the refusal names the actual cause.
			if (isPrivilegedOperation(name) && !interactive) {
				throw new NativeAuthorityError("unsupported_host", mcp.profile.elicitationUnavailableRefusal);
			}
			const identity = mcp.profile.resolveHostCall
				? mcp.profile.resolveHostCall(name, params._meta, message.id ?? "stdio")
				: hostCallIdentity(params._meta, mcp.profile.toolCallIdMetaKey);
			if (isPrivilegedOperation(name) && !identity) {
				throw new NativeAuthorityError("correlation_missing", mcp.profile.correlationMissingRefusal);
			}
			const sessionId = mcp.connectionId;
			const toolCallId = identity?.toolCallId ?? String(message.id ?? "stdio");
			const result = await mcp.callTool(name, params.arguments ?? {}, {
				sessionId,
				toolCallId,
				...(identity?.admissionId ? { admissionId: identity.admissionId } : {}),
				workspace: metaWorkspacePath(params._meta),
				interactive,
				requiresUserInteraction: isPrivilegedOperation(name),
				signal: ac.signal,
			});
			const exit = isBlockedResult(result) ? activeRunExit(mcp, name) : null;
			return {
				jsonrpc: "2.0",
				id: message.id ?? null,
				result: { content: [{ type: "text", text: JSON.stringify(exit ? { ...(result as object), human_exit: exit } : result) }] },
			};
		} catch (error) {
			return {
				jsonrpc: "2.0",
				id: message.id ?? null,
				error: rpcError(error, activeRunExit(mcp, name)),
			};
		} finally {
			mcp.aborts.delete(requestId);
		}
	}
	if (message.id === undefined) return null;
	return { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `unknown method ${message.method}` } };
}

async function writeReply(output: Writable, reply: JsonRpc): Promise<void> {
	const payload = encodeMessage(reply);
	await new Promise<void>((resolve, reject) => {
		if (!output.writable) {
			reject(new Error("output stream is not writable"));
			return;
		}
		let settled = false;
		const cleanup = () => {
			output.off("drain", onDrain);
			output.off("error", onError);
			output.off("close", onClose);
		};
		const onDrain = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};
		const onError = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};
		const onClose = () => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error("output stream closed before write drained"));
		};
		output.once("error", onError);
		output.once("close", onClose);
		const ok = output.write(payload, (error) => {
			if (settled) return;
			if (error) {
				settled = true;
				cleanup();
				reject(error);
			}
		});
		if (ok) {
			settled = true;
			cleanup();
			resolve();
			return;
		}
		output.once("drain", onDrain);
	});
}

export function elicitationParams(input: NativeConfirmationInput) {
	if (input.verifierDispute) {
		const dispute = input.verifierDispute;
		return { mode: "form", message: `Resolve this Review verifier dispute for ${input.taskId}.\n\nClaim: ${dispute.claim}\nTrigger: ${dispute.trigger}\nCaller chain: ${dispute.caller_chain.join(" → ")}\nCounter-path: ${dispute.counter_path}`,
			requestedSchema: { type: "object", properties: { choice: { type: "string", title: "Decision", enum: ["accept_verifier_dispute", "dismiss_verifier_dispute"] } }, required: ["choice"] } };
	}
	if (input.reworkExits) {
		const exits = input.reworkExits;
		const exitValues = [
			"grant_rounds",
			...(exits.accept_residual_risk ? ["accept_residual_risk"] : []),
			"replan",
		];
		return {
			mode: "form",
			message: `Choose how to resolve this replan boundary for ${input.taskId}.\n\n${[
				`Operation: ${input.operation}`,
				`Task: ${input.taskId}`,
				input.risk ? `Risk: ${input.risk}` : null,
				input.bindingDigest ? `Binding digest: ${input.bindingDigest}` : null,
				...reworkExitLines(exits),
			].filter(Boolean).join("\n")}`,
			requestedSchema: {
				type: "object",
				properties: {
					exit: { type: "string", title: "Exit", enum: exitValues, default: "grant_rounds" },
					rounds: {
						type: "integer",
						title: "Further Review rounds (grant_rounds)",
						minimum: exits.grant_rounds.min,
						maximum: exits.grant_rounds.max,
						default: exits.grant_rounds.min,
					},
					...(exits.accept_residual_risk
						? { reason: { type: "string", title: "Reason for accepting residual risk (accept_residual_risk)" } }
						: {}),
				},
				required: ["exit"],
			},
		};
	}
	if (input.initiativeSerial) {
		const serial = input.initiativeSerial;
		const queueLines = serial.queue.map((item, idx) => `${idx + 1}. ${item.sliceId} (${item.taskId}, risk=${item.risk})`);
		const details = [
			`Operation: ${input.operation}`,
			`Initiative: ${serial.initiativeId} (${serial.carrier})`,
			`Plan digest: ${serial.planDigest}`,
			`First task: ${input.taskId}`,
			`Queue (${serial.queue.length}): ${queueLines.join("; ")}`,
			"Mode: worktree-free serial in-place execution on current branch with scoped commitSettledDelivery per settled Slice (zero pushes, unrelated unstaged files preserved)",
			serial.haltedAt ? `Serial stop boundary: ${serial.haltedAt.sliceId} (${serial.haltedAt.taskId}) — ${serial.haltedAt.reason}` : null,
			input.gitBaseNotice,
		].filter(Boolean);
		return {
			mode: "form",
			message: `Authorize serial execution for Initiative ${serial.initiativeId}?\n\n${details.join("\n")}`,
			requestedSchema: { type: "object", properties: {} },
		};
	}
	const details = [
		`Operation: ${input.operation}`,
		`Task: ${input.taskId}`,
		input.risk ? `Risk: ${input.risk}` : null,
		input.intentRevision !== undefined ? `Intent revision: ${input.intentRevision}` : null,
		input.intentContentHash ? `Intent hash: ${input.intentContentHash}` : null,
		input.bindingDigest ? `Binding digest: ${input.bindingDigest}` : null,
		input.gitBaseNotice,
		input.reviewRetryNotice,
	].filter(Boolean);
	return {
		mode: "form",
		message: `Authorize this exact Immune-Brain operation?\n\n${details.join("\n")}`,
		requestedSchema: { type: "object", properties: {} },
	};
}

export interface ServeStdioOptions extends McpRuntimeOptions {
	input?: Readable;
	output?: Writable;
	runtime?: McpRuntime;
	exit?: (code: number) => void;
}

export async function serveStdio(profile: McpHostProfile, options: ServeStdioOptions = {}): Promise<void> {
	markInSessionAgentHostProcess(`mcp_stdio:${profile.serverInfo.name}`);
	const { input = stdin, output = stdout, runtime, exit = (code: number) => { process.exit(code); }, ...runtimeOptions } = options;
	const mcp = runtime ?? createMcpRuntime(profile, { cwd: process.cwd(), ...runtimeOptions });
	let buffer = Buffer.alloc(0);
	let accepting = true;
	let requestSequence = 0;
	const inFlight = new Set<Promise<void>>();
	const pending = new Map<string, {
		resolve: (response: JsonRpc) => void;
		reject: (error: Error) => void;
	}>();
	let chain = Promise.resolve();
	// One `tools/call` at a time: `callTool` binds the workspace it resolved on the
	// shared runtime, so an interleaved call would move that binding mid-call.
	// Native interactions still settle through `pending` on the input stream, which
	// is why a call is not awaited inline here.
	let callChain: Promise<void> = Promise.resolve();

	const rejectPending = (error: Error): void => {
		for (const item of pending.values()) item.reject(error);
		pending.clear();
	};

	if (!profile.requestConfirmation && !options.requestConfirmation) {
		mcp.bindNativeConfirmation(async (input) => {
			if (!accepting) throw new NativeAuthorityError("interaction_not_opened", "MCP connection is closed");
			if (input.signal?.aborted) throw new NativeAuthorityError("user_cancelled", "Tool call was cancelled");
			const requestId = `immune-brain:elicitation:${mcp.connectionId}:${++requestSequence}`;
			let abortListener: (() => void) | undefined;
			const response = new Promise<JsonRpc>((resolve, reject) => {
				pending.set(requestId, { resolve, reject });
				abortListener = () => {
					pending.delete(requestId);
					reject(new NativeAuthorityError("user_cancelled", "Tool call was cancelled"));
				};
				input.signal?.addEventListener("abort", abortListener, { once: true });
			});
			try {
				await writeReply(output, {
					jsonrpc: "2.0",
					id: requestId,
					method: "elicitation/create",
					params: elicitationParams(input),
				});
				const reply = await response;
				if (reply.error) {
					if (reply.error.code === -32601) {
						throw new NativeAuthorityError("unsupported_host", profile.elicitationRejectedRefusal);
					}
					throw new NativeAuthorityError("correlation_missing", `MCP elicitation failed: ${reply.error.message}`);
				}
				const result = reply.result;
				const action = typeof result === "object" && result !== null && !Array.isArray(result)
					? (result as { action?: unknown }).action
					: undefined;
				if (action !== "accept" && action !== "decline" && action !== "cancel") {
					throw new NativeAuthorityError("correlation_missing", "MCP elicitation returned an invalid action");
				}
				let reworkChoice: ReworkChoice | undefined;
				let verifierChoice: "accept_verifier_dispute" | "dismiss_verifier_dispute" | undefined;
				if (action === "accept" && input.verifierDispute) {
					const content = (result as { content?: unknown }).content;
					if (!content || typeof content !== "object" || Array.isArray(content)
						|| Object.keys(content).length !== 1 || !["accept_verifier_dispute", "dismiss_verifier_dispute"].includes(String((content as { choice?: unknown }).choice)))
						throw new NativeAuthorityError("correlation_missing", "MCP elicitation accept content did not match the verifier dispute schema");
					verifierChoice = (content as { choice: "accept_verifier_dispute" | "dismiss_verifier_dispute" }).choice;
				} else if (action === "accept" && input.reworkExits) {
					const parsed = parseReworkChoice(input.reworkExits, (result as { content?: unknown }).content);
					if (!parsed) {
						throw new NativeAuthorityError("correlation_missing", "MCP elicitation accept content did not match the requested exit schema");
					}
					reworkChoice = parsed;
				} else if (action === "accept") {
					const content = (result as { content?: unknown }).content;
					const keys = typeof content === "object" && content !== null && !Array.isArray(content) ? Object.keys(content) : null;
					const valid = keys !== null && keys.length === 0;
					if (!valid) {
						throw new NativeAuthorityError("correlation_missing", "MCP elicitation accept content did not match the requested schema");
					}
				}
				return {
					decision: action,
					requestId,
					...(reworkChoice ? { reworkChoice } : {}),
					...(verifierChoice ? { verifierChoice } : {}),
				};
			} finally {
				pending.delete(requestId);
				if (abortListener) input.signal?.removeEventListener("abort", abortListener);
			}
		});
	}

	// The shared transport is bidirectional, so `roots/list` uses the same
	// pending-request map as `elicitation/create`. A client that answers with an
	// error or without usable roots leaves the workspace to the next fallback.
	mcp.bindRootsProvider(async (signal) => {
		if (!accepting) return undefined;
		const requestId = `immune-brain:roots:${mcp.connectionId}:${++requestSequence}`;
		let abortListener: (() => void) | undefined;
		const response = new Promise<JsonRpc>((resolve, reject) => {
			pending.set(requestId, { resolve, reject });
			abortListener = () => {
				pending.delete(requestId);
				reject(new NativeAuthorityError("user_cancelled", "Tool call was cancelled"));
			};
			signal?.addEventListener("abort", abortListener, { once: true });
		});
		try {
			await writeReply(output, { jsonrpc: "2.0", id: requestId, method: "roots/list", params: {} });
			const reply = await response;
			const roots = reply.error ? undefined : (reply.result as { roots?: unknown } | undefined)?.roots;
			return Array.isArray(roots) ? (roots as Array<{ uri?: unknown }>) : undefined;
		} catch {
			return undefined;
		} finally {
			pending.delete(requestId);
			if (abortListener) signal?.removeEventListener("abort", abortListener);
		}
	});

	const runCall = (parsed: JsonRpc): void => {
		const task = callChain.then(() => handleJsonRpc(parsed, mcp)).then(async (reply) => {
			if (reply) await writeReply(output, reply);
		}).catch(() => {
			void executeShutdown(1);
		});
		callChain = task;
		inFlight.add(task);
		void task.finally(() => inFlight.delete(task));
	};

	const routeResponse = (obj: Record<string, unknown>): boolean => {
		const id = typeof obj.id === "string" ? obj.id : "";
		const waiter = id ? pending.get(id) : undefined;
		if (waiter) {
			pending.delete(id);
			const hasResult = Object.hasOwn(obj, "result");
			const hasError = Object.hasOwn(obj, "error");
			if (obj.jsonrpc !== "2.0" || obj.method !== undefined || hasResult === hasError) {
				waiter.reject(new NativeAuthorityError("correlation_missing", "malformed MCP elicitation response"));
			} else {
				waiter.resolve(obj as unknown as JsonRpc);
			}
			return true;
		}
		return obj.method === undefined && obj.id !== undefined;
	};

	const drainStdio = async (): Promise<void> => {
		while (true) {
			const newline = buffer.indexOf("\n");
			if (newline < 0) return;
			const body = buffer.subarray(0, newline).toString("utf8").trim();
			buffer = buffer.subarray(newline + 1);
			if (!body) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(body);
			} catch {
				await writeReply(output, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
				continue;
			}
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
				await writeReply(output, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } });
				continue;
			}
			const obj = parsed as Record<string, unknown>;
			if (routeResponse(obj)) continue;
			if (obj.jsonrpc !== "2.0") {
				await writeReply(output, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: jsonrpc must be '2.0'" } });
				continue;
			}
			if (routeResponse(obj)) continue;
			if (typeof obj.method !== "string" || !obj.method) {
				const id = obj.id !== undefined && (typeof obj.id === "string" || typeof obj.id === "number") ? obj.id : null;
				await writeReply(output, { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request: missing method" } });
				continue;
			}
			if (obj.id !== undefined && typeof obj.id !== "string" && typeof obj.id !== "number" && obj.id !== null) {
				await writeReply(output, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: invalid id type" } });
				continue;
			}
			if (obj.method === "tools/call" && obj.id === undefined) {
				await writeReply(output, { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request: tools/call requires an id" } });
				continue;
			}
			const rpc = parsed as JsonRpc;
			if (rpc.method === "notifications/cancelled") {
				const requestId = (rpc.params as { requestId?: string | number } | undefined)?.requestId;
				if (typeof requestId === "string" && pending.has(requestId)) {
					pending.get(requestId)?.reject(new NativeAuthorityError("user_cancelled", "native interaction was cancelled"));
					pending.delete(requestId);
				} else if (requestId !== undefined) {
					mcp.aborts.get(requestId)?.abort(new Error("notifications/cancelled"));
				}
				continue;
			}
			if (rpc.method === "tools/call") {
				if (!accepting) {
					if (rpc.id !== undefined) await writeReply(output, { jsonrpc: "2.0", id: rpc.id, error: { code: -32000, message: "stdio closed" } });
					continue;
				}
				runCall(rpc);
				continue;
			}
			const reply = await handleJsonRpc(rpc, mcp);
			if (reply) await writeReply(output, reply);
		}
	};

	let resolveStdio = () => {};
	let shutdownPromise: Promise<void> | null = null;
	const executeShutdown = (code = 0): Promise<void> => {
		if (shutdownPromise) return shutdownPromise;
		shutdownPromise = (async () => {
			accepting = false;
			for (const ac of mcp.aborts.values()) ac.abort(new Error("stdio closed"));
			rejectPending(new NativeAuthorityError("user_cancelled", "MCP connection closed during native interaction"));
			await Promise.race([
				Promise.allSettled([...inFlight]),
				new Promise<void>((resolve) => setTimeout(resolve, 200)),
			]);
			await mcp.shutdown();
			if (output.writable && typeof output.end === "function") {
				await new Promise<void>((cb) => output.end(() => cb()));
			}
			process.exitCode = code;
			exit(code);
			resolveStdio();
		})();
		return shutdownPromise;
	};

	await new Promise<void>((resolve) => {
		resolveStdio = resolve;
		output.on("error", () => {
			void executeShutdown(1);
		});
		output.on("close", () => {
			void executeShutdown(0);
		});
		input.on("data", (chunk: Buffer | string) => {
			if (!accepting) return;
			chain = chain.then(async () => {
				if (!accepting) return;
				buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
				await drainStdio();
			}).catch(() => {
				void executeShutdown(1);
			});
		});
		input.on("end", () => {
			void chain.then(() => executeShutdown(0));
		});
		input.on("close", () => {
			void chain.then(() => executeShutdown(0));
		});
		input.on("error", () => {
			void executeShutdown(1);
		});
	});
}

/**
 * Starts this adapter's own entrypoint: `--hook` runs the Host's hook dispatch,
 * anything else serves stdio. A module bundled beside this entrypoint starts
 * nothing.
 */
export function runMcpEntry(profile: McpHostProfile, entrySuffixes: ReadonlyArray<string>): void {
	const entry = process.argv[1] ?? "";
	if (!entrySuffixes.some((suffix) => entry.endsWith(suffix))) return;
	if (process.argv.includes("--hook")) void profile.dispatchHook();
	else void serveStdio(profile);
}
