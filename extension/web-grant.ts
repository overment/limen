import { randomUUID } from "node:crypto";
import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";

export type WebClient = "brave-search" | "firecrawl-local";
export type WebGrant = Readonly<Record<WebClient, string>>;
const APPROVAL = "all-sandboxed-repositories";
const O_EXLOCK_DARWIN = 0x20;
const OPEN = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const DAY = 86_400_000;
const LIMIT = { "brave-search": 100, "firecrawl-local": 200 };
const INTERVAL = { "brave-search": 1100, "firecrawl-local": 6000 };

function privateText(path: string): string {
	const fd = openSync(path, OPEN);
	try {
		const stat = fstatSync(fd);
		if (
			!stat.isFile() ||
			stat.nlink !== 1 ||
			stat.uid !== process.geteuid?.() ||
			(stat.mode & 0o7777) !== 0o600 ||
			stat.size > 512
		) {
			throw Error("Expected a private web research file.");
		}
		return readFileSync(fd, "utf8");
	} finally {
		closeSync(fd);
	}
}

function pinned(path: string | undefined, client: WebClient): path is string {
	return !!path && new RegExp(`^/nix/store/[0-9a-z]{32}-${client}/bin/${client}$`).test(path);
}

export function webGrant(folder: string): WebGrant | undefined {
	const read = readWebGrant(folder);
	return typeof read === "string" ? undefined : read;
}

export function readWebGrant(folder: string): WebGrant | "missing" | "directory" | "file" | "format" {
	let problem: "directory" | "file" = "directory";
	try {
		const stat = lstatSync(folder);
		if (
			!isAbsolute(folder) ||
			!stat.isDirectory() ||
			stat.uid !== process.geteuid?.() ||
			(stat.mode & 0o7777) !== 0o700 ||
			realpathSync(folder) !== folder
		) {
			return "directory";
		}
		problem = "file";
		const [scope, search, read, ...extra] = privateText(join(folder, "approval")).split("\n");
		if (
			scope !== APPROVAL ||
			extra.length !== 1 ||
			extra[0] !== "" ||
			!pinned(search, "brave-search") ||
			!pinned(read, "firecrawl-local")
		) {
			return "format";
		}
		return { "brave-search": search, "firecrawl-local": read };
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "ENOENT" ? "missing" : problem;
	}
}

export function trustedClient(path: string): boolean {
	const file = lstatSync(path);
	return (
		file.isFile() &&
		file.uid === 0 &&
		(file.mode & 0o6022) === 0 &&
		(file.mode & 0o111) !== 0 &&
		realpathSync(path) === path
	);
}

export function reserveWebCall(folder: string, client: WebClient, now: number): boolean {
	const path = join(folder, client);
	const lock = openSync(
		`${path}.lock`,
		OPEN | constants.O_CREAT | (process.platform === "darwin" ? O_EXLOCK_DARWIN : 0),
		0o600,
	);
	try {
		const day = Math.floor(now / DAY);
		let count = 0;
		if (lstatSync(path, { throwIfNoEntry: false })) {
			const fields = privateText(path).match(/^([0-9]+) ([0-9]+)$/);
			const last = Number(fields?.[1]);
			const total = Number(fields?.[2]);
			if (!Number.isSafeInteger(last) || !Number.isSafeInteger(total) || total < 1 || now - last < INTERVAL[client]) {
				return false;
			}
			if (Math.floor(last / DAY) === day) {
				count = total;
			}
		}
		if (count >= LIMIT[client]) {
			return false;
		}
		const staged = join(folder, `.pending-${randomUUID()}`);
		writeFileSync(staged, `${now} ${count + 1}`, { flag: "wx", mode: 0o600 });
		try {
			renameSync(staged, path);
		} catch (error) {
			unlinkSync(staged);
			throw error;
		}
		return true;
	} finally {
		closeSync(lock);
	}
}
