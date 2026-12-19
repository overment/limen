import { type BigIntStats, lstatSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { type Exec, succeeded } from "./exec.ts";
import { privateFolder } from "./private-inventory.ts";
import { mountInventory, type PrivateMounts } from "./private-mounts.ts";

const MOST_NAMES = 4096;
const MOST_TRACKED_BYTES = 4 * 1024 * 1024;

function checkTracked(text: string, outputs: readonly string[], parents: ReadonlySet<string>) {
	if (Buffer.byteLength(text) > MOST_TRACKED_BYTES || !text.endsWith("\0") || text.includes("\uFFFD")) {
		throw Error("Incomplete private path inventory");
	}
	const names = new Map([...parents, ...outputs].map((path) => [path.toLowerCase(), path]));
	const missing = new Set(parents);
	for (const path of text.slice(0, -1).split("\0")) {
		if (!path) {
			throw Error("Missing tracked path");
		}
		let prefix = "";
		for (const part of path.split("/")) {
			prefix = prefix ? `${prefix}/${part}` : part;
			const expected = names.get(prefix.toLowerCase());
			if (!expected) {
				break;
			}
			if (expected !== prefix || prefix === path || !parents.has(prefix)) {
				throw Error("Tracked private destination or ambiguous parent");
			}
			missing.delete(prefix);
		}
	}
	if (missing.size) {
		throw Error("Missing tracked parent");
	}
}

function checkNames(folder: string, children: Map<string, string>, root: boolean, limits: { remaining: number }) {
	const dir = opendirSync(folder);
	try {
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			const name = entry.name.toLowerCase();
			if (--limits.remaining < 0 || (!root && name === ".git") || entry.name.includes("\uFFFD")) {
				throw Error("Unsupported private checkout parent");
			}
			const expected = children.get(name);
			if (expected !== undefined && (expected !== entry.name || !entry.isDirectory())) {
				throw Error("Unexpected private checkout entry");
			}
		}
	} finally {
		dir.closeSync();
	}
}

function childNames(names: readonly string[], parents: ReadonlySet<string>) {
	const byParent = new Map<string, Map<string, string>>();
	for (const path of names) {
		const index = path.lastIndexOf("/");
		const parent = index < 0 ? "" : path.slice(0, index);
		const child = path.slice(index + 1);
		const entries = byParent.get(parent) ?? new Map<string, string>();
		entries.set(child.toLowerCase(), parents.has(path) ? child : "");
		byParent.set(parent, entries);
	}
	return byParent;
}

export function checkedMountParents(git: Exec, checkout: string, plan: PrivateMounts, requireTime: () => void) {
	const { outputs, parents } = mountInventory(plan);
	const base = privateFolder(checkout);
	if (!lstatSync(join(checkout, ".git")).isDirectory()) {
		throw Error("Expected a private checkout");
	}
	function checkGit() {
		for (const args of [
			["ls-tree", "-r", "--name-only", "-z", "HEAD"],
			["ls-files", "--cached", "-z"],
		]) {
			requireTime();
			const argv = ["--no-optional-locks", ...args];
			checkTracked(succeeded(git({ argv, cwd: checkout }), "private checkout paths"), outputs, parents);
		}
	}
	checkGit();
	const observed = new Map<string, BigIntStats>();
	const limits = { remaining: MOST_NAMES };
	for (const [prefix, children] of childNames([...parents, ...outputs], parents)) {
		const folder = join(checkout, prefix);
		const info = privateFolder(folder);
		if (info.dev !== base.dev) {
			throw Error("Private parent crosses devices");
		}
		observed.set(folder, info);
		checkNames(folder, children, !prefix, limits);
	}
	function verifyParents() {
		for (const [folder, before] of observed) {
			const now = privateFolder(folder);
			if (before.dev !== now.dev || before.ino !== now.ino) {
				throw Error("Replaced private parent");
			}
		}
	}
	function verifyCheckout() {
		verifyParents();
		if (!lstatSync(join(checkout, ".git")).isDirectory()) {
			throw Error("Changed private checkout");
		}
		checkGit();
		const limit = { remaining: MOST_NAMES + outputs.length };
		const names = [...parents, ...outputs];
		for (const [prefix, children] of childNames(names, new Set(names))) {
			checkNames(join(checkout, prefix), children, !prefix, limit);
		}
	}
	verifyParents();
	return { verifyParents, verifyCheckout, outputs };
}
