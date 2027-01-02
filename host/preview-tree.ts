import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	statSync,
} from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { openWithNoLinkOn } from "../extension/open-no-link.ts";

export type Folder = { readonly path: string; readonly device: bigint };

const EXACT = { bigint: true } as const;
const READ = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const MOST_DEPTH = 48;
const BYTES_OF_ONE_READ = 1024 * 1024;
const LINE_BREAK = 0x0a;
const MOST_ENTRIES_PER_TREE = 250_000;

function unchanged(before: BigIntStats, after: BigIntStats) {
	return (
		before.dev === after.dev &&
		before.ino === after.ino &&
		before.ctimeNs === after.ctimeNs &&
		before.mtimeNs === after.mtimeNs
	);
}

function pinned(fd: number, info: BigIntStats): Folder {
	const path = process.platform === "darwin" ? `/.vol/${info.dev}/${info.ino}` : `/proc/self/fd/${fd}`;
	if (!unchanged(info, statSync(path, EXACT))) {
		throw new Error("Folder changed");
	}
	return { path, device: info.dev };
}

export async function inRunsRoot<T>(root: string, inspect: (folder: Folder) => T) {
	if (!isAbsolute(root) || root.split(sep).includes("..") || resolve(root) === sep) {
		throw new Error("An absolute runs folder is required");
	}
	const handle = await openWithNoLinkOn(process.platform)(root, constants.O_DIRECTORY | constants.O_RDONLY);
	try {
		const before = fstatSync(handle.fd, EXACT);
		const result = inspect(pinned(handle.fd, before));
		return { result, changed: !unchanged(before, fstatSync(handle.fd, EXACT)) };
	} finally {
		await handle.close();
	}
}

export function* namesIn(folder: Folder) {
	const dir = opendirSync(folder.path);
	try {
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			yield entry.name;
		}
	} finally {
		dir.closeSync();
	}
}

function entry(folder: Folder, name: string) {
	if (!name || name === "." || name === ".." || name.includes(sep) || name.includes("\uFFFD")) {
		throw new Error("Invalid name");
	}
	const path = join(folder.path, name);
	const info = lstatSync(path, EXACT);
	if (info.dev !== folder.device) {
		throw new Error("Other volume");
	}
	return { path, info };
}

function inspectEntry<T>(path: string, info: BigIntStats, flags: number, inspect: (fd: number) => T) {
	const fd = openSync(path, READ | flags);
	try {
		if (!unchanged(info, fstatSync(fd, EXACT))) {
			throw new Error("Entry replaced");
		}
		const result = inspect(fd);
		if (!unchanged(info, lstatSync(path, EXACT))) {
			throw new Error("Entry changed");
		}
		return result;
	} finally {
		closeSync(fd);
	}
}

export function inFolder<T>(parent: Folder, name: string, inspect: (folder: Folder) => T): T {
	const { path, info } = entry(parent, name);
	if (!info.isDirectory()) {
		throw new Error("Not a folder");
	}
	return inspectEntry(path, info, constants.O_DIRECTORY, (fd) => inspect(pinned(fd, info)));
}

export function smallText(folder: Folder, name: string, limit: number) {
	const { path, info } = entry(folder, name);
	if (!info.isFile() || info.nlink !== 1n || info.size > limit) {
		throw new Error("Not a small private file");
	}
	return inspectEntry(path, info, 0, (fd) => {
		const bytes = Buffer.alloc(Number(info.size));
		if (readSync(fd, bytes) !== bytes.length) {
			throw new Error("Incomplete read");
		}
		return { text: bytes.toString(), info };
	});
}

function visitLines(fd: number, visit: (line: string) => void) {
	const chunk = Buffer.alloc(BYTES_OF_ONE_READ);
	let unfinished: Buffer[] = [];
	for (let size = readSync(fd, chunk); size > 0; size = readSync(fd, chunk)) {
		const bytes = chunk.subarray(0, size);
		let start = 0;
		for (let end = bytes.indexOf(LINE_BREAK); end >= 0; end = bytes.indexOf(LINE_BREAK, start)) {
			visit(Buffer.concat([...unfinished, bytes.subarray(start, end)]).toString());
			unfinished = [];
			start = end + 1;
		}
		unfinished.push(Buffer.from(bytes.subarray(start)));
	}
	const last = Buffer.concat(unfinished).toString();
	if (last) {
		visit(last);
	}
}

export function eachLine(folder: Folder, name: string, visit: (line: string) => void) {
	const { path, info } = entry(folder, name);
	if (!info.isFile() || info.nlink !== 1n) {
		throw new Error("Not a private file");
	}
	inspectEntry(path, info, 0, (fd) => visitLines(fd, visit));
}

export function estimate(folder: Folder, withinBudget: () => boolean) {
	let remaining = MOST_ENTRIES_PER_TREE;
	let bytes = 0n;
	let partial = false;
	function walk(parent: Folder, depth: number) {
		if (depth > MOST_DEPTH) {
			partial = true;
			return;
		}
		for (const name of namesIn(parent)) {
			if (--remaining < 0 || !withinBudget()) {
				partial = true;
				return;
			}
			try {
				const { info } = entry(parent, name);
				if (info.isFile()) {
					bytes += info.size;
				} else if (info.isDirectory()) {
					inFolder(parent, name, (child) => walk(child, depth + 1));
				}
			} catch {
				partial = true;
			}
		}
	}
	walk(folder, 0);
	return { bytes: String(bytes), partial };
}
