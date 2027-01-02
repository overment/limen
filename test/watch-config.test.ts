import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { bootTimeMs, WATCH_LOCK_FILE } from "../extension/watch-lock.ts";
import { readMachineConfig } from "../host/config.ts";
import { ENGINE_DEFAULTS } from "../host/engine.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE, PROPOSED_LIMITS, settingsOf, TICK_MS } from "../host/settings.ts";
import { watchCommand } from "../host/watch.ts";
import { sleepOrStop, stopOnSignals } from "../host/watch-wake.ts";
import { withoutItsTime } from "./log-lines.ts";
import { sourceFilesIn } from "./source-files.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, FAKE_MODEL, watchWorld } from "./watch-world.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const A_PROCESS_THAT_DOES_NOT_EXIST = 2_147_483_646;
const KNOWN =
	"repositories, pushOnEvents, taskOwnerIds, targetBranches, baseArtifacts, machine, places, limits, engine";
const A_DAY_MS = 86_400_000;

test("a wrong configuration file names its field, and limen watch exits with 4 before any call to GitHub", async () => {
	const cases: [string, string][] = [
		[
			JSON.stringify({ repositories: [ALPHA], limits: { leaseMs: 0 } }),
			'the field "limits.leaseMs" must be a whole number above 0',
		],
		[
			JSON.stringify({ repositories: [ALPHA], limits: { stallMs: 1.5 } }),
			'the field "limits.stallMs" must be a whole number above 0',
		],
		[
			JSON.stringify({ repositories: [ALPHA], limits: { mostRunMs: "60m" } }),
			'the field "limits.mostRunMs" must be a whole number above 0',
		],
		[JSON.stringify({ repositories: ALPHA }), 'the field "repositories" must be a list with at least one entry'],
		[JSON.stringify({ repositories: [ALPHA, "OCTO/alpha"] }), 'the field "repositories" names one entry two times'],
		[JSON.stringify({ repositories: ["alpha"] }), 'the field "repositories[0]" must be text of the form'],
		[
			JSON.stringify({ repositories: [ALPHA], machin: "m" }),
			`the field "machin" is not known; the known fields are ${KNOWN}`,
		],
		[JSON.stringify({ repositories: [ALPHA], limits: { tick: 5 } }), 'the field "limits.tick" is not known'],
		[JSON.stringify({ repositories: [ALPHA], places: ["mac", "a b"] }), 'the field "places[1]" must be text'],
		[
			JSON.stringify({ repositories: [ALPHA], engine: { model: "two words" } }),
			'the field "engine.model" must be text',
		],
		[JSON.stringify([ALPHA]), "the file must hold one JSON object"],
		[
			JSON.stringify({ repositories: [ALPHA], pushOnEvents: ["octo/alpha", "rook/beta"] }),
			'the field "pushOnEvents" names rook/beta, which the field "repositories" does not list',
		],
		[
			JSON.stringify({ repositories: [ALPHA], pushOnEvents: [] }),
			'the field "pushOnEvents" must be a list with at least one entry',
		],
		[JSON.stringify({ repositories: [ALPHA], pushOnEvents: ALPHA }), 'the field "pushOnEvents" must be a list'],
	];
	for (const [content, said] of cases) {
		const world = watchWorld([ALPHA]);
		world.afterEachTick.push(() => world.controller.abort());
		writeFileSync(world.configFile, content);
		assert.equal(await world.watch(), 4, content);
		assert.equal(world.lines.length, 1, world.lines.join("\n"));
		assert.ok(world.lines[0]?.startsWith(`limen: ${world.configFile}: ${said}`), `${content}\n${world.lines[0]}`);
		assert.deepEqual(world.calls, []);
	}
	const notJson = watchWorld([ALPHA]);
	writeFileSync(notJson.configFile, "{ repositories");
	assert.equal(await notJson.watch(), 4);
	assert.match(notJson.lines[0] ?? "", /^limen: .+config\.json is not JSON: /);
	const missing = watchWorld([ALPHA]);
	assert.equal(await missing.watch(), 4);
	assert.deepEqual(missing.lines, [`limen: The configuration file ${missing.configFile} does not exist.`]);
	assert.deepEqual([notJson.calls, missing.calls], [[], []]);
});

