import { codeOf } from "../host/error-facts.ts";
import { sameBoot, WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { type Folder, smallText } from "../host/preview-tree.ts";
import { processPresence } from "../host/process.ts";
import { WATCH_BUILD_FILE, watchCommit } from "../host/watch-build.ts";

const MOST_LOCK_BYTES = 128;
const MOST_RECEIPT_BYTES = 1024;
const MOST_PID = 2 ** 31 - 1;

export const validPid = (pid: number) => Number.isSafeInteger(pid) && pid > 0 && pid <= MOST_PID;

function trustedCommit(root: Folder, line: string) {
	try {
		const { text, info } = smallText(root, WATCH_BUILD_FILE, MOST_RECEIPT_BYTES);
		if (Number(info.uid) !== process.getuid?.() || info.mode & 0o077n) {
			return null;
		}
		const commit = watchCommit(line, text);
		return commit && smallText(root, WATCH_LOCK_FILE, MOST_LOCK_BYTES).text === line ? commit : null;
	} catch {
		return null;
	}
}

export function watchState(root: Folder) {
	const unverified = (watchLock: "absent" | "unknown" | "stale") => ({ watchLock, watchCommit: null, pid: undefined });
	try {
		const { text } = smallText(root, WATCH_LOCK_FILE, MOST_LOCK_BYTES);
		const [, holder, boot] = /^([1-9]\d*)(?: ([1-9]\d*))?\n$/.exec(text) ?? [];
		const pid = Number(holder);
		if (!validPid(pid) || (boot && !Number.isSafeInteger(Number(boot)))) {
			return unverified("unknown");
		}
		if (boot && !sameBoot(Number(boot))) {
			return unverified("stale");
		}
		const presence = processPresence(pid);
		if (presence !== "live") {
			return unverified(presence === "gone" ? "stale" : "unknown");
		}
		return { watchLock: "live-pid", watchCommit: trustedCommit(root, text), pid };
	} catch (error) {
		return unverified(codeOf(error) === "ENOENT" ? "absent" : "unknown");
	}
}
