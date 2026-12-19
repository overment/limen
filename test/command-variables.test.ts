import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commandEnvironment, INSIDE_THE_SANDBOX_VARIABLE, sandboxPlanOf } from "../extension/sandbox-plan.ts";
import { sandboxSettingsIn, VARIABLES_THAT_THE_COMMAND_ENVIRONMENT_SETS } from "../extension/sandbox-settings.ts";
import { readMachineConfig } from "../host/config.ts";
import { commandVariablesLine, sandboxChoiceOf, sandboxLine, sandboxSettingsOf } from "../host/sandbox-choice.ts";
import { sandboxCheck } from "../machine/check-sandbox.ts";
import { settingsThatTheExtensionReads } from "./sandbox-settings-of-a-run.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const MAC = { platform: "darwin", home: "/home/a" };
const LINUX = { platform: "linux", home: "/home/a" };
const PLAN = {
	path: "/usr/bin:/bin",
	home: "/runs/r/work/home",
	temp: "/runs/r/work/tmp",
	developer: { folder: "/Library/Developer/CommandLineTools", sdk: "/Library/Developer/SDKs/MacOSX.sdk" },
};
const HOST_WITH_EACH_KEPT_VARIABLE = { LANG: "C", TERM: "xterm", USER: "u", LOGNAME: "u", GH_TOKEN: "ghs_decoy" };
const VALUE_WITH_EACH_ALLOWED_SIGN = `/home/some one/.tool:a=b "quoted" 'single'`;

function readerOf(machine: typeof MAC = MAC) {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (content: object) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], ...content }));
		return readMachineConfig({ path: file }, machine);
	};
	return { file, read };
}

test("commandVariables is read with each name and its exact value, and reaches the extension through the settings file that the host writes", () => {
	const { read } = readerOf();
	const commandVariables = { RUSTUP_HOME: "/home/a/.rustup", _tool: VALUE_WITH_EACH_ALLOWED_SIGN, EMPTY: "" };
	const config = read({ commandVariables });
	assert.ok(typeof config === "object", String(config));
	assert.deepEqual(config.commandVariables, commandVariables);
	const choice = sandboxChoiceOf(config, MAC);
	assert.deepEqual(choice.commandVariables, commandVariables);
	assert.deepEqual(settingsThatTheExtensionReads(choice, "darwin").commandVariables, commandVariables);
	const without = read({});
	assert.ok(typeof without === "object", String(without));
	assert.deepEqual(sandboxChoiceOf(without, MAC).commandVariables, {});
	assert.deepEqual(settingsThatTheExtensionReads(sandboxChoiceOf(without, MAC), "darwin").commandVariables, {});
	const empty = read({ commandVariables: {} });
	assert.ok(typeof empty === "object", String(empty));
	assert.deepEqual(settingsThatTheExtensionReads(sandboxChoiceOf(empty, MAC), "darwin").commandVariables, {});
});

test("the read refuses each wrong entry of commandVariables with one sentence that names the field, the name and the reason", () => {
	const { file, read } = readerOf();
	const refusals: readonly (readonly [unknown, string])[] = [
		[["A=b"], "must be an object from the name of a variable to its text"],
		["A=b", "must be an object from the name of a variable to its text"],
		[{ "1A": "x" }, 'names "1A", which is not a name of a variable of the form ^[A-Za-z_][A-Za-z0-9_]*$'],
		[{ "A-B": "x" }, 'names "A-B", which is not a name of a variable of the form ^[A-Za-z_][A-Za-z0-9_]*$'],
		[{ "": "x" }, 'names "", which is not a name of a variable of the form ^[A-Za-z_][A-Za-z0-9_]*$'],
		[{ "A B": "x" }, 'names "A B", which is not a name of a variable of the form ^[A-Za-z_][A-Za-z0-9_]*$'],
		[{ A: 7 }, "gives A a value that is not text"],
		[{ A: null }, "gives A a value that is not text"],
		[{ A: "x\ny" }, "gives A a value with a line break"],
		[{ A: "x\ry" }, "gives A a value with a line break"],
		[{ A: "x\0y" }, "gives A a value with a NUL character"],
		[{ LIMEN_RUN_DIR: "/x" }, "names LIMEN_RUN_DIR, which starts with LIMEN_, kept for Limen and its engine"],
		[{ LIMEN_: "/x" }, "names LIMEN_, which starts with LIMEN_, kept for Limen and its engine"],
		[{ PI_HOME: "/x" }, "names PI_HOME, which starts with PI_, kept for Limen and its engine"],
	];
	for (const [value, reason] of refusals) {
		assert.equal(read({ commandVariables: value }), `${file}: the field "commandVariables" ${reason}.`, reason);
	}
	for (const name of VARIABLES_THAT_THE_COMMAND_ENVIRONMENT_SETS) {
		assert.equal(
			read({ commandVariables: { OK: "x", [name]: "/x" } }),
			`${file}: the field "commandVariables" names ${name}, which the environment of a command sets itself.`,
		);
	}
	assert.equal(typeof read({ commandVariables: { path: "/x", Pi_x: "y", LIMENX: "z" } }), "object");
});