test("extension grants require unique names, absolute paths, hashes, listed repositories and known roles", () => {
	const path = join(tempFolderOfATest("limen-grants-"), "config.json");
	const grant = { name: "audit", path: "/opt/audit", repositories: [ALPHA], sha256: "a".repeat(64) };
	const invalid = [
		{ name: "../audit" },
		{ path: "audit" },
		{ sha256: "f".repeat(63) },
		{ repositories: [] },
		{ repositories: ["north/alpha"] },
		{ roles: [] },
		{ roles: ["builder", "builder"] },
		{ roles: ["landing"] },
		{ roles: [""] },
		{ other: true },
	];
	const cases = invalid.map((fields) => [{ ...grant, ...fields }]);
	for (const extensionGrants of [null, {}, [grant, { ...grant, name: "Audit" }], ...cases]) {
		writeFileSync(path, JSON.stringify({ repositories: [ALPHA], extensionGrants }));
		assert.equal(typeof readMachineConfig({ path }), "string", JSON.stringify(extensionGrants));
	}
	writeFileSync(
		path,
		JSON.stringify({ repositories: [ALPHA], extensionGrants: [grant] }).replace('"audit"', '"audit","name":"other"'),
	);
	assert.match(String(readMachineConfig({ path })), /duplicate JSON/);
});

test("trace projects reject ambiguous or unlisted names and unsafe slugs without quoting the input", () => {
	const path = join(tempFolderOfATest("trace-projects-"), "config.json");
	const secret = "sk-1234567890abcdefghij";
	const invalid = [null, 1, [], {}, "", "bad slug", "Upper", "a--b", "a/other", "a\n", "x".repeat(49), secret];
	for (const traceProjects of [
		null,
		[],
		{},
		{ alpha: "one" },
		{ [`${secret}/alpha`]: "one" },
		{ [ALPHA]: "one", [ALPHA.toUpperCase()]: "two" },
		...invalid.map((slug) => ({ [ALPHA]: slug })),
	]) {
		writeFileSync(path, JSON.stringify({ repositories: [ALPHA], traceProjects }));
		const error = readMachineConfig({ path });
		assert.equal(typeof error, "string");
		assert.match(String(error), /traceProjects/);
		assert.doesNotMatch(String(error).slice(path.length), /sk-|bad slug|Upper|a\/other|octo\/alpha/i);
	}
	const duplicate = `"${ALPHA}":"one","octo/\\u0061lpha":"two"`;
	writeFileSync(path, `{"repositories":["${ALPHA}"],"traceProjects":{${duplicate}}}`);
	assert.match(String(readMachineConfig({ path })), /traceProjects.*duplicate JSON keys/);
});

const BRIDGE_WHEN_NO_FIELD_NAMES_IT = { named: undefined, providers: ["pi-claude"] };

function readWithTheEngine(engine: object) {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: [ALPHA], engine }));
	return { file, config: readMachineConfig({ path: file }) };
}

test("the configuration names the path of the bridge and the providers that need it, each alone or both", () => {
	const machine = { hostName: "studio.local", platform: "darwin" };
	const bridgeOfTheFile = (engine: object) => {
		const { config } = readWithTheEngine(engine);
		assert.ok(typeof config !== "string", String(config));
		return settingsOf(config, { machine: undefined, places: undefined }, machine).bridge;
	};
	assert.deepEqual(bridgeOfTheFile({}), BRIDGE_WHEN_NO_FIELD_NAMES_IT);
	assert.deepEqual(bridgeOfTheFile({ model: "claude-fable-5-2" }), BRIDGE_WHEN_NO_FIELD_NAMES_IT);
	const path = "/opt/a folder/claude-bridge";
	assert.deepEqual(bridgeOfTheFile({ bridge: path }), { named: path, providers: ["pi-claude"] });
	const providers = ["claude-bridge", "pi-claude"];
	assert.deepEqual(bridgeOfTheFile({ bridgeProviders: providers }), { named: undefined, providers });
	assert.deepEqual(bridgeOfTheFile({ bridge: path, bridgeProviders: ["one"] }), { named: path, providers: ["one"] });
});

test("the read refuses a bridge path that is not absolute, and a wrong list of providers, and names the field", () => {
	const notAbsolute = 'the field "engine.bridge" must be an absolute path, which starts with "/"';
	const known = "provider, model, thinking, bridge, bridgeProviders, extensions";
	const cases: [object, string][] = [
		[{ bridge: "node_modules/pi-claude-bridge" }, notAbsolute],
		[{ bridge: "~/.pi/agent/npm/node_modules/pi-claude-bridge" }, notAbsolute],
		[{ bridge: ["/opt/bridge"] }, notAbsolute],
		[{ bridgeProviders: "pi-claude" }, 'the field "engine.bridgeProviders" must be a list with at least one entry'],
		[{ bridgeProviders: [] }, 'the field "engine.bridgeProviders" must be a list with at least one entry'],
		[{ bridgeProviders: ["pi-claude", "two words"] }, 'the field "engine.bridgeProviders[1]" must be text of the form'],
		[{ bridgePath: "/opt/bridge" }, `the field "engine.bridgePath" is not known; the known fields are ${known}.`],
	];
	for (const [engine, said] of cases) {
		const { file, config } = readWithTheEngine(engine);
		assert.ok(typeof config === "string" && config.startsWith(`${file}: ${said}`), String(config));
	}
});

