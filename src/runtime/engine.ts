import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export type EngineId = "pi" | "omp" | "devin";
export type EngineProfile = {
	readonly id: EngineId;
	readonly binaryEnv: "LIMEN_PI" | "LIMEN_OMP" | "LIMEN_DEVIN";
	readonly binaryDefault: EngineId;
	readonly herdrKind: EngineId;
	readonly projectTrust: boolean;
	readonly sessionName: boolean;
	readonly authCheck: boolean;
};
export type EngineArgv = {
	readonly jsonMode: boolean;
	readonly jobDir: string;
	readonly label: string;
	readonly preamble: string;
	readonly extensions: readonly string[];
	readonly provider?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly continueValue?: string;
	readonly taskFile?: string;
};
export const ENGINES: { readonly [K in EngineId]: EngineProfile } = {
	pi: {
		id: "pi",
		binaryEnv: "LIMEN_PI",
		binaryDefault: "pi",
		herdrKind: "pi",
		projectTrust: true,
		sessionName: true,
		authCheck: true,
	},
	// Limen starts no OMP process. The profile stays so that old OMP job records, transcripts and wakes still read.
	omp: {
		id: "omp",
		binaryEnv: "LIMEN_OMP",
		binaryDefault: "omp",
		herdrKind: "omp",
		projectTrust: false,
		sessionName: false,
		authCheck: false,
	},
	// A Devin job runs in Devin's cloud through its API; the `devin` CLI only lends its login and reports its version.
	devin: {
		id: "devin",
		binaryEnv: "LIMEN_DEVIN",
		binaryDefault: "devin",
		herdrKind: "devin",
		projectTrust: false,
		sessionName: false,
		authCheck: false,
	},
};
export function engineProfile(id: string): EngineProfile {
	if (id === "pi" || id === "omp" || id === "devin") {
		return ENGINES[id];
	}
	throw new Error(`unknown engine ${id}`);
}
export const OMP_REFUSED =
	"OMP is not allowed: Limen starts jobs on Pi only. Use --engine pi, or drop --engine and unset LIMEN_ENGINE.";
