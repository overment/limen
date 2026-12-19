import {
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	type Stats,
	writeSync,
} from "node:fs";
import { join } from "node:path";

type FileStoreFacts = { readonly folder: string; readonly uid: number };

const MODE_OF_THE_KEY_FOLDER = 0o700;
const MODE_OF_A_KEY_FILE = 0o600;
const READ_OR_WRITE_BY_GROUP_OR_OTHERS = 0o077;
const ENDING_OF_A_KEY_FILE = ".key";

export const fileNameOf = (name: string) => `${encodeURIComponent(name)}${ENDING_OF_A_KEY_FILE}`;
const modeOf = (stats: Stats) => (stats.mode & 0o777).toString(8).padStart(3, "0");

function lstatOrNone(path: string): Stats | undefined {
	try {
		return lstatSync(path);
	} catch {
		return undefined;
	}
}

function problemOf(path: string, stats: Stats, uid: number, kind: "folder" | "file"): string | undefined {
	if (stats.isSymbolicLink()) {
		return `${path} is a link, and Limen keeps a key only in a real ${kind}.`;
	}
	if (kind === "folder" ? !stats.isDirectory() : !stats.isFile()) {
		return `${path} is not a ${kind}.`;
	}
	if (stats.uid !== uid) {
		return `${path} belongs to the user ${stats.uid}, not to this user (${uid}).`;
	}
	if ((stats.mode & READ_OR_WRITE_BY_GROUP_OR_OTHERS) !== 0) {
		const wanted = kind === "folder" ? MODE_OF_THE_KEY_FOLDER : MODE_OF_A_KEY_FILE;
		return `${path} has the mode ${modeOf(stats)}, so the group or others can reach it; Limen needs ${wanted.toString(8)}: chmod ${wanted.toString(8)} ${path}`;
	}
	return undefined;
}

function checkedFolder({ folder, uid }: FileStoreFacts, create: boolean): void {
	if (create && lstatOrNone(folder) === undefined) {
		mkdirSync(folder, { recursive: true, mode: MODE_OF_THE_KEY_FOLDER });
	}
	const stats = lstatOrNone(folder);
	if (stats === undefined) {
		throw new Error(`The key folder ${folder} does not exist.`);
	}
	const problem = problemOf(folder, stats, uid, "folder");
	if (problem !== undefined) {
		throw new Error(`The key folder is refused: ${problem}`);
	}
}

export type SecretStore = {
	readonly name: string;
	put(name: string, secret: string): void;
	get(name: string): string;
};

const NEW_FILE_WITH_NO_LINK = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const READ_WITH_NO_LINK = constants.O_RDONLY | constants.O_NOFOLLOW;

function putInAFile(facts: FileStoreFacts, name: string, secret: string): void {
	checkedFolder(facts, true);
	const file = join(facts.folder, fileNameOf(name));
	const existing = lstatOrNone(file);
	const problem = existing === undefined ? undefined : problemOf(file, existing, facts.uid, "file");
	if (problem !== undefined) {
		throw new Error(`The key ${name} was not stored: ${problem}`);
	}
	const unfinished = join(facts.folder, `.${fileNameOf(name)}.${process.pid}.tmp`);
	rmSync(unfinished, { force: true });
	const descriptor = openSync(unfinished, NEW_FILE_WITH_NO_LINK, MODE_OF_A_KEY_FILE);
	try {
		writeSync(descriptor, secret);
		closeSync(descriptor);
		renameSync(unfinished, file);
	} finally {
		rmSync(unfinished, { force: true });
	}
}

function getFromAFile(facts: FileStoreFacts, name: string): string {
	const file = join(facts.folder, fileNameOf(name));
	const stats = lstatOrNone(file);
	if (stats === undefined) {
		throw new Error(
			`The key folder ${facts.folder} holds no key ${name}: put the private key of the App (the .pem file of GitHub) in ${file}, mode 600, in a folder of mode 700.`,
		);
	}
	checkedFolder(facts, false);
	const problem = problemOf(file, stats, facts.uid, "file");
	if (problem !== undefined) {
		throw new Error(`The key ${name} is refused: ${problem}`);
	}
	const descriptor = openSync(file, READ_WITH_NO_LINK);
	try {
		const opened = fstatSync(descriptor);
		if (opened.ino !== stats.ino || problemOf(file, opened, facts.uid, "file") !== undefined) {
			throw new Error(`The key ${name} changed while Limen read it; read it again.`);
		}
		return readFileSync(descriptor, "utf8");
	} finally {
		closeSync(descriptor);
	}
}

export function fileStore(facts: FileStoreFacts): SecretStore {
	return {
		name: `the key folder ${facts.folder}`,
		put: (name, secret) => putInAFile(facts, name, secret),
		get: (name) => getFromAFile(facts, name),
	};
}
