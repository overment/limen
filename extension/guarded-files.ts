import { constants } from "node:fs";
import { access, mkdir } from "node:fs/promises";
import { type OpenWithNoLink, openWithNoLinkOn } from "./open-no-link.ts";
import type { PathGuard } from "./path-guard.ts";
import type { Snapshots } from "./references.ts";
import { readWorkIndex, WORK_INDEX } from "./work-index.ts";

const READ = constants.O_RDONLY;
const MOST_SCOUT_BYTES = 1024 * 1024;
const WRITE_WHOLE = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
const OPEN_OF_THIS_PLATFORM = openWithNoLinkOn(process.platform);

export type ReadOperations = {
	readFile(path: string): Promise<Buffer>;
	access(path: string): Promise<void>;
	detectImageMimeType?(path: string): Promise<string | null | undefined>;
};
export type ImageTypeOfAFile = (path: string) => Promise<string | null | undefined>;
export type WriteOperations = {
	writeFile(path: string, content: string): Promise<void>;
	mkdir(folder: string): Promise<void>;
};
export type EditOperations = ReadOperations & Pick<WriteOperations, "writeFile">;

async function readWithNoLinkOnThePath(path: string, openWithNoLink: OpenWithNoLink): Promise<Buffer> {
	const file = await openWithNoLink(path, READ);
	try {
		return await file.readFile();
	} finally {
		await file.close();
	}
}

async function writeWithNoLinkOnThePath(path: string, content: string, openWithNoLink: OpenWithNoLink): Promise<void> {
	const file = await openWithNoLink(path, WRITE_WHOLE);
	try {
		await file.writeFile(content);
	} finally {
		await file.close();
	}
}

export async function readScoutFile(path: string, guard: PathGuard): Promise<Buffer | undefined> {
	const file = await OPEN_OF_THIS_PLATFORM(guard(path), READ | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.size > MOST_SCOUT_BYTES) {
			return undefined;
		}
		const buffer = Buffer.alloc(info.size + 1);
		const { bytesRead } = await file.read(buffer);
		return bytesRead === info.size ? buffer.subarray(0, bytesRead) : undefined;
	} finally {
		await file.close();
	}
}

export function readOperations(
	guard: PathGuard,
	imageTypeOf?: ImageTypeOfAFile,
	openWithNoLink = OPEN_OF_THIS_PLATFORM,
): ReadOperations {
	return {
		readFile: async (path) => readWithNoLinkOnThePath(guard(path), openWithNoLink),
		access: async (path) => access(guard(path), constants.R_OK),
		...(imageTypeOf ? { detectImageMimeType: async (path: string) => imageTypeOf(guard(path)) } : {}),
	};
}

export function withResources(
	files: ReadOperations,
	record: string | undefined,
	snapshots?: Snapshots,
): ReadOperations {
	const virtual = (path: string) => (record && path === WORK_INDEX) || snapshots?.has(path);
	const detect = async (path: string) => (virtual(path) ? null : files.detectImageMimeType?.(path));
	return {
		readFile: async (path) => {
			if (record && path === WORK_INDEX) {
				return readWorkIndex(record);
			}
			const bytes = snapshots?.get(path);
			return bytes ? Buffer.from(bytes) : files.readFile(path);
		},
		access: async (path) => (virtual(path) ? undefined : files.access(path)),
		...(files.detectImageMimeType ? { detectImageMimeType: detect } : {}),
	};
}

export function writeOperations(guard: PathGuard, openWithNoLink = OPEN_OF_THIS_PLATFORM): WriteOperations {
	return {
		writeFile: async (path, content) => writeWithNoLinkOnThePath(guard(path), content, openWithNoLink),
		mkdir: async (folder) => {
			await mkdir(guard(folder), { recursive: true });
		},
	};
}

export function editOperations(guard: PathGuard, openWithNoLink = OPEN_OF_THIS_PLATFORM): EditOperations {
	return {
		readFile: async (path) => readWithNoLinkOnThePath(guard(path), openWithNoLink),
		access: async (path) => access(guard(path), constants.R_OK | constants.W_OK),
		writeFile: async (path, content) => writeWithNoLinkOnThePath(guard(path), content, openWithNoLink),
	};
}
