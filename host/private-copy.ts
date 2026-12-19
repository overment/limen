import {
	chmodSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	opendirSync,
	openSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { type Exec, succeeded } from "./exec.ts";
import { copyLinkedLayout, linkedFingerprint } from "./linked-layout.ts";
import { privateFolder, privateInventory } from "./private-inventory.ts";
import { inputPath } from "./private-paths.ts";

export type PrivateCopy = {
	readonly git: Exec;
	readonly layout?: "linked-v1";
	readonly checkout: string;
	readonly output: string;
	readonly source: string;
	readonly key: string;
	readonly fingerprint: string;
};

const MOST_ROOT_NAMES = 4096;
const MOST_TRACKED_BYTES = 4 * 1024 * 1024;

export function checkDestination({ git, checkout, output }: PrivateCopy) {
	privateFolder(checkout);
	const key = output.toLowerCase();
	if (!inputPath(output) || output.includes(sep) || !lstatSync(join(checkout, ".git")).isDirectory()) {
		throw Error("Expected a top-level output in a private checkout");
	}
	const argv = ["--no-optional-locks", "ls-files", "--cached", "--with-tree=HEAD", "-z"];
	const tracked = succeeded(git({ argv, cwd: checkout }), "the tracked paths");
	if (Buffer.byteLength(tracked) > MOST_TRACKED_BYTES || !tracked.endsWith("\0") || tracked.includes("\uFFFD")) {
		throw Error("Missing or unsupported Git inventory");
	}
	for (const path of tracked.slice(0, -1).split("\0")) {
		if (!path || path.split("/", 1)[0]?.toLowerCase() === key) {
			throw Error("Tracked private destination");
		}
	}
	const dir = opendirSync(checkout);
	let remaining = MOST_ROOT_NAMES;
	try {
		for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
			if (--remaining < 0 || entry.name.toLowerCase() === key) {
				throw Error("Unavailable private destination");
			}
		}
	} finally {
		dir.closeSync();
	}
}

function verifiedInventory(root: string, fingerprint: string) {
	const inventory = privateInventory(root);
	if (inventory.fingerprint !== fingerprint) {
		throw Error("Unexpected private tree");
	}
	return inventory.files;
}

function transferOf({ source, fingerprint, layout }: PrivateCopy, requireTime: () => void) {
	if (layout === "linked-v1") {
		return {
			write: (destination: string) => copyLinkedLayout(source, destination, fingerprint, requireTime),
			verify(folder: string) {
				if (linkedFingerprint(folder, requireTime) !== fingerprint) {
					throw Error("Changed linked private layout");
				}
			},
		};
	}
	if (layout !== undefined) {
		throw Error("Unknown private layout");
	}
	const files = verifiedInventory(source, fingerprint);
	requireTime();
	if (files.some((file) => !(file.mode & 0o200))) {
		throw Error("Expected owner-writable private files");
	}
	return {
		write(destination: string) {
			for (const file of files) {
				requireTime();
				const target = join(destination, file.path);
				mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
				writeFileSync(target, file.bytes, { flag: "wx", mode: 0o600 });
				chmodSync(target, file.mode);
				utimesSync(target, file.modified / 1000, file.modified / 1000);
			}
		},
		verify(folder: string) {
			const currentFiles = verifiedInventory(folder, fingerprint);
			if (currentFiles.some((file, i) => file.modified !== files[i]?.modified)) {
				throw Error("Changed private file timestamp");
			}
		},
	};
}

export function stagePrivateCopy(copy: PrivateCopy, requireTime: () => void) {
	const { checkout, output, source } = copy;
	const base = privateFolder(checkout);
	if (source === checkout || source.startsWith(checkout + sep) || checkout.startsWith(source + sep)) {
		throw Error("Overlapping private folders");
	}
	const transfer = transferOf(copy, requireTime);
	checkDestination(copy);
	const destination = join(checkout, output);
	const current = privateFolder(checkout);
	if (current.dev !== base.dev || current.ino !== base.ino) {
		throw Error("Changed checkout");
	}
	requireTime();
	mkdirSync(destination, { mode: 0o700 });
	const owned = privateFolder(destination);
	const fd = openSync(destination, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
	const release = () => closeSync(fd);
	function checkOwnership() {
		const parent = privateFolder(checkout);
		if (parent.dev !== base.dev || parent.ino !== base.ino) {
			throw Error("Replaced checkout");
		}
		const now = privateFolder(destination);
		const held = fstatSync(fd, { bigint: true });
		if (now.dev !== owned.dev || now.ino !== owned.ino || held.dev !== now.dev || held.ino !== now.ino) {
			throw Error("Replaced private output");
		}
	}
	function discard() {
		try {
			checkOwnership();
			rmSync(destination, { recursive: true });
		} finally {
			release();
		}
	}
	function verify() {
		checkOwnership();
		for (const folder of [destination, source]) {
			requireTime();
			transfer.verify(folder);
		}
	}
	try {
		checkOwnership();
		transfer.write(destination);
		verify();
		return { verify, discard, release };
	} catch (error) {
		discard();
		throw error;
	}
}