test("with the sandbox none the read refuses commandVariables that is not empty, and says why", () => {
	const why =
		'the field "commandVariables" needs a sandbox, because with the sandbox none a command runs with the environment of the engine, which this field does not change.';
	const { file, read } = readerOf();
	assert.equal(read({ sandbox: "none", commandVariables: { A: "x" } }), `${file}: ${why}`);
	assert.equal(typeof read({ sandbox: "none", commandVariables: {} }), "object");
	const other = readerOf({ ...MAC, platform: "freebsd" });
	assert.equal(other.read({ commandVariables: { A: "x" } }), `${other.file}: ${why}`);
	assert.equal(typeof readerOf(LINUX).read({ commandVariables: { A: "x" } }), "object");
});

test("the one list of names is exactly what the environment of a command sets beside its mark, and the variables of the machine come with their exact values", () => {
	const today = commandEnvironment(PLAN, HOST_WITH_EACH_KEPT_VARIABLE, "sandbox-exec", {});
	assert.deepEqual(
		Object.keys(today).sort(),
		[...VARIABLES_THAT_THE_COMMAND_ENVIRONMENT_SETS, INSIDE_THE_SANDBOX_VARIABLE].sort(),
	);
	const ofTheMachine = { RUSTUP_HOME: "/home/a/.rustup", TOOL: VALUE_WITH_EACH_ALLOWED_SIGN };
	const withThem = commandEnvironment(PLAN, HOST_WITH_EACH_KEPT_VARIABLE, "bwrap", ofTheMachine);
	assert.deepEqual(withThem, { ...today, ...ofTheMachine, [INSIDE_THE_SANDBOX_VARIABLE]: "bwrap" });
	const bare = commandEnvironment({ path: "/bin", home: "/h", temp: "/t" }, {}, "bwrap", {});
	assert.deepEqual(Object.keys(bare).sort(), [
		"GIT_CONFIG_NOSYSTEM",
		"GIT_TERMINAL_PROMPT",
		"HOME",
		INSIDE_THE_SANDBOX_VARIABLE,
		"PATH",
		"SHELL",
		"TMPDIR",
	]);
});

test("the extension refuses variables in the settings file that break the rule of the read, before the first command", () => {
	const settings = sandboxSettingsOf(sandboxChoiceOf({}, MAC));
	const carried = (commandVariables: unknown) => () =>
		sandboxSettingsIn(JSON.stringify({ ...settings, commandVariables }), "/r/record/sandbox.json", "darwin");
	const wrong = "The sandbox settings of the run in /r/record/sandbox.json are wrong";
	assert.throws(carried({ PATH: "/x" }), {
		message: `${wrong}: the field "commandVariables" names PATH, which the environment of a command sets itself.`,
	});
	assert.throws(carried("A=b"), /the field "commandVariables" must be an object from the name of a variable/);
	assert.throws(carried(["A"]), /the field "commandVariables" must be an object from the name of a variable/);
	assert.throws(carried({ A: 7 }), /the field "commandVariables" gives A a value that is not text\.$/);
	assert.deepEqual(carried({ A: "b" })().commandVariables, { A: "b" });
});

test("the first message names machine variables without values and still shows how to override one", () => {
	const commandVariables = { RUSTUP_HOME: "/home/a/.rustup", T: VALUE_WITH_EACH_ALLOWED_SIGN, EMPTY: "" };
	assert.equal(
		commandVariablesLine(sandboxChoiceOf({ commandVariables }, MAC)),
		"- Variables of the machine: each shell command starts with RUSTUP_HOME, T, EMPTY. A command can set another value for itself: NAME=value command.",
	);
	assert.equal(commandVariablesLine(sandboxChoiceOf({}, MAC)), undefined);
});

test("the sandbox description matches the PATH filter and Git terminal setting of a command", () => {
	const base = realpathSync(tempFolderOfATest("limen-command-"));
	const runsFolder = join(base, "runs");
	const checkout = join(runsFolder, "run", "work", "code");
	const record = join(runsFolder, "run", "record");
	const home = join(base, "owner");
	const tools = join(home, "tools");
	for (const folder of [checkout, record, tools]) {
		mkdirSync(folder, { recursive: true });
	}
	const environment = { PATH: `${home}/private-bin:${tools}/bin:/usr/bin` };
	const choice = sandboxChoiceOf({ runsFolder, readOnlyFolders: [tools] }, { ...LINUX, home, environment });
	const plan = sandboxPlanOf({ ...choice, checkout, record, ownerHome: home, environment });
	const command = commandEnvironment(plan, environment, "bwrap", choice.commandVariables);
	assert.ok(command.PATH?.endsWith(`${tools}/bin:/usr/bin`));
	assert.doesNotMatch(command.PATH ?? "", /private-bin/);
	assert.equal(command.GIT_TERMINAL_PROMPT, "0");
	const line = sandboxLine(choice, checkout);
	assert.match(line, /PATH is filtered: .*configured read-only folder/);
	assert.match(line, /Git terminal prompts are disabled/);
	assert.doesNotMatch(line, /private-bin|\/usr\/bin/);
});

test("with bwrap the line Sandbox of the doctor says how many variables the configuration adds, and names them", async () => {
	const program = () => () => ({ status: 0, stdout: "", stderr: "" });
	const choice = sandboxChoiceOf({ commandVariables: { CARGO_HOME: "/home/a/.cargo" } }, LINUX);
	assert.equal(
		(await sandboxCheck({ choice, program, environment: {} }).run()).detail,
		"bwrap runs. The configuration adds 1 variable to the environment of each command: CARGO_HOME.",
	);
	assert.equal(
		(await sandboxCheck({ choice: sandboxChoiceOf({}, LINUX), program, environment: {} }).run()).detail,
		"bwrap runs. The configuration adds no variable to the environment of a command.",
	);
});
