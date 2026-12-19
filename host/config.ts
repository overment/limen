import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, relative } from "node:path";
import { repeatedKeys } from "../extension/references.ts";
import {
	type CommandVariables,
	commandVariablesProblemOf,
	isCommandVariables,
	machServiceProblemOf,
	NO_SANDBOX,
	platformProblemOf,
	SANDBOX_NAMES,
	type SandboxName,
	sandboxNamed,
	sandboxOfThePlatform,
} from "../extension/sandbox-settings.ts";
import { sameName } from "../github/names.ts";
import type { Limits } from "../loop/world.ts";
import { messageOf } from "./error-facts.ts";
import type { LimenPlaces } from "./limen-home.ts";
import { checkReferenceBoundary, type Grants, grantsOf } from "./reference-grants.ts";
import { hiddenFoldersOf, type MachineOfTheSandbox, type SandboxConfig, sandboxChoiceOf } from "./sandbox-choice.ts";
import { type TraceProjects, traceProjectsOf } from "./trace-projects.ts";

type Fields = Readonly<Record<string, unknown>>;

const wrong = (field: string, rule: string) => new Error(`the field "${field}" ${rule}`);

function objectAt(value: unknown, field: string | undefined, known: readonly string[]): Fields {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw field === undefined ? new Error("the file must hold one JSON object") : wrong(field, "must be an object");
	}
	const unknown = Object.keys(value).find((name) => !known.includes(name));
	if (unknown !== undefined) {
		const where = field === undefined ? "" : `${field}.`;
		throw wrong(`${where}${unknown}`, `is not known; the known fields are ${known.join(", ")}`);
	}
	return { ...value };
}

function textAt(value: unknown, field: string, form: RegExp): string {
	if (typeof value !== "string" || !form.test(value)) {
		throw wrong(field, `must be text of the form ${form.source}`);
	}
	return value;
}

function listAt(value: unknown, field: string, form: RegExp): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw wrong(field, "must be a list with at least one entry");
	}
	const texts = value.map((entry, index) => textAt(entry, `${field}[${index}]`, form));
	if (new Set(texts.map((text) => text.toLowerCase())).size !== texts.length) {
		throw wrong(field, "names one entry two times");
	}
	return texts;
}

function listedAt(named: readonly string[], field: string, listed: readonly string[]): readonly string[] {
	const missing = named.find((name) => !listed.some((each) => sameName(each, name)));
	if (missing !== undefined) {
		throw wrong(field, `names ${missing}, which the field "repositories" does not list`);
	}
	return named;
}

const ABSOLUTE_PATH_WITH_ANY_SIGN = /^\//;
const SIGNS_THAT_THE_SANDBOX_CANNOT_CARRY: readonly (readonly [string, string])[] = [
	[delimiter, `the path delimiter "${delimiter}"`],
	['"', 'a quote (")'],
	["\\", "a backslash (\\)"],
	["\n", "a line break"],
	["\r", "a line break"],
];

function absolutePathsAt(value: unknown, field: string): string[] {
	const paths = listAt(value, field, ABSOLUTE_PATH_WITH_ANY_SIGN);
	paths.forEach((path, index) => {
		const sign = SIGNS_THAT_THE_SANDBOX_CANNOT_CARRY.find(([text]) => path.includes(text));
		if (sign !== undefined) {
			throw wrong(`${field}[${index}]`, `holds ${sign[1]}, which the sandbox cannot carry`);
		}
	});
	return paths;
}

function absolutePathAt(value: unknown, field: string): string {
	if (typeof value !== "string" || !ABSOLUTE_PATH_WITH_ANY_SIGN.test(value)) {
		throw wrong(field, 'must be an absolute path, which starts with "/"');
	}
	return value;
}

function partOf<K extends string, V>(fields: Fields, names: readonly K[], read: (value: unknown, name: K) => V) {
	return Object.fromEntries(names.filter((name) => name in fields).map((name) => [name, read(fields[name], name)]));
}

function wholeNumberAbove0(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
		throw wrong(field, "must be a whole number above 0");
	}
	return value;
}

export type EngineDefaults = {
	readonly provider?: string;
	readonly model?: string;
	readonly thinking?: string;
	readonly bridge?: string;
	readonly bridgeProviders?: readonly string[];
};

const MODEL_FIELDS = ["provider", "model", "thinking"] as const;
const BRIDGE_FIELD = "bridge";
const BRIDGE_PROVIDERS_FIELD = "bridgeProviders";
const ENGINE_FIELDS = [...MODEL_FIELDS, BRIDGE_FIELD, BRIDGE_PROVIDERS_FIELD] as const;
const ONE_WORD = /^\S+$/;

