import { constants } from "node:fs";
import { join } from "node:path";
import { openWithNoLinkOn } from "./open-no-link.ts";
import { guardOf } from "./path-guard.ts";

const open = openWithNoLinkOn(process.platform);
const MAX_IMAGE = 8 * 1024 * 1024;
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const JPEG = Buffer.from("ffd8ff", "hex");

export function checkoutPath(code: string, relative: unknown): string {
	if (typeof relative !== "string" || !relative.split("/").every((name) => /^[\w-][\w .-]*$/.test(name))) {
		throw Error("Expected a relative checkout path.");
	}
	const path = join(code, relative);
	const guard = guardOf([code], "Meshy", [join(code, ".git")]);
	if (guard(path) !== path) {
		throw Error("Expected a path without links.");
	}
	return path;
}

export async function meshyImage(code: string, image: unknown) {
	const file = await open(checkoutPath(code, image), constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_IMAGE) {
			return undefined;
		}
		const bytes = Buffer.alloc(stat.size + 1);
		const { bytesRead } = await file.read(bytes);
		if (bytesRead !== stat.size) {
			return undefined;
		}
		const data = bytes.subarray(0, bytesRead);
		if (data.subarray(0, PNG.length).equals(PNG)) {
			return `data:image/png;base64,${data.toString("base64")}`;
		}
		if (data.subarray(0, JPEG.length).equals(JPEG)) {
			return `data:image/jpeg;base64,${data.toString("base64")}`;
		}
	} finally {
		await file.close();
	}
}

export async function saveMeshyFile(path: string, bytes: Buffer) {
	const file = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
	try {
		await file.writeFile(bytes);
	} finally {
		await file.close();
	}
}
