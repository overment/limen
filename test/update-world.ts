import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { storeApp } from "../apps/config.ts";
import type { LimenParts } from "../bin/parts.ts";
import { type Answer, type Call, type Exec, execOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import type { FakeGitHub } from "./apps-fake-github.ts";
import { memoryStore, testKey } from "./apps-fakes.ts";
import { limenWorld } from "./limen-world.ts";
import { commitFiles, gitIn } from "./project-repository.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const WHAT_THE_WATCH_OF_A_COPY_LOADS = [
	"apps",
	"bin",
	"cli",
	"extension",
	"github",
	"host",
	"loop",
	"machine",
	"prompts",
	"templates",
	"package.json",
];
const BUILDER = { role: "builder", id: 5101, slug: "limen-builder-octo", name: "limen-builder-octo" } as const;
const KEY_OF_THE_BUILDER = testKey();

export const VERSION_OF_THE_OLDER_COMMIT = "0.9.0";
export const GOOD_CONFIG = { repositories: ["octo/alpha"] };
export const INSTALLATION_OF_THE_BUILDER = 777;

export type RemoteOfLimen = { readonly bare: string; readonly older: string; readonly newer: string };

export function remoteWithAnOlderAndThisLimen(): RemoteOfLimen {
	const base = tempFolderOfATest("limen-update-remote-");
	const bare = join(base, "limen.git");
	const seed = join(base, "seed");
	gitIn(base, "init", "-q", "--bare", "--initial-branch=main", bare);
	gitIn(base, "init", "-q", "--initial-branch=main", seed);
	gitIn(seed, "remote", "add", "origin", bare);
	const manifestOfTheOlder = `${JSON.stringify({ version: VERSION_OF_THE_OLDER_COMMIT })}\n`;
	const older = commitFiles(seed, { "package.json": manifestOfTheOlder }, "An older Limen");
	for (const name of WHAT_THE_WATCH_OF_A_COPY_LOADS) {
		cpSync(join(root, name), join(seed, name), { recursive: true });
	}
	const newer = commitFiles(seed, {}, "This Limen");
	gitIn(seed, "push", "-q", "origin", "main");
	return { bare, older, newer };
}

type WorldOptions = {
	readonly at: "older" | "newer";
	readonly config?: unknown;
	readonly builderApp?: boolean;
	readonly github?: FakeGitHub;
	readonly gitFor?: (call: Call) => Call;
	readonly platform?: "darwin" | "linux";
};

type ProgramCall = { readonly binary: string; readonly call: Call };
type Hooks = { service: (call: ProgramCall) => Answer; onSleep: (ms: number) => void };

const PROGRAMS_OF_A_SERVICE = ["launchctl", "systemctl"];
const START_OF_THE_CLOCK = Date.parse("2026-12-11T12:00:00Z");
export const UID_OF_THE_WORLD = 501;

const noServiceInThisTest = ({ binary, call }: ProgramCall): Answer => {
	throw new Error(`no service program starts in this test: ${binary} ${call.argv.join(" ")}`);
};

function theBuilderIsStored(appsFile: string, github: FakeGitHub | undefined) {
	storeApp(appsFile, BUILDER);
	const store = memoryStore();
	store.put(BUILDER.name, KEY_OF_THE_BUILDER.privateKeyPem);
	if (github !== undefined) {
		github.requests.length = 0;
		github.tokenRequests.length = 0;
		github.installations.length = 0;
		github.jwtChecks = [{ appId: BUILDER.id, publicKeyPem: KEY_OF_THE_BUILDER.publicKeyPem }];
	}
	return store;
}

