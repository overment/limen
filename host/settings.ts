import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { sameName } from "../github/names.ts";
import type { Limits } from "../loop/world.ts";
import type { ArtifactRecipes } from "./artifact-config.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { type MachineConfig, readMachineConfig, thisMachine } from "./config.ts";
import {
	type BridgeOfTheConfiguration,
	ENGINE_DEFAULTS,
	PROVIDERS_THAT_NEED_THE_BRIDGE_WHEN_NONE_IS_NAMED,
} from "./engine.ts";
import type { EngineDefaults } from "./engine-config.ts";
import { placesOf, shortHostName, type ThisMachine } from "./machine.ts";
import { checkReferenceBoundary } from "./reference-grants.ts";
import { type MachineOfTheSandbox, type SandboxChoice, sandboxChoiceOf } from "./sandbox-choice.ts";
import type { TraceProjects } from "./trace-projects.ts";
import { MOST_TIMES_OF_THE_TICK_TIME } from "./watch-wake.ts";

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

export const TICK_MS = 15 * SECOND_MS;
export const MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE = 2;
export const PROPOSED_LIMITS: Limits = {
	renewMs: MINUTE_MS,
	stallMs: 15 * MINUTE_MS,
	mostRunMs: 60 * MINUTE_MS,
	leaseMs: 5 * MINUTE_MS,
	retryBackoffMs: [MINUTE_MS, 3 * MINUTE_MS, 10 * MINUTE_MS],
	outageBackoffMs: [5 * MINUTE_MS, 15 * MINUTE_MS, 30 * MINUTE_MS],
	mostRunsForOneIssue: 8,
	mostReviewRounds: 2,
};

type MachineFlags = {
	readonly machine: string | undefined;
	readonly places: readonly string[] | undefined;
};
type BuiltInDefaults = {
	readonly hostName: string;
	readonly platform: string;
	readonly home?: string;
	readonly environment?: Readonly<Record<string, string | undefined>>;
	readonly tickMs?: number;
	readonly limits?: Limits;
};
export type EngineModel = { readonly provider: string; readonly model: string; readonly thinking: string };
export type Settings = {
	readonly configFile?: string;
	readonly extensionGrants?: MachineConfig["extensionGrants"];
	readonly machine: ThisMachine;
	readonly tickMs: number;
	readonly limits: Limits;
	readonly model: EngineModel;
	readonly bridge: BridgeOfTheConfiguration;
	readonly extensions?: readonly string[];
	readonly engines?: readonly EngineProfile[];
	readonly sandbox: SandboxChoice;
	readonly pushOnEvents: readonly string[];
	readonly taskOwnerIds?: Readonly<Record<string, number>>;
	readonly targetBranches?: Readonly<Record<string, string>>;
	readonly baseArtifacts?: ArtifactRecipes;
	readonly mergeCheck?: MachineConfig["mergeCheck"];
	readonly traceProjects?: TraceProjects;
};

export type EngineSettings = Pick<Settings, "model" | "bridge" | "extensions">;
export type EngineProfile = EngineSettings & { readonly name: string };

const engineModelOf = (engine: EngineDefaults): EngineModel => ({
	provider: engine.provider ?? ENGINE_DEFAULTS.provider,
	model: engine.model ?? ENGINE_DEFAULTS.model,
	thinking: engine.thinking ?? ENGINE_DEFAULTS.thinking,
});

const bridgeOfTheConfiguration = (engine: EngineDefaults): BridgeOfTheConfiguration => ({
	named: engine.bridge,
	providers: engine.bridgeProviders ?? PROVIDERS_THAT_NEED_THE_BRIDGE_WHEN_NONE_IS_NAMED,
});

const engineSettingsOf = (engine: EngineDefaults): EngineSettings => ({
	model: engineModelOf(engine),
	bridge: bridgeOfTheConfiguration(engine),
	...(engine.extensions ? { extensions: engine.extensions } : {}),
});

const profilesOf = (config: MachineConfig | undefined): readonly EngineProfile[] =>
	Object.entries(config?.engines ?? {}).map(([name, engine]) => ({ name, ...engineSettingsOf(engine) }));

