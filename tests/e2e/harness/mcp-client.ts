// The Parent side of a journey that drives the packed plugin's MCP server directly: the test is
// the Host's MCP client (Spec e2e-release-gate D2). It accepts every native elicitation, as the
// user would, and counts them. Black box: process boundaries only, no runtime imports.

import { join } from "node:path";

type Json = Record<string, any>;
export const TOOL_PREFIX = "mcp__plugin_immune-brain_immune-brain__";

/** One plugin MCP server process spoken to over newline-delimited JSON-RPC, with Claude's hook relay. */
export class McpClient {
	private child!: ReturnType<typeof Bun.spawn>;
	private buffer = "";
	private nextId = 1;
	private readonly pending = new Map<number, (message: Json) => void>();
	private stderr = "";
	/** Native authority gates (elicitation/create) the server opened, each accepted. */
	elicitations = 0;

	constructor(private readonly input: { pluginDir: string; cwd: string; env: Record<string, string>; session: string; hostVersion: string }) {}

	private get entry(): string {
		return join(this.input.pluginDir, "dist/claude/mcp-server.mjs");
	}

	async start(): Promise<this> {
		this.child = Bun.spawn(["node", this.entry], { cwd: this.input.cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: this.input.env });
		void this.pump();
		void (async () => { for await (const chunk of this.child.stderr as ReadableStream<Uint8Array>) this.stderr += new TextDecoder().decode(chunk); })();
		await this.request("initialize", { protocolVersion: "2025-06-18", clientInfo: { name: "claude-code", version: this.input.hostVersion }, capabilities: { elicitation: {} } });
		this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
		return this;
	}

	private send(message: Json): void {
		const stdin = this.child.stdin as { write(data: string): void; flush(): void };
		stdin.write(JSON.stringify(message) + "\n");
		stdin.flush();
	}

	private async pump(): Promise<void> {
		for await (const chunk of this.child.stdout as ReadableStream<Uint8Array>) {
			this.buffer += new TextDecoder().decode(chunk);
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				const line = this.buffer.slice(0, newline).trim();
				this.buffer = this.buffer.slice(newline + 1);
				if (!line) continue;
				const message = JSON.parse(line) as Json;
				if (message.method === "elicitation/create") {
					// The native authority gate: the user accepts it.
					this.elicitations++;
					this.send({ jsonrpc: "2.0", id: message.id, result: { action: "accept", content: {} } });
				} else if (message.id !== undefined) {
					this.pending.get(message.id)?.(message);
					this.pending.delete(message.id);
				}
			}
		}
	}

	private request(method: string, params: Json, timeoutMs = 300_000): Promise<Json> {
		const id = this.nextId++;
		return new Promise((resolveReply, reject) => {
			const timer = setTimeout(() => reject(new Error(`mcp_timeout: ${method} did not answer in ${timeoutMs} ms; stderr: ${this.stderr.slice(-1500)}`)), timeoutMs);
			this.pending.set(id, (message) => { clearTimeout(timer); resolveReply(message); });
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	/** Runs the plugin's own `--hook` entry with one payload, as Claude Code does. */
	async hook(payload: Json): Promise<void> {
		const child = Bun.spawn(["node", this.entry, "--hook"], { cwd: this.input.cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe", env: this.input.env });
		(child.stdin as { write(data: string): void; end(): void }).write(JSON.stringify({ cwd: this.input.cwd, session_id: this.input.session, ...payload }));
		(child.stdin as { end(): void }).end();
		const [, , code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
		if (code !== 0) throw new Error(`hook_failed: exit ${code}`);
	}

	/** One tool call, admitted by the PreToolUse hook first so the server sees the Claude correlation id. */
	async call(name: string, args: Json): Promise<Json> {
		const toolUseId = `toolu_e2e_${this.nextId}`;
		await this.hook({ hook_event_name: "PreToolUse", tool_name: TOOL_PREFIX + name, tool_use_id: toolUseId, tool_input: args });
		const reply = await this.request("tools/call", { name, arguments: args, _meta: { "claudecode/toolUseId": toolUseId } });
		if (reply.error) throw new Error(`${name} failed: ${JSON.stringify(reply.error)}`);
		const text = (reply.result?.content ?? []).find((item: Json) => item.type === "text")?.text ?? "";
		return JSON.parse(text);
	}

	async stop(): Promise<void> {
		try { (this.child.stdin as { end(): void }).end(); } catch { /* already closed */ }
		this.child.kill("SIGKILL");
		await this.child.exited;
	}
}
