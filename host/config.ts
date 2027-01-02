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
import { type ArtifactRecipes, artifactRecipes, type MergeChecks, mergeChecks } from "./artifact-config.ts";
import {
	ABSOLUTE_PATH_WITH_ANY_SIGN,
	type Fields,
	listAt,
	NAME_IN_A_LABEL,
	objectAt,
	partOf,
	textAt,
	wholeNumberAbove0,
	wrong,
} from "./config-fields.ts";
import { type EngineConfig, engineAt, enginesAt, extensionGrantsOf, extensionListsOf } from "./engine-config.ts";
import { messageOf } from "./error-facts.ts";
import type { LimenPlaces } from "./limen-home.ts";
import { checkReferenceBoundary, type Grants, grantsOf } from "./reference-grants.ts";
import { hiddenFoldersOf, type MachineOfTheSandbox, type SandboxConfig, sandboxChoiceOf } from "./sandbox-choice.ts";
import { type SkillGrant, skillGrants } from "./skills.ts";
import { type TraceProjects, traceProjectsOf } from "./trace-projects.ts";

function listedAt(named: readonly string[], field: string, listed: readonly string[]): readonly string[] {
	const missing = named.find((name) => !listed.some((each) => sameName(each, name)));
	if (missing !== undefined) {
		throw wrong(field, `names ${missing}, which the field "repositories" does not list`);
	}
	return named;
}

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