/** Throws when `--engine`, or `LIMEN_ENGINE` without it, names OMP. Each command calls this before it records or starts anything. */
export function refuseOmp(flag?: string): void {
	if ((flag ?? process.env.LIMEN_ENGINE)?.trim() === "omp") {
		throw new Error(OMP_REFUSED);
	}
}
export function resolveSpawnEngine(flag?: string): EngineProfile {
	refuseOmp(flag);
	const raw = (flag ?? process.env.LIMEN_ENGINE)?.trim() || "pi";
	if (raw === "pi" || raw === "devin") {
		return ENGINES[raw];
	}
	throw new Error("--engine must be pi or devin");
}
export function engineBinary(profile: EngineProfile): string {
	return process.env[profile.binaryEnv] ?? profile.binaryDefault;
}
export async function jobProfile(jobDir: string): Promise<EngineProfile> {
	return engineProfile((await readFile(`${jobDir}/engine`, "utf8").catch(() => "pi")).trim() || "pi");
}
// Package fallback when neither --model nor the role's environment variable names a model.
export function defaultModel(review: boolean): string {
	return process.env[review ? "LIMEN_REVIEWER_MODEL" : "LIMEN_WORKER_MODEL"]?.trim() || "pi-claude/claude-fable-5-2";
}
// The reasoning levels Pi reads, as `--thinking <level>` or as a `:<level>` end of `--model`.
const PI_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export function preflightEngine(profile: EngineProfile, model?: string, provider?: string): void {
	if (bridged(provider, model) && !bridgePath()) {
		throw new Error(
			`--model ${model} needs a pi-claude-bridge package (pi install) under ~/.pi/agent/npm, which is missing`,
		);
	}
	if (!(process.env.PATH ?? "").split(":").some((dir) => dir && existsSync(`${dir}/${profile.binaryDefault}`))) {
		throw new Error(`${profile.binaryDefault} is not on PATH; install it`);
	}
	// The bridge signs in through Claude Code, so Pi's own auth store has no say over a bridged route.
	if (!profile.authCheck || bridged(provider, model) || process.env.LIMEN_PREFLIGHT !== "auth") {
		return;
	}
	const result = spawnSync(
		engineBinary(profile),
		["auth", "check", ...(provider ? ["--provider", provider] : []), ...(model ? ["--model", model] : [])],
		{
			encoding: "utf8",
		},
	);
	if (result.status !== 0) {
		throw new Error(
			(result.stderr || result.stdout || result.error?.message || "pi auth check failed").trim() ||
				"pi auth check failed",
		);
	}
}
/** The command line of a Pi job. An old job record that names OMP is refused here, so no launch path can start OMP. */
export function argvFor(profile: EngineProfile, slots: EngineArgv): string[] {
	if (profile.id === "omp") {
		throw new Error(OMP_REFUSED);
	}
	const args: string[] = [];
	if (slots.jsonMode) {
		args.push("--mode", "json");
	}
	if (profile.projectTrust) {
		args.push("--approve");
	}
	args.push("--no-extensions", "--session-dir", `${slots.jobDir}/session`);
	if (profile.sessionName) {
		args.push("--name", `limen: ${slots.label}`);
	}
	args.push("--append-system-prompt", slots.preamble);
	const bridge = bridged(slots.provider, slots.model) ? bridgePath() : undefined;
	const named = [
		...slots.extensions,
		...(bridge ? [bridge] : []),
		...(slots.jsonMode ? [] : herdrStateExtensions(profile)),
	];
	const seen = new Set<string>();
	for (const path of named) {
		const key = existsSync(path) ? realpathSync(path) : path;
		if (seen.has(key)) {
			continue;
		}
		seen.add(key);
		args.push("--extension", path);
	}
	if (slots.provider) {
		args.push("--provider", slots.provider);
	}
	if (slots.model) {
		args.push("--model", slots.model);
	}
	// Package fallback: a job with no --thinking runs at high, unless its model already ends in a level Pi reads.
	const thinking = slots.thinking || (PI_LEVELS.some((level) => slots.model?.endsWith(`:${level}`)) ? "" : "high");
	if (thinking) {
		args.push("--thinking", thinking);
	}
	if (slots.continueValue !== undefined) {
		args.push("--continue", slots.continueValue);
	} else {
		args.push(`@${slots.taskFile}`);
	}
	return args;
}

const BRIDGE = "pi-claude";

// Pi reaches Claude Code through a bridge extension that serves `pi-claude/…` ids, named by provider or by model id.
function bridged(provider: string | undefined, model: string | undefined): boolean {
	return provider === BRIDGE || !!model?.startsWith(`${BRIDGE}/`);
}

// `--no-extensions` hides the bridge. Name it explicitly so the model resolves while other user
// extensions stay off. Pi loads the bridge package it installed, scoped or not.
function bridgePath(): string | undefined {
	const modules = join(homedir(), ".pi", "agent", "npm", "node_modules");
	const scopes = existsSync(modules) ? readdirSync(modules).filter((name) => name.startsWith("@")) : [];
	const found = ["", ...scopes]
		.map((scope) => join(modules, scope, "pi-claude-bridge"))
		.find((path) => existsSync(path));
	return found ? realpathSync(found) : undefined;
}

// `--no-extensions` also hides Herdr's state extension, so a hosted pane falls back to screen
// detection and reads the working agent as idle. Name the Herdr-managed file by its marker.
function herdrStateExtensions(profile: EngineProfile): string[] {
	const dir = join(homedir(), `.${profile.id}`, "agent", "extensions");
	const files = existsSync(dir)
		? readdirSync(dir)
				.filter((name) => name.endsWith(".ts"))
				.sort()
		: [];
	const marker = new RegExp(`^// HERDR_INTEGRATION_ID=${profile.herdrKind}$`, "m");
	return files.map((name) => join(dir, name)).filter((path) => marker.test(readFileSync(path, "utf8")));
}
