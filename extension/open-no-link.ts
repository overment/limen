import { closeSync, constants, fstatSync, lstatSync, openSync, statSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { sep } from "node:path";

export type OpenWithNoLink = (path: string, flags: number) => Promise<FileHandle>;

const O_NOFOLLOW_ANY_OF_MACOS = 0x20000000;
const FOLDER_OF_THE_OPEN_FILES_OF_THIS_PROCESS = "/proc/self/fd";
const MODE_OF_A_NEW_FILE = 0o666;
const PLATFORM_WITH_O_NOFOLLOW_ANY = "darwin";
const O_PATH_OF_LINUX = 0o10000000;
const A_FOLDER_TO_PASS_THROUGH = O_PATH_OF_LINUX | constants.O_DIRECTORY;
const A_STEP_INTO_A_FOLDER = A_FOLDER_TO_PASS_THROUGH | constants.O_NOFOLLOW;

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);
const linkOnThePath = (path: string) =>
	new Error(`${path} has a symbolic link on its path, so this tool does not open it.`);

function isALink(path: string): boolean {
	try {
		return lstatSync(path).isSymbolicLink();
	} catch {
		return false;
	}
}

function namingThePath(error: unknown, inside: string, path: string): unknown {
	if (!(error instanceof Error)) {
		return error;
	}
	const named = Object.assign(new Error(error.message.replaceAll(inside, path)), { code: codeOf(error) });
	return codeOf(error) === "ELOOP" ? linkOnThePath(path) : named;
}

async function openOnMacOS(path: string, flags: number): Promise<FileHandle> {
	try {
		return await open(path, flags | O_NOFOLLOW_ANY_OF_MACOS, MODE_OF_A_NEW_FILE);
	} catch (error) {
		throw codeOf(error) === "ELOOP" ? linkOnThePath(path) : error;
	}
}

function stepInto(folder: number, name: string, path: string): number {
	const step = `${FOLDER_OF_THE_OPEN_FILES_OF_THIS_PROCESS}/${folder}/${name}`;
	try {
		return openSync(step, A_STEP_INTO_A_FOLDER);
	} catch (error) {
		throw isALink(step) ? linkOnThePath(path) : namingThePath(error, step, path);
	}
}

function folderOnLinux(path: string, names: readonly string[]) {
	let folder = openSync(sep, A_FOLDER_TO_PASS_THROUGH);
	try {
		for (const name of names) {
			const next = stepInto(folder, name, path);
			closeSync(folder);
			folder = next;
		}
		return folder;
	} catch (error) {
		closeSync(folder);
		throw error;
	}
}

export function pinnedFolderPath(fd: number): string | undefined {
	const { dev, ino } = fstatSync(fd, { bigint: true });
	const path = process.platform === "darwin" ? `/.vol/${dev}/${ino}` : `/proc/self/fd/${fd}`;
	const pinned = statSync(path, { bigint: true });
	return pinned.dev === dev && pinned.ino === ino ? path : undefined;
}

export function openFolderWithNoLink(path: string): number {
	if (process.platform === PLATFORM_WITH_O_NOFOLLOW_ANY) {
		return openSync(path, constants.O_DIRECTORY | constants.O_RDONLY | O_NOFOLLOW_ANY_OF_MACOS);
	}
	return folderOnLinux(path, path.split(sep).filter(Boolean));
}

async function openOnLinux(path: string, flags: number): Promise<FileHandle> {
	const names = path.split(sep).filter(Boolean);
	const last = names.pop();
	if (last === undefined) {
		throw new Error(`${path} names no file.`);
	}
	const folder = folderOnLinux(path, names);
	try {
		const file = `${FOLDER_OF_THE_OPEN_FILES_OF_THIS_PROCESS}/${folder}/${last}`;
		try {
			return await open(file, flags | constants.O_NOFOLLOW, MODE_OF_A_NEW_FILE);
		} catch (error) {
			throw namingThePath(error, file, path);
		}
	} finally {
		closeSync(folder);
	}
}

export const openWithNoLinkOn = (platform: string): OpenWithNoLink =>
	platform === PLATFORM_WITH_O_NOFOLLOW_ANY ? openOnMacOS : openOnLinux;
