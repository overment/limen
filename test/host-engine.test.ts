import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type Bridge,
	bridgeOf,
	ENGINE_DEFAULTS,
	type EngineChoice,
	EXTENSION_OF_THIS_PACKAGE,
	engineArgv,
	engineEnvironment,
	findBridge,
	startEngine,
} from "../host/engine.ts";
import { processAlive, stopProcessTree } from "../host/process.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { FAKE_ENGINE } from "./host-world.ts";
import { TEST_THAT_STARTS_PROCESSES, until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const BRIDGE_FOLDER = tempFolderOfATest("limen-bridge-");
const NO_BRIDGE: Bridge = { path: undefined, providers: ["pi-claude"] };

const choice = (fields: Partial<EngineChoice> = {}): EngineChoice => ({
	binary: FAKE_ENGINE,
	...ENGINE_DEFAULTS,
	bridge: { path: BRIDGE_FOLDER, providers: ["pi-claude"] },
	environment: { PATH: process.env.PATH, LIMEN_ATTENDED: "1" },
	...fields,
});

function runFolder() {
	const { folder } = createRunFolder(tempFolderOfATest("limen-engine-"), "alpha-7-builder-1");
	mkdirSync(folder.code);
	return { folder, role: "builder", name: "octo/alpha#7 builder" } as const;
}

test("the engine is Pi in JSON mode with no project trust, only the instructions of the run, and only the extension of this package and the bridge", () => {
	const start = runFolder();
	const record = start.folder.record;
	assert.deepEqual(engineArgv(choice(), start), [
		"--mode",
		"json",
		"--no-approve",
		"--no-extensions",
		"--no-skills",
		"--no-prompt-templates",
		"--no-context-files",
		"--append-system-prompt",
		join(start.folder.work, "AGENTS.override.md"),
		"-e",
		EXTENSION_OF_THIS_PACKAGE,
		"-e",
		BRIDGE_FOLDER,
		"--session-dir",
		join(record, "session"),
		"--name",
		"octo/alpha#7 builder",
		"--provider",
		"pi-claude",
		"--model",
		"claude-opus-5-5",
		"--thinking",
		"high",
		`@${join(record, "task.md")}`,
	]);
	assert.deepEqual(ENGINE_DEFAULTS, { provider: "pi-claude", model: "claude-opus-5-5", thinking: "high" });
});

test("the bridge is named only for the pi-claude provider, and that provider without the bridge stops the start", () => {
	const start = runFolder();
	const other = engineArgv(choice({ provider: "openai", bridge: NO_BRIDGE }), start);
	assert.equal(other.filter((part) => part === "-e").length, 1);
	assert.throws(() => engineArgv(choice({ bridge: NO_BRIDGE }), start), /needs the package pi-claude-bridge/);
	assert.equal(findBridge(tempFolderOfATest("limen-home-")), undefined);
});

const homeWithAFoundBridge = () => {
	const home = tempFolderOfATest("limen-home-");
	const found = join(home, ".pi", "agent", "npm", "node_modules", "@scope", "pi-claude-bridge");
	mkdirSync(found, { recursive: true });
	return { home, found };
};

test("a bridge path that the configuration names is the bridge, and no search runs", () => {
	const { home, found } = homeWithAFoundBridge();
	const providers = ["pi-claude"];
	assert.deepEqual(bridgeOf({ named: undefined, providers }, home), { path: found, providers });
	assert.deepEqual(bridgeOf({ named: BRIDGE_FOLDER, providers }, home), { path: BRIDGE_FOLDER, providers });
	const gone = join(BRIDGE_FOLDER, "gone");
	const named = bridgeOf({ named: gone, providers }, home);
	assert.equal(named.path, gone);
	assert.throws(() => engineArgv(choice({ bridge: named }), runFolder()), {
		message: `The provider pi-claude needs the bridge, and its path ${gone} does not exist.`,
	});
});

test("the providers that the configuration names need the bridge, and then pi-claude does not", () => {
	const start = runFolder();
	const bridge: Bridge = { path: BRIDGE_FOLDER, providers: ["claude-bridge", "other"] };
	const bridgesOf = (provider: string) =>
		engineArgv(choice({ provider, bridge }), start).filter((part) => part === BRIDGE_FOLDER).length;
	assert.deepEqual(["claude-bridge", "other", "pi-claude", "openai"].map(bridgesOf), [1, 1, 0, 0]);
	const missing = { ...bridge, path: undefined };
	assert.throws(() => engineArgv(choice({ provider: "other", bridge: missing }), start), /The provider other needs/);
	assert.doesNotThrow(() => engineArgv(choice({ bridge: missing }), start));
});

test("a profile gives the engine its own model and each of its extensions with -e, after the bridge and never twice, while --no-extensions stays on", () => {
	const start = runFolder();
	const [one, two] = [tempFolderOfATest("limen-package-"), tempFolderOfATest("limen-package-")];
	const extensions = [one, BRIDGE_FOLDER, two];
	const deep = { profile: "deep", provider: "other", model: "large-model", thinking: "low", extensions };
	const argv = engineArgv(choice(deep), start);
	const pathsAfter = (args: readonly string[]) => args.filter((_, index) => args[index - 1] === "-e");
	assert.deepEqual(pathsAfter(argv), [EXTENSION_OF_THIS_PACKAGE, one, BRIDGE_FOLDER, two]);
	assert.ok(argv.includes("--no-extensions"));
	assert.deepEqual(argv.slice(-7, -1), ["--provider", "other", "--model", "large-model", "--thinking", "low"]);
	const withTheBridge = engineArgv(choice({ extensions }), start);
	assert.deepEqual(pathsAfter(withTheBridge), [EXTENSION_OF_THIS_PACKAGE, BRIDGE_FOLDER, one, two]);
	const gone = join(one, "gone");
	assert.throws(() => engineArgv(choice({ provider: "other", extensions: [one, gone] }), start), {
		message: `The provider other needs the extension ${gone}, and this path does not exist.`,
	});
});

const NO_SANDBOX_VARIABLES = {
	LIMEN_SANDBOX: "",
	LIMEN_SANDBOX_READ_ONLY: "",
	LIMEN_SANDBOX_WRITABLE: "",
	LIMEN_SANDBOX_HIDDEN: "",
	LIMEN_SANDBOX_MACH_SERVICES: "",
	LIMEN_SANDBOX_LOCAL_SOCKETS: "",
	LIMEN_SANDBOX_COMMAND_VARIABLES: "",
	LIMEN_SANDBOX_SHARED: "",
};

test("the engine gets the record and the role, and never runs as attended", () => {
	const start = runFolder();
	assert.deepEqual(engineEnvironment(choice(), start), {
		PATH: process.env.PATH,
		...NO_SANDBOX_VARIABLES,
		LIMEN_RUN_DIR: start.folder.record,
		LIMEN_ROLE: "builder",
		LIMEN_ATTENDED: "",
		LIMEN_SHELL_TIMEOUT_SECONDS: "120",
		LIMEN_SHELL_MOST_TIMEOUT_SECONDS: "",
	});
});

test("the engine learns the timeout that the bridge gives a command, and no value from outside for a provider with no bridge", () => {
	const environment = { LIMEN_SHELL_TIMEOUT_SECONDS: "7" };
	const bridge: Bridge = { path: BRIDGE_FOLDER, providers: ["other"] };
	const timeoutOf = (provider: string) =>
		engineEnvironment(choice({ provider, bridge, environment }), runFolder()).LIMEN_SHELL_TIMEOUT_SECONDS;
	assert.deepEqual(["other", "pi-claude", "openai"].map(timeoutOf), ["120", "", ""]);
});

test("the engine gets no variable of the sandbox: the host writes the settings in a file, and a value from the environment of the host never reaches it", () => {
	const start = runFolder();
	const fromOutside = {
		...{ PATH: "/bin", LIMEN_SANDBOX: "none", LIMEN_SANDBOX_READ_ONLY: "/" },
		LIMEN_SANDBOX_COMMAND_VARIABLES: '{"TOOL_HOME":"/from/outside"}',
	};
	const environment = engineEnvironment(choice({ environment: fromOutside }), start);
	const sandboxVariables = Object.keys(NO_SANDBOX_VARIABLES).map((name) => [name, environment[name]]);
	assert.deepEqual(Object.fromEntries(sandboxVariables), NO_SANDBOX_VARIABLES);
	assert.equal(environment.PATH, "/bin");
});

test(
	"the engine starts detached in the work folder above the checkout, appends its output to the record, and its end is seen",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const start = runFolder();
		const pid = startEngine(choice({ environment: { PATH: process.env.PATH, LIMEN_FAKE_ENGINE: "die" } }), start);
		await until(() => !processAlive(pid), "the engine that dies is seen as gone", WAIT_FOR_A_CHILD_PROCESS_MS);
		const call = JSON.parse(readFileSync(join(start.folder.record, "engine-call.json"), "utf8"));
		assert.equal(call.cwd, realpathSync(start.folder.work));
		assert.equal(call.argv.at(-1), `@${join(start.folder.record, "task.md")}`);
		assert.match(
			readFileSync(join(start.folder.record, "engine.jsonl"), "utf8"),
			/^\{"type":"session","behavior":"die"\}\n/,
		);
		assert.throws(() => startEngine(choice({ binary: join(start.folder.root, "missing") }), start), /did not start/);
	},
);

const CHILD_PROCESS_FILE = "child.pid";

const aGroupWithTheIdOf = (pid: number) => () => process.kill(-pid, 0);

test("stopping a run ends its whole process tree", TEST_THAT_STARTS_PROCESSES, async () => {
	const start = runFolder();
	const pid = startEngine(choice({ environment: { PATH: process.env.PATH, LIMEN_FAKE_ENGINE: "sleep" } }), start);
	const wait = WAIT_FOR_A_CHILD_PROCESS_MS;
	const childFile = join(start.folder.record, CHILD_PROCESS_FILE);
	await until(() => existsSync(childFile), "the engine started its child", wait);
	const child = Number(readFileSync(childFile, "utf8"));
	assert.deepEqual([processAlive(pid), processAlive(child)], [true, true]);
	assert.doesNotThrow(aGroupWithTheIdOf(pid), "the engine leads its own process group");
	stopProcessTree(pid);
	await until(() => !processAlive(pid) && !processAlive(child), "the signal to the group ended the child too", wait);
	assert.doesNotThrow(() => stopProcessTree(pid));
});
