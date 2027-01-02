import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { AGENT_FOLDER, ENGINE_OUTPUT_FILE, SESSION_FOLDER, TASK_FILE } from "../extension/record.ts";
import type { Role } from "../extension/roles.ts";
import { SHELL_MOST_TIMEOUT_VARIABLE, SHELL_TIMEOUT_VARIABLE } from "../extension/shell-limits.ts";
import { type SkillSource, skillPathsOf } from "../extension/skills.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import type { Seed } from "./dependency-seed.ts";
import { withoutTokenVariables } from "./github-token.ts";
import { withoutLangfuseVariables } from "./limen-home.ts";
import { PROVIDERS_OF_ANTIGRAVITY } from "./own-tools.ts";
import { settingsOfTheProvider } from "./provider-settings.ts";
import type { RunFolder } from "./run-folder.ts";

export type BridgeOfTheConfiguration = {
	readonly named: string | undefined;
	readonly providers: readonly string[];
};
export type Bridge = { readonly path: string | undefined; readonly providers: readonly string[] };

export const PROVIDERS_THAT_NEED_THE_BRIDGE_WHEN_NONE_IS_NAMED: readonly string[] = ["pi-claude"];
const BRIDGE_PACKAGE = "pi-claude-bridge";
const SECONDS_THAT_THE_BRIDGE_GIVES_A_COMMAND_WITH_NO_TIMEOUT = 120;
const SECONDS_BEFORE_ANTIGRAVITY_ENDS_A_CALL = 180;
const SECONDS_TO_GIVE_THE_RESULT_BACK = 30;

export function findBridge(home = homedir()): string | undefined {
	const modules = join(home, ".pi", "agent", "npm", "node_modules");
	if (!existsSync(modules)) {
		return undefined;
	}
	const scopes = ["", ...readdirSync(modules).filter((name) => name.startsWith("@"))];
	return scopes.map((scope) => join(modules, scope, BRIDGE_PACKAGE)).find((path) => existsSync(path));
}

export const bridgeOf = (configured: BridgeOfTheConfiguration, home: string): Bridge => ({
	path: configured.named ?? findBridge(home),
	providers: configured.providers,
});

export function extensionOfTheProvider(provider: string, bridge: Bridge): string[] {
	if (!bridge.providers.includes(provider)) {
		return [];
	}
	if (bridge.path === undefined) {
		throw new Error(`The provider ${provider} needs the package ${BRIDGE_PACKAGE}, and it was not found.`);
	}
	if (!existsSync(bridge.path)) {
		throw new Error(`The provider ${provider} needs the bridge, and its path ${bridge.path} does not exist.`);
	}
	return ["-e", bridge.path];
}

export type EngineChoice = {
	readonly profile?: string;
	readonly binary: string;
	readonly provider: string;
	readonly model: string;
	readonly thinking: string;
	readonly bridge: Bridge;
	readonly extensions?: readonly string[];
	readonly environment: Readonly<Record<string, string | undefined>>;
};
type EngineStart = {
	readonly folder: RunFolder;
	readonly skills?: readonly SkillSource[];
	readonly seed?: Seed | undefined;
	readonly runExtensions?: readonly string[];
	readonly role: Role;
	readonly name: string;
	readonly onExit?: (exit: number | null) => void;
};

export const shellTimeoutVariablesOf = ({ provider, bridge }: Pick<EngineChoice, "provider" | "bridge">) => ({
	[SHELL_TIMEOUT_VARIABLE]: bridge.providers.includes(provider)
		? String(SECONDS_THAT_THE_BRIDGE_GIVES_A_COMMAND_WITH_NO_TIMEOUT)
		: "",
	[SHELL_MOST_TIMEOUT_VARIABLE]: PROVIDERS_OF_ANTIGRAVITY.includes(provider)
		? String(SECONDS_BEFORE_ANTIGRAVITY_ENDS_A_CALL - SECONDS_TO_GIVE_THE_RESULT_BACK)
		: "",
});

type Packages = Pick<EngineChoice, "provider" | "bridge" | "extensions">;

export function packagesOfTheEngine({ provider, bridge, extensions = [] }: Packages): string[] {
	const gone = extensions.find((path) => !existsSync(path));
	if (gone !== undefined) {
		throw new Error(`The provider ${provider} needs the extension ${gone}, and this path does not exist.`);
	}
	const bridgeArguments = extensionOfTheProvider(provider, bridge);
	const others = extensions.filter((path) => !bridgeArguments.includes(path));
	return [...bridgeArguments, ...others.flatMap((path) => ["-e", path])];
}

