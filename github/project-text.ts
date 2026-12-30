import type { Reference } from "../extension/references.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import { CONTEXT_FIELD, FIRST_FILE_OF_THE_PROJECT_TEXT, RULE_FILE, ruleOfFile } from "./repository-rule.ts";

export const MOST_BYTES_OF_THE_PROJECT_TEXT = 128 * 1024;

export type EntryAtACommit =
	| { readonly kind: "file"; readonly bytes: Uint8Array }
	| { readonly kind: "link" | "folder" | "submodule" | "missing" };
type EntryOf = (path: string) => EntryAtACommit;

export type ProjectFile = { readonly path: string; readonly text: string; readonly bytes: number };
type OtherFieldsOfTheRule = { readonly knowledge?: readonly Reference[]; readonly maintainer?: string };
type ProjectFiles =
	| ({ readonly files: readonly ProjectFile[] } & OtherFieldsOfTheRule)
	| { readonly fault: string; readonly fileToChange: string | undefined };

export const projectTextCannotBeBuilt = (repository: string, at: string, fault: string) =>
	`the project text of ${repository} at ${at} cannot be built: ${fault}`;

const NUL_BYTE = 0;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const FAULT_OF_AN_ENTRY_THAT_IS_NO_FILE = {
	link: "is a link, and no link is followed",
	folder: "is a folder",
	submodule: "is a submodule",
	missing: "is not a file of that commit",
} as const;

type Text = { readonly text: string; readonly bytes: number } | { readonly fault: string };

function textOf(entry: EntryAtACommit): Text {
	if (entry.kind !== "file") {
		return { fault: FAULT_OF_AN_ENTRY_THAT_IS_NO_FILE[entry.kind] };
	}
	if (entry.bytes.includes(NUL_BYTE)) {
		return { fault: "holds a NUL byte, so it is not text" };
	}
	try {
		return { text: strictUtf8.decode(entry.bytes), bytes: entry.bytes.byteLength };
	} catch {
		return { fault: "is not UTF-8 text" };
	}
}

type List =
	| { readonly paths: readonly string[]; readonly otherFields?: OtherFieldsOfTheRule }
	| { readonly fault: string; readonly fileToChange: string };

function listOf(entryOf: EntryOf, rule: string): List {
	const entry = entryOf(RULE_FILE);
	const whyNotKnown = `so the list in its field "${CONTEXT_FIELD}" is not known`;
	if (entry.kind === "missing") {
		return { paths: [] };
	}
	const text = textOf(entry);
	if ("fault" in text) {
		return { fault: `${rule} ${text.fault}, ${whyNotKnown}`, fileToChange: RULE_FILE };
	}
	const read = ruleOfFile(text.text);
	const { knowledge, maintainer } = read;
	const otherFields = { ...(knowledge ? { knowledge } : {}), ...(maintainer ? { maintainer } : {}) };
	return read.problem === undefined
		? { paths: read.context, otherFields }
		: { fault: `${rule} ${read.problem}, ${whyNotKnown}`, fileToChange: RULE_FILE };
}

type FileLink = (path: string, label?: string) => string;

export const withThousands = (bytes: number) => bytes.toLocaleString("en-US");

export function projectFilesOf(entryOf: EntryOf, link?: FileLink): ProjectFiles {
	const rule = link?.(RULE_FILE) ?? RULE_FILE;
	const list = listOf(entryOf, rule);
	if ("fault" in list) {
		return list;
	}
	const root = entryOf(FIRST_FILE_OF_THE_PROJECT_TEXT);
	const paths = root.kind === "missing" ? list.paths : [FIRST_FILE_OF_THE_PROJECT_TEXT, ...list.paths];
	const files: ProjectFile[] = [];
	for (const path of paths) {
		const atRoot = path === FIRST_FILE_OF_THE_PROJECT_TEXT;
		const entry = atRoot ? root : entryOf(path);
		const text = textOf(entry);
		if ("fault" in text) {
			const source = entry.kind === "missing" ? RULE_FILE : path;
			const name = link?.(source, path) ?? (atRoot ? path : JSON.stringify(path));
			const where = atRoot ? "at the root" : `in the field "${CONTEXT_FIELD}" of ${rule}`;
			return { fault: `${name} ${where} ${text.fault}`, fileToChange: path };
		}
		files.push({ path, ...text });
	}
	const bytes = files.reduce((sum, file) => sum + file.bytes, 0);
	if (bytes > MOST_BYTES_OF_THE_PROJECT_TEXT) {
		const limit = withThousands(MOST_BYTES_OF_THE_PROJECT_TEXT);
		return {
			fault: `the project text is ${withThousands(bytes)} bytes, and the limit is ${limit}`,
			fileToChange: undefined,
		};
	}
	return { files, ...list.otherFields };
}

const KIND_OF_A_MODE: Readonly<Record<string, EntryAtACommit["kind"]>> = {
	"100644": "file",
	"100755": "file",
	"120000": "link",
	"040000": "folder",
	"160000": "submodule",
};
const ENTRY_SEPARATOR = "\0";
const PATH_SEPARATOR = "\t";

type Listed = { readonly mode: string; readonly object: string };

function listedEntry(git: Exec, code: string, commit: string, path: string): Listed | undefined {
	const argv = ["--literal-pathspecs", "ls-tree", "-z", "--full-tree", commit, "--", path];
	const listed = succeeded(git({ argv, cwd: code }), `the read of ${path} at ${commit}`);
	for (const line of listed.split(ENTRY_SEPARATOR)) {
		const tab = line.indexOf(PATH_SEPARATOR);
		if (tab >= 0 && line.slice(tab + 1) === path) {
			const [mode = "", , object = ""] = line.slice(0, tab).split(" ");
			return { mode, object };
		}
	}
	return undefined;
}

export function entriesAtCommit(git: Exec, code: string, commit: string): EntryOf {
	return (path) => {
		const listed = listedEntry(git, code, commit, path);
		if (!listed) {
			return { kind: "missing" };
		}
		const kind = KIND_OF_A_MODE[listed.mode] ?? "missing";
		if (kind !== "file") {
			return { kind };
		}
		const call = { argv: ["cat-file", "blob", listed.object], cwd: code, stdoutInBase64: true };
		const content = succeeded(git(call), `the read of ${path} at ${commit}`);
		return { kind, bytes: Buffer.from(content, "base64") };
	};
}
