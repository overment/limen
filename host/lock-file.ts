import { randomUUID } from "node:crypto";
import { linkSync, lutimesSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { bootTimeMs, holderOf, sameBoot, WATCH_LOCK_FILE, watchGeneration } from "../extension/watch-lock.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { codeOf, messageOf } from "./error-facts.ts";
import { processAlive } from "./process.ts";

type LockFile = { readonly release: () => void };

export { bootTimeMs, sameBoot, WATCH_LOCK_FILE };
export const lockLineOf = (pid: number, boot = bootTimeMs()) => `${pid} ${boot}\n`;

function liveHolderOf(file: string): number | undefined {
	const pid = holderOf(file);
	return pid !== undefined && processAlive(pid) ? pid : undefined;
}

export const liveWatchOf = (runsRoot: string) => liveHolderOf(join(runsRoot, WATCH_LOCK_FILE));

const lockOf = (file: string, held: () => boolean): LockFile => ({
	release: () => {
		if (held()) {
			rmSync(file, { force: true });
		}
	},
});

function createLock(file: string, pid: number, line: string): boolean {
	const created = createWhole(file, line);
	if (!created && liveHolderOf(file) === undefined) {
		removeTheLockOfADeadHolder(file, pid);
		return createWhole(file, line);
	}
	return created;
}

export type WatchLock = LockFile & {
	readonly pid: number;
	readonly bootTimeMs: number;
	readonly held: () => boolean;
};

export function takeWatchLock(runsRoot: string, pid = process.pid): WatchLock | string {
	mkdirSync(runsRoot, { recursive: true });
	const file = join(runsRoot, WATCH_LOCK_FILE);
	const boot = bootTimeMs();
	const line = lockLineOf(pid, boot);
	if (!createLock(file, pid, line)) {
		const holder = liveWatchOf(runsRoot);
		const which = holder === undefined ? "" : ` (process ${holder})`;
		return `Another ${COMMAND_NAME} watch${which} runs on ${runsRoot}, so this one does not start.`;
	}
	const held = () => {
		try {
			return readFileSync(file, "utf8") === line && sameBoot(boot);
		} catch {
			return false;
		}
	};
	return { pid, bootTimeMs: boot, held, ...lockOf(file, held) };
}

const NS_IN_ONE_MS = 1_000_000;

export function advanceWatchGeneration(runsRoot: string) {
	const previous = watchGeneration(runsRoot);
	if (previous?.pid !== process.pid) {
		throw new Error("This process no longer holds the watch lock.");
	}
	const afterPrevious = Math.ceil(Number(previous.modifiedNs) / NS_IN_ONE_MS) + 1;
	const next = new Date(Math.max(Date.now(), afterPrevious));
	lutimesSync(join(runsRoot, WATCH_LOCK_FILE), next, next);
	const current = watchGeneration(runsRoot);
	if (current?.pid !== process.pid || current.modifiedNs <= previous.modifiedNs) {
		throw new Error("Could not advance the watch lock to expire the previous work indexes.");
	}
}

const MS_IN_A_SECOND = 1000;
export const MOST_WAIT_FOR_THE_LOCK_OF_A_LOCAL_COPY_MS = 120_000;
const PAUSE_BETWEEN_TWO_TRIES_MS = 50;

export const lockFileOfTheLocalCopy = (folder: string) => `${folder}.lock`;

function doneUnless(codeOfTheOtherEnd: string, act: () => void): boolean {
	try {
		act();
		return true;
	} catch (error) {
		if (codeOf(error) === codeOfTheOtherEnd) {
			return false;
		}
		throw error;
	}
}

function createWhole(file: string, line: string): boolean {
	const underAnotherName = `${file}.${randomUUID()}.whole`;
	writeFileSync(underAnotherName, line, { flag: "wx" });
	try {
		return doneUnless("EEXIST", () => linkSync(underAnotherName, file));
	} finally {
		rmSync(underAnotherName, { force: true });
	}
}

function removeTheLockOfADeadHolder(file: string, pid: number): void {
	const taken = `${file}.${pid}.taken`;
	if (!doneUnless("ENOENT", () => renameSync(file, taken))) {
		return;
	}
	const tookTheNewLockOfALiveProcess = liveHolderOf(taken) !== undefined;
	if (tookTheNewLockOfALiveProcess) {
		doneUnless("EEXIST", () => linkSync(taken, file));
	}
	rmSync(taken, { force: true });
}

function takeOnce(file: string, pid: number): LockFile | undefined {
	if (liveHolderOf(file) === undefined) {
		removeTheLockOfADeadHolder(file, pid);
	}
	if (!createWhole(file, lockLineOf(pid))) {
		return undefined;
	}
	return lockOf(file, () => liveHolderOf(file) === pid);
}

function pauseThisThread(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, ms);
}

export function waitForTheLockOfTheLocalCopy(folder: string, mostWaitMs: number, pid = process.pid): LockFile | string {
	const file = lockFileOfTheLocalCopy(folder);
	try {
		mkdirSync(dirname(file), { recursive: true });
		const end = performance.now() + mostWaitMs;
		for (;;) {
			const lock = takeOnce(file, pid);
			if (lock !== undefined) {
				return lock;
			}
			if (performance.now() >= end) {
				const holder = liveHolderOf(file);
				const who = holder === undefined ? "another process" : `process ${holder}`;
				return `${who} held its lock ${file} for more than ${mostWaitMs / MS_IN_A_SECOND} s`;
			}
			pauseThisThread(PAUSE_BETWEEN_TWO_TRIES_MS);
		}
	} catch (error) {
		return `its lock ${file} cannot be taken: ${messageOf(error)}`;
	}
}