const DEEP = { provider: "one", model: "large-model", thinking: "high" };

function readWithTheProfiles(engines: unknown, more: object = {}) {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: [ALPHA], engines, ...more }));
	return { file, config: readMachineConfig({ path: file }) };
}

test("the configuration names engine profiles beside the default engine, each with its own bridge and extensions", () => {
	const machine = { hostName: "studio.local", platform: "darwin" };
	const extensions = ["/opt/a folder/package-one", "/opt/package-two"];
	const quick = { provider: "two", model: "m", thinking: "off", bridge: "/opt/bridge", bridgeProviders: ["two"] };
	const { config } = readWithTheProfiles({ deep: { ...DEEP, extensions }, quick }, { engine: { model: "default" } });
	assert.ok(typeof config !== "string", String(config));
	const settings = settingsOf(config, { machine: undefined, places: undefined }, machine);
	assert.deepEqual(settings.engines, [
		{ name: "deep", model: DEEP, bridge: BRIDGE_WHEN_NO_FIELD_NAMES_IT, extensions },
		{
			name: "quick",
			model: { provider: "two", model: "m", thinking: "off" },
			bridge: { named: "/opt/bridge", providers: ["two"] },
		},
	]);
	assert.deepEqual(settings.machine.engines, ["deep", "quick"]);
	assert.deepEqual(settings.model, { ...ENGINE_DEFAULTS, model: "default" });
	assert.equal(settings.extensions, undefined);
	const standard = readWithTheEngine({ extensions }).config;
	assert.ok(typeof standard !== "string", String(standard));
	assert.deepEqual(settingsOf(standard, { machine: undefined, places: undefined }, machine).extensions, extensions);
});

test("the read refuses a profile with a wrong name, a missing or unknown field or a wrong list of extensions, and names the field", () => {
	const word = "must be text of the form ^\\S+$";
	const form = "and a name has the form ^[A-Za-z0-9_.-]+$";
	const cases: [unknown, string][] = [
		[[DEEP], 'the field "engines" must be an object'],
		[{ "two words": DEEP }, `the field "engines" names "two words", ${form}`],
		[{ "": DEEP }, `the field "engines" names "", ${form}`],
		[{ deep: DEEP, Deep: DEEP }, 'the field "engines" names Deep two times, and the case of a letter does not count'],
		[{ deep: "large-model" }, 'the field "engines.deep" must be an object'],
		[{ deep: { ...DEEP, provider: undefined } }, `the field "engines.deep.provider" ${word}`],
		[{ deep: { ...DEEP, model: "two words" } }, `the field "engines.deep.model" ${word}`],
		[{ deep: { ...DEEP, thinking: undefined } }, `the field "engines.deep.thinking" ${word}`],
		[{ deep: { ...DEEP, effort: "high" } }, 'the field "engines.deep.effort" is not known; the known fields are'],
		[{ deep: { ...DEEP, bridge: "bridge" } }, 'the field "engines.deep.bridge" must be an absolute path'],
		[{ deep: { ...DEEP, extensions: "/opt/one" } }, 'the field "engines.deep.extensions" must be a list'],
		[
			{ deep: { ...DEEP, extensions: ["one"] } },
			'the field "engines.deep.extensions[0]" must be text of the form ^\\/',
		],
	];
	for (const [engines, said] of cases) {
		const { file, config } = readWithTheProfiles(engines);
		assert.ok(typeof config === "string" && config.startsWith(`${file}: ${said}`), String(config));
	}
	const twice = join(tempFolderOfATest("limen-config-"), "config.json");
	const deep = JSON.stringify(DEEP);
	writeFileSync(twice, `{"repositories":["${ALPHA}"],"engines":{"deep":${deep},"deep":${deep}}}`);
	assert.match(String(readMachineConfig({ path: twice })), /engines must have no duplicate JSON keys/);
});

