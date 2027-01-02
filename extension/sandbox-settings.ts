import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SANDBOX_SETTINGS_FILE } from "./record.ts";
import { type Reference, referenceList } from "./references.ts";
import type { SkillSource } from "./skills.ts";

export const SANDBOX_NAMES = ["sandbox-exec", "bwrap", "none"] as const;
export type SandboxName = (typeof SANDBOX_NAMES)[number];
export type SandboxOfACommand = Exclude<SandboxName, "none">;
export const NO_SANDBOX: "none" = "none";
export const PLATFORM_OF_EACH_SANDBOX: Readonly<Record<SandboxOfACommand, string>> = {
	"sandbox-exec": "darwin",
	bwrap: "linux",
};
const NAME_OF_EACH_PLATFORM: Readonly<Record<string, string>> = { darwin: "macOS", linux: "Linux" };

export type CommandVariables = Readonly<Record<string, string>>;
export type SandboxSettings = {
	readonly name: SandboxName;
	readonly readOnly: readonly string[];
	readonly writable: readonly string[];
	readonly hidden: readonly string[];
	readonly machServices: readonly string[];
	readonly localSockets: readonly string[];
	readonly commandVariables: CommandVariables;
	readonly shared?: string;
	readonly skills?: readonly SkillSource[];
	readonly artifactCommit?: string;
	readonly references?: readonly Reference[];
	readonly knowledge?: readonly Reference[];
	readonly builderRepository?: string;
	readonly scoutRepository?: string;
	readonly scoutIssue?: number;
};

const LISTS_OF_THE_SETTINGS = ["readOnly", "writable", "hidden", "machServices", "localSockets"] as const;
const FIELDS_OF_THE_SETTINGS = [
	"name",
	...LISTS_OF_THE_SETTINGS,
	"commandVariables",
	"shared",
	"artifactCommit",
	"skills",
	"references",
	"knowledge",
	"builderRepository",
	"scoutRepository",
	"scoutIssue",
] as const;

export const VARIABLES_THAT_THE_COMMAND_ENVIRONMENT_SETS = [
	"PATH",
	"HOME",
	"TMPDIR",
	"SHELL",
	"LANG",
	"TERM",
	"USER",
	"LOGNAME",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_TERMINAL_PROMPT",
	"DEVELOPER_DIR",
	"SDKROOT",
] as const;
export type VariableThatTheCommandEnvironmentSets = (typeof VARIABLES_THAT_THE_COMMAND_ENVIRONMENT_SETS)[number];
const PREFIXES_OF_LIMEN_AND_THE_ENGINE = ["LIMEN_", "PI_"] as const;
const NAME_OF_A_VARIABLE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SIGNS_THAT_A_VALUE_CANNOT_HOLD: readonly (readonly [string, string])[] = [
	["\n", "a line break"],
	["\r", "a line break"],
	["\0", "a NUL character"],
];

const MACH_SERVICE_NAME = /^[A-Za-z0-9._@-]+$/;
export const MACH_SERVICE_PREFIX_MARK = ".*";

export function sandboxNamed(name: string | undefined): SandboxName | undefined {
	return SANDBOX_NAMES.find((candidate) => candidate === name);
}

export function sandboxOfThePlatform(platform: string): SandboxName {
	const found = Object.entries(PLATFORM_OF_EACH_SANDBOX).find(([, of]) => of === platform)?.[0];
	return sandboxNamed(found) ?? NO_SANDBOX;
}

export function platformProblemOf(name: SandboxName, platform: string): string | undefined {
	if (name === NO_SANDBOX || PLATFORM_OF_EACH_SANDBOX[name] === platform) {
		return undefined;
	}
	const needed = PLATFORM_OF_EACH_SANDBOX[name];
	return `${name}, which needs ${NAME_OF_EACH_PLATFORM[needed] ?? needed}, and this platform is ${platform}`;
}

export function machServiceProblemOf(entry: string): string | undefined {
	const name = entry.endsWith(MACH_SERVICE_PREFIX_MARK) ? entry.slice(0, -1) : entry;
	if (!MACH_SERVICE_NAME.test(name)) {
		return `must be a name of letters, digits, ".", "_", "-" and "@", or such a name and "${MACH_SERVICE_PREFIX_MARK}"`;
	}
	return undefined;
}

const isSetByTheCommandEnvironment = (name: string) =>
	VARIABLES_THAT_THE_COMMAND_ENVIRONMENT_SETS.some((fixed) => fixed === name);

function nameProblemOf(name: string): string | undefined {
	if (!NAME_OF_A_VARIABLE.test(name)) {
		return `names ${JSON.stringify(name)}, which is not a name of a variable of the form ${NAME_OF_A_VARIABLE.source}`;
	}
	if (isSetByTheCommandEnvironment(name)) {
		return `names ${name}, which the environment of a command sets itself`;
	}
	const prefix = PREFIXES_OF_LIMEN_AND_THE_ENGINE.find((start) => name.startsWith(start));
	return prefix === undefined ? undefined : `names ${name}, which starts with ${prefix}, kept for Limen and its engine`;
}

function valueProblemOf(name: string, value: unknown): string | undefined {
	if (typeof value !== "string") {
		return `gives ${name} a value that is not text`;
	}
	const sign = SIGNS_THAT_A_VALUE_CANNOT_HOLD.find(([text]) => value.includes(text));
	return sign === undefined ? undefined : `gives ${name} a value with ${sign[1]}`;
}

export function commandVariablesProblemOf(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return "must be an object from the name of a variable to its text";
	}
	for (const [name, text] of Object.entries(value)) {
		const problem = nameProblemOf(name) ?? valueProblemOf(name, text);
		if (problem !== undefined) {
			return problem;
		}
	}
	return undefined;
}

