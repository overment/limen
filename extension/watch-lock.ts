import { lstatSync, readFileSync } from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";

export const WATCH_LOCK_FILE = ".watch.lock";
const BOOT_TIMES_OF_ONE_BOOT_DIFFER_BY_AT_MOST_MS = 10_000;
const MS_IN_A_SECOND = 1000;
const CHECK_PROCESS_ONLY = 0;

export const bootTimeMs = () => Math.round(Date.now() - uptime() * MS_IN_A_SECOND);
export const sameBoot = (time: number) => Math.abs(time - bootTimeMs()) <= BOOT_TIMES_OF_ONE_BOOT_DIFFER_BY_AT_MOST_MS;

export function holderOf(file: string): number | undefined {
	try {
		const [pid = 0, bootTime] = readFileSync(file, "utf8").trim().split(" ").map(Number);
		const lockedBeforeARestart = bootTime !== undefined && !sameBoot(bootTime);
		return Number.isSafeInteger(pid) && pid > 0 && !lockedBeforeARestart ? pid : undefined;
	} catch {
		return undefined;
	}
}

export function watchGeneration(runsRoot: string) {
	const path = join(runsRoot, WATCH_LOCK_FILE);
	const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
	if (!info?.isFile() || info.nlink !== 1n) {
		return undefined;
	}
	const pid = holderOf(path);
	if (pid === undefined) {
		return undefined;
	}
	process.kill(pid, CHECK_PROCESS_ONLY);
	const id = `${pid}:${info.dev}:${info.ino}:${info.ctimeNs}:${info.mtimeNs}`;
	return { pid, id, modifiedNs: info.mtimeNs };
}
