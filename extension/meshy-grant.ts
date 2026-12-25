import { constants, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { openWithNoLinkOn } from "./open-no-link.ts";

const open = openWithNoLinkOn(process.platform);
const MAX_BYTES = 512;
const KEY = /^([a-zA-Z0-9._~+/-]{16,512}={0,2})\n?$/;

type Grant = "missing" | "invalid" | { readonly key: string };

async function privateText(path: string) {
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		if (
			!before.isFile() ||
			before.uid !== process.geteuid?.() ||
			before.nlink !== 1 ||
			(before.mode & 0o7777) !== 0o600 ||
			before.size > MAX_BYTES
		) {
			return undefined;
		}
		const bytes = Buffer.alloc(MAX_BYTES + 1);
		const { bytesRead } = await file.read(bytes);
		const after = await file.stat();
		if (before.size === bytesRead && before.ctimeMs === after.ctimeMs && after.nlink === 1) {
			return bytes.toString("utf8", 0, bytesRead);
		}
	} finally {
		await file.close();
	}
}

export async function meshyGrant(data: string): Promise<Grant> {
	const folder = join(data, "meshy");
	try {
		const dir = lstatSync(folder, { throwIfNoEntry: false });
		if (!dir) {
			return "missing";
		}
		if (
			!isAbsolute(folder) ||
			!dir.isDirectory() ||
			dir.uid !== process.geteuid?.() ||
			(dir.mode & 0o7777) !== 0o700 ||
			realpathSync(folder) !== folder
		) {
			return "invalid";
		}
		const approval = join(folder, "approval");
		if (!lstatSync(approval, { throwIfNoEntry: false })) {
			return "missing";
		}
		if ((await privateText(approval)) !== "all-sandboxed-repositories\n") {
			return "invalid";
		}
		const key = (await privateText(join(folder, "key")))?.match(KEY)?.[1];
		return key ? { key } : "invalid";
	} catch {
		return "invalid";
	}
}
