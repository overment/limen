import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { storeApp } from "../apps/config.ts";
import type { LimenParts } from "../bin/parts.ts";
import type { Answer, Call, Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import type { FakeGitHub } from "./apps-fake-github.ts";
import { memoryStore, type TestKey, testKey } from "./apps-fakes.ts";
import { okText } from "./fake-gh.ts";
import { limenWorld } from "./limen-world.ts";
import { addRepository, type FakeRepository, fakeRepository, type MachineGh, machineGh } from "./machine-gh.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const BUILDER = { role: "builder", id: 5101, slug: "limen-builder-octo", name: "limen-builder-octo" } as const;
const REVIEWER = {
	role: "reviewer",
	id: 5202,
	slug: "limen-reviewer-octo",
	name: "limen-reviewer-octo",
} as const;
const KEYS: { readonly builder: TestKey; readonly reviewer: TestKey } = {
	builder: testKey(),
	reviewer: testKey(),
};

type WorldOptions = {
	readonly columns?: number;
	readonly config?: Record<string, unknown> | undefined;
	readonly apps?: readonly ("builder" | "reviewer")[];
	readonly repositories?: readonly FakeRepository[];
};

function resetFakeApi(github: FakeGitHub) {
	github.requests.length = 0;
	github.appInstallations.length = 0;
	github.installations.length = 0;
	github.tokenRequests.length = 0;
	github.jwtChecks = [
		{ appId: BUILDER.id, publicKeyPem: KEYS.builder.publicKeyPem },
		{ appId: REVIEWER.id, publicKeyPem: KEYS.reviewer.publicKeyPem },
	];
}

export function installBoth(github: FakeGitHub, login: string, repositories: readonly string[]) {
	github.appInstallations.push(
		{ appId: BUILDER.id, id: 777, login, type: "User", repositories },
		{ appId: REVIEWER.id, id: 778, login, type: "User", repositories },
	);
}

type ProgramAnswer = Answer | ((call: Call) => Answer);

const DEFAULT_ANSWERS: Readonly<Record<string, ProgramAnswer>> = {
	git: okText("git version 2.50.1\n"),
	pi: okText("1.5.0\n"),
	"/usr/bin/sandbox-exec": okText(),
	"/usr/bin/env": okText("v24.1.0\n"),
	"/bin/df": okText(
		"Filesystem   512-blocks       Used  Available Capacity  Mounted on\n/dev/disk3s5 3896910480 2706905504 1116517488    71%    /System/Volumes/Data\n",
	),
};

export function machineWorld(github: FakeGitHub, options: WorldOptions = {}) {
	resetFakeApi(github);
	const home = tempFolderOfATest("limen-machine-");
	const places = limenPlacesOf({ home, environment: {} });
	const { configFile, appsFile } = places;
	const configDir = dirname(configFile);
	mkdirSync(configDir, { recursive: true });
	if (options.config !== undefined) {
		writeFileSync(configFile, `${JSON.stringify(options.config, null, "\t")}\n`);
	}
	const store = memoryStore();
	for (const app of [BUILDER, REVIEWER].filter((each) =>
		(options.apps ?? ["builder", "reviewer"]).includes(each.role),
	)) {
		storeApp(appsFile, app);
		store.put(app.name, KEYS[app.role].privateKeyPem);
	}
	const gh: MachineGh = machineGh();
	for (const repository of options.repositories ?? []) {
		addRepository(gh, repository);
	}
	const answers: Record<string, ProgramAnswer> = { ...DEFAULT_ANSWERS };
	const calls: { readonly binary: string; readonly call: Call }[] = [];
	const program =
		(binary: string): Exec =>
		(call) => {
			calls.push({ binary, call });
			if (binary === "gh") {
				return gh.exec(call);
			}
			const answer = answers[binary] ?? { status: 127, stdout: "", stderr: `spawnSync ${binary} ENOENT` };
			return typeof answer === "function" ? answer(call) : answer;
		};
	const script = scriptedTerminal({ columns: options.columns ?? 80 });
	const base = limenWorld();
	const copy = join(home, "app");
	mkdirSync(copy);
	const parts: LimenParts = {
		...base.parts,
		terminal: script.terminal,
		watch: {
			...base.parts.watch,
			environment: { PATH: join(home, ".local", "bin") },
			store: () => store,
			api: github.url,
			hostName: "studio.local",
			build: "b0b0b0b",
			platform: "darwin",
			home,
		},
		machine: { nodeVersion: "24.1.0", nodePath: "/usr/local/bin/node", engines: ">=24", program },
		package: { ...base.parts.package, folder: copy },
	};
	return { script, parts, gh, answers, calls, home, places, configFile, store, copy };
}

export const repository = fakeRepository;