export function settingsOf(
	config: MachineConfig | undefined,
	flags: MachineFlags,
	defaults: BuiltInDefaults,
): Settings {
	const name = flags.machine ?? config?.machine ?? shortHostName(defaults.hostName);
	const { tickMs, mostRunsAtOneTime, ...limits } = config?.limits ?? {};
	const engines = profilesOf(config);
	return {
		...(config?.file ? { configFile: config.file } : {}),
		...(config?.extensionGrants ? { extensionGrants: config.extensionGrants } : {}),
		machine: {
			machine: name,
			places: flags.places ?? config?.places ?? placesOf(name, defaults.platform),
			mostRunsAtOneTime: mostRunsAtOneTime ?? MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE,
			...(engines.length > 0 ? { engines: engines.map((profile) => profile.name) } : {}),
		},
		tickMs: tickMs ?? defaults.tickMs ?? TICK_MS,
		limits: { ...(defaults.limits ?? PROPOSED_LIMITS), ...limits },
		...engineSettingsOf(config?.engine ?? {}),
		...(engines.length > 0 ? { engines } : {}),
		sandbox: sandboxChoiceOf(config ?? {}, {
			platform: defaults.platform,
			home: defaults.home ?? homedir(),
			...(defaults.environment ? { environment: defaults.environment } : {}),
		}),
		pushOnEvents: config?.pushOnEvents ?? [],
		...(config?.taskOwnerIds ? { taskOwnerIds: config.taskOwnerIds } : {}),
		...(config?.targetBranches ? { targetBranches: config.targetBranches } : {}),
		...(config?.mergeCheck ? { mergeCheck: config.mergeCheck } : {}),
		...(config?.baseArtifacts ? { baseArtifacts: config.baseArtifacts } : {}),
		...(config?.traceProjects ? { traceProjects: config.traceProjects } : {}),
	};
}

const MS_IN_A_SECOND = 1000;

export function startLineOf(config: MachineConfig, settings: Settings): string {
	const { machine, places, mostRunsAtOneTime, engines } = settings.machine;
	const repositories = config.repositories.join(", ");
	const onEvents = settings.pushOnEvents.join(", ");
	const tickSeconds = settings.tickMs / MS_IN_A_SECOND;
	return [
		`${COMMAND_NAME} watch on ${machine}: ${repositories}; places ${places.join(", ")};`,
		`at most ${mostRunsAtOneTime} runs at one time;`,
		`mostReviewRounds=${settings.limits.mostReviewRounds}, mostRunsForOneIssue=${settings.limits.mostRunsForOneIssue};`,
		`one tick each ${tickSeconds} s, and each ${tickSeconds * MOST_TIMES_OF_THE_TICK_TIME} s while the watch is idle.`,
		...(engines ? [`Engine profiles: ${engines.join(", ")}.`] : []),
		...(onEvents ? [`A run branch is pushed when it moves, and at no renew, for ${onEvents}.`] : []),
	].join(" ");
}

type Print = (line: string) => void;
type Fields = Readonly<Record<string, unknown>>;

const FIELDS_THAT_NEED_NO_RESTART: readonly string[] = ["file", "repositories", "references", "knowledge", "skills"];
const NO_CHANGE_WAITS = "config: the file holds no change that needs a restart any more.";

const namedIn = (repositories: readonly string[], name: string) => repositories.find((each) => sameName(each, name));

type RepositorySettings = Pick<Settings, "taskOwnerIds" | "targetBranches">;

function unchangedFor(repository: string, atStart: RepositorySettings | undefined, current: MachineConfig) {
	const key = repository.toLowerCase();
	return (
		atStart?.taskOwnerIds?.[key] === current.taskOwnerIds?.[key] &&
		(!atStart || atStart.targetBranches?.[key] === current.targetBranches?.[key])
	);
}

export function currentMergeCheck(settings: Settings, repository: string, machine: MachineOfTheSandbox) {
	const key = repository.toLowerCase();
	const recipe = settings.mergeCheck?.[key];
	const current = settings.configFile && readMachineConfig({ path: settings.configFile }, machine);
	if (
		!current ||
		typeof current === "string" ||
		!namedIn(current.repositories, repository) ||
		!unchangedFor(repository, settings, current) ||
		!isDeepStrictEqual(recipe, current.mergeCheck?.[key])
	) {
		throw Error(`Cannot confirm the operator grant for landing in ${repository}`);
	}
	return recipe;
}

