import { createHash, randomUUID } from "node:crypto";
import { linkSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initialKnowledge, libraryOf } from "../extension/knowledge.ts";
import { MOST_BYTES_OF_ONE } from "../extension/references.ts";
import { entriesAtCommit } from "../github/project-text.ts";
import { type Exec, execOf } from "../host/exec.ts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function exportLibrary(source: string, manifest: string, output: string) {
	const run = execOf("git");
	const git: Exec = (call) =>
		run({
			...call,
			argv: ["--no-replace-objects", ...call.argv],
			environment: { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_TERMINAL_PROMPT: "0" },
		});
	const folder = realpathSync(source);
	const destination = realpathSync(output);
	const root = git({ cwd: folder, argv: ["rev-parse", "--show-toplevel"] });
	if (root.status !== 0 || root.stdout.trimEnd() !== folder) {
		throw new Error("Select the root of the local knowledge repository.");
	}
	let remaining = MOST_BYTES_OF_ONE;
	const library = libraryOf(manifest, (revision, path) => {
		if (remaining === MOST_BYTES_OF_ONE) {
			const type = git({ cwd: folder, argv: ["cat-file", "-t", revision] });
			if (type.status !== 0 || type.stdout.trim() !== "commit") {
				throw new Error("Knowledge revision must name a local commit.");
			}
		}
		const entry = entriesAtCommit(git, folder, revision)(path);
		if (entry.kind !== "file" || entry.bytes.length > remaining) {
			throw new Error("Expected a regular file of that commit within the knowledge budget.");
		}
		remaining -= entry.bytes.length;
		return decoder.decode(entry.bytes);
	});
	initialKnowledge([library]);
	const data = `${JSON.stringify(library)}\n`;
	if (Buffer.byteLength(data) > MOST_BYTES_OF_ONE) {
		throw new Error("Knowledge export exceeds 32 KiB.");
	}
	const sha256 = createHash("sha256").update(data).digest("hex");
	const temporary = join(destination, `.${randomUUID()}`);
	writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
	try {
		linkSync(temporary, join(destination, `${sha256}.json`));
	} finally {
		unlinkSync(temporary);
	}
	return { id: library.id, sha256 };
}

if (import.meta.main) {
	const [source, manifest, output, ...extra] = process.argv.slice(2);
	if (!source || !manifest || !output || extra.length) {
		console.error("Usage: node bin/knowledge-export.ts <source repo> <manifest.json> <existing output folder>");
		process.exitCode = 1;
	} else {
		try {
			console.log(JSON.stringify(exportLibrary(source, decoder.decode(readFileSync(manifest)), output)));
		} catch (error) {
			console.error(error instanceof Error ? error.message : "Knowledge export failed.");
			process.exitCode = 1;
		}
	}
}