export const ENGINE_BINARY_WHEN_NONE_IS_NAMED = "pi";
export const ENGINE_DEFAULTS = { provider: "pi-claude", model: "claude-opus-5-5", thinking: "high" } as const;
export const EXTENSION_OF_THIS_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "extension", "run.ts");
const VARIABLES_OF_THE_SANDBOX_BEFORE_ITS_SETTINGS_FILE = [
	"LIMEN_SANDBOX",
	"LIMEN_SANDBOX_READ_ONLY",
	"LIMEN_SANDBOX_WRITABLE",
	"LIMEN_SANDBOX_HIDDEN",
	"LIMEN_SANDBOX_MACH_SERVICES",
	"LIMEN_SANDBOX_LOCAL_SOCKETS",
	"LIMEN_SANDBOX_COMMAND_VARIABLES",
	"LIMEN_SANDBOX_SHARED",
] as const;
export const QUIET_AND_UNTRUSTED = ["--no-approve", "--no-extensions", "--no-skills", "--no-prompt-templates"];

export const oneAnswer = (engine: Packages & Pick<EngineChoice, "model" | "thinking">, adapter?: string): string[] => [
	"--print",
	"--no-session",
	...(adapter ? ["--no-builtin-tools", "--no-mcp", "-e", adapter] : ["--no-tools"]),
	...QUIET_AND_UNTRUSTED,
	...packagesOfTheEngine(engine),
	"--provider",
	engine.provider,
	"--model",
	engine.model,
	"--thinking",
	engine.thinking,
];

export const onlyTheAssembledContext = (work: string): readonly string[] => [
	"--no-context-files",
	"--append-system-prompt",
	join(work, FIXED_PROMPT_FILE),
];

export function engineArgv(choice: EngineChoice, start: EngineStart): string[] {
	const packages = packagesOfTheEngine(choice);
	const record = start.folder.record;
	const session = ["--session-dir", join(record, SESSION_FOLDER), "--name", start.name];
	const model = ["--provider", choice.provider, "--model", choice.model, "--thinking", choice.thinking];
	const extensions = ["-e", EXTENSION_OF_THIS_PACKAGE, ...packages];
	for (const path of start.runExtensions ?? []) {
		if (!extensions.includes(path)) {
			extensions.push("-e", path);
		}
	}
	const context = onlyTheAssembledContext(start.folder.work);
	const skills = skillPathsOf(start.folder.code, start.skills).flatMap((path) => ["--skill", path]);
	const task = `@${join(record, TASK_FILE)}`;
	return ["--mode", "json", ...QUIET_AND_UNTRUSTED, ...context, ...extensions, ...skills, ...session, ...model, task];
}

export function engineEnvironment(choice: EngineChoice, start: EngineStart): Record<string, string | undefined> {
	const { record } = start.folder;
	const noValueFromOutside = Object.fromEntries(
		VARIABLES_OF_THE_SANDBOX_BEFORE_ITS_SETTINGS_FILE.map((name) => [name, ""]),
	);
	return {
		...withoutLangfuseVariables(withoutTokenVariables(withoutLocalGitVariables(choice.environment))),
		...noValueFromOutside,
		LIMEN_RUN_DIR: record,
		LIMEN_ROLE: start.role,
		LIMEN_ATTENDED: "",
		...shellTimeoutVariablesOf(choice),
	};
}

const RESTORE = fileURLToPath(new URL("./restore-seed.ts", import.meta.url));
const RESTORE_THEN_EXEC = [
	"trap 'exit 143' TERM INT HUP",
	"/usr/bin/env -i PATH=/usr/bin:/bin GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 " +
		'"$1" "$2" "$3" "$4" "$5" "$6" >/dev/null 2>&1',
	"shift 6",
	'exec "$@"',
].join("\n");

function command(binary: string, argv: string[], { folder, seed }: EngineStart) {
	if (!seed || !existsSync(seed.slot)) {
		return { file: binary, args: argv };
	}
	const setup = [process.execPath, RESTORE, seed.slot, seed.scope, folder.code, folder.record];
	const args = ["-p", "-c", RESTORE_THEN_EXEC, "limen", ...setup, binary, ...argv];
	return { file: "/bin/sh", args };
}

