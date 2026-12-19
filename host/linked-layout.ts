import { createHash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fchmodSync,
	futimesSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	readlinkSync,
	readSync,
	symlinkSync,
	writeSync,
} from "node:fs";
import { join } from "node:path";
import { pinnedPrivateEntry, pinnedPrivateFolder, privateFolder, unchangedPrivateEntry } from "./private-inventory.ts";
import { mountInventory, type PrivateMounts } from "./private-mounts.ts";

const MOST_ENTRIES = 65_536;
const MOST_BYTES = 1024 ** 3;
const MOST_FILE_BYTES = 160 * 1024 ** 2;
const MOST_DEPTH = 48;
const MOST_PATH_BYTES = 1024;
const MOST_INVENTORY_BYTES = 24 * 1024 ** 2;
const EXACT = { bigint: true } as const;

type Transfer = {
	readonly buffer: Buffer;
	readonly requireTime: () => void;
	readonly destination?: string;
	readonly project?: boolean;
};

type Link = { readonly name: string; readonly target: string; readonly resolved: string };

function ordinaryName(name: string) {
	return (
		name !== "." && name !== ".." && name.toLowerCase() !== ".git" && /^[ -~]+$/.test(name) && !name.includes("\\")
	);
}

function linkAt(path: string, name: string, info: BigIntStats): Link {
	if (info.nlink !== 1n || info.size > MOST_PATH_BYTES) {
		throw Error("Unsupported private link");
	}
	const target = readlinkSync(path);
	unchangedPrivateEntry(info, lstatSync(path, EXACT));
	const parent = name.split("/").slice(0, -1);
	const parts = target.split("/");
	let up = 0;
	while (parts[up] === "..") {
		up++;
	}
	const tail = parts.slice(up);
	if (up > parent.length || !tail.length || !tail.every(ordinaryName)) {
		throw Error("Expected a relative target inside the private output");
	}
	const resolved = [...parent.slice(0, parent.length - up), ...tail].join("/");
	if (name.startsWith(`${resolved}/`)) {
		throw Error("A private link cannot name its ancestor");
	}
	return { name, target, resolved };
}

function streamFile(fd: number, out: number | undefined, size: number, transfer: Transfer) {
	const digest = createHash("sha256");
	const { buffer, requireTime } = transfer;
	for (let remaining = size; remaining > 0; ) {
		requireTime();
		const chunk = buffer.subarray(0, Math.min(remaining, buffer.length));
		if (readSync(fd, chunk) !== chunk.length) {
			throw Error("Incomplete private read");
		}
		digest.update(chunk);
		if (out !== undefined && writeSync(out, chunk) !== chunk.length) {
			throw Error("Incomplete private write");
		}
		remaining -= chunk.length;
	}
	return digest.digest("hex");
}

function regularFile(path: string, name: string, info: BigIntStats, transfer: Transfer) {
	if (!info.isFile() || info.nlink !== 1n || info.size > MOST_FILE_BYTES || info.mode & 0o7000n) {
		throw Error("Expected a bounded single-link file");
	}
	const mode = Number(info.mode & 0o777n);
	if (!(mode & 0o200)) {
		throw Error("Expected an owner-writable private file");
	}
	const modified = Math.round(Number(info.mtimeNs) / 1_000_000);
	let digest = "";
	pinnedPrivateEntry(path, info, (fd) => {
		const out = transfer.destination ? openSync(join(transfer.destination, name), "wx", 0o600) : undefined;
		try {
			digest = streamFile(fd, out, Number(info.size), transfer);
			if (out !== undefined) {
				fchmodSync(out, mode);
				futimesSync(out, modified / 1000, modified / 1000);
			}
		} finally {
			if (out !== undefined) {
				closeSync(out);
			}
		}
	});
	return JSON.stringify([name, "file", mode, modified, digest]);
}

