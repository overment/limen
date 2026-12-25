import { existsSync } from "node:fs";
import type { EndTheProcess } from "./process-end.ts";
import { type Role, roleNamed } from "./roles.ts";
import { readSandboxSettings, type SandboxSettings } from "./sandbox-settings.ts";
import { type ShellTimeouts, shellTimeoutsFrom } from "./shell-limits.ts";
import { checkoutOf } from "./work-folder.ts";

export type RunOptions = {
	readonly recordDir: string;
	readonly role: Role;
	readonly attended: boolean;
	readonly checkouts: readonly string[];
	readonly workingFolder: string;
	readonly sandbox?: SandboxSettings;
	readonly shellTimeouts?: ShellTimeouts;
	readonly endTheProcess?: EndTheProcess;
	readonly teardownOfPrintModeMs?: number;
};

export function runOptionsFrom(environment: NodeJS.ProcessEnv, engineFolder: string): RunOptions | undefined {
	const recordDir = environment.LIMEN_RUN_DIR;
	if (!recordDir) {
		return undefined;
	}
	if (!existsSync(recordDir)) {
		throw new Error(`LIMEN_RUN_DIR names a folder that does not exist: ${recordDir}`);
	}
	const checkout = checkoutOf(engineFolder);
	return {
		recordDir,
		role: roleNamed(environment.LIMEN_ROLE),
		attended: environment.LIMEN_ATTENDED === "1",
		checkouts: [checkout],
		workingFolder: checkout,
		sandbox: readSandboxSettings(recordDir),
		shellTimeouts: shellTimeoutsFrom(environment),
	};
}
