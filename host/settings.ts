import { statSync } from "node:fs";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { sameName } from "../github/names.ts";
import type { Limits } from "../loop/world.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { type EngineDefaults, type MachineConfig, readMachineConfig, thisMachine } from "./config.ts";
import {
	type BridgeOfTheConfiguration,
	ENGINE_DEFAULTS,
	PROVIDERS_THAT_NEED_THE_BRIDGE_WHEN_NONE_IS_NAMED,
} from "./engine.ts";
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
	readonly machine: ThisMachine;
	readonly tickMs: number;
	readonly limits: Limits;
	readonly model: EngineModel;
	readonly bridge: BridgeOfTheConfiguration;
	readonly sandbox: SandboxChoice;
	readonly pushOnEvents: readonly string[];
	readonly taskOwnerIds?: Readonly<Record<string, number>>;
	readonly traceProjects?: TraceProjects;
};

const engineModelOf = (engine: EngineDefaults): EngineModel => ({
	provider: engine.provider ?? ENGINE_DEFAULTS.provider,
	model: engine.model ?? ENGINE_DEFAULTS.model,
	thinking: engine.thinking ?? ENGINE_DEFAULTS.thinking,
});

const bridgeOfTheConfiguration = (engine: EngineDefaults): BridgeOfTheConfiguration => ({
	named: engine.bridge,
	providers: engine.bridgeProviders ?? PROVIDERS_THAT_NEED_THE_BRIDGE_WHEN_NONE_IS_NAMED,
});

export function settingsOf(
	config: MachineConfig | undefined,
	flags: MachineFlags,
	defaults: BuiltInDefaults,
): Settings {
	const name = flags.machine ?? config?.machine ?? shortHostName(defaults.hostName);
	const { tickMs, mostRunsAtOneTime, ...limits } = config?.limits ?? {};
	return {
		...(config?.file ? { configFile: config.file } : {}),
		machine: {
			machine: name,
			places: flags.places ?? config?.places ?? placesOf(name, defaults.platform),
			mostRunsAtOneTime: mostRunsAtOneTime ?? MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE,
		},
		tickMs: tickMs ?? defaults.tickMs ?? TICK_MS,
		limits: { ...(defaults.limits ?? PROPOSED_LIMITS), ...limits },
		model: engineModelOf(config?.engine ?? {}),
		bridge: bridgeOfTheConfiguration(config?.engine ?? {}),
		sandbox: sandboxChoiceOf(config ?? {}, {
			platform: defaults.platform,
			home: defaults.home ?? homedir(),
			...(defaults.environment ? { environment: defaults.environment } : {}),
		}),
		pushOnEvents: config?.pushOnEvents ?? [],
		...(config?.taskOwnerIds ? { taskOwnerIds: config.taskOwnerIds } : {}),
		...(config?.traceProjects ? { traceProjects: config.traceProjects } : {}),
	};
}

const MS_IN_A_SECOND = 1000;

export function startLineOf(config: MachineConfig, settings: Settings): string {
	const { machine, places, mostRunsAtOneTime } = settings.machine;
	const repositories = config.repositories.join(", ");
	const onEvents = settings.pushOnEvents.join(", ");
	const tickSeconds = settings.tickMs / MS_IN_A_SECOND;
	return [
		`${COMMAND_NAME} watch on ${machine}: ${repositories}; places ${places.join(", ")};`,
		`at most ${mostRunsAtOneTime} runs at one time;`,
		`one tick each ${tickSeconds} s, and each ${tickSeconds * MOST_TIMES_OF_THE_TICK_TIME} s while the watch is idle.`,
		...(onEvents ? [`A run branch is pushed when it moves, and at no renew, for ${onEvents}.`] : []),
	].join(" ");
}

type Print = (line: string) => void;
type Fields = Readonly<Record<string, unknown>>;

const FIELDS_THAT_NEED_NO_RESTART: readonly string[] = ["file", "repositories", "references", "knowledge"];
const NO_CHANGE_WAITS = "config: the file holds no change that needs a restart any more.";

const namedIn = (repositories: readonly string[], name: string) => repositories.find((each) => sameName(each, name));

export function sandboxForStart(
	sandbox: SandboxChoice,
	repository: string,
	file: string,
	machine: MachineOfTheSandbox,
	restrictTo?: (repositories: readonly string[]) => void,
	taskOwnerId?: number,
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
		current.taskOwnerIds?.[repository.toLowerCase()] !== taskOwnerId
	) {
		throw new Error(`Cannot confirm the current configuration for ${repository}. Check the watch log.`);
	}
	const { references: _previous, knowledgeGrants: _grants, knowledge: _pins, ...base } = sandbox;
	if (!current.references && !current.knowledge) {
		return base;
	}
	checkReferenceBoundary(base, file);
	const references = current.references?.[repository.toLowerCase()];
	const knowledgeGrants = current.knowledge?.[repository.toLowerCase()];
	return { ...base, ...(references ? { references } : {}), ...(knowledgeGrants ? { knowledgeGrants } : {}) };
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
		const confirmed = inFile.repositories.filter((name) => {
			const key = name.toLowerCase();
			return atStart.taskOwnerIds?.[key] === inFile.taskOwnerIds?.[key];
		});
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
