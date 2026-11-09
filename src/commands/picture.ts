import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import { readDataset } from "../picture/dataset.ts";
import { parseFrontmatter } from "../picture/frontmatter.ts";
import { buildPicture } from "../picture/picture-build.ts";
import { servePicture } from "../picture/picture-serve.ts";
import { gitCommonDir, headCommit, repoRoot } from "../project/git.ts";
import { firstPictureHint, pictureTick } from "../project/picture-tick.ts";
import { pictureWatch } from "../project/picture-watch.ts";
import { refuseOmp } from "../runtime/engine.ts";
import { parseFlags } from "./flags.ts";

const HELP =
	"limen picture build [--dir D] [--out F] [--json F] [--strict]\nlimen picture serve [--dir D] [--port N]\nlimen picture tick [--dir D] [--branch B] [--dry-run] --engine E --provider P --model M --thinking T\nlimen picture watch [off | on [--branch B] [--dir D] --engine E --provider P --model M --thinking T]";
const SERVE_PORT = 4747;
const MODEL_FLAGS = ["--engine", "--provider", "--model", "--thinking"];
const VALUE = { type: "string" } as const;
const SWITCH = { type: "boolean" } as const;
const ROUTE = { dir: VALUE, branch: VALUE, engine: VALUE, provider: VALUE, model: VALUE, thinking: VALUE };
const TABLES: Record<"build" | "serve" | "tick" | "on" | "off" | "status", ParseArgsOptionsConfig> = {
	build: { dir: VALUE, out: VALUE, json: VALUE, strict: SWITCH },
	serve: { dir: VALUE, port: VALUE },
	tick: { ...ROUTE, "dry-run": SWITCH },
	on: ROUTE,
	off: {},
	status: {},
};

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: split pending: picture subcommand dispatch
export async function pictureCommand(args: readonly string[], cwd: string): Promise<void> {
	const [mode, ...options] = args;
	if (mode !== "build" && mode !== "serve" && mode !== "tick" && mode !== "watch") {
		throw new Error(HELP);
	}
	let watch: "on" | "off" | "status" | undefined;
	if (mode === "watch") {
		watch = options[0] === "on" || options[0] === "off" ? options[0] : "status";
	}
	const rest = watch === "on" || watch === "off" ? options.slice(1) : options;
	const table = mode === "watch" ? TABLES[watch ?? "status"] : TABLES[mode];
	const invalid = (word: string) => `invalid picture option ${word}\n${HELP}`;
	const parsed = parseFlags(rest, table, {
		unknown: invalid,
		missing: invalid,
		repeated: (flag) => (table[flag.slice(2)]?.type === "string" ? invalid(flag) : undefined),
		positionals: false,
		endOfFlags: false,
	});
	const values = new Map<string, string>();
	for (const [name, value] of Object.entries(parsed.values)) {
		if (typeof value === "string") {
			values.set(`--${name}`, value);
		}
	}
	const strict = parsed.values.strict === true;
	const dryRun = parsed.values["dry-run"] === true;
	const dir = values.get("--dir");
	if (mode === "tick" || watch === "on") {
		refuseOmp(values.get("--engine"));
	}
	if (watch) {
		if (watch === "on" && MODEL_FLAGS.some((flag) => !values.has(flag))) {
			throw new Error(`picture watch on needs --engine --provider --model --thinking\n${HELP}`);
		}
		await pictureWatch(
			cwd,
			watch,
			dir && resolve(cwd, dir),
			values.get("--branch"),
			MODEL_FLAGS.flatMap((flag) => [flag, values.get(flag) ?? ""]),
		);
		return;
	}
	if (mode === "tick") {
		const root = repoRoot(cwd);
		await pictureTick(root, resolve(cwd, dir ?? `${root}/.limen/picture`), values, dryRun);
		return;
	}
	const { picture, root, jobs } = await pictureSources(cwd, dir);
	if (mode === "serve") {
		await serve(root, picture, jobs, values.get("--port"));
		return;
	}
	const out = resolve(cwd, values.get("--out") ?? `${picture}/map.html`);
	const json = values.get("--json");
	const model = await buildPicture(picture, out, json ? resolve(cwd, json) : undefined, headCommit(root), root);
	for (const d of model.diagnostics) {
		console.error(
			`${d.level} ${d.code}${d.source ? ` ${d.source}${d.line === null ? "" : `:${d.line}`}` : ""}: ${d.message}`,
		);
	}
	console.log(`picture: ${model.nodes.length} places, ${model.edges.length} edges; wrote ${out}`);
	if (strict && model.diagnostics.some((d) => d.level === "error")) {
		process.exitCode = 1;
	}
}

/**
 * The map folder, the checkout whose tickets and board join it, and the plant's live jobs. All come from the repository
 * that holds the map, except that a checkout of that repository, a job worktree too, keeps its own tickets and board:
 * a branch checks its tickets against the plant's map.
 */
async function pictureSources(
	cwd: string,
	dir: string | undefined,
): Promise<{ picture: string; root: string; jobs: string }> {
	const picture = await mapFolder(dir === undefined ? repoRoot(cwd) : resolve(cwd, dir));
	const owner = repoRoot(picture);
	const root = gitCommonDir(cwd) === gitCommonDir(owner) ? repoRoot(cwd) : owner;
	return { picture, root, jobs: `${owner}/.limen/jobs` };
}

/** `dir` when it holds the plant file, else the `.limen/picture` below it; a folder with neither has no map. */
async function mapFolder(dir: string): Promise<string> {
	const dataset = await readDataset(dir).catch(() => undefined);
	if (dataset?.files.some((file) => parseFrontmatter(file.text).data.kind === "plant")) {
		return dir;
	}
	const nested = join(dir, ".limen", "picture");
	if (existsSync(nested)) {
		return nested;
	}
	throw new Error(`${dir} has no plant file (nodes/*.md with "kind: plant") and ${firstPictureHint(nested)}`);
}

async function serve(root: string, picture: string, jobs: string, port = String(SERVE_PORT)): Promise<void> {
	if (!/^\d{1,5}$/.test(port) || Number(port) > 65_535) {
		throw new Error(`invalid picture serve port ${JSON.stringify(port)}\n${HELP}`);
	}
	const served = await servePicture({
		dir: picture,
		root,
		jobsRoot: jobs,
		port: Number(port),
		tip: () => headCommit(root),
	});
	console.log(`picture: serving ${served.url} with live job activity; Ctrl-C stops`);
}