type ConfiguredLimits = Partial<Limits> & { readonly tickMs?: number; readonly mostRunsAtOneTime?: number };
export type MachineConfig = SandboxConfig &
	EngineConfig & {
		readonly file: string;
		readonly repositories: readonly string[];
		readonly pushOnEvents?: readonly string[];
		readonly taskOwnerIds?: Readonly<Record<string, number>>;
		readonly targetBranches?: Readonly<Record<string, string>>;
		readonly baseArtifacts?: ArtifactRecipes;
		readonly mergeCheck?: MergeChecks;
		readonly references?: Grants;
		readonly knowledge?: Grants;
		readonly skills?: Readonly<Record<string, SkillGrant>>;
		readonly traceProjects?: TraceProjects;
		readonly machine?: string;
		readonly places?: readonly string[];
		readonly limits: ConfiguredLimits;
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
const TOP_FIELDS = [
	"repositories",
	"pushOnEvents",
	"taskOwnerIds",
	"targetBranches",
	"baseArtifacts",
	"machine",
	"places",
	"limits",
	"engine",
	"engines",
	"extensionGrants",
	"references",
	"knowledge",
	"skills",
	"traceProjects",
	"mergeCheck",
	"sandbox",
	"readOnlyFolders",
	WRITABLE_FOLDERS_FIELD,
	MACH_SERVICES_FIELD,
	LOCAL_SOCKETS_FIELD,
	COMMAND_VARIABLES_FIELD,
	RUNS_FOLDER_FIELD,
] as const;
export const REPOSITORY_NAME = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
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

const RESERVED_TARGET = /^(?:run|refs|heads|tags|remotes|origin|HEAD)(?:\/|$)/i;
const PSEUDO_REF =
	/^(?:(?:FETCH|ORIG|MERGE|REBASE|REVERT|BISECT|CHERRY_PICK)_HEAD|AUTO_MERGE|MERGE_AUTOSTASH|BISECT_EXPECTED_REV)$/i;
const OBJECT_ID = /^[a-f0-9]{4,64}$/i;

function isTargetBranch(branch: unknown): branch is string {
	return (
		typeof branch === "string" &&
		!RESERVED_TARGET.test(branch) &&
		!PSEUDO_REF.test(branch) &&
		!OBJECT_ID.test(branch) &&
		!branch.includes("..") &&
		branch.split("/").every((part) => /^[a-z0-9_][a-z0-9_.-]*$/i.test(part) && !/\.(?:lock)?$/i.test(part))
	);
}

function targetBranchesOf(value: unknown, repositories: readonly string[]) {
	const entries = Object.entries(objectAt(value, "targetBranches"));
	if (!entries.length) {
		throw wrong("targetBranches", "must map at least one listed repository to a branch");
	}
	const targets: Record<string, string> = {};
	for (const [name, branch] of entries) {
		if (!repositories.includes(name) || name.split("/").some((part) => part === "." || part === "..")) {
			throw wrong("targetBranches", 'must name full repositories exactly as listed in "repositories"');
		}
		if (!isTargetBranch(branch)) {
			throw wrong(`targetBranches.${name}`, "must be a safe short branch name, not a revision, ref path or run branch");
		}
		targets[name.toLowerCase()] = branch;
	}
	return targets;
}

function configFrom(file: string, content: unknown, machine: MachineOfTheSandbox): MachineConfig {
	const top = objectAt(content, undefined, TOP_FIELDS);
	const limits = objectAt(top.limits ?? {}, "limits", LIMIT_FIELDS);
	const repositories = listAt(top.repositories, "repositories", REPOSITORY_NAME);
	const sandbox = sandboxFieldsOf(top, machine);
	const chosen = sandbox.sandbox ?? sandboxOfThePlatform(machine.platform);
	if ("references" in top || "knowledge" in top) {
		checkReferenceBoundary(sandboxChoiceOf(sandbox, machine), file);
	}
	const engine = engineAt(top.engine ?? {});
	const engines = "engines" in top ? enginesAt(top.engines) : undefined;
	for (const { field, paths } of extensionListsOf(engine, engines)) {
		refuseAnEntryInAWritableFolder(paths, field, sandbox.writableFolders ?? []);
	}
	const onEvents = () =>
		listedAt(listAt(top.pushOnEvents, "pushOnEvents", REPOSITORY_NAME), "pushOnEvents", repositories);
	return {
		file,
		repositories,
		...("pushOnEvents" in top ? { pushOnEvents: onEvents() } : {}),
		...("taskOwnerIds" in top ? { taskOwnerIds: taskOwners(top.taskOwnerIds, repositories) } : {}),
		...("targetBranches" in top ? { targetBranches: targetBranchesOf(top.targetBranches, repositories) } : {}),
		...("mergeCheck" in top ? { mergeCheck: mergeChecks(top.mergeCheck, repositories, chosen) } : {}),
		...("baseArtifacts" in top ? { baseArtifacts: artifactRecipes(top.baseArtifacts, repositories, chosen) } : {}),
		...("machine" in top ? { machine: textAt(top.machine, "machine", NAME_IN_A_LABEL) } : {}),
		...("places" in top ? { places: listAt(top.places, "places", NAME_IN_A_LABEL) } : {}),
		limits: partOf(limits, LIMIT_FIELDS, (value, name) => wholeNumberAbove0(value, `limits.${name}`)),
		engine,
		...(engines ? { engines } : {}),
		...("extensionGrants" in top ? { extensionGrants: extensionGrantsOf(top.extensionGrants, repositories) } : {}),
		...sandbox,
		...partOf(top, ["references", "knowledge"], (value, field) => grantsOf(value, repositories, field)),
		...("skills" in top ? { skills: skillGrants(top.skills, repositories) } : {}),
		...("traceProjects" in top ? { traceProjects: traceProjectsOf(top.traceProjects, repositories) } : {}),
	};
}

export const configPathOf = (flag: string | undefined, { configFile }: LimenPlaces) => ({ path: flag || configFile });

const FIELDS_THAT_MAP_NAMES = [
	"skills",
	"knowledge",
	"traceProjects",
	"references",
	"taskOwnerIds",
	"targetBranches",
	"engines",
	"extensionGrants",
	"baseArtifacts",
	"mergeCheck",
];

export function parseMachineConfig(text: string): unknown {
	const content: unknown = JSON.parse(text);
	if (typeof content === "object" && content) {
		const field = FIELDS_THAT_MAP_NAMES.find((name) => name in content);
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
