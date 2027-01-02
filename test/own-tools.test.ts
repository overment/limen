import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	type EngineToJudge,
	ownToolsOf,
	refuseANewEngineWithItsOwnTools,
	requireLandingProvider,
} from "../host/own-tools.ts";
import { PACKAGE_OF_ANTIGRAVITY, PACKAGE_OF_THE_CLAUDE_BRIDGE, packageOnTheDisk } from "./provider-packages.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const NO_BRIDGE = { path: undefined, providers: ["pi-claude"] };

const engine = (fields: Partial<EngineToJudge>): EngineToJudge => ({
	provider: "antigravity-acp",
	bridge: NO_BRIDGE,
	environment: { HOME: tempFolderOfATest("limen-home-") },
	...fields,
});
const gemini = (version: string, environment: Record<string, string> = {}) =>
	engine({ extensions: [packageOnTheDisk(PACKAGE_OF_ANTIGRAVITY, version)], environment });

const stateOf = (judged: EngineToJudge) => ownToolsOf(judged).state;

test("a provider that is part of Pi has no tools of its own", () => {
	assert.equal(stateOf(engine({ provider: "openai" })), "off");
});

test("the own tools of Antigravity are off from the first version that reads the setting of a run, and on before it", () => {
	const states = ["0.1.23", "0.1.24", "0.1.27", "0.2.0", "1.0.0", "next"].map((version) => stateOf(gemini(version)));
	assert.deepEqual(states, ["on", "off", "off", "off", "off", "unknown"]);
	assert.deepEqual(ownToolsOf(gemini("0.1.23")), {
		state: "on",
		why: "pi-antigravity-acp-provider 0.1.23 has no setting that turns them off",
		fix: "Install pi-antigravity-acp-provider 0.1.24 or later, and restart the watch.",
	});
});

test("another Antigravity program than the one that the provider verifies is unknown, and the line names its variable", () => {
	for (const name of ["AGY_ACP_CLI", "AGY_ACP_BIN"]) {
		const judged = ownToolsOf(gemini("0.1.27", { [name]: "/opt/agy" }));
		assert.equal(judged.state, "unknown");
		assert.ok(judged.why.startsWith(`${name} chooses another Antigravity program`), judged.why);
	}
});

test("a path to a file inside a package is judged by the package", () => {
	const folder = packageOnTheDisk(PACKAGE_OF_ANTIGRAVITY, "0.1.27");
	mkdirSync(join(folder, "extensions"));
	const file = join(folder, "extensions", "index.ts");
	writeFileSync(file, "");
	assert.equal(stateOf(engine({ extensions: [file] })), "off");
});

test("a package that Limen does not know is unknown, also when its provider has the name of a known one", () => {
	assert.equal(stateOf(engine({ extensions: [packageOnTheDisk("other-provider", "1.0.0")] })), "unknown");
	assert.equal(stateOf(engine({ extensions: [tempFolderOfATest("limen-package-")] })), "unknown");
	const anotherProviderOfTheEngine = engine({
		provider: "other",
		extensions: [packageOnTheDisk(PACKAGE_OF_ANTIGRAVITY, "0.1.27")],
	});
	assert.equal(stateOf(anotherProviderOfTheEngine), "unknown");
});

const claudeWith = (environment: Record<string, string>) =>
	engine({
		provider: "pi-claude",
		bridge: { path: packageOnTheDisk(PACKAGE_OF_THE_CLAUDE_BRIDGE, "5.5.0"), providers: ["pi-claude"] },
		environment,
	});

test("landing requires a bridge that cannot restore native tools on the final turn", () => {
	const current = claudeWith({ HOME: tempFolderOfATest("limen-home-") });
	requireLandingProvider(current);
	for (const version of ["5.0.3", "unknown", "5.5.0-preview"]) {
		const path = packageOnTheDisk(PACKAGE_OF_THE_CLAUDE_BRIDGE, version);
		const other = { ...current, bridge: { ...current.bridge, path } };
		assert.throws(() => requireLandingProvider(other), /5\.5\.0/);
		assert.equal(stateOf(other), "off");
	}
});

test("the own tools of the Claude bridge are off, and on when the owner turned its connectors on in any of its three places", () => {
	const homeWith = (name: string, value: object) => {
		const home = tempFolderOfATest("limen-home-");
		mkdirSync(join(home, ".pi", "agent"), { recursive: true });
		writeFileSync(join(home, ".pi", "agent", name), JSON.stringify(value));
		return { HOME: home };
	};
	const enableConnectors = true;
	const inTheManager = {
		kendex: { extensionManager: { config: { [PACKAGE_OF_THE_CLAUDE_BRIDGE]: { enableConnectors } } } },
	};
	assert.equal(stateOf(claudeWith(homeWith("settings.json", { kendex: {} }))), "off");
	assert.equal(stateOf(claudeWith(homeWith("claude-bridge.json", { enableConnectors: false }))), "off");
	for (const environment of [
		{ ...homeWith("settings.json", {}), CLAUDE_BRIDGE_ENABLE_CONNECTORS: "1" },
		homeWith("claude-bridge.json", { enableConnectors }),
		homeWith("claude-bridge.json", { provider: { enableConnectors } }),
		homeWith("settings.json", inTheManager),
	]) {
		assert.equal(stateOf(claudeWith(environment)), "on");
	}
});

test("a new engine whose own tools are on is refused with what to change, and no engine that worked before the rule is", () => {
	for (const name of ["pi-antigravity", "@estebanforge/pi-antigravity-bridge"]) {
		const added = engine({ provider: "antigravity", extensions: [packageOnTheDisk(name, "1.0.0")] });
		assert.throws(() => refuseANewEngineWithItsOwnTools(added), {
			message: new RegExp(
				`^The provider antigravity has its own tools on, outside the sandbox, so no run starts with it: ${name} .* Use pi-antigravity-acp-provider for Gemini`,
			),
		});
	}
	const connectors = claudeWith({ HOME: tempFolderOfATest("limen-home-"), CLAUDE_BRIDGE_ENABLE_CONNECTORS: "on" });
	const unknown = engine({ extensions: [packageOnTheDisk("other-provider", "1.0.0")] });
	assert.deepEqual([gemini("0.1.23"), connectors, unknown].map(stateOf), ["on", "on", "unknown"]);
	for (const inService of [gemini("0.1.23"), connectors, unknown]) {
		assert.doesNotThrow(() => refuseANewEngineWithItsOwnTools(inService));
	}
});