test("the read refuses an extension of an engine in a folder that a command of a run writes, because the engine runs it outside the sandbox", () => {
	const more = { writableFolders: ["/opt/lab"] };
	const inside = 'names /opt/lab/package, which is inside /opt/lab, a folder of the field "writableFolders"';
	const profile = readWithTheProfiles({ deep: { ...DEEP, extensions: ["/opt/lab/package"] } }, more);
	assert.ok(String(profile.config).includes(`the field "engines.deep.extensions" ${inside}`), String(profile.config));
	const standard = readWithTheProfiles({}, { ...more, engine: { extensions: ["/opt/lab/package"] } });
	assert.ok(String(standard.config).includes(`the field "engine.extensions" ${inside}`), String(standard.config));
	const outside = readWithTheProfiles({ deep: { ...DEEP, extensions: ["/opt/package"] } }, more);
	assert.ok(typeof outside.config !== "string", String(outside.config));
});

test("the configuration sets the machine, its places, the limits and the model; a flag of the machine wins over it; a value that it does not name keeps its constant", () => {
	const machine = { hostName: "studio.local", platform: "darwin" };
	const config = {
		file: "config.json",
		repositories: [ALPHA],
		machine: "m2",
		places: ["gpu"],
		limits: { tickMs: 5000, leaseMs: 60_000, mostRunsAtOneTime: 4 },
		engine: { model: "claude-fable-5-2" },
		sandbox: NO_SANDBOX,
	};
	const settings = settingsOf(config, { machine: undefined, places: undefined }, machine);
	assert.deepEqual(settings, {
		configFile: config.file,
		machine: { machine: "m2", places: ["gpu"], mostRunsAtOneTime: 4 },
		tickMs: 5000,
		limits: { ...PROPOSED_LIMITS, leaseMs: 60_000 },
		model: { provider: ENGINE_DEFAULTS.provider, model: "claude-fable-5-2", thinking: ENGINE_DEFAULTS.thinking },
		bridge: BRIDGE_WHEN_NO_FIELD_NAMES_IT,
		sandbox: {
			name: NO_SANDBOX,
			readOnly: [],
			writable: [],
			hidden: [],
			machServices: [],
			localSockets: [],
			commandVariables: {},
			why: "The configuration of this machine names none.",
		},
		pushOnEvents: [],
	});
	const onEvents = settingsOf({ ...config, pushOnEvents: [ALPHA] }, { machine: undefined, places: undefined }, machine);
	assert.deepEqual(onEvents.pushOnEvents, [ALPHA]);
	assert.deepEqual(settingsOf(config, { machine: "m3", places: ["mac"] }, machine).machine, {
		machine: "m3",
		places: ["mac"],
		mostRunsAtOneTime: 4,
	});
	const { sandbox, ...withNoFile } = settingsOf(undefined, { machine: undefined, places: undefined }, machine);
	assert.deepEqual(withNoFile, {
		machine: { machine: "studio", places: ["studio", "mac"], mostRunsAtOneTime: MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE },
		tickMs: TICK_MS,
		limits: PROPOSED_LIMITS,
		model: ENGINE_DEFAULTS,
		bridge: BRIDGE_WHEN_NO_FIELD_NAMES_IT,
		pushOnEvents: [],
	});
	assert.equal(sandbox.name, "sandbox-exec");
});

test("the time of a run has one home: stallMs 15 minutes and mostRunMs 60 minutes, and the configuration changes each", () => {
	assert.deepEqual([PROPOSED_LIMITS.stallMs, PROPOSED_LIMITS.mostRunMs], [900_000, 3_600_000]);
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const time = { stallMs: 120_000, mostRunMs: 1_800_000 };
	writeFileSync(file, JSON.stringify({ repositories: [ALPHA], limits: time }));
	const config = readMachineConfig({ path: file });
	assert.ok(typeof config === "object");
	const machine = { hostName: "studio.local", platform: "darwin" };
	assert.deepEqual(settingsOf(config, { machine: undefined, places: undefined }, machine).limits, {
		...PROPOSED_LIMITS,
		...time,
	});
});

