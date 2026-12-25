import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type EngineChoice, startEngine } from "../host/engine.ts";
import { processAlive } from "../host/process.ts";
import { settingsOfTheProvider } from "../host/provider-settings.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { FAKE_ENGINE } from "./host-world.ts";
import { homeOfAnOwnerWhoUsesGemini, PACKAGE_OF_ANTIGRAVITY, packageOnTheDisk } from "./provider-packages.ts";
import { TEST_THAT_STARTS_PROCESSES, until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const gemini = (environment: EngineChoice["environment"]): EngineChoice => ({
	...{ binary: FAKE_ENGINE, provider: "antigravity-acp", model: "gemini-3.8-flash", thinking: "low" },
	bridge: { path: undefined, providers: ["pi-claude"] },
	extensions: [packageOnTheDisk(PACKAGE_OF_ANTIGRAVITY, "0.1.27")],
	environment,
});
const jsonIn = (...path: string[]) => JSON.parse(readFileSync(join(...path), "utf8"));
const ONLY_THE_TOOLS_OF_THE_RUN = {
	enabledTools: [],
	nativeWorkflows: false,
	permissions: "yolo",
	toolActivity: "compact",
};

test("a run with Gemini gets its own settings with every own tool off, and the settings of the owner stay as they are", () => {
	const settings = {
		enabledTools: ["run_command"],
		permissions: "default",
		toolActivity: "off",
		contextWindow: 300_000,
	};
	const owner = homeOfAnOwnerWhoUsesGemini(settings);
	const folder = join(tempFolderOfATest("limen-settings-"), "pi-agent");
	assert.deepEqual(settingsOfTheProvider(gemini({ HOME: owner.home }), folder), { PI_CODING_AGENT_DIR: folder });
	assert.deepEqual(jsonIn(folder, "antigravity-acp-provider", "config.json"), {
		contextWindow: 300_000,
		...ONLY_THE_TOOLS_OF_THE_RUN,
	});
	assert.deepEqual(jsonIn(owner.antigravity, "config.json"), settings);
});

test("a run with Gemini uses the login of the owner through a link, and gets no copy of it, no session and no MCP server of the owner", () => {
	const owner = homeOfAnOwnerWhoUsesGemini();
	const folder = join(tempFolderOfATest("limen-settings-"), "pi-agent");
	settingsOfTheProvider(gemini({ PI_CODING_AGENT_DIR: owner.agent }), folder);
	const antigravity = join(folder, "antigravity-acp-provider");
	assert.equal(readlinkSync(join(folder, "auth.json")), join(owner.agent, "auth.json"));
	assert.equal(readlinkSync(join(antigravity, "gemini", "antigravity-acp")), owner.login);
	assert.deepEqual(readdirSync(antigravity).sort(), ["config.json", "gemini"]);
	assert.deepEqual(readdirSync(join(antigravity, "gemini")), ["antigravity-acp"]);
});

test("an owner who never used Gemini gives a run its settings and no link to a login", () => {
	const home = tempFolderOfATest("limen-owner-");
	const folder = join(tempFolderOfATest("limen-settings-"), "pi-agent");
	settingsOfTheProvider(gemini({ HOME: home }), folder);
	assert.deepEqual(readdirSync(folder), ["antigravity-acp-provider"]);
	assert.deepEqual(jsonIn(folder, "antigravity-acp-provider", "config.json"), ONLY_THE_TOOLS_OF_THE_RUN);
	assert.deepEqual(readdirSync(join(folder, "antigravity-acp-provider", "gemini")), []);
});

test("another engine keeps the settings of the owner", () => {
	const folder = join(tempFolderOfATest("limen-settings-"), "pi-agent");
	assert.deepEqual(settingsOfTheProvider({ ...gemini({}), provider: "openai", extensions: [] }, folder), {});
	assert.equal(existsSync(folder), false);
});

test(
	"the engine of a run with Gemini starts with the settings that are in its record",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const owner = homeOfAnOwnerWhoUsesGemini();
		const { folder } = createRunFolder(tempFolderOfATest("limen-engine-"), "alpha-7-builder-1");
		mkdirSync(folder.code);
		const environment = { PATH: process.env.PATH, HOME: owner.home, LIMEN_FAKE_ENGINE: "die" };
		const start = { folder, role: "builder", name: "octo/alpha#7 builder" } as const;
		const pid = startEngine(gemini(environment), start);
		await until(() => !processAlive(pid), "the engine ended", WAIT_FOR_A_CHILD_PROCESS_MS);
		assert.ok(jsonIn(folder.record, "engine-call.json").environment.includes("PI_CODING_AGENT_DIR"));
		const settings = jsonIn(folder.record, "pi-agent", "antigravity-acp-provider", "config.json");
		assert.deepEqual(settings.enabledTools, []);
	},
);
