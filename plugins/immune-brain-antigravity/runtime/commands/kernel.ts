import process from "node:process";
import { fileURLToPath } from "node:url";
import { runKernelCommand } from "./kernel_command";
export type { KernelCommandResult } from "./kernel_core";
export { runKernelApproveCommand, runKernelCommand, runKernelGrantWorktreeCommand, runKernelReleaseCommand } from "./kernel_command";

async function main(args: string[]): Promise<number> {
	const result = runKernelCommand(args);
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	return result.returncode;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
	process.exit(await main(process.argv.slice(2)));
}
