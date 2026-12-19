import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isRecord } from "../apps/api.ts";
import { FULL_COMMIT } from "./build.ts";
import type { WatchLock } from "./lock-file.ts";

export const WATCH_BUILD_FILE = ".watch-build.json";

export function watchCommit(lock: string | undefined, text: string | undefined) {
	if (!text || !lock) {
		return undefined;
	}
	const data: unknown = JSON.parse(text);
	if (!isRecord(data) || typeof data.commit !== "string" || !FULL_COMMIT.test(data.commit)) {
		return undefined;
	}
	if (!Number.isSafeInteger(data.pid) || !Number.isSafeInteger(data.bootTimeMs)) {
		return undefined;
	}
	return `${data.pid} ${data.bootTimeMs}\n` === lock ? data.commit : undefined;
}

export function setWatchBuild(runsRoot: string, lock: WatchLock, commit: string | undefined): void {
	const file = join(runsRoot, WATCH_BUILD_FILE);
	const { pid, bootTimeMs } = lock;
	if (pid !== process.pid || !lock.held()) {
		return;
	}
	try {
		rmSync(file, { force: true });
		if (!commit || !FULL_COMMIT.test(commit)) {
			return;
		}
		const temporary = `${file}.${randomUUID()}`;
		try {
			writeFileSync(temporary, `${JSON.stringify({ pid, bootTimeMs, commit })}\n`, { flag: "wx", mode: 0o600 });
			renameSync(temporary, file);
		} finally {
			rmSync(temporary, { force: true });
		}
	} catch {
		return;
	}
}
