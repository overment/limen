import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { storeApp } from "../apps/config.ts";
import { readIssue } from "../github/read.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import type { EngineDefaults } from "../host/engine-config.ts";
import { messageOf } from "../host/error-facts.ts";
import { execOf } from "../host/exec.ts";
import { type Environment, limenPlacesOf } from "../host/limen-home.ts";
import { localRunsHere, sayEachNotARunOnce } from "../host/machine.ts";
import { noteWhatIsNew } from "../host/notes.ts";
import { settingsOf } from "../host/settings.ts";
import { decideAndAct, startWhileThereIsRoom } from "../host/tick.ts";
import type { Host } from "../host/tick-state.ts";
import { EXIT_WHEN_NO_BUILDER_APP_IS_STORED } from "../host/watch.ts";
import { hostOf, type WatchParts } from "../host/watch-hosts.ts";
import { locksOfThisTick, locksOnTheReads } from "../host/watch-reads.ts";
import { writerFor } from "../host/writer.ts";
import { memoryStore, testKey } from "./apps-fakes.ts";
import { BUILDER_OF_THE_WORLDS, TOKEN_OF_THE_BUILDER_OF_THE_WORLDS } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { FAKE_ENGINE, hostWorld, REPOSITORY } from "./host-world.ts";
import { pause } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const BUILDER_APP_OF_THE_WORLDS = { id: 4101, slug: "limen-builder-worlds", user: 4102 };
const OWNERS_WHERE_THE_APP_IS_INSTALLED = ["octo", "rook"];
const AN_END_AFTER_EACH_TEST = "2100-01-01T00:00:00Z";
const keyOfTheWorlds = testKey();
const appsApiOfTheWorlds = await fakeGitHubOfThisFile();
appsApiOfTheWorlds.installations.push(
	...OWNERS_WHERE_THE_APP_IS_INSTALLED.map((login, index) => ({ id: 41 + index, login })),
);
appsApiOfTheWorlds.users.set(BUILDER_OF_THE_WORLDS.login, BUILDER_APP_OF_THE_WORLDS.user);
appsApiOfTheWorlds.jwtChecks = [{ appId: BUILDER_APP_OF_THE_WORLDS.id, publicKeyPem: keyOfTheWorlds.publicKeyPem }];
appsApiOfTheWorlds.issueToken = () => ({
	token: TOKEN_OF_THE_BUILDER_OF_THE_WORLDS,
	expiresAt: AN_END_AFTER_EACH_TEST,
});
export const LONGEST_COMMAND_RUN_IN_A_TEST_MS = 150_000;
const EXIT_WHEN_THE_FIRST_TICK_FAILS = 1;
const FAKE_ENGINE_MODEL = { provider: "fake", model: "fake-model", thinking: "off" };

type OneIssue = {
	readonly repository: string;
	readonly issue: number;
	readonly machine?: string;
	readonly engine?: EngineDefaults;
	readonly pushOnEvents?: boolean;
};

function endsAfter(limitMs: number, sleep: WatchParts["sleep"]): WatchParts["sleep"] {
	const end = Date.now() + limitMs;
	return async (ms) => {
		if (Date.now() > end) {
			throw new Error(`The command ran longer than ${limitMs / 1000} s, so the test ends its loop.`);
		}
		await sleep(ms);
	};
}

export function filesUnder(folder: string): string[] {
	if (!existsSync(folder)) {
		return [];
	}
	return readdirSync(folder, { recursive: true, encoding: "utf8" })
		.map((name) => join(folder, name))
		.filter((path) => statSync(path).isFile());
}

export const EMAIL_OF_THE_BUILDER_OF_THE_WORLDS = `${BUILDER_APP_OF_THE_WORLDS.user}+${BUILDER_OF_THE_WORLDS.login}@users.noreply.github.com`;

export function theBuilderAppIn(home: string, environment: Environment = {}): Pick<WatchParts, "store" | "api"> {
	const { id, slug } = BUILDER_APP_OF_THE_WORLDS;
	storeApp(limenPlacesOf({ home, environment }).appsFile, { role: "builder", id, slug, name: slug });
	const store = memoryStore();
	store.put(slug, keyOfTheWorlds.privateKeyPem);
	return { store: () => store, api: appsApiOfTheWorlds.url };
}

