import { closeSync, constants, fstatSync, mkdirSync, openSync, rmSync } from "node:fs";
import { join, sep } from "node:path";
import { checkoutFingerprint, copyLinkedLayout, mountedFingerprint } from "./linked-layout.ts";
import type { PrivateCopy } from "./private-copy.ts";
import { checkedMountParents } from "./private-destinations.ts";
import { privateFolder } from "./private-inventory.ts";
import type { PrivateMounts } from "./private-mounts.ts";

export type MountedCopy = Omit<PrivateCopy, "output" | "layout"> & {
	readonly layout: "mounted-v1";
	readonly mounts: PrivateMounts;
};

function ownOutput(path: string) {
	mkdirSync(path, { mode: 0o700 });
	const owned = privateFolder(path);
	const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	function verify() {
		const held = fstatSync(fd, { bigint: true });
		const now = privateFolder(path);
		if (held.dev !== owned.dev || held.ino !== owned.ino || now.dev !== held.dev || now.ino !== held.ino) {
			throw Error("Replaced mounted output");
		}
	}
	return { path, verify, release: () => closeSync(fd) };
}

type Owned = ReturnType<typeof ownOutput>;

function finish(outputs: Owned[], beforeRemoval?: () => void) {
	let failed = false;
	for (const output of outputs.toReversed()) {
		try {
			if (beforeRemoval) {
				beforeRemoval();
				output.verify();
				rmSync(output.path, { recursive: true });
			}
		} catch {
			failed = true;
		}
		try {
			output.release();
		} catch {
			failed = true;
		}
	}
	if (failed) {
		throw Error("Incomplete mounted output cleanup");
	}
}

export function stageMountedCopy(copy: MountedCopy, requireTime: () => void) {
	const { git, checkout, source, fingerprint } = copy;
	const mounts = structuredClone(copy.mounts);
	privateFolder(source);
	if (source === checkout || source.startsWith(checkout + sep) || checkout.startsWith(source + sep)) {
		throw Error("Overlapping private folders");
	}
	const { verifyParents, verifyCheckout, outputs } = checkedMountParents(git, checkout, mounts, requireTime);
	const owned: Owned[] = [];
	function checkOwnership() {
		verifyParents();
		for (const output of owned) {
			output.verify();
		}
	}
	function verify() {
		requireTime();
		checkOwnership();
		verifyCheckout();
		if (
			checkoutFingerprint(checkout, mounts, requireTime) !== fingerprint ||
			mountedFingerprint(source, mounts, requireTime) !== fingerprint
		) {
			throw Error("Changed mounted dependencies");
		}
		checkOwnership();
		requireTime();
	}
	const discard = () => finish(owned, verifyParents);
	try {
		for (const output of outputs) {
			requireTime();
			checkOwnership();
			owned.push(ownOutput(join(checkout, output)));
		}
		checkOwnership();
		copyLinkedLayout(source, checkout, fingerprint, requireTime, mounts);
		verify();
		return { verify, discard, release: () => finish(owned) };
	} catch (error) {
		discard();
		throw error;
	}
}
