import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import { runOptionsFrom } from "../extension/options.ts";
import type { PiToolFactories, ToolOfPi } from "../extension/pi-tools.ts";
import { openRunRecord } from "../extension/record.ts";
import { wireSandbox } from "../extension/sandbox.ts";
import { SANDBOX_NAMES, type SandboxName } from "../extension/sandbox-settings.ts";
import { withShellLimits } from "../extension/shell-limits.ts";
import { ENGINE_DEFAULTS, engineEnvironment } from "../host/engine.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { sandboxChoiceOf, writeSandboxSettings } from "../host/sandbox-choice.ts";
import { settingsThatTheExtensionReads } from "./sandbox-settings-of-a-run.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

type Execute = ToolOfPi["execute"];
type SchemaOfTheShell = { readonly properties: { readonly timeout: { readonly description: string } } };

const PROVIDER_OF_THE_BRIDGE = "pi-claude";
const PROVIDER_WITH_NO_BRIDGE = "openai";
const PROVIDER_THAT_ENDS_A_LONG_CALL = "antigravity-acp";
const MARK_OF_THE_SCHEMA_LIBRARY = "~kind";
const LONGER_WORK_IN_A_JOB = "Run longer work with the `job` tool.";
const DESCRIPTION_OF_THE_ENGINE = "Execute a bash command. Optionally provide a timeout in seconds.";
const giveBackTheCall: Execute = async (_id, params) => params;

function schemaOfTheEngine() {
	const timeout = { type: "number", description: "Timeout in seconds (optional, no default timeout)" };
	const schema = { type: "object", required: ["command"], properties: { command: { type: "string" }, timeout } };
	return Object.defineProperty(schema, MARK_OF_THE_SCHEMA_LIBRARY, { value: "Object", enumerable: false });
}

const toolOfTheEngine = (name: string, execute: Execute): ToolOfPi => ({
	name,
	description: DESCRIPTION_OF_THE_ENGINE,
	parameters: schemaOfTheEngine(),
	execute,
});

async function shellOfARun(provider: string, sandbox: SandboxName, execute = giveBackTheCall): Promise<ToolOfPi> {
	const { folder } = createRunFolder(tempFolderOfATest("limen-shell-"), "alpha-7-builder-1");
	mkdirSync(folder.code);
	const home = tempFolderOfATest("limen-shell-home-");
	const platform = sandbox === "bwrap" ? "linux" : "darwin";
	writeSandboxSettings(openRunRecord(folder.record), sandboxChoiceOf({ sandbox: "none" }, { platform, home }));
	const bridge = { path: "/bridge", providers: [PROVIDER_OF_THE_BRIDGE] };
	const choice = { binary: "pi", ...ENGINE_DEFAULTS, provider, bridge, environment: {} };
	const environment = engineEnvironment(choice, { folder, role: "builder", name: "octo/alpha#7 builder" });
	const options = runOptionsFrom(environment, folder.work);
	assert.ok(options);
	const tools: ToolOfPi[] = [];
	const pi = {
		registerTool: (tool: ToolOfPi) => tools.push(tool),
		setActiveTools: () => undefined,
		on: () => undefined,
	};
	const factories: PiToolFactories = {
		createBashToolDefinition: () => toolOfTheEngine("bash", execute),
		createReadToolDefinition: () => toolOfTheEngine("read", execute),
		createWriteToolDefinition: () => toolOfTheEngine("write", execute),
		createEditToolDefinition: () => toolOfTheEngine("edit", execute),
	};
	const world = {
		load: async () => factories,
		host: {},
		ownerHome: home,
		hasProgram: () => true,
		linux: () => ({ folders: ["/usr"], links: [], files: [] }),
	};
	const settings = settingsThatTheExtensionReads(sandboxChoiceOf({ sandbox }, { platform, home }), platform);
	await wireSandbox(pi, { ...options, sandbox: settings }, world);
	const shell = tools.find((tool) => tool.name === "bash");
	assert.ok(shell);
	return shell;
}

const call = (shell: ToolOfPi, params: object) => shell.execute("1", params, undefined, undefined);

const describedToTheModel = (shell: ToolOfPi) => ({
	tool: shell.description ?? "",
	timeout: (shell.parameters as SchemaOfTheShell).properties.timeout.description,
});

const secondsIn = (text: string, form: RegExp) => {
	const seconds = form.exec(text)?.[1];
	return seconds === undefined ? undefined : Number(seconds);
};

for (const sandbox of SANDBOX_NAMES) {
	for (const provider of [PROVIDER_OF_THE_BRIDGE, PROVIDER_WITH_NO_BRIDGE]) {
		test(`${provider} with ${sandbox}: a command with no timeout gets the limit that the model reads`, async () => {
			const shell = await shellOfARun(provider, sandbox);
			const { tool, timeout } = describedToTheModel(shell);
			const real = (await call(shell, { command: "npm test" })) as { readonly timeout?: number };
			assert.equal(secondsIn(tool, /no `timeout` stops after (\d+) seconds/), real.timeout);
			assert.equal(secondsIn(timeout, /optional, (\d+) when not given/), real.timeout);
			assert.equal(/has no time limit of its own/.test(tool), real.timeout === undefined);
			assert.equal(/no default timeout/.test(timeout), real.timeout === undefined);
			assert.equal(real.timeout, provider === PROVIDER_OF_THE_BRIDGE ? 120 : undefined);
		});
	}
}

