import { parseArgs } from "node:util";
import { labelsOfAMachine } from "../github/names.ts";
import { cleanup } from "./cleanup.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { configPathOf, type MachineConfig, readMachineConfig } from "./config.ts";
import { diskAdmission } from "./disk-reserve.ts";
import { messageOf } from "./error-facts.ts";
import { langfuseOf, type SendTrace } from "./langfuse.ts";
import { limenPlacesOf } from "./limen-home.ts";
import { liveWatchOf, takeWatchLock } from "./lock-file.ts";
import {
	endTheDrainAtTheStart,
	localRunsHere,
	readRunsFolder,
	runsToDrain,
	sayEachNotARunOnce,
	sayerOfTheDrain,
	sayerOfUnservedRuns,
} from "./machine.ts";
import { outageMemoryOf } from "./outage.ts";
import { repositoriesOfEachTick, type Settings, settingsOf, startLineOf } from "./settings.ts";
import { probeUnderDrain } from "./system-drain.ts";
import { watchTick } from "./tick.ts";
import { upkeepOf } from "./upkeep.ts";
import { startPassInItsOwnProcess } from "./upkeep-process.ts";
import { artifactRefresh } from "./watch-artifacts.ts";
import { landingBatches } from "./watch-batches.ts";
import { setWatchBuild } from "./watch-build.ts";
import {
	type FailingWriters,
	type HeldWriters,
	hostsOfThisTick,
	repositoriesWithAWriter,
	type WatchParts,
} from "./watch-hosts.ts";
import { labelsOfEachRepositoryOnce } from "./watch-labels.ts";
import { watchLogOf } from "./watch-log.ts";
import { pollCostsOf } from "./watch-poll-cost.ts";
import { forgetUnpolledHeads, type WatchMemory } from "./watch-reads.ts";
import { type ActivityOfATick, sleepThatAWakeEnds } from "./watch-wake.ts";
import { workIndexes } from "./work-index.ts";
import { noBuilderApp } from "./writer.ts";

type WatchArguments = {
	readonly config: string | undefined;
	readonly machine: string | undefined;
	readonly places: readonly string[] | undefined;
};

export const USAGE = `Usage: ${COMMAND_NAME} watch [--config <file>] [--machine <name>] [--places <a,b>]`;
const FLAGS = { config: { type: "string" }, machine: { type: "string" }, places: { type: "string" } } as const;

function parseWatchArguments(args: readonly string[]): WatchArguments | string {
	try {
		const { values } = parseArgs({ args: [...args], options: FLAGS });
		return { config: values.config, machine: values.machine, places: values.places?.split(",").filter(Boolean) };
	} catch (error) {
		return messageOf(error).split("\n")[0] ?? "";
	}
}

const EXIT_WHEN_ANOTHER_WATCH_RUNS_ON_THE_RUNS = 0;
const EXIT_WHEN_THE_ARGUMENTS_ARE_WRONG = 2;
export const EXIT_WHEN_NO_BUILDER_APP_IS_STORED = 3;
const EXIT_WHEN_THE_CONFIGURATION_REFUSES = 4;
const EXIT_WHEN_A_WATCH_HOLDS_THE_RUNS = 5;

const ACTIVITY_OF_A_TICK_THAT_FAILED: ActivityOfATick = "active";

type Watch = {
	readonly config: MachineConfig;
	readonly settings: Settings;
	readonly probe: ReturnType<typeof probeUnderDrain>;
	readonly endOfTick: () => void;
	readonly send: SendTrace | undefined;
	readonly indexes: ReturnType<typeof workIndexes>;
	readonly cleanup: ReturnType<typeof cleanup>;
	readonly artifacts: ReturnType<typeof artifactRefresh>;
	readonly batches: ReturnType<typeof landingBatches>;
};

