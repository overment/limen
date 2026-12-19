import { type BigIntStats, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { FULL_COMMIT } from "./build.ts";
import { ENTRY_OF_A_COPY } from "./command-name.ts";
import { type Environment, limenFoldersOf } from "./limen-home.ts";

export type ReleaseHome = { readonly home: string; readonly environment: Environment };

export function releasePaths(facts: ReleaseHome) {
	const { data } = limenFoldersOf(facts);
	const guard = join(data, ".release-switch");
	return {
		data,
		anchor: join(data, "app"),
		root: join(data, "releases"),
		current: join(data, "current"),
		guard,
		drainReceipt: join(guard, "drain"),
	};
}

export function drainIdentity(marker: BigIntStats) {
	return `${marker.dev} ${marker.ino} ${marker.ctimeNs} ${marker.size}\n`;
}

export function mayClearDrain(home: ReleaseHome, file: string) {
	const { guard, drainReceipt } = releasePaths(home);
	if (!lstatSync(guard, { throwIfNoEntry: false })) {
		return true;
	}
	const receipt = lstatSync(drainReceipt, { throwIfNoEntry: false });
	if (!receipt?.isFile() || receipt.uid !== process.getuid?.() || receipt.mode & 0o077 || receipt.size > 256) {
		return false;
	}
	const expected = readFileSync(drainReceipt, "utf8");
	const marker = lstatSync(file, { bigint: true, throwIfNoEntry: false });
	return marker?.isFile() && drainIdentity(marker) === expected;
}

export function releaseLocation(facts: ReleaseHome, here: string) {
	const { data, anchor, root } = releasePaths(facts);
	if (here === anchor) {
		return "anchor";
	}
	if (dirname(here) === root) {
		return "release";
	}
	const otherAnchor = here.endsWith(join(sep, basename(data), basename(anchor)));
	const otherRoot = dirname(here).endsWith(join(sep, basename(data), basename(root)));
	if (otherAnchor || (otherRoot && FULL_COMMIT.test(basename(here)))) {
		throw new Error("This installed Limen copy does not match the data folder. Check HOME and XDG_DATA_HOME.");
	}
	return undefined;
}

export function entryOfCopy(copy: string) {
	const entry = join(copy, ENTRY_OF_A_COPY);
	if (!lstatSync(entry, { throwIfNoEntry: false })?.isFile()) {
		throw new Error(`Missing or invalid ${entry}. Do not mix command versions. See MIGRATION.md.`);
	}
	return entry;
}

export function checkReleaseEntries(facts: ReleaseHome) {
	const { anchor, root } = releasePaths(facts);
	entryOfCopy(anchor);
	entryOfCopy(selectedCopy(facts, anchor));
	if (!lstatSync(root, { throwIfNoEntry: false })) {
		return;
	}
	if (realpathSync(root) !== root) {
		throw new Error("The releases folder must not be a link.");
	}
	for (const name of readdirSync(root)) {
		if (FULL_COMMIT.test(name)) {
			entryOfCopy(join(root, name));
		}
	}
}

export function selectedCopy(facts: ReleaseHome, here: string) {
	const { root, current } = releasePaths(facts);
	if (releaseLocation(facts, here) !== "anchor" || !lstatSync(current, { throwIfNoEntry: false })) {
		return here;
	}
	const path = readlinkSync(current);
	if (dirname(path) !== root || !FULL_COMMIT.test(basename(path)) || realpathSync(path) !== path) {
		throw new Error("Invalid Limen release link. Check current before restarting.");
	}
	return path;
}
