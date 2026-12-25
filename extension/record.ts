import { randomUUID } from "node:crypto";
import {
	appendFileSync,
	closeSync,
	existsSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { openFolderWithNoLink } from "./open-no-link.ts";

export const COMPLAINT_FILES = ["complaint-1.txt", "complaint-2.txt", "complaint-3.txt"] as const;
export const STATUS_FILE = "status.json";
export const RESULT_FILE = "result.json";
export const TASK_FILE = "task.md";
export const LOCAL_RUN_FILE = "local.json";
export const WORK_INDEX_FILE = "work-index.json";
export const MOST_WORK_INDEX_BYTES = 3072;
export const PUBLICATION_RECEIPT = "publication";
export const OVER_FILE = "over";
export const SANDBOX_SETTINGS_FILE = "sandbox.json";
export const SANDBOX_PROFILE_FILE = "sandbox.sb";
export const SANDBOX_ARGUMENTS_FILE = "sandbox.bwrap.json";
export const ENGINE_OUTPUT_FILE = "engine.jsonl";
export const LOCAL_SCOUT_USAGE_FILE = "local-scout.jsonl";
export const SESSION_FOLDER = "session";
export const AGENT_FOLDER = "pi-agent";
export const ISSUE_TEXT_FILE = "issue.json";
export const NOTES_FILE = "notes.jsonl";
export const NOTES_GOT_FILE = "notes-got.json";
const LOG_FILE = "log";

export type RunRecord = {
	readonly dir: string;
	path(...parts: readonly string[]): string;
	stillExists(): boolean;
	replaceWhole(name: string, content: string): void;
	log(line: string): void;
};

export function inPrivateRecord<T>(dir: string, use: (path: string) => T): T | undefined {
	const absolute = resolve(dir);
	const folder = process.platform === "darwin" ? absolute.replace(/^\/(var|tmp)\//, "/private/$1/") : absolute;
	const fd = openFolderWithNoLink(folder);
	try {
		const { dev, ino } = fstatSync(fd, { bigint: true });
		const path = process.platform === "darwin" ? `/.vol/${dev}/${ino}` : `/proc/self/fd/${fd}`;
		const pinned = statSync(path, { bigint: true });
		return pinned.dev === dev && pinned.ino === ino ? use(path) : undefined;
	} finally {
		closeSync(fd);
	}
}

export function saveOnce(dir: string, names: readonly string[], content: string): boolean {
	const name = names.find((name) => !lstatSync(join(dir, name), { throwIfNoEntry: false }));
	if (!name) {
		return false;
	}
	const pending = join(dir, `.pending-${randomUUID()}`);
	const fd = openSync(pending, "wx", 0o600);
	try {
		writeFileSync(fd, content);
		linkSync(pending, join(dir, name));
		return true;
	} finally {
		closeSync(fd);
		unlinkSync(pending);
	}
}

export function openRunRecord(dir: string): RunRecord {
	mkdirSync(dir, { recursive: true });
	const path = (...parts: readonly string[]) => join(dir, ...parts);
	const stillExists = () => existsSync(dir);
	return {
		dir,
		path,
		stillExists,
		replaceWhole(name, content) {
			const unfinished = path(`.${name}.tmp`);
			writeFileSync(unfinished, content);
			renameSync(unfinished, path(name));
		},
		log(line) {
			if (stillExists()) {
				appendFileSync(path(LOG_FILE), `${new Date().toISOString()} ${line}\n`);
			}
		},
	};
}