export const isCommandVariables = (value: unknown): value is CommandVariables =>
	commandVariablesProblemOf(value) === undefined;

const wrong = (field: string, rule: string) => new Error(`the field "${field}" ${rule}`);
const isTextThatIsNotEmpty = (value: unknown): value is string => typeof value === "string" && value !== "";

function fieldsOfTheSettings(content: unknown): Readonly<Record<string, unknown>> {
	if (typeof content !== "object" || content === null || Array.isArray(content)) {
		throw new Error("the file must hold one JSON object");
	}
	const unknown = Object.keys(content).find((name) => !FIELDS_OF_THE_SETTINGS.some((known) => known === name));
	if (unknown !== undefined) {
		throw wrong(unknown, `is not known; the known fields are ${FIELDS_OF_THE_SETTINGS.join(", ")}`);
	}
	return { ...content };
}

function nameOfTheSandboxAt(value: unknown, platform: string): SandboxName {
	const name = sandboxNamed(typeof value === "string" ? value : undefined);
	if (!name) {
		throw wrong("name", `must be one of ${SANDBOX_NAMES.join(", ")}`);
	}
	const problem = platformProblemOf(name, platform);
	if (problem !== undefined) {
		throw wrong("name", `names ${problem}`);
	}
	return name;
}

function listAt(value: unknown, field: string): string[] {
	if (!Array.isArray(value) || !value.every(isTextThatIsNotEmpty)) {
		throw wrong(field, "must be a list of texts, none of them empty");
	}
	return value;
}

function commandVariablesAt(value: unknown): CommandVariables {
	if (!isCommandVariables(value)) {
		throw wrong("commandVariables", String(commandVariablesProblemOf(value)));
	}
	return { ...value };
}

function sharedFolderAt(fields: Readonly<Record<string, unknown>>): { readonly shared?: string } {
	if (!("shared" in fields)) {
		return {};
	}
	if (!isTextThatIsNotEmpty(fields.shared)) {
		throw wrong("shared", "must be text that is not empty, or absent");
	}
	return { shared: fields.shared };
}

function artifactSettings(commit: unknown, name: SandboxName) {
	if (commit === undefined) {
		return {};
	}
	if (name === NO_SANDBOX || typeof commit !== "string" || !/^[a-f0-9]{40}$/.test(commit)) {
		throw wrong("artifactCommit", "needs a sandbox and a full base commit");
	}
	return { artifactCommit: commit };
}

function skillSources(value: unknown): readonly SkillSource[] {
	const sources = listAt(value, "skills");
	if (sources.every((source) => source === "limen" || source === "checkout" || source === "base")) {
		return sources;
	}
	throw wrong("skills", "must name only skill sources of the run");
}

function settingsOf(content: unknown, platform: string): SandboxSettings {
	const fields = fieldsOfTheSettings(content);
	const name = nameOfTheSandboxAt(fields.name, platform);
	for (const field of ["references", "knowledge"]) {
		if (field in fields && name === NO_SANDBOX) {
			throw wrong(field, "needs a sandbox");
		}
	}
	const builder = fields.builderRepository;
	if (builder !== undefined && (name === NO_SANDBOX || !isTextThatIsNotEmpty(builder))) {
		throw wrong("builderRepository", "needs a sandbox and a repository name");
	}
	const scout = fields.scoutRepository;
	if (scout !== undefined && (name === NO_SANDBOX || !isTextThatIsNotEmpty(scout))) {
		throw wrong("scoutRepository", "needs a sandbox and a repository name");
	}
	const issue = fields.scoutIssue;
	if (issue !== undefined && (!scout || typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1)) {
		throw wrong("scoutIssue", "needs a scout repository and a positive issue number");
	}
	return {
		name,
		...artifactSettings(fields.artifactCommit, name),
		...("skills" in fields ? { skills: skillSources(fields.skills) } : {}),
		...(issue ? { scoutIssue: issue } : {}),
		...(builder ? { builderRepository: builder } : {}),
		...(scout ? { scoutRepository: scout } : {}),
		...("references" in fields ? { references: referenceList(fields.references) } : {}),
		...("knowledge" in fields ? { knowledge: referenceList(fields.knowledge, "knowledge") } : {}),
		...sharedFolderAt(fields),
		readOnly: listAt(fields.readOnly, "readOnly"),
		writable: listAt(fields.writable, "writable"),
		hidden: listAt(fields.hidden, "hidden"),
		machServices: listAt(fields.machServices, "machServices"),
		localSockets: listAt(fields.localSockets, "localSockets"),
		commandVariables: commandVariablesAt(fields.commandVariables),
	};
}

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function jsonOfTheSettings(text: string, file: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error) {
		throw new Error(`The sandbox settings of the run in ${file} are not JSON: ${reasonOf(error)}.`);
	}
}

export function sandboxSettingsIn(text: string, file: string, platform: string = process.platform): SandboxSettings {
	const content = jsonOfTheSettings(text, file);
	try {
		return settingsOf(content, platform);
	} catch (error) {
		throw new Error(`The sandbox settings of the run in ${file} are wrong: ${reasonOf(error)}.`);
	}
}

export function readSandboxSettings(recordDir: string, platform: string = process.platform): SandboxSettings {
	const file = join(recordDir, SANDBOX_SETTINGS_FILE);
	if (!existsSync(file)) {
		throw new Error(
			`The sandbox settings of the run are missing: ${file} does not exist. The host writes this file before it starts the engine, and no run starts without it.`,
		);
	}
	return sandboxSettingsIn(readFileSync(file, "utf8"), file, platform);
}
