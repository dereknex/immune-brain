import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadState, saveState } from "./fixtures/session-state-file";

const modulePath = join(import.meta.dir, "fixtures/session-state-file.ts");

function increment(file: string, script: string): Promise<number> {
	const child = spawn(process.execPath, [script, file], { stdio: "ignore" });
	return new Promise((resolve, reject) => {
		child.once("error", reject);
		child.once("close", code => resolve(code ?? 1));
	});
}

describe("fake session state file", () => {
	it("keeps every concurrent increment", async () => {
		const dir = mkdtempSync(join(tmpdir(), "imm-state-lock-"));
		try {
			const file = join(dir, "state.json");
			const script = join(dir, "inc.ts");
			saveState(file, { n: 0 });
			writeFileSync(script, `
				import { acquireStateLock, loadState, releaseStateLock, saveState } from ${JSON.stringify(modulePath)};
				const file = process.argv[2];
				for (let i = 0; i < 40; i++) {
					acquireStateLock(file);
					try {
						const state = loadState(file);
						state.n = (state.n ?? 0) + 1;
						saveState(file, state);
					} finally { releaseStateLock(file); }
				}
			`);
			const codes = await Promise.all([increment(file, script), increment(file, script), increment(file, script), increment(file, script)]);
			expect(codes).toEqual([0, 0, 0, 0]);
			expect(loadState(file).n).toBe(160);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 15_000);
});
