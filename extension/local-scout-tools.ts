import { readdir, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { ReadOperations } from "./guarded-files.ts";
import type { PathGuard } from "./path-guard.ts";

const SKIPPED_FOLDERS = new Set([".git", "node_modules", "target", "dist"]);
const MOST_READ_LINES = 200;
const MOST_RESULT_BYTES = 16 * 1024;
const MOST_PATHS = 150;
const MOST_MATCHES = 80;
const MOST_LINE_LENGTH = 240;
const MOST_WALKED_FILES = 20_000;
const MOST_SEARCHED_BYTES = 1024 * 1024;

export type ScoutFiles = {
	readonly code: string;
	readonly guard: PathGuard;
	readonly files: ReadOperations;
};
type Arguments = Readonly<Record<string, unknown>>;
type Walk = { readonly paths: readonly string[]; readonly whole: boolean };

const TEXT = { type: "string" } as const;
const COUNT = { type: "integer", minimum: 1 } as const;
const toolOf = (name: string, description: string, properties: object, required: readonly string[]) => ({
	type: "function",
	function: {
		name,
		description,
		parameters: { type: "object", properties, required, additionalProperties: false },
	},
});

export const SCOUT_TOOLS = [
	toolOf(
		"read_file",
		`Read at most ${MOST_READ_LINES} numbered lines of one file.`,
		{ path: TEXT, startLine: COUNT, lineCount: { ...COUNT, maximum: MOST_READ_LINES } },
		["path"],
	),
	toolOf("list_folder", "List one folder of the repository.", { path: TEXT }, []),
	toolOf(
		"find_files",
		`Find files whose path contains a text, in any case. Skips ${[...SKIPPED_FOLDERS].join(", ")}.`,
		{ text: TEXT, path: TEXT },
		["text"],
	),
	toolOf(
		"search_text",
		`Find lines that contain a literal text, in any case. No patterns. Skips ${[...SKIPPED_FOLDERS].join(", ")}.`,
		{ text: TEXT, path: TEXT },
		["text"],
	),
];

function bounded(text: string): string {
	if (Buffer.byteLength(text) <= MOST_RESULT_BYTES) {
		return text;
	}
	const cut = Buffer.from(text).subarray(0, MOST_RESULT_BYTES).toString("utf8");
	return `${cut}\n[Cut at ${MOST_RESULT_BYTES} bytes. Narrow the request.]`;
}

const textOf = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const countOf = (value: unknown, otherwise: number): number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : otherwise;
const targetOf = ({ code, guard }: ScoutFiles, args: Arguments) => guard(resolve(code, textOf(args.path)));

async function readLines(scope: ScoutFiles, args: Arguments): Promise<string> {
	const path = targetOf(scope, args);
	if ((await stat(path)).size > MOST_SEARCHED_BYTES) {
		return "This file is too large to read here.";
	}
	const bytes = await scope.files.readFile(path);
	if (bytes.includes(0)) {
		return "This is not a text file.";
	}
	const lines = bytes.toString("utf8").replace(/\n$/, "").split("\n");
	const start = countOf(args.startLine, 1);
	const shown = lines.slice(start - 1, start - 1 + Math.min(MOST_READ_LINES, countOf(args.lineCount, MOST_READ_LINES)));
	const numbered = shown.map((line, index) => `${start + index}: ${line}`);
	return bounded([`${relative(scope.code, path)}, ${lines.length} lines`, ...numbered].join("\n"));
}

async function listFolder(scope: ScoutFiles, args: Arguments): Promise<string> {
	const entries = await readdir(targetOf(scope, args), { withFileTypes: true });
	const names = entries.map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name)).sort();
	const more = names.length > MOST_PATHS ? [`[${names.length - MOST_PATHS} more entries]`] : [];
	return bounded([...names.slice(0, MOST_PATHS), ...more].join("\n") || "The folder is empty.");
}

