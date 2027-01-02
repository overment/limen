import childProcess from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { after, mock } from "node:test";
import type { SecretStore } from "../apps/file-store.ts";
import { labelsOfAMachine } from "../github/names.ts";
import type { Call, Exec } from "../host/exec.ts";
import { execOf } from "../host/exec.ts";
import type { Batch, Verification } from "../host/landing-check.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { localRunsHere } from "../host/machine.ts";
import { processAlive, stopProcessTree } from "../host/process.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { watchCommand } from "../host/watch.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import { LONGEST_COMMAND_RUN_IN_A_TEST_MS, theBuilderAppIn } from "./command-world.ts";
import {
	apiPathOf,
	BUILDER_OF_THE_WORLDS,
	branchHead,
	type FakeGitHub,
	fakeGitHub,
	fieldOf,
	secondsOnly,
	valueAfter,
} from "./fake-gh.ts";
import { FAKE_ENGINE, folderIn } from "./host-world.ts";
import { withoutItsTime } from "./log-lines.ts";
import { copyOfRemoteWithFirstCommit } from "./repository-templates.ts";
import { insideTheSandboxOfARun } from "./sandbox-skip.ts";
import { pause } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export const ALPHA = "octo/alpha";
export const BETA = "rook/beta";
export const FAKE_MODEL = { provider: "fake", model: "fake-model", thinking: "off" };
export const TIMES_LONGER_THAN_A_TEST = {
	renewMs: 3_600_000,
	leaseMs: 7_200_000,
	stallMs: 7_200_000,
	mostRunMs: 7_200_000,
};
const TICK_OF_THE_TEST_CLOCK_MS = 15_000;
const RUNS_FOLDER_OF_THE_WORLD = "runs";
export const LIMITS_WITH_A_RETRY_AT_ONCE = { ...PROPOSED_LIMITS, retryBackoffMs: [] };
export const COLOR_OF_A_LABEL_THAT_A_PERSON_CHOSE = "0e8a16";

type WatchRepository = { readonly name: string; readonly bare: string; readonly github: FakeGitHub };
type Tick = {
	readonly number: number;
	readonly calls: readonly Call[];
	readonly gitCalls: readonly Call[];
	readonly stop: AbortSignal | undefined;
	readonly sleepMs: number;
	readonly clockMs: number;
};

const REPOSITORY_IN_A_PATH = /^repos\/([^/]+\/[^/?]+)/;

function repositoryOf(call: Call): string | undefined {
	if (apiPathOf(call.argv) === "graphql") {
		return `${fieldOf(call.argv, "owner", call.stdin)}/${fieldOf(call.argv, "name", call.stdin)}`;
	}
	return valueAfter(call.argv, "--repo") ?? REPOSITORY_IN_A_PATH.exec(apiPathOf(call.argv) ?? "")?.[1];
}

export function theLabelsOfTheMachineExistIn(github: FakeGitHub, places: readonly string[]): void {
	for (const label of labelsOfAMachine(places)) {
		github.labels.set(label, COLOR_OF_A_LABEL_THAT_A_PERSON_CHOSE);
	}
}

export function stopTheLiveEnginesIn(runsRoot: string): void {
	for (const local of localRunsHere(runsRoot).filter((each) => processAlive(each.facts.pid))) {
		stopProcessTree(local.facts.pid, "SIGKILL");
	}
}

export const minutesAgo = (minutes: number) => secondsOnly(Date.now() - minutes * 60_000);

function repositoriesIn(base: string, names: readonly string[]): WatchRepository[] {
	return names.map((name) => {
		const bare = join(base, `${name.replace("/", "-")}.git`);
		copyOfRemoteWithFirstCommit(bare);
		const github = fakeGitHub(name, bare);
		github.pollNamesTheBases = true;
		github.previewTree = () => "a".repeat(40);
		github.mergeIntoBase = (pull) => {
			pull.mergeCommit = branchHead(bare, pull.base) ?? "";
		};
		github.tokenRequired = true;
		github.writer = BUILDER_OF_THE_WORLDS;
		return { name, bare, github };
	});
}

const githubIn =
	(repositories: readonly WatchRepository[]) =>
	(name: string): FakeGitHub => {
		const found = repositories.find((each) => each.name === name);
		if (!found) {
			throw new Error(`The world has no repository ${name}.`);
		}
		return found.github;
	};

function routedTo(repositories: readonly WatchRepository[], calls: Call[]): Exec {
	return (call) => {
		calls.push(call);
		const named = repositoryOf(call);
		const github = repositories.find((each) => each.name === named)?.github ?? repositories[0]?.github;
		return github ? github.exec(call) : { status: 1, stdout: "", stderr: "no fake GitHub\n" };
	};
}

