import {
	accessSync,
	chmodSync,
	constants,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { COMMAND_BEFORE_THE_RENAME, COMMAND_NAME } from "../host/command-name.ts";
import { checkReleaseEntries, entryOfCopy, releaseLocation } from "../host/release-path.ts";

const copy = dirname(import.meta.dirname);
const quoted = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
const present = (file: string) => lstatSync(file, { throwIfNoEntry: false });

function checkPath(bin: string) {
	for (const folder of (process.env.PATH ?? "").split(delimiter)) {
		if (folder === bin) {
			return true;
		}
		const file = `${folder || "."}/${COMMAND_NAME}`;
		try {
			accessSync(file, constants.X_OK);
			if (!statSync(file).isFile()) {
				continue;
			}
		} catch {
			continue;
		}
		throw new Error(`${file} would run first on PATH. Check its owner and put ${bin} first before installing.`);
	}
	return false;
}

function publish(bin: string, launcher: string, text: string) {
	const existing = present(launcher);
	if (existing) {
		if (
			existing.isFile() &&
			existing.uid === process.getuid?.() &&
			(existing.mode & 0o7777) === 0o755 &&
			existing.size === Buffer.byteLength(text) &&
			readFileSync(launcher).equals(Buffer.from(text))
		) {
			return "Already installed";
		}
		throw new Error(`${launcher} exists. Nothing was replaced. Check its owner and see MIGRATION.md.`);
	}
	mkdirSync(bin, { recursive: true });
	const stage = mkdtempSync(join(bin, ".limen-"));
	try {
		const file = join(stage, COMMAND_NAME);
		writeFileSync(file, text, { flag: "wx" });
		chmodSync(file, 0o755);
		linkSync(file, launcher);
	} finally {
		rmSync(stage, { recursive: true, force: true });
	}
	return "Wrote";
}

function install() {
	const home = process.env.HOME;
	if (!home || !isAbsolute(home)) {
		throw new Error("Set HOME to the absolute path of your home folder.");
	}
	const bin = join(home, ".local", "bin");
	const previous = join(bin, COMMAND_BEFORE_THE_RENAME);
	if (present(previous)) {
		throw new Error(`${previous} exists. Do not mix command versions. See MIGRATION.md.`);
	}
	const facts = { home, environment: process.env };
	if (process.platform === "darwin") {
		const location = releaseLocation(facts, copy);
		if (location === "release") {
			throw new Error("Install from the app anchor, not a selected or retained release.");
		}
		if (location === "anchor") {
			checkReleaseEntries(facts);
		}
	}
	const onPath = checkPath(bin);
	const launcher = join(bin, COMMAND_NAME);
	const text = `#!/bin/sh\nexec ${quoted(process.execPath)} --disable-warning=ExperimentalWarning ${quoted(entryOfCopy(copy))} "$@"\n`;
	const action = publish(bin, launcher, text);
	console.log(`${action} ${launcher}: it starts ${copy} with ${process.execPath}.`);
	if (!onPath) {
		console.log(`${bin} is not on PATH: add it in the profile of your shell, or start ${launcher} by its path.`);
	}
	console.log(`Next: Follow the first-task guide at ${copy}/docs/getting-started.md`);
}

try {
	install();
} catch (error) {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
}
