import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export type FreeSlot = () => void;

function ownFolder(folder: string): boolean {
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	const info = lstatSync(folder);
	return info.isDirectory() && info.uid === process.geteuid?.() && (info.mode & 0o077) === 0;
}

function create(path: string): boolean {
	try {
		closeSync(openSync(path, "wx", 0o600));
		return true;
	} catch {
		return false;
	}
}

function clearIfAbandoned(path: string, longestUseMs: number): void {
	try {
		if (Date.now() - lstatSync(path).mtimeMs > longestUseMs) {
			const taken = `${path}.${randomUUID()}`;
			renameSync(path, taken);
			unlinkSync(taken);
		}
	} catch {
		return;
	}
}

export function takeSlot(folder: string, slots: number, longestUseMs: number): FreeSlot | undefined {
	try {
		if (!ownFolder(folder)) {
			return undefined;
		}
	} catch {
		return undefined;
	}
	for (let index = 0; index < slots; index += 1) {
		const path = join(folder, `slot-${index}`);
		clearIfAbandoned(path, longestUseMs);
		if (create(path)) {
			return () => {
				try {
					unlinkSync(path);
				} catch {
					return;
				}
			};
		}
	}
	return undefined;
}