type WatchChoices = {
	readonly realPauseMs?: number;
	readonly store?: SecretStore;
	readonly api?: string;
	readonly retryAtOnce?: boolean;
};

const recordedIn =
	(calls: Call[], exec: Exec): Exec =>
	(call) => {
		calls.push(call);
		return exec(call);
	};

export function watchProcessTableInSandbox() {
	if (process.platform !== "darwin" || !insideTheSandboxOfARun(process.env) || "mock" in childProcess.spawnSync) {
		return;
	}
	const { spawnSync } = childProcess;
	const listing = mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
		if (args[0] !== "/usr/sbin/lsof" || !args[1]?.includes("-F0pcn")) {
			return spawnSync(...args);
		}
		const stdout = Buffer.from(`p${process.pid}\0cnode\0n${process.cwd()}\0\n`);
		return { status: 0, stdout };
	});
	syncBuiltinESMExports();
	after(() => {
		listing.mock.restore();
		syncBuiltinESMExports();
	});
}

function watchFolder() {
	watchProcessTableInSandbox();
	return tempFolderOfATest("limen-watch-", (folder) => stopTheLiveEnginesIn(join(folder, RUNS_FOLDER_OF_THE_WORLD)));
}

export const pass = ({ heads }: Batch): Verification => ({
	passed: true,
	trees: Object.fromEntries(heads.map(({ pullRequest }) => [pullRequest, "a".repeat(40)])),
	included: heads.map(({ pullRequest }) => pullRequest),
	conflicts: [],
});

export function watchWorld(names: readonly string[], choices: WatchChoices = {}) {
	const { store, api } = choices;
	const base = watchFolder();
	const runsRoot = join(base, RUNS_FOLDER_OF_THE_WORLD);
	const repositories = repositoriesIn(base, names);
	const githubOf = githubIn(repositories);
	const calls: Call[] = [];
	const exec = routedTo(repositories, calls);
	const gitCalls: Call[] = [];
	const home = tempFolderOfATest("limen-watch-home-");
	const configFile = limenPlacesOf({ home, environment: {} }).configFile;
	mkdirSync(dirname(configFile), { recursive: true });
	const lines: string[] = [];
	const controller = new AbortController();
	const ticks: Tick[] = [];
	const afterEachTick: ((tick: Tick) => void)[] = [];
	const startedAt = Date.now();
	const end = startedAt + LONGEST_COMMAND_RUN_IN_A_TEST_MS;
	let offset = 0;
	let counted = 0;
	let gitCounted = 0;
	const parts: WatchParts = {
		gh: exec,
		verifyLanding: async (_, batch) => pass(batch),
		git: recordedIn(gitCalls, execOf("git")),
		environment: { PATH: process.env.PATH, LIMEN_RUNS_DIR: runsRoot, LIMEN_ENGINE_BINARY: FAKE_ENGINE },
		...theBuilderAppIn(home),
		...(store && api ? { store: () => store, api } : {}),
		print: (line) => lines.push(withoutItsTime(line)),
		sleep: async (ms, stop) => {
			const sinceTheTickBefore = { calls: calls.slice(counted), gitCalls: gitCalls.slice(gitCounted) };
			const tick = { number: ticks.length + 1, ...sinceTheTickBefore, stop, sleepMs: ms, clockMs: offset };
			counted = calls.length;
			gitCounted = gitCalls.length;
			ticks.push(tick);
			offset += ms;
			for (const each of afterEachTick) {
				each(tick);
			}
			if (Date.now() > end) {
				lines.push("The test ends the watch: it ran too long.");
				controller.abort();
			}
			await pause(choices.realPauseMs ?? 0);
		},
		now: () => startedAt + offset,
		hostName: "studio.local",
		build: "b0b0b0b",
		platform: "darwin",
		home,
		tickMs: TICK_OF_THE_TEST_CLOCK_MS,
		...(choices.retryAtOnce ? { limits: LIMITS_WITH_A_RETRY_AT_ONCE } : {}),
		cloneUrl: (name) => repositories.find((each) => each.name === name)?.bare ?? "",
	};
	for (const each of repositories) {
		each.github.now = parts.now;
	}
	const writeConfig = (content: unknown) => writeFileSync(configFile, JSON.stringify(content));
	const watch = (argv: readonly string[] = []) => watchCommand(argv, parts, controller.signal);
	const folderOf = (run: string, repository = ALPHA) => folderIn(runsRoot, run, repository);
	return {
		runsRoot,
		folderOf,
		repositories,
		githubOf,
		calls,
		lines,
		parts,
		controller,
		ticks,
		afterEachTick,
		configFile,
		writeConfig,
		watch,
		localRun: (run: string, repository = ALPHA) =>
			JSON.parse(readFileSync(join(folderOf(run, repository).record, "local.json"), "utf8")),
	};
}
