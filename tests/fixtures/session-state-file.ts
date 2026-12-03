// Cross-process lock for the fake Herdr state files. The CLI stand-ins and the
// test helpers both read-modify-write one JSON file; without this, a one-shot
// setState is overwritten by an in-flight `hc` / `herdr` that saved a stale snapshot.
import { closeSync, constants, existsSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";

const held = new Set<string>();

export function loadState(file: string) {
	if (!existsSync(file)) return {};
	return JSON.parse(readFileSync(file, "utf8"));
}

export function saveState(file: string, state: unknown) {
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(state));
	renameSync(tmp, file);
}

export function acquireStateLock(file: string) {
	const lock = `${file}.lock`;
	for (;;) {
		try {
			closeSync(openSync(lock, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR));
			held.add(file);
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			// shortcut: a holder killed mid-update is stolen after 2s; lower this only if a live command can hold the lock that long
			try {
				if (Date.now() - statSync(lock).mtimeMs > 2_000) unlinkSync(lock);
			} catch { /* the owner removed it, or another waiter stole it */ }
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
		}
	}
}

export function releaseStateLock(file: string) {
	if (!held.delete(file)) return;
	try { unlinkSync(`${file}.lock`); } catch { /* already stolen */ }
}
