import { randomUUID } from "node:crypto";
import { lstatSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WatchLock } from "./lock-file.ts";
import { drainFileIn } from "./machine.ts";
import { drainIdentity } from "./release-path.ts";

export const systemGuard = (runs: string) => join(runs, ".system-update");
export const pollReceipt = (runs: string) => join(systemGuard(runs), "poll");
export const pollProof = (drain: string, lock: string, repositories: readonly string[]) =>
	`${drain}${lock}${JSON.stringify([...repositories].sort())}\n`;

export function systemDrain(runs: string) {
	const marker = lstatSync(drainFileIn(runs), { bigint: true, throwIfNoEntry: false });
	if (!marker?.isFile()) {
		throw new Error("Missing system update drain. Check the service and .system-update before restarting.");
	}
	return drainIdentity(marker);
}

export function probeUnderDrain(runs: string, lock: WatchLock) {
	if (!lstatSync(systemGuard(runs), { throwIfNoEntry: false })) {
		return undefined;
	}
	const drain = systemDrain(runs);
	const line = `${lock.pid} ${lock.bootTimeMs}\n`;
	let reported = false;
	return (read: ReadonlySet<string>, repositories: readonly string[]) => {
		if (reported || !repositories.every((name) => read.has(name)) || !lock.held() || systemDrain(runs) !== drain) {
			return;
		}
		const file = pollReceipt(runs);
		const temporary = `${file}.${randomUUID()}`;
		try {
			writeFileSync(temporary, pollProof(drain, line, repositories), { flag: "wx", mode: 0o600 });
			renameSync(temporary, file);
			reported = true;
		} finally {
			rmSync(temporary, { force: true });
		}
	};
}
