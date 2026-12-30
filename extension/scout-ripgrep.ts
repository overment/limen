import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { relative } from "node:path";
import { readScoutFile } from "./guarded-files.ts";
import type { ScoutFiles } from "./local-scout-tools.ts";
import type { ScoutTrial } from "./scout-trial.ts";

const MOST_INPUT = 4 * 1024 * 1024;
const MOST_FILES = 512;
const MOST_PATTERN = 256;
const MOST_MATCHES = 80;
const RG_PATH = /^\/nix\/store\/[0-9a-z]{32}-ripgrep-\d+\.\d+\.\d+\/bin\/rg$/;

export function pinnedRipgrep(value: unknown): value is string {
	if (typeof value !== "string" || !RG_PATH.test(value)) {
		return false;
	}
	try {
		const file = lstatSync(value);
		return file.isFile() && (file.mode & 0o222) === 0 && (file.mode & 0o111) !== 0 && realpathSync(value) === value;
	} catch {
		return false;
	}
}

function matchLines(program: string, pattern: string, input: Buffer, signal: AbortSignal) {
	const args = [
		"--no-config",
		"--engine=default",
		"--regex-size-limit=2M",
		"--dfa-size-limit=2M",
		"--color=never",
		"--no-heading",
		"--no-filename",
		"--line-number",
		"--max-columns=240",
		"--max-columns-preview",
		`--max-count=${MOST_MATCHES + 1}`,
		"-e",
		pattern,
		"-",
	];
	return new Promise<string | undefined>((resolve) => {
		const options = { cwd: "/", env: {}, timeout: 3000, maxBuffer: 128 * 1024, signal, killSignal: "SIGKILL" } as const;
		const child = execFile(program, args, options, (error, output, warnings) => {
			if (warnings || (error && error.code !== 1)) {
				resolve(undefined);
				return;
			}
			resolve(output);
		});
		child.stdin?.on("error", () => undefined);
		child.stdin?.end(input);
	});
}

type Source = { readonly path: string; readonly start: number };

function locations(output: string, sources: readonly Source[]) {
	const matches = output.split("\n").filter(Boolean);
	const lines = matches.slice(0, MOST_MATCHES).map((text) => {
		const colon = text.indexOf(":");
		const line = Number(text.slice(0, colon));
		const file = sources.findLast(({ start }) => start <= line);
		if (!file || colon < 1 || !Number.isSafeInteger(line)) {
			throw new Error("Unrecognized search output.");
		}
		return `${file.path}:${line - file.start + 1}: ${text.slice(colon + 1)}`;
	});
	if (matches.length > MOST_MATCHES) {
		lines.push("[More lines match. Narrow the search.]");
	}
	return lines.length ? lines : ["No matching line."];
}

async function textOf(scope: ScoutFiles, path: string) {
	const data = await readScoutFile(path, scope.guard).catch(() => undefined);
	return data && !data.includes(0) ? data : undefined;
}

export async function searchWithRipgrep(
	scope: ScoutFiles,
	trial: ScoutTrial,
	paths: readonly string[],
	pattern: string,
	signal: AbortSignal,
): Promise<string[]> {
	if (!pattern || Buffer.byteLength(pattern) > MOST_PATTERN || /[\r\n\0]/.test(pattern)) {
		return ["Give one pattern of at most 256 bytes."];
	}
	const chunks: Buffer[] = [];
	const sources: Source[] = [];
	let size = 0;
	let line = 1;
	let incomplete = paths.length > MOST_FILES;
	for (const path of paths.slice(0, MOST_FILES)) {
		signal.throwIfAborted();
		if (!trial.current()) {
			return ["Search stopped."];
		}
		const data = await textOf(scope, path);
		if (!data) {
			incomplete = true;
			continue;
		}
		if (!data.length) {
			continue;
		}
		const bytes = data.at(-1) === 10 ? data : Buffer.concat([data, Buffer.from("\n")]);
		size += bytes.length;
		if (size > MOST_INPUT) {
			incomplete = true;
			break;
		}
		sources.push({ path: relative(scope.code, path), start: line });
		chunks.push(bytes);
		for (const byte of bytes) {
			line += Number(byte === 10);
		}
	}
	if (!trial.current() || signal.aborted || !pinnedRipgrep(trial.ripgrep)) {
		return ["Search unavailable."];
	}
	const result = await matchLines(trial.ripgrep, pattern, Buffer.concat(chunks), signal).catch(() => undefined);
	if (!trial.current() || signal.aborted || result === undefined) {
		return ["Search failed or stopped. Try a simpler pattern or search_text."];
	}
	const lines = locations(result, sources);
	if (incomplete) {
		lines.unshift("[Partial search: some files were skipped. Narrow the path.]");
	}
	return lines;
}