function tickOfOneIssue(
	host: Host,
	issue: number,
	settings: ReturnType<typeof settingsOf>,
	print: (line: string) => void,
) {
	try {
		const locks = locksOnTheReads(host, locksOfThisTick(host));
		const read = locks.on(readIssue(host.gh, host.repository, issue, host.markAuthor, locks.holds(issue)));
		const say = (_state: unknown, _action: unknown, line: string) => print(line);
		const runsHere = localRunsHere(host.runsRoot, sayEachNotARunOnce(print));
		const issues = new Map([[issue, read]]);
		noteWhatIsNew(host, runsHere, issues, print);
		const { starts } = decideAndAct({ host, order: 0, runsHere }, issues, settings, say);
		startWhileThereIsRoom(starts, settings, say);
		return true;
	} catch (error) {
		print(`The tick failed: ${messageOf(error)}`);
		return false;
	}
}

const localRunsOf = (host: Host, issue: number) =>
	localRunsHere(host.runsRoot).filter(({ facts }) => facts.repository === host.repository && facts.issue === issue);

export async function runOneIssue(
	parts: WatchParts,
	{ repository, issue, machine, engine, pushOnEvents }: OneIssue,
): Promise<number> {
	mkdirSync(limenPlacesOf(parts).runs, { recursive: true });
	const writer = await writerFor(parts, [repository]);
	if (typeof writer === "string") {
		parts.print(`${COMMAND_NAME}: ${writer}`);
		return EXIT_WHEN_NO_BUILDER_APP_IS_STORED;
	}
	parts.print(writer.startLineIn(repository));
	const onEvents = pushOnEvents ? { pushOnEvents: [repository] } : {};
	const config = { file: "", repositories: [repository], ...onEvents, limits: {}, engine: engine ?? {} };
	const settings = settingsOf(config, { machine, places: undefined }, parts);
	const host = hostOf({ ...parts, memory: new Map() }, repository, settings, writer);
	if (!tickOfOneIssue(host, issue, settings, parts.print)) {
		return EXIT_WHEN_THE_FIRST_TICK_FAILS;
	}
	while (localRunsOf(host, issue).length > 0) {
		await parts.sleep(settings.tickMs);
		const notRenewed = await writer.renew();
		if (notRenewed) {
			parts.print(`${notRenewed} This tick is skipped, and the next tick tries again.`);
			continue;
		}
		tickOfOneIssue(host, issue, settings, parts.print);
	}
	parts.print(`This machine holds no local run of ${repository}#${issue}.`);
	return 0;
}

export function commandWorld(behavior = "commit-and-finish", labels = ["run:mac"], pushOnEvents = false) {
	const world = hostWorld();
	world.github.tokenRequired = true;
	world.github.writer = BUILDER_OF_THE_WORLDS;
	world.github.addIssue({ number: 7, title: "Add hello.txt", body: "Add the file hello.txt.", labels });
	const globalGitConfig = join(world.base, "global.gitconfig");
	writeFileSync(globalGitConfig, "[user]\n\tname = Host Owner\n\temail = host-owner@example.com\n");
	const git = execOf("git");
	const lines: string[] = [];
	const onLine: ((line: string) => void)[] = [];
	const home = tempFolderOfATest("limen-home-");
	const parts: WatchParts = {
		gh: world.github.exec,
		git: (call) => git({ ...call, environment: { GIT_CONFIG_GLOBAL: globalGitConfig, ...call.environment } }),
		environment: {
			PATH: process.env.PATH,
			LIMEN_RUNS_DIR: world.runsRoot,
			LIMEN_ENGINE_BINARY: FAKE_ENGINE,
			LIMEN_FAKE_ENGINE: behavior,
		},
		...theBuilderAppIn(home),
		print: (line) => {
			lines.push(line);
			for (const listener of onLine) {
				listener(line);
			}
		},
		sleep: async (ms) => {
			await pause(ms);
		},
		now: () => Date.now(),
		hostName: "studio.local",
		build: "b0b0b0b",
		platform: "darwin",
		home,
		tickMs: 50,
		cloneUrl: () => world.bare,
	};
	const run = (more: Partial<WatchParts> = {}) =>
		runOneIssue(
			{ ...parts, ...more, sleep: endsAfter(LONGEST_COMMAND_RUN_IN_A_TEST_MS, more.sleep ?? parts.sleep) },
			{ repository: REPOSITORY, issue: 7, engine: FAKE_ENGINE_MODEL, pushOnEvents },
		);
	return { world, lines, onLine, parts, run };
}