test("one watch for one runs folder: a second watch ends at once with one line and exit code 0, so launchd does not start it again, and a lock of a process that is gone is taken over", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
	const beside: { lines: string[]; codes: Promise<number>[]; calls: number } = { lines: [], codes: [], calls: 0 };
	world.afterEachTick.push(() => {
		const parts = { ...world.parts, print: (line: string) => beside.lines.push(withoutItsTime(line)) };
		const before = world.calls.length;
		beside.codes.push(watchCommand([], parts, AbortSignal.abort()));
		beside.calls = world.calls.length - before;
		world.controller.abort();
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(await Promise.all(beside.codes), [0]);
	assert.deepEqual(beside.lines, [
		`limen: Another limen watch (process ${process.pid}) runs on ${world.runsRoot}, so this one does not start.`,
	]);
	assert.equal(beside.calls, 0);
	const lock = join(world.runsRoot, WATCH_LOCK_FILE);
	assert.equal(existsSync(lock), false, "the watch removes its lock when it ends");
	writeFileSync(lock, `${A_PROCESS_THAT_DOES_NOT_EXIST}\n`);
	const lines: string[] = [];
	const after = { ...world.parts, print: (line: string) => lines.push(withoutItsTime(line)) };
	assert.equal(await watchCommand([], after, AbortSignal.abort()), 0);
	assert.match(lines[0] ?? "", /^limen watch on studio: /);
	assert.equal(existsSync(lock), false);
});

test("with no LIMEN_RUNS_DIR the watch takes runsFolder of the configuration: the lock of the watch is there", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL, runsFolder: world.runsRoot });
	const environment = Object.fromEntries(
		Object.entries(world.parts.environment).filter(([name]) => name !== "LIMEN_RUNS_DIR"),
	);
	const parts = { ...world.parts, environment };
	const seen = { lock: false };
	world.afterEachTick.push(() => {
		seen.lock = existsSync(join(world.runsRoot, WATCH_LOCK_FILE));
		world.controller.abort();
	});
	assert.equal(await watchCommand([], parts, world.controller.signal), 0);
	assert.equal(seen.lock, true);
});

test("a lock of the watch from an earlier boot of the machine does not hold", () => {
	const { runsRoot } = watchWorld([ALPHA]);
	mkdirSync(runsRoot, { recursive: true });
	writeFileSync(join(runsRoot, WATCH_LOCK_FILE), `${process.ppid} ${bootTimeMs() - A_DAY_MS}\n`);
	const watch = takeWatchLock(runsRoot, process.pid);
	assert.ok(typeof watch === "object", String(watch));
	watch.release();
});

test("SIGINT or SIGTERM aborts the stop signal of the watch, and the sleep between ticks ends at once on a stop", async () => {
	for (const name of ["SIGINT", "SIGTERM"] as const) {
		const source = new EventEmitter();
		const stop = stopOnSignals(source);
		const endOfThisTest = new AbortController();
		const sleeping = sleepOrStop(3_600_000, AbortSignal.any([stop, endOfThisTest.signal]));
		try {
			assert.equal(stop.aborted, false);
			source.emit(name);
			assert.equal(stop.aborted, true, name);
		} finally {
			endOfThisTest.abort();
		}
		await sleeping;
	}
	await sleepOrStop(1);
	await sleepOrStop(3_600_000, AbortSignal.abort());
});

const NAMES_OF_WHERE_LIMEN_RAN = ["hidden-octo", "hidden-host", "hidden-repo"];
const GUARDED_FOLDERS = ["host", "github", "loop", "bin", "apps", "extension", "cli", "machine", "test"];
const THE_FILE_OF_THE_WORD_LIST = "test/watch-config.test.ts";

function withoutTheWordList(text: string): string {
	return NAMES_OF_WHERE_LIMEN_RAN.reduce((rest, name) => rest.replace(JSON.stringify(name), ""), text);
}

function namesOfWhereLimenRanIn(path: string, text: string): string[] {
	const scanned = path === THE_FILE_OF_THE_WORD_LIST ? withoutTheWordList(text) : text;
	return NAMES_OF_WHERE_LIMEN_RAN.filter((name) => scanned.includes(name));
}

test("no source file and no test file names a repository, a person or a machine that Limen ran on", () => {
	const found = sourceFilesIn(GUARDED_FOLDERS).flatMap((path) =>
		namesOfWhereLimenRanIn(path, readFileSync(join(root, path), "utf8")).map((name) => `${path}: ${name}`),
	);
	assert.deepEqual(found, []);
});

test("one such name in any test file fails the guard, also a second one in the file of the word list", () => {
	const theFileOfTheWordList = readFileSync(join(root, THE_FILE_OF_THE_WORD_LIST), "utf8");
	for (const name of NAMES_OF_WHERE_LIMEN_RAN) {
		const aLineWithTheName = `const RUN_FOLDER = "${name}";\n`;
		assert.ok(namesOfWhereLimenRanIn("test/any.test.ts", aLineWithTheName).includes(name), name);
		const withASecondUse = `${theFileOfTheWordList}${aLineWithTheName}`;
		assert.ok(namesOfWhereLimenRanIn(THE_FILE_OF_THE_WORD_LIST, withASecondUse).includes(name), name);
	}
});