async function tickUntilStopped(outside: WatchParts, watch: Watch, stop: AbortSignal) {
	const { config, settings, endOfTick, send, indexes } = watch;
	const outage = outside.outage ?? outageMemoryOf(settings.limits.outageBackoffMs);
	const sleep = sleepThatAWakeEnds(outside.sleep);
	const polls = pollCostsOf(outside.now, outside.print);
	const memory: WatchMemory = new Map();
	memory.observePoll = polls.observe;
	const parts = { ...outside, outage, wake: sleep.wake, memory, indexes, finish: watch.cleanup.finish };
	const runsRoot = limenPlacesOf(parts).runs;
	const hasSpace = diskAdmission(runsRoot, parts.environment, parts.print, parts.readDisk);
	const writers: HeldWriters = new Map();
	const failing: FailingWriters = new Map();
	const upkeep = upkeepOf({
		print: parts.print,
		wake: sleep.wake,
		startPass: parts.startPass ?? startPassInItsOwnProcess,
		places: settings.machine.places,
		startedAt: parts.now(),
	});
	stop.addEventListener("abort", upkeep.stop, { once: true });
	const sayNotARun = sayEachNotARunOnce(parts.print);
	const repositoriesNow = repositoriesOfEachTick(config, parts.print, parts, indexes.restrictTo);
	const sayTheDrain = sayerOfTheDrain(runsRoot, settings.machine.machine, parts.print);
	const sayUnservedRuns = sayerOfUnservedRuns(runsRoot, parts.print);
	const { places, engines } = settings.machine;
	const makeSureOfTheLabels = labelsOfEachRepositoryOnce(labelsOfAMachine(places, engines), parts.print);
	while (!stop.aborted) {
		indexes.beginTick(runsRoot);
		let tick: ActivityOfATick = ACTIVITY_OF_A_TICK_THAT_FAILED;
		try {
			const repositories = repositoriesNow();
			for (const repository of memory.keys()) {
				if (!repositories.includes(repository)) {
					memory.delete(repository);
				}
			}
			const inventory = readRunsFolder(runsRoot, sayNotARun);
			const pending = runsToDrain(runsRoot, inventory.runs);
			const hosts = await hostsOfThisTick(parts, settings, repositories, writers, pending);
			const ready = repositoriesWithAWriter(repositories, hosts, failing, parts.print);
			sayUnservedRuns(pending, repositories, ready);
			sayTheDrain();
			makeSureOfTheLabels(ready, hosts);
			const admitted = hasSpace();
			const room = () => admitted && hasSpace();
			const result = watchTick(ready, hosts, memory, settings, parts.print, inventory, send, room);
			tick = result.activity;
			watch.probe?.(result.read, repositories);
			await watch.batches.afterTick(result.batches, room);
			upkeep.afterTheTick(ready, hosts, room);
			watch.cleanup.expire(inventory.runs, parts.now());
			watch.artifacts.afterTick(result.bases, hosts, room);
			sayTheDrain();
		} catch (error) {
			indexes.restrictTo([]);
			forgetUnpolledHeads(memory);
			parts.print(`The tick failed: ${messageOf(error)}`);
		}
		indexes.endTick();
		polls.reportThroughTick(memory);
		endOfTick();
		if (!stop.aborted) {
			await sleep.untilTheNextTick(tick, settings.tickMs, stop);
		}
	}
	polls.reportThroughTick();
}

export async function watchCommand(argv: readonly string[], outside: WatchParts, stop: AbortSignal): Promise<number> {
	const log = watchLogOf(outside.print, outside.now);
	const parts = { ...outside, print: log.print };
	const args = parseWatchArguments(argv);
	if (typeof args === "string") {
		parts.print(`${COMMAND_NAME}: ${args}\n${USAGE}`);
		return EXIT_WHEN_THE_ARGUMENTS_ARE_WRONG;
	}
	const places = limenPlacesOf(parts);
	const config = readMachineConfig(configPathOf(args.config, places), parts);
	if (typeof config === "string") {
		parts.print(`${COMMAND_NAME}: ${config}`);
		return EXIT_WHEN_THE_CONFIGURATION_REFUSES;
	}
	const missing = noBuilderApp(parts);
	if (missing !== undefined) {
		parts.print(`${COMMAND_NAME}: ${missing}`);
		return EXIT_WHEN_NO_BUILDER_APP_IS_STORED;
	}
	const here = { ...parts, runsFolder: config.runsFolder };
	const settings = settingsOf(config, args, here);
	const runsRoot = limenPlacesOf(here).runs;
	const lock = takeWatchLock(runsRoot);
	if (typeof lock === "string") {
		parts.print(`${COMMAND_NAME}: ${lock}`);
		const anotherWatchRuns = liveWatchOf(runsRoot) !== undefined;
		return anotherWatchRuns ? EXIT_WHEN_ANOTHER_WATCH_RUNS_ON_THE_RUNS : EXIT_WHEN_A_WATCH_HOLDS_THE_RUNS;
	}
	setWatchBuild(runsRoot, lock, undefined);
	const traces = langfuseOf(parts.environment, parts.print);
	const indexes = workIndexes(parts.print);
	const disposal = cleanup(runsRoot, settings.machine.machine, parts.print, stop);
	const closing = new AbortController();
	const signal = AbortSignal.any([stop, closing.signal]);
	const artifacts = artifactRefresh(parts.print, signal);
	const batches = landingBatches(settings, here, parts.print, signal, parts.verifyLanding);
	try {
		const commit = parts.fullBuild?.startsWith(parts.build) ? parts.fullBuild : undefined;
		parts.print(startLineOf(config, settings));
		const probe = parts.platform === "linux" ? probeUnderDrain(runsRoot, lock) : undefined;
		if (!probe) {
			endTheDrainAtTheStart(
				runsRoot,
				settings.machine.machine,
				parts.print,
				parts.platform === "darwin" ? here : undefined,
			);
		}
		setWatchBuild(runsRoot, lock, commit);
		await tickUntilStopped(
			here,
			{
				config,
				settings,
				probe,
				endOfTick: log.endOfTick,
				send: traces?.send,
				indexes,
				cleanup: disposal,
				artifacts,
				batches,
			},
			stop,
		);
		const live = localRunsHere(runsRoot).filter((local) => local.processAlive).length;
		parts.print(
			`${COMMAND_NAME} watch stopped after its tick. ${live} live run(s) go on. The next watch serves only configured repositories.`,
		);
		return 0;
	} finally {
		closing.abort();
		await batches.settled();
		await artifacts.settled();
		await disposal.settled();
		indexes.close();
		setWatchBuild(runsRoot, lock, undefined);
		lock.release();
		traces?.stop();
	}
}
