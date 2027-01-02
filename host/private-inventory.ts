import { hash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	opendirSync,
	openSync,
	readSync,
	realpathSync,
	statSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { distinctInputPaths, inputPath, MOST_PRIVATE_BYTES, MOST_PRIVATE_FILES } from "./private-paths.ts";

const MOST_FILE_BYTES = 2 * 1024 * 1024;
const MOST_FOLDERS = 128;
const MOST_DEPTH = 16;
const READ = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
const EXACT = { bigint: true } as const;

type File = {
	readonly path: string;
	readonly mode: number;
	readonly modified: number;
	readonly bytes: Buffer;
	readonly sha256: string;
};

export function privateFolder(path: string) {
	if (!isAbsolute(path) || path === sep || realpathSync.native(path) !== path) {
		throw Error("Expected a canonical private folder");
	}
	const info = lstatSync(path, EXACT);
	if (!info.isDirectory()) {
		throw Error("Expected a private folder");
	}
	return info;
}

export function unchangedPrivateEntry(before: BigIntStats, after: BigIntStats) {
	if (
		before.dev !== after.dev ||
		before.ino !== after.ino ||
		before.ctimeNs !== after.ctimeNs ||
		before.mtimeNs !== after.mtimeNs
	) {
		throw Error("Private tree changed");
	}
}

export function pinnedPrivateEntry(path: string, info: BigIntStats, inspect: (fd: number) => void) {
	const fd = openSync(path, READ | (info.isDirectory() ? constants.O_DIRECTORY : 0));
	try {
		unchangedPrivateEntry(info, fstatSync(fd, EXACT));
		inspect(fd);
		unchangedPrivateEntry(info, lstatSync(path, EXACT));
	} finally {
		closeSync(fd);
	}
}

export function pinnedPrivateFolder(fd: number, info: BigIntStats) {
	const parent = process.platform === "darwin" ? `/.vol/${info.dev}/${info.ino}` : `/proc/self/fd/${fd}`;
	unchangedPrivateEntry(info, statSync(parent, EXACT));
	return parent;
}

function readFile(path: string, name: string, info: BigIntStats, remaining: number): File {
	if (!info.isFile() || info.nlink !== 1n || info.size > Math.min(remaining, MOST_FILE_BYTES) || info.mode & 0o7000n) {
		throw Error("Expected a bounded, single-link regular file");
	}
	const bytes = Buffer.alloc(Number(info.size));
	pinnedPrivateEntry(path, info, (fd) => {
		if (readSync(fd, bytes) !== bytes.length) {
			throw Error("Incomplete private file");
		}
	});
	const mode = Number(info.mode & 0o777n);
	return {
		path: name,
		bytes,
		sha256: hash("sha256", bytes),
		mode,
		modified: Math.round(Number(info.mtimeNs) / 1_000_000),
	};
}

export function privateInventory(root: string, checkEntry?: (info: BigIntStats) => void) {
	const base = privateFolder(root);
	const files: File[] = [];
	let folders = MOST_FOLDERS;
	let remaining = MOST_PRIVATE_BYTES;
	function walk(path: string, info: BigIntStats, prefix: string, depth: number) {
		const before = files.length;
		pinnedPrivateEntry(path, info, (fd) => {
			const parent = pinnedPrivateFolder(fd, info);
			const names = new Set<string>();
			const dir = opendirSync(parent);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					const name = prefix + entry.name;
					const key = name.toLowerCase();
					if (!inputPath(name) || names.has(key)) {
						throw Error("Unsafe private name");
					}
					names.add(key);
					visit(join(parent, entry.name), name, depth);
				}
			} finally {
				dir.closeSync();
			}
		});
		if (files.length === before) {
			throw Error("Empty private folder");
		}
	}
	function visit(path: string, name: string, depth: number) {
		const info = lstatSync(path, EXACT);
		checkEntry?.(info);
		if (info.dev !== base.dev) {
			throw Error("Private tree spans devices");
		}
		if (info.isDirectory()) {
			if (depth >= MOST_DEPTH || --folders < 0) {
				throw Error("Too many private folders");
			}
			walk(path, info, `${name}/`, depth + 1);
			return;
		}
		if (files.length >= MOST_PRIVATE_FILES) {
			throw Error("Too many private files");
		}
		const file = readFile(path, name, info, remaining);
		remaining -= file.bytes.length;
		files.push(file);
	}
	walk(root, base, "", 0);
	files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
	const entries = files.map(({ path, mode, sha256 }) => [path, mode, sha256]);
	return { files, fingerprint: hash("sha256", JSON.stringify(entries)) };
}

export function privateFileFingerprint(path: string) {
	return readFile(path, path, lstatSync(path, EXACT), MOST_FILE_BYTES).sha256;
}

export function dependencyKey(root: string, inputs: readonly string[], context: string) {
	if (!context || !inputs.length || inputs.length > MOST_PRIVATE_FILES || !distinctInputPaths(inputs)) {
		throw Error("Expected a dependency context and distinct input files");
	}
	const base = privateFolder(root);
	const entries: [string, number, string][] = [];
	let remaining = MOST_PRIVATE_BYTES;
	function visit(folder: string, parent: BigIntStats, name: string, parts: string[]) {
		pinnedPrivateEntry(folder, parent, (fd) => {
			const part = parts.shift();
			if (!part) {
				throw Error("Missing dependency input name");
			}
			const path = join(pinnedPrivateFolder(fd, parent), part);
			const info = lstatSync(path, EXACT);
			if (info.dev !== base.dev || (parts.length && !info.isDirectory())) {
				throw Error("Expected a local dependency input");
			}
			if (parts.length) {
				visit(path, info, name, parts);
				return;
			}
			const file = readFile(path, name, info, remaining);
			remaining -= file.bytes.length;
			entries.push([name, file.mode & 0o111, file.sha256]);
		});
	}
	for (const name of inputs.toSorted()) {
		visit(root, base, name, name.split("/"));
	}
	return hash("sha256", JSON.stringify([context, entries]));
}