function boundedEntries(header: string) {
	const entries: string[] = [];
	let remaining = MOST_INVENTORY_BYTES;
	return {
		add(entry: string) {
			remaining -= Buffer.byteLength(entry) + 1;
			if (remaining < 0 || entries.length >= MOST_ENTRIES) {
				throw Error("Private layout inventory too large");
			}
			entries.push(entry);
		},
		fingerprint() {
			const digest = createHash("sha256").update(header).update("\n");
			for (const entry of entries.sort()) {
				digest.update(entry).update("\n");
			}
			return digest.digest("hex");
		},
	};
}

function inventory(root: string, transfer: Transfer, mounts?: ReturnType<typeof mountInventory>) {
	const base = privateFolder(root);
	const links: Link[] = [];
	const ordinary = new Set<string>();
	const entries = boundedEntries(mounts?.header ?? "linked-v1");
	let bytes = MOST_BYTES;
	let files = 0;
	function walk(path: string, info: BigIntStats, prefix: string, depth: number) {
		pinnedPrivateEntry(path, info, (fd) => {
			const parent = pinnedPrivateFolder(fd, info);
			const names = new Set<string>();
			const dir = opendirSync(parent);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					transfer.requireTime();
					if (transfer.project && !mounts?.includes(prefix + entry.name)) {
						continue;
					}
					const key = entry.name.toLowerCase();
					if (!ordinaryName(entry.name) || names.has(key)) {
						throw Error("Unsupported or ambiguous private name");
					}
					names.add(key);
					visit(join(parent, entry.name), prefix + entry.name, depth);
				}
			} finally {
				dir.closeSync();
			}
		});
	}
	function visit(path: string, name: string, depth: number) {
		const info = lstatSync(path, EXACT);
		if (info.dev !== base.dev || name.length > MOST_PATH_BYTES || depth > MOST_DEPTH) {
			throw Error("Outside private layout limits");
		}
		if (info.isSymbolicLink()) {
			const link = linkAt(path, name, info);
			mounts?.entry(name, false, link.resolved);
			links.push(link);
			entries.add(JSON.stringify([name, "link", link.target]));
			return;
		}
		mounts?.entry(name, info.isDirectory());
		ordinary.add(name);
		if (info.isDirectory()) {
			entries.add(JSON.stringify([name, "folder"]));
			if (transfer.destination && !mounts?.boundary(name)) {
				mkdirSync(join(transfer.destination, name), { mode: 0o700 });
			}
			walk(path, info, `${name}/`, depth + 1);
			return;
		}
		if (info.size > bytes) {
			throw Error("Private layout too large");
		}
		bytes -= Number(info.size);
		files++;
		entries.add(regularFile(path, name, info, transfer));
	}
	walk(root, base, "", 1);
	if (!files || links.some((link) => !ordinary.has(link.resolved))) {
		throw Error("Expected files and direct private link targets");
	}
	mounts?.complete();
	const fingerprint = entries.fingerprint();
	transfer.requireTime();
	return { links, fingerprint };
}

const buffer = () => Buffer.alloc(256 * 1024);

export function linkedFingerprint(root: string, requireTime: () => void = () => undefined) {
	return inventory(root, { buffer: buffer(), requireTime }).fingerprint;
}

export function mountedFingerprint(root: string, mounts: PrivateMounts, requireTime: () => void = () => undefined) {
	return inventory(root, { buffer: buffer(), requireTime }, mountInventory(mounts)).fingerprint;
}

export function checkoutFingerprint(root: string, mounts: PrivateMounts, requireTime: () => void) {
	return inventory(root, { buffer: buffer(), requireTime, project: true }, mountInventory(mounts)).fingerprint;
}

export function copyLinkedLayout(
	source: string,
	destination: string,
	expected: string,
	requireTime: () => void,
	mounts?: PrivateMounts,
) {
	const plan = mounts && mountInventory(mounts);
	const { fingerprint, links } = inventory(source, { destination, buffer: buffer(), requireTime }, plan);
	if (fingerprint !== expected) {
		throw Error("Unexpected private layout");
	}
	for (const link of links) {
		requireTime();
		symlinkSync(link.target, join(destination, link.name));
	}
}