test("a longer or a shorter timeout of a call reaches the engine as the model named it", async () => {
	for (const provider of [PROVIDER_OF_THE_BRIDGE, PROVIDER_WITH_NO_BRIDGE]) {
		const shell = await shellOfARun(provider, "sandbox-exec");
		assert.deepEqual(await call(shell, { command: "npm test", timeout: 1800 }), { command: "npm test", timeout: 1800 });
		assert.deepEqual(await call(shell, { command: "npm test", timeout: 5 }), { command: "npm test", timeout: 5 });
	}
});

test("a provider that ends a long call gets no command longer than it allows, and the model reads that limit and what to do", async () => {
	for (const sandbox of SANDBOX_NAMES) {
		const shell = await shellOfARun(PROVIDER_THAT_ENDS_A_LONG_CALL, sandbox);
		for (const [named, given] of [
			[undefined, 150],
			[1800, 150],
			[5, 5],
		]) {
			const params = { command: "npm test", ...(named === undefined ? {} : { timeout: named }) };
			assert.deepEqual(await call(shell, params), { command: "npm test", timeout: given });
		}
		const { tool, timeout } = describedToTheModel(shell);
		const longer = sandbox === "none" ? "Run longer work in the background with its output" : LONGER_WORK_IN_A_JOB;
		assert.ok(tool.includes("Each command stops after at most 150 seconds"), tool);
		assert.ok(tool.includes(longer), tool);
		assert.doesNotMatch(tool, /with a larger timeout\./);
		assert.equal(timeout, "Timeout in seconds (optional, 150 at most and when not given)");
	}
});

const stoppedByTheEngine: Execute = async (_id, params) => {
	const { timeout } = params as { readonly timeout?: number };
	throw new Error(`last line of the output\n\n\nCommand timed out after ${timeout} seconds`);
};

test("a command stopped by a timeout says which limit stopped it and how to ask for more time", async () => {
	const shell = await shellOfARun(PROVIDER_OF_THE_BRIDGE, "sandbox-exec", stoppedByTheEngine);
	const more =
		"For more time, run it again with a larger `timeout`, in seconds. A larger timeout does not extend the time limits of the run.";
	await assert.rejects(call(shell, { command: "npm test" }), {
		message: `last line of the output\n\n\nCommand timed out after 120 seconds\nThe shell stops a command after 120 seconds when the call names no larger \`timeout\`. ${more}`,
	});
	await assert.rejects(call(shell, { command: "npm test", timeout: 300 }), {
		message: `last line of the output\n\n\nCommand timed out after 300 seconds\nThe \`timeout\` of this call stopped it. ${more}`,
	});
});

test("a command stopped by the limit of its provider is not told to ask for a larger timeout", async () => {
	const shell = await shellOfARun(PROVIDER_THAT_ENDS_A_LONG_CALL, "sandbox-exec", stoppedByTheEngine);
	await assert.rejects(call(shell, { command: "npm test", timeout: 300 }), {
		message:
			"last line of the output\n\n\nCommand timed out after 150 seconds\nThe provider of this model allows no command longer than 150 seconds, and no `timeout` changes that. Run longer work with the `job` tool.",
	});
});

test("another failure stays as the engine wrote it, also when the output of the command speaks of a timeout", async () => {
	const failure = new Error("Command timed out after 120 seconds\n\n\nCommand exited with code 1");
	const shell = await shellOfARun(PROVIDER_OF_THE_BRIDGE, "sandbox-exec", async () => {
		throw failure;
	});
	await assert.rejects(call(shell, { command: "npm test" }), (error) => error === failure);
});

test("the model reads that nohup does not work in a sandbox, and what does", async () => {
	const textIn = async (sandbox: SandboxName) =>
		describedToTheModel(await shellOfARun(PROVIDER_OF_THE_BRIDGE, sandbox)).tool;
	const onAMac = await textIn("sandbox-exec");
	assert.match(onAMac, /`nohup` does not work here, .* Start background work with the `job` tool\./);
	assert.match(onAMac, /here-document works only while the current folder is writable, .* checkout and \$TMPDIR/);
	const onLinux = await textIn("bwrap");
	assert.match(onLinux, /background process ends with its command\. Start background work with the `job` tool\./);
	assert.doesNotMatch(onLinux, /here-document/);
	assert.doesNotMatch(await textIn("none"), /nohup|here-document/);
});

test("the new description of the timeout keeps the rest of the schema, its hidden marks and the schema of the engine", () => {
	const parameters = schemaOfTheEngine();
	const tool = { ...toolOfTheEngine("bash", giveBackTheCall), parameters };
	const described = withShellLimits(tool, { sandbox: "none", defaultTimeoutSeconds: 7 }).parameters;
	const { timeout } = parameters.properties;
	const properties = {
		...parameters.properties,
		timeout: { ...timeout, description: "Timeout in seconds (optional, 7 when not given)" },
	};
	assert.deepEqual(described, { ...parameters, properties });
	assert.equal(Reflect.get(described ?? {}, MARK_OF_THE_SCHEMA_LIBRARY), "Object");
	assert.equal(timeout.description, "Timeout in seconds (optional, no default timeout)");
});