async function walk(root: string, signal: AbortSignal): Promise<Walk> {
	if ((await stat(root)).isFile()) {
		return { paths: [root], whole: true };
	}
	const paths: string[] = [];
	const folders = [root];
	for (let folder = folders.shift(); folder !== undefined; folder = folders.shift()) {
		signal.throwIfAborted();
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			if (entry.isDirectory() && !SKIPPED_FOLDERS.has(entry.name)) {
				folders.push(join(folder, entry.name));
			}
			if (entry.isFile()) {
				paths.push(join(folder, entry.name));
			}
		}
		if (paths.length >= MOST_WALKED_FILES) {
			return { paths: paths.slice(0, MOST_WALKED_FILES), whole: false };
		}
	}
	return { paths: paths.sort(), whole: true };
}

const gapOf = ({ whole }: Walk) =>
	whole ? [] : [`[Stopped after ${MOST_WALKED_FILES} files. Absence here proves nothing. Give a narrower path.]`];

async function findFiles(scope: ScoutFiles, args: Arguments, signal: AbortSignal): Promise<string> {
	const wanted = textOf(args.text).toLowerCase();
	const walked = await walk(targetOf(scope, args), signal);
	const found = walked.paths
		.map((path) => relative(scope.code, path))
		.filter((path) => path.toLowerCase().includes(wanted));
	const more = found.length > MOST_PATHS ? [`[${found.length - MOST_PATHS} more files]`] : [];
	const lines = found.length ? found.slice(0, MOST_PATHS) : ["No matching file."];
	return bounded([...lines, ...more, ...gapOf(walked)].join("\n"));
}

async function matchesIn(scope: ScoutFiles, path: string, wanted: string): Promise<readonly string[] | undefined> {
	const usable = (await stat(path)).size <= MOST_SEARCHED_BYTES;
	const bytes = usable ? await scope.files.readFile(path) : undefined;
	if (!bytes) {
		return undefined;
	}
	const text = bytes.includes(0) ? "" : bytes.toString("utf8");
	if (!text.toLowerCase().includes(wanted)) {
		return [];
	}
	const name = relative(scope.code, path);
	return text
		.split("\n")
		.flatMap((line, index) =>
			line.toLowerCase().includes(wanted) ? [`${name}:${index + 1}: ${line.trim().slice(0, MOST_LINE_LENGTH)}`] : [],
		);
}

async function searchText(scope: ScoutFiles, args: Arguments, signal: AbortSignal): Promise<string> {
	const wanted = textOf(args.text).toLowerCase();
	if (!wanted) {
		return "Give a text to search for.";
	}
	const walked = await walk(targetOf(scope, args), signal);
	const found: string[] = [];
	let unread = 0;
	for (const path of walked.paths) {
		signal.throwIfAborted();
		const matches = await matchesIn(scope, path, wanted).catch(() => undefined);
		unread += matches ? 0 : 1;
		found.push(...(matches ?? []));
		if (found.length > MOST_MATCHES) {
			return bounded([...found.slice(0, MOST_MATCHES), "[More lines match. Narrow the text or the path.]"].join("\n"));
		}
	}
	const skipped = unread ? [`[${unread} large or unreadable files were not searched.]`] : [];
	return bounded([...(found.length ? found : ["No matching line."]), ...skipped, ...gapOf(walked)].join("\n"));
}

function argumentsOf(text: string): Arguments | undefined {
	try {
		const value: unknown = JSON.parse(text || "{}");
		return value && typeof value === "object" && !Array.isArray(value) ? { ...value } : undefined;
	} catch {
		return undefined;
	}
}

export async function useScoutTool(
	scope: ScoutFiles,
	name: string,
	text: string,
	signal: AbortSignal,
): Promise<string> {
	const args = argumentsOf(text);
	if (!args) {
		return "The arguments must be one JSON object.";
	}
	try {
		switch (name) {
			case "read_file":
				return await readLines(scope, args);
			case "list_folder":
				return await listFolder(scope, args);
			case "find_files":
				return await findFiles(scope, args, signal);
			case "search_text":
				return await searchText(scope, args, signal);
			default:
				return `There is no tool ${name}.`;
		}
	} catch (error) {
		return `Failed: ${error instanceof Error ? error.message : "unknown reason"}`;
	}
}