function engineAt(value: unknown): EngineDefaults {
	const engine = objectAt(value, "engine", ENGINE_FIELDS);
	const providers = () => listAt(engine[BRIDGE_PROVIDERS_FIELD], `engine.${BRIDGE_PROVIDERS_FIELD}`, ONE_WORD);
	return {
		...partOf(engine, MODEL_FIELDS, (word, name) => textAt(word, `engine.${name}`, ONE_WORD)),
		...(BRIDGE_FIELD in engine ? { bridge: absolutePathAt(engine[BRIDGE_FIELD], `engine.${BRIDGE_FIELD}`) } : {}),
		...(BRIDGE_PROVIDERS_FIELD in engine ? { bridgeProviders: providers() } : {}),
	};
}

type ConfiguredLimits = Partial<Limits> & { readonly tickMs?: number; readonly mostRunsAtOneTime?: number };
export type MachineConfig = SandboxConfig & {
	readonly file: string;
	readonly repositories: readonly string[];
	readonly pushOnEvents?: readonly string[];
	readonly taskOwnerIds?: Readonly<Record<string, number>>;
	readonly references?: Grants;
	readonly knowledge?: Grants;
	readonly traceProjects?: TraceProjects;
	readonly machine?: string;
	readonly places?: readonly string[];
	readonly limits: ConfiguredLimits;
	readonly engine: EngineDefaults;
};
type ConfigPath = { readonly path: string };
type FieldOfFolders = "readOnlyFolders" | "writableFolders";

const LIMIT_FIELDS = [
	"tickMs",
	"renewMs",
	"leaseMs",
	"stallMs",
	"mostRunMs",
	"mostRunsForOneIssue",
	"mostReviewRounds",
	"mostRunsAtOneTime",
] as const;
const WRITABLE_FOLDERS_FIELD = "writableFolders";
const MACH_SERVICES_FIELD = "machServices";
const LOCAL_SOCKETS_FIELD = "localSockets";
const COMMAND_VARIABLES_FIELD = "commandVariables";
const RUNS_FOLDER_FIELD = "runsFolder";
const SANDBOX_FIELDS = [
	"sandbox",
	"readOnlyFolders",
	WRITABLE_FOLDERS_FIELD,
	MACH_SERVICES_FIELD,
	LOCAL_SOCKETS_FIELD,
	COMMAND_VARIABLES_FIELD,
	RUNS_FOLDER_FIELD,
] as const;
const TOP_FIELDS = [
	"repositories",
	"pushOnEvents",
	"taskOwnerIds",
	"machine",
	"places",
	"limits",
	"engine",
	"references",
	"knowledge",
	"traceProjects",
	...SANDBOX_FIELDS,
] as const;
export const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const NAME_IN_A_LABEL = /^[A-Za-z0-9_.-]+$/;
const ABSOLUTE_PATH = /^\/\S*$/;
const SANDBOX_THAT_LOOKS_UP_MACH_SERVICES: SandboxName = "sandbox-exec";
const SANDBOX_THAT_NAMES_LOCAL_SOCKETS: SandboxName = "sandbox-exec";

export const thisMachine = (): MachineOfTheSandbox => ({
	platform: process.platform,
	home: homedir(),
	environment: process.env,
});

const holdsTheHome = (folder: string, home: string) => !relative(folder, home).startsWith("..");
const isInside = (folder: string, root: string) => !relative(root, folder).startsWith("..");

function sandboxNameAt(value: unknown, machine: MachineOfTheSandbox): SandboxName {
	const name = sandboxNamed(typeof value === "string" ? value : undefined);
	if (!name) {
		throw new Error(`the field "sandbox" must be one of ${SANDBOX_NAMES.join(", ")}`);
	}
	const problem = platformProblemOf(name, machine.platform);
	if (problem !== undefined) {
		throw new Error(`the field "sandbox" names ${problem}`);
	}
	return name;
}

function foldersAt(value: unknown, field: FieldOfFolders, machine: MachineOfTheSandbox): string[] {
	const folders = absolutePathsAt(value, field);
	const holdsTheHomeFolder = folders.find((folder) => holdsTheHome(folder, machine.home));
	if (holdsTheHomeFolder !== undefined) {
		throw new Error(`the field "${field}" names ${holdsTheHomeFolder}, which holds the home folder`);
	}
	return folders;
}

