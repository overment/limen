import { type FSWatcher, watch } from "node:fs";

// An idle runner backs off from the shortest to the longest pause; a change in the job folder ends a pause at once.
export const QUIET_MIN_MS = 1_000;
export const QUIET_MAX_MS = 10_000;
// The records the agent, `finish` and `limen stop` write when a hosted job's answer can change.
const WAKE_FILES = new Set(["state", "session-ended", "stop-requested", "activity"]);

export type Waker = {
	/** Resolves after `milliseconds`, or earlier on a change. True when a change ended the pause or came before it. */
	wait(milliseconds: number): Promise<boolean>;
	/** Ends the current pause, as a change does. */
	wake(): void;
	/** False when the folder cannot be watched: then no change ends a pause, and the caller keeps its shortest pause. */
	watching(): boolean;
	close(): void;
};
/** Pauses a runner's loop until a wake file in the job folder changes or the time runs out. */
export function jobFolderWaker(jobDir: string): Waker {
	let changed = false;
	let end: (() => void) | undefined;
	let watcher: FSWatcher | undefined;
	const wake = () => {
		changed = true;
		end?.();
	};
	try {
		watcher = watch(jobDir, (_event, filename) => {
			if (filename === null || WAKE_FILES.has(String(filename))) {
				wake();
			}
		});
		watcher.unref();
		watcher.on("error", () => {
			watcher?.close();
			watcher = undefined;
		});
	} catch {
		watcher = undefined;
	}
	return {
		wait(milliseconds) {
			return new Promise((done) => {
				const finish = () => {
					clearTimeout(timer);
					end = undefined;
					const value = changed;
					changed = false;
					done(value);
				};
				const timer = setTimeout(finish, changed ? 0 : milliseconds);
				end = finish;
			});
		},
		wake,
		watching: () => watcher !== undefined,
		close() {
			watcher?.close();
			watcher = undefined;
		},
	};
}