export function updateWorld(remote: RemoteOfLimen, options: WorldOptions) {
	const base = limenWorld();
	const home = tempFolderOfATest("limen-update-home-");
	const copy = join(home, "app");
	gitIn(home, "clone", "-q", remote.bare, copy);
	gitIn(copy, "reset", "-q", "--hard", remote[options.at]);
	const environment = {
		HOME: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		LIMEN_CONFIG: join(home, ".config", "limen", "config.json"),
		LIMEN_RUNS_DIR: join(home, "runs"),
	};
	const places = limenPlacesOf({ home, environment });
	mkdirSync(dirname(places.configFile), { recursive: true });
	if (options.config !== undefined) {
		writeFileSync(places.configFile, `${JSON.stringify(options.config, null, "\t")}\n`);
	}
	const store = options.builderApp ? theBuilderIsStored(places.appsFile, options.github) : memoryStore();
	const calls: ProgramCall[] = [];
	const hooks: Hooks = { service: noServiceInThisTest, onSleep: () => undefined };
	const interrupt = new AbortController();
	let clock = START_OF_THE_CLOCK;
	const sleep = (ms: number) => {
		clock += ms;
		hooks.onSleep(ms);
		return Promise.resolve();
	};
	const program = (binary: string): Exec => {
		const real = execOf(binary);
		return (call) => {
			calls.push({ binary, call });
			if (PROGRAMS_OF_A_SERVICE.includes(binary)) {
				return hooks.service({ binary, call });
			}
			return real(binary === "git" && options.gitFor !== undefined ? options.gitFor(call) : call);
		};
	};
	const tempFolder = tempFolderOfATest("limen-update-temp-");
	const version: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
	const parts: LimenParts = {
		...base.parts,
		watch: {
			...base.parts.watch,
			environment,
			home,
			store: () => store,
			api: options.github?.url ?? "",
			platform: options.platform ?? "darwin",
			now: () => clock,
			sleep,
		},
		stopSignal: () => interrupt.signal,
		uid: UID_OF_THE_WORLD,
		machine: { nodeVersion: process.versions.node, nodePath: process.execPath, engines: ">=24", program },
		package: { version: "1.0.0-test", engines: ">=24", folder: copy },
		tempFolder,
	};
	const versionOfThisLimen = String(version);
	return { script: base.script, parts, calls, home, copy, places, tempFolder, versionOfThisLimen, hooks, interrupt };
}

export const PUBLIC_REPOSITORY = "publisher/limen";
export const PUBLIC_URL = `https://github.com/${PUBLIC_REPOSITORY}.git`;
export const PROJECT_SECRET = "ghs_FAKE-PRIVATE-PROJECT";

export function publicSource(world: ReturnType<typeof updateWorld>, remote: RemoteOfLimen) {
	gitIn(world.copy, "remote", "set-url", "origin", PUBLIC_URL);
	storeApp(world.places.appsFile, { role: "reviewer", id: 5102, slug: "private-review", name: "private-review" });
	const { parts } = world;
	const environment = {
		...parts.watch.environment,
		PATH: process.env.PATH,
		GH_TOKEN: PROJECT_SECRET,
		GIT_ASKPASS: "fake-askpass",
	};
	const transfers: Call[] = [];
	const output: Answer[] = [];
	const program =
		(binary: string): Exec =>
		(call) => {
			let local = call;
			if (binary === "git" && call.argv.includes("fetch")) {
				if (call.cwd !== world.copy) {
					transfers.push(call);
				}
				const argv = call.argv.map((word) => (word === PUBLIC_URL ? remote.bare : word));
				local = { ...call, argv, environment: { ...call.environment, GIT_ALLOW_PROTOCOL: "file" } };
			}
			const answer = parts.machine.program(binary)(local);
			output.push(answer);
			return answer;
		};
	const machine = { ...parts.machine, program };
	return { transfers, output, parts: { ...parts, machine, watch: { ...parts.watch, environment } } };
}

export function stateOfTheCheckout(copy: string): Readonly<Record<string, string>> {
	return {
		head: gitIn(copy, "rev-parse", "HEAD"),
		branch: gitIn(copy, "rev-parse", "--abbrev-ref", "HEAD"),
		status: gitIn(copy, "status", "--porcelain", "--ignored"),
		worktrees: gitIn(copy, "worktree", "list"),
		index: readFileSync(join(copy, ".git", "index")).toString("base64"),
	};
}