export function artifactGrant(settings: Settings, repository: string, machine: MachineOfTheSandbox) {
	const key = repository.toLowerCase();
	const recipe = settings.baseArtifacts?.[key];
	const file = settings.configFile;
	if (!recipe?.toolchainDigest || !file) {
		return {};
	}
	return {
		baseArtifacts() {
			const current = readMachineConfig({ path: file }, machine);
			if (typeof current === "string" || !unchangedFor(repository, settings, current)) {
				return undefined;
			}
			return isDeepStrictEqual(recipe, current.baseArtifacts?.[key]) ? recipe : undefined;
		},
	};
}

export function sandboxForStart(
	sandbox: SandboxChoice,
	repository: string,
	file: string,
	machine: MachineOfTheSandbox,
	restrictTo?: (repositories: readonly string[]) => void,
	atStart?: RepositorySettings,
): SandboxChoice {
	const current = readMachineConfig({ path: file }, machine);
	try {
		if (typeof current !== "string" && current.references) {
			checkReferenceBoundary(sandbox, file);
		}
	} catch (error) {
		restrictTo?.([]);
		throw error;
	}
	restrictTo?.(typeof current === "string" ? [] : current.repositories);
	if (
		typeof current === "string" ||
		!namedIn(current.repositories, repository) ||
		!unchangedFor(repository, atStart, current)
	) {
		throw new Error(`Cannot confirm the current configuration for ${repository}. Check the watch log.`);
	}
	const { references: _previous, knowledgeGrants: _grants, knowledge: _pins, skillGrant: _skills, ...base } = sandbox;
	if (current.references || current.knowledge) {
		checkReferenceBoundary(base, file);
	}
	const skillGrant = current.skills?.[repository.toLowerCase()];
	const references = current.references?.[repository.toLowerCase()];
	const knowledgeGrants = current.knowledge?.[repository.toLowerCase()];
	return {
		...base,
		...(skillGrant ? { skillGrant } : {}),
		...(references ? { references } : {}),
		...(knowledgeGrants ? { knowledgeGrants } : {}),
	};
}

function fieldsThatWaitFor(atStart: Fields, inFile: Fields): readonly string[] {
	const names = [...new Set([...Object.keys(atStart), ...Object.keys(inFile)])];
	const needsARestart = names.filter((name) => !FIELDS_THAT_NEED_NO_RESTART.includes(name));
	return needsARestart.filter((name) => !isDeepStrictEqual(atStart[name], inFile[name]));
}

const lineOfTheFieldsThatWait = (fields: readonly string[]) =>
	fields.length > 0
		? `config: not applied until a restart of the watch: a change of ${fields.join(", ")}.`
		: NO_CHANGE_WAITS;

function stampOfTheFile(file: string): string | undefined {
	try {
		const { mtimeNs, size, ino } = statSync(file, { bigint: true });
		return `${mtimeNs} ${size} ${ino}`;
	} catch {
		return undefined;
	}
}

export function repositoriesOfEachTick(
	atStart: MachineConfig,
	print: Print,
	machine = thisMachine(),
	restrictTo?: (repositories: readonly string[]) => void,
): () => readonly string[] {
	let watched = atStart.repositories;
	let problem: string | undefined;
	let said = NO_CHANGE_WAITS;
	let stampOfTheLastRead: string | undefined;
	return () => {
		const stamp = stampOfTheFile(atStart.file);
		if (stamp !== undefined && stamp === stampOfTheLastRead) {
			if (problem !== undefined) {
				restrictTo?.([]);
			}
			return watched;
		}
		stampOfTheLastRead = stamp;
		const inFile = readMachineConfig({ path: atStart.file }, machine);
		if (typeof inFile === "string") {
			if (inFile !== problem) {
				print(`config: ${inFile} The watch keeps the configuration that it has.`);
			}
			problem = inFile;
			restrictTo?.([]);
			return watched;
		}
		if (problem !== undefined) {
			print(`config: ${atStart.file} holds a configuration again.`);
		}
		problem = undefined;
		const confirmed = inFile.repositories.filter((name) => unchangedFor(name, atStart, inFile));
		for (const name of watched.filter((each) => namedIn(confirmed, each) === undefined)) {
			print(`config: no longer watching ${name}.`);
		}
		for (const name of confirmed.filter((each) => namedIn(watched, each) === undefined)) {
			print(`config: now watching ${name}.`);
		}
		watched = confirmed.map((name) => namedIn(watched, name) ?? name);
		const line = lineOfTheFieldsThatWait(fieldsThatWaitFor(atStart, inFile));
		if (line !== said) {
			print(line);
		}
		said = line;
		return watched;
	};
}