function machServicesAt(value: unknown, sandbox: SandboxName): string[] {
	const entries = listAt(value, MACH_SERVICES_FIELD, /^/);
	entries.forEach((entry, index) => {
		const problem = machServiceProblemOf(entry);
		if (problem !== undefined) {
			throw new Error(`the field "${MACH_SERVICES_FIELD}[${index}]" ${problem}`);
		}
	});
	if (sandbox !== SANDBOX_THAT_LOOKS_UP_MACH_SERVICES) {
		throw new Error(
			`the field "${MACH_SERVICES_FIELD}" needs the sandbox ${SANDBOX_THAT_LOOKS_UP_MACH_SERVICES}, because only it looks up Mach services, and the sandbox is ${sandbox}`,
		);
	}
	return entries;
}

function localSocketsAt(value: unknown, sandbox: SandboxName): string[] {
	const sockets = absolutePathsAt(value, LOCAL_SOCKETS_FIELD);
	if (sandbox !== SANDBOX_THAT_NAMES_LOCAL_SOCKETS) {
		throw new Error(
			`the field "${LOCAL_SOCKETS_FIELD}" needs the sandbox ${SANDBOX_THAT_NAMES_LOCAL_SOCKETS}, because only its profile opens a Unix socket by its path, and the sandbox is ${sandbox}`,
		);
	}
	return sockets;
}

function commandVariablesAt(value: unknown, sandbox: SandboxName): CommandVariables {
	if (!isCommandVariables(value)) {
		throw new Error(`the field "${COMMAND_VARIABLES_FIELD}" ${commandVariablesProblemOf(value)}`);
	}
	if (sandbox === NO_SANDBOX && Object.keys(value).length > 0) {
		throw new Error(
			`the field "${COMMAND_VARIABLES_FIELD}" needs a sandbox, because with the sandbox ${NO_SANDBOX} a command runs with the environment of the engine, which this field does not change`,
		);
	}
	return { ...value };
}

function problemOfARunsFolder(folder: string, home: string): string | undefined {
	if (!ABSOLUTE_PATH.test(folder)) {
		return `must be text of the form ${ABSOLUTE_PATH.source}`;
	}
	return holdsTheHome(folder, home) ? `names ${folder}, which holds the home folder` : undefined;
}

function runsFolderAt(value: unknown, machine: MachineOfTheSandbox): string {
	const folder = textAt(value, RUNS_FOLDER_FIELD, /^/);
	const problem = problemOfARunsFolder(folder, machine.home);
	if (problem !== undefined) {
		throw new Error(`the field "${RUNS_FOLDER_FIELD}" ${problem}`);
	}
	return folder;
}

function refuseAnEntryInAWritableFolder(entries: readonly string[], field: string, listed: readonly string[]): void {
	for (const entry of entries) {
		const listedAbove = listed.find((each) => isInside(entry, each));
		if (listedAbove !== undefined) {
			throw new Error(
				`the field "${field}" names ${entry}, which is inside ${listedAbove}, a folder of the field "${WRITABLE_FOLDERS_FIELD}": a command that writes that folder could put a symbolic link in the place of the entry, and the next run would open what the link leads to`,
			);
		}
	}
}

function refuseAWritableFolderAtAFolderThatACommandCannotOpenOrWrites(
	config: SandboxConfig,
	machine: MachineOfTheSandbox,
): void {
	const hidden = hiddenFoldersOf(machine, config.runsFolder);
	const listed = config.writableFolders ?? [];
	refuseAnEntryInAWritableFolder(config.readOnlyFolders ?? [], "readOnlyFolders", listed);
	refuseAnEntryInAWritableFolder(config.localSockets ?? [], LOCAL_SOCKETS_FIELD, listed);
	for (const folder of listed) {
		const hiddenAbove = hidden.find((each) => isInside(folder, each));
		if (hiddenAbove !== undefined) {
			throw new Error(
				`the field "${WRITABLE_FOLDERS_FIELD}" names ${folder}, which is inside ${hiddenAbove}, a folder of Limen that a command of a run cannot open`,
			);
		}
		const hiddenBelow = hidden.find((each) => isInside(each, folder));
		if (hiddenBelow !== undefined) {
			throw new Error(
				`the field "${WRITABLE_FOLDERS_FIELD}" names ${folder}, which holds ${hiddenBelow}, a folder of Limen that a command of a run cannot open: a command that writes the outer folder could move a folder between them, and open the folder of Limen under the new name`,
			);
		}
		const listedAbove = listed.find((each) => each !== folder && isInside(folder, each));
		if (listedAbove !== undefined) {
			throw new Error(
				`the field "${WRITABLE_FOLDERS_FIELD}" names ${folder}, which is inside ${listedAbove}, another folder of the field: a command that writes the outer folder could put a symbolic link on the path of the inner one, and the outer folder opens the inner one already`,
			);
		}
	}
}