export function startEngine(choice: EngineChoice, start: EngineStart): number {
	const argv = engineArgv(choice, start);
	const output = openSync(join(start.folder.record, ENGINE_OUTPUT_FILE), "a");
	try {
		const ownSettings = settingsOfTheProvider(choice, join(start.folder.record, AGENT_FOLDER));
		const env = { ...engineEnvironment(choice, start), ...ownSettings };
		const { file, args } = command(choice.binary, argv, start);
		const child = spawn(file, args, {
			cwd: start.folder.work,
			env,
			detached: true,
			stdio: ["ignore", output, output],
		});
		child.on("error", () => undefined);
		child.on("exit", (exit) => start.onExit?.(exit));
		if (child.pid === undefined) {
			throw new Error(`The engine "${choice.binary}" did not start.`);
		}
		child.unref();
		return child.pid;
	} finally {
		closeSync(output);
	}
}

type Environment = Readonly<Record<string, string | undefined>>;

const MOST_BYTES_READ_FROM_THE_END_OF_THE_OUTPUT = 16 * 1024 * 1024;
const LONGEST_EVENT_READ_FOR_ITS_ERROR = 64 * 1024;
export const MOST_LINES_OF_AN_ENGINE_ERROR = 15;
export const LONGEST_LINE_OF_AN_ENGINE_ERROR = 400;
const START_OF_AN_EVENT_OF_THE_ENGINE = '{"';
const NAME_OF_THE_ERROR_IN_AN_EVENT = "errorMessage";
export const NAME_OF_A_VARIABLE_THAT_HOLDS_A_SECRET = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
const FENCE_OF_CODE = /`{3,}/g;
const NO_FENCE = "'''";
const START_OF_A_HIDDEN_LINE = /<!--/g;
const NO_HIDDEN_LINE = "<! --";

function endOfTheOutput(recordDir: string): string {
	const path = join(recordDir, ENGINE_OUTPUT_FILE);
	const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
	const from = Math.max(0, size - MOST_BYTES_READ_FROM_THE_END_OF_THE_OUTPUT);
	const bytes = Buffer.alloc(size - from);
	if (bytes.length === 0) {
		return "";
	}
	const file = openSync(path, "r");
	try {
		const read = readSync(file, bytes, 0, bytes.length, from);
		const text = bytes.subarray(0, read).toString("utf8");
		return from === 0 ? text : text.slice(text.indexOf("\n") + 1);
	} finally {
		closeSync(file);
	}
}

function errorOfAnEvent(line: string): string {
	if (line.length > LONGEST_EVENT_READ_FOR_ITS_ERROR || !line.includes(`"${NAME_OF_THE_ERROR_IN_AN_EVENT}"`)) {
		return "";
	}
	try {
		const event: unknown = JSON.parse(line);
		const fields: Record<string, unknown> = typeof event === "object" && event !== null ? { ...event } : {};
		const message: Record<string, unknown> =
			typeof fields.message === "object" && fields.message !== null ? { ...fields.message } : {};
		const error = fields[NAME_OF_THE_ERROR_IN_AN_EVENT] ?? message[NAME_OF_THE_ERROR_IN_AN_EVENT];
		return typeof error === "string" ? error : "";
	} catch {
		return "";
	}
}

const errorTextOf = (line: string) => (line.startsWith(START_OF_AN_EVENT_OF_THE_ENGINE) ? errorOfAnEvent(line) : line);

export const secretsOfTheMachine = (environment: Environment): string[] =>
	Object.entries(environment).flatMap(([name, value]) =>
		value !== undefined && NAME_OF_A_VARIABLE_THAT_HOLDS_A_SECRET.test(name) ? [value] : [],
	);

export function lastLinesOfTheEngineError(recordDir: string, environment: Environment = {}): string[] {
	const texts = endOfTheOutput(recordDir)
		.split("\n")
		.map((line) => errorTextOf(line).trimEnd())
		.filter((text) => text.trim())
		.filter((text, index, all) => text !== all[index - 1]);
	return withoutSecrets(texts.join("\n"), secretsOfTheMachine(environment))
		.split("\n")
		.filter((line) => line.trim())
		.slice(-MOST_LINES_OF_AN_ENGINE_ERROR)
		.map((line) => line.slice(0, LONGEST_LINE_OF_AN_ENGINE_ERROR))
		.map((line) => line.replace(FENCE_OF_CODE, NO_FENCE).replace(START_OF_A_HIDDEN_LINE, NO_HIDDEN_LINE));
}
