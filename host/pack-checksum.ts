import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";
import { type Exec, succeeded } from "./exec.ts";

const BYTES_OF_ONE_READ = 8 * 1024 * 1024;

function endsWithItsChecksum(path: string, algorithm: string): boolean {
	const hash = createHash(algorithm);
	const file = openSync(path, "r");
	try {
		const buffer = Buffer.allocUnsafe(BYTES_OF_ONE_READ);
		const checksumBytes = createHash(algorithm).digest().length;
		const end = fstatSync(file).size - checksumBytes;
		let at = 0;
		while (at < end) {
			const read = readSync(file, buffer, 0, Math.min(buffer.length, end - at), at);
			if (read === 0) {
				return false;
			}
			hash.update(buffer.subarray(0, read));
			at += read;
		}
		const written = Buffer.alloc(checksumBytes);
		return (
			readSync(file, written, 0, checksumBytes, Math.max(end, 0)) === checksumBytes && hash.digest().equals(written)
		);
	} finally {
		closeSync(file);
	}
}

export function refuseADamagedPack(git: Exec, clone: string): void {
	const argv = ["rev-parse", "--show-object-format"];
	const algorithm = succeeded(git({ argv, cwd: clone }), "the object format").trim();
	const packs = join(clone, ".git", "objects", "pack");
	const damaged = readdirSync(packs).find(
		(name) => name.endsWith(".pack") && !endsWithItsChecksum(join(packs, name), algorithm),
	);
	if (damaged) {
		throw new Error(`the pack ${damaged} is damaged`);
	}
}