function sandboxFieldsOf(top: Fields, machine: MachineOfTheSandbox): SandboxConfig {
	const sandbox = "sandbox" in top ? sandboxNameAt(top.sandbox, machine) : undefined;
	const chosen = sandbox ?? sandboxOfThePlatform(machine.platform);
	const config: SandboxConfig = {
		...(sandbox !== undefined ? { sandbox } : {}),
		...partOf(top, ["readOnlyFolders", WRITABLE_FOLDERS_FIELD], (value, field) => foldersAt(value, field, machine)),
		...(MACH_SERVICES_FIELD in top ? { machServices: machServicesAt(top[MACH_SERVICES_FIELD], chosen) } : {}),
		...(LOCAL_SOCKETS_FIELD in top ? { localSockets: localSocketsAt(top[LOCAL_SOCKETS_FIELD], chosen) } : {}),
		...(COMMAND_VARIABLES_FIELD in top
			? { commandVariables: commandVariablesAt(top[COMMAND_VARIABLES_FIELD], chosen) }
			: {}),
		...(RUNS_FOLDER_FIELD in top ? { runsFolder: runsFolderAt(top[RUNS_FOLDER_FIELD], machine) } : {}),
	};
	refuseAWritableFolderAtAFolderThatACommandCannotOpenOrWrites(config, machine);
	return config;
}

function taskOwners(value: unknown, repositories: readonly string[]) {
	const ids = objectAt(value, "taskOwnerIds", repositories);
	return Object.fromEntries(
		Object.entries(ids).map(([name, id]) => [name.toLowerCase(), wholeNumberAbove0(id, `taskOwnerIds.${name}`)]),
	);
}
function configFrom(file: string, content: unknown, machine: MachineOfTheSandbox): MachineConfig {
	const top = objectAt(content, undefined, TOP_FIELDS);
	const limits = objectAt(top.limits ?? {}, "limits", LIMIT_FIELDS);
	const repositories = listAt(top.repositories, "repositories", REPOSITORY_NAME);
	const sandbox = sandboxFieldsOf(top, machine);
	if ("references" in top || "knowledge" in top) {
		checkReferenceBoundary(sandboxChoiceOf(sandbox, machine), file);
	}
	const onEvents = () =>
		listedAt(listAt(top.pushOnEvents, "pushOnEvents", REPOSITORY_NAME), "pushOnEvents", repositories);
	return {
		file,
		repositories,
		...("pushOnEvents" in top ? { pushOnEvents: onEvents() } : {}),
		...("taskOwnerIds" in top ? { taskOwnerIds: taskOwners(top.taskOwnerIds, repositories) } : {}),
		...("machine" in top ? { machine: textAt(top.machine, "machine", NAME_IN_A_LABEL) } : {}),
		...("places" in top ? { places: listAt(top.places, "places", NAME_IN_A_LABEL) } : {}),
		limits: partOf(limits, LIMIT_FIELDS, (value, name) => wholeNumberAbove0(value, `limits.${name}`)),
		engine: engineAt(top.engine ?? {}),
		...sandbox,
		...("references" in top ? { references: grantsOf(top.references, repositories) } : {}),
		...("knowledge" in top ? { knowledge: grantsOf(top.knowledge, repositories, "knowledge") } : {}),
		...("traceProjects" in top ? { traceProjects: traceProjectsOf(top.traceProjects, repositories) } : {}),
	};
}

export const configPathOf = (flag: string | undefined, places: LimenPlaces): ConfigPath => ({
	path: flag || places.configFile,
});

export function parseMachineConfig(text: string): unknown {
	const content: unknown = JSON.parse(text);
	if (typeof content === "object" && content) {
		const field = ["knowledge", "traceProjects", "references", "taskOwnerIds"].find((name) => name in content);
		if (field && repeatedKeys(text, content)) {
			throw new Error(`a configuration with ${field} must have no duplicate JSON keys`);
		}
	}
	return content;
}

export function readMachineConfig(where: ConfigPath, machine = thisMachine()): MachineConfig | string {
	if (!existsSync(where.path)) {
		return `The configuration file ${where.path} does not exist.`;
	}
	let content: unknown;
	try {
		content = parseMachineConfig(readFileSync(where.path, "utf8"));
	} catch (error) {
		return `${where.path} is not JSON: ${messageOf(error)}.`;
	}
	return configOfContent(where.path, content, machine);
}

export function configOfContent(file: string, content: unknown, machine = thisMachine()): MachineConfig | string {
	try {
		return configFrom(file, content, machine);
	} catch (error) {
		return `${file}: ${messageOf(error)}.`;
	}
}
