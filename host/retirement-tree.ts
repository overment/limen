import { createHash, randomUUID } from "node:crypto";
import {
	type BigIntStats,
	lstatSync,
	opendirSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmdirSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { pinnedPrivateEntry, pinnedPrivateFolder, privateFolder } from "./private-inventory.ts";
import { inputPath } from "./private-paths.ts";
import type { RunFolder } from "./run-folder.ts";

export type Target =
	| { readonly kind: "work" }
	| { readonly kind: "cache"; readonly path: string; readonly recipe: string };
const EXACT = { bigint: true } as const;
const MOST_ENTRIES = 250_000;
const MOST_DEPTH = 48;
const identity = (entry: BigIntStats) => `${entry.dev}:${entry.ino}:${entry.birthtimeNs}`;

function destination(folder: RunFolder, target: Target) {
	if (target.kind === "work") {
		return folder.work;
	}
	if (
		target.kind !== "cache" ||
		!target.recipe ||
		!inputPath(target.path) ||
		!/^(?:home|tmp|code)\//.test(target.path)
	) {
		throw Error("Not a cache output");
	}
	let path = folder.work;
	for (const component of target.path.split("/")) {
		path = join(path, component);
		if (privateFolder(path).dev !== privateFolder(folder.work).dev) {
			throw Error("Other volume");
		}
	}
	return path;
}

const version = (entry: BigIntStats) => `${identity(entry)}:${entry.ctimeNs}:${entry.size}`;

function walk(root: string, device: bigint) {
	const inventory = new Map<string, string>();
	let remaining = MOST_ENTRIES;
	function directory(path: string, info: BigIntStats, relative: string, depth: number) {
		if (depth > MOST_DEPTH || info.dev !== device || !info.isDirectory()) {
			throw Error("Unsupported folder");
		}
		pinnedPrivateEntry(path, info, (fd) => {
			const parent = pinnedPrivateFolder(fd, info);
			const dir = opendirSync(parent);
			try {
				for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
					const name = entry.name;
					if (--remaining < 0 || name.includes("\uFFFD") || name.includes("/")) {
						throw Error("Unverifiable inventory");
					}
					const child = join(parent, name);
					const current = lstatSync(child, EXACT);
					const key = join(relative, name);
					if (current.dev !== device || (!current.isDirectory() && (!current.isFile() || current.nlink !== 1n))) {
						throw Error("Unsafe entry");
					}
					inventory.set(key, version(current));
					if (current.isDirectory()) {
						directory(child, current, key, depth + 1);
					}
				}
			} finally {
				dir.closeSync();
			}
		});
	}
	const base = privateFolder(root);
	directory(root, base, "", 0);
	const digest = createHash("sha256").update(identity(base));
	for (const key of [...inventory.keys()].sort()) {
		digest.update("\n").update(JSON.stringify([key, inventory.get(key)]));
	}
	return { stamp: digest.digest("hex"), inventory, rootId: identity(base) };
}

function remove(path: string, tree: ReturnType<typeof walk>, relative: string, held: () => boolean) {
	if (!held()) {
		throw Error("Lost exclusive lease");
	}
	const info = lstatSync(path, EXACT);
	const unchanged = relative ? tree.inventory.get(relative) === version(info) : tree.rootId === identity(info);
	if (!unchanged) {
		throw Error("Changed tree");
	}
	if (info.isFile() && info.nlink === 1n) {
		unlinkSync(path);
		return;
	}
	if (!info.isDirectory() || realpathSync.native(path) !== path) {
		throw Error("Changed tree");
	}
	for (const name of readdirSync(path)) {
		remove(join(path, name), tree, join(relative, name), held);
	}
	if (!held() || identity(lstatSync(path, EXACT)) !== identity(info)) {
		throw Error("Replaced tree");
	}
	rmdirSync(path);
}

export function retirementTree(folder: RunFolder, target: Target) {
	const device = privateFolder(folder.root).dev;
	if (privateFolder(folder.work).dev !== device) {
		throw Error("Other volume");
	}
	const path = destination(folder, target);
	const tree = walk(path, device);
	const { stamp } = tree;
	const quarantine = join(folder.root, `.retiring-${randomUUID()}`);
	return {
		stamp,
		remove(held: () => boolean) {
			if (!held() || destination(folder, target) !== path || walk(path, device).stamp !== stamp || !held()) {
				return "changed";
			}
			renameSync(path, quarantine);
			try {
				if (!held() || walk(quarantine, device).stamp !== stamp) {
					return "interrupted";
				}
				remove(quarantine, tree, "", held);
				return "removed";
			} catch {
				return "interrupted";
			}
		},
	};
}
