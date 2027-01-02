import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOptionsFrom } from "../extension/options.ts";
import { openRunRecord } from "../extension/record.ts";
import { ROLE_WHEN_NONE_IS_NAMED } from "../extension/roles.ts";
import { sandboxChoiceOf, sandboxSettingsOf, writeSandboxSettings } from "../host/sandbox-choice.ts";

const NO_SANDBOX_ON_THIS_MACHINE = sandboxChoiceOf(
	{ sandbox: "none" },
	{ platform: process.platform, home: "/home/a" },
);
const SETTINGS_OF_NO_SANDBOX = sandboxSettingsOf(NO_SANDBOX_ON_THIS_MACHINE);
const recordDir = mkdtempSync(join(tmpdir(), "limen-run-"));
writeSandboxSettings(openRunRecord(recordDir), NO_SANDBOX_ON_THIS_MACHINE);

test("a session without LIMEN_RUN_DIR is not a Limen run", () => {
	assert.equal(runOptionsFrom({}, "/run/work"), undefined);
});

test("a run folder that does not exist stops the start", () => {
	const missing = join(recordDir, "missing");
	assert.throws(() => runOptionsFrom({ LIMEN_RUN_DIR: missing }, "/run/work"), /does not exist: .*missing/);
});

test("a run with no named role is a builder, and an unknown role stops the start", () => {
	assert.equal(ROLE_WHEN_NONE_IS_NAMED, "builder");
	assert.equal(runOptionsFrom({ LIMEN_RUN_DIR: recordDir }, "/run/work")?.role, "builder");
	assert.equal(runOptionsFrom({ LIMEN_RUN_DIR: recordDir, LIMEN_ROLE: "reviewer" }, "/run/work")?.role, "reviewer");
	assert.throws(
		() => runOptionsFrom({ LIMEN_RUN_DIR: recordDir, LIMEN_ROLE: "reviwer" }, "/run/work"),
		/The role "reviwer" does not exist\. The roles are: builder, reviewer, maintainer\./,
	);
});

test("the checkout that the closing message reports is the folder code below the folder where the engine starts", () => {
	assert.deepEqual(runOptionsFrom({ LIMEN_RUN_DIR: recordDir }, "/run/work")?.checkouts, ["/run/work/code"]);
});

test("a run is attended only when LIMEN_ATTENDED is 1", () => {
	assert.equal(runOptionsFrom({ LIMEN_RUN_DIR: recordDir, LIMEN_ATTENDED: "1" }, "/run/work")?.attended, true);
	assert.equal(runOptionsFrom({ LIMEN_RUN_DIR: recordDir, LIMEN_ATTENDED: "yes" }, "/run/work")?.attended, false);
	assert.equal(runOptionsFrom({ LIMEN_RUN_DIR: recordDir }, "/run/work")?.attended, false);
});

test("the timeout of the shell is the number that the host names, none without one, and stops the start when it is no number of seconds", () => {
	const timeoutsOf = (value?: string) =>
		runOptionsFrom(
			{ LIMEN_RUN_DIR: recordDir, LIMEN_SHELL_TIMEOUT_SECONDS: value, LIMEN_SHELL_MOST_TIMEOUT_SECONDS: value },
			"/run/work",
		)?.shellTimeouts;
	const both = (seconds?: number) => ({ defaultTimeoutSeconds: seconds, mostTimeoutSeconds: seconds });
	assert.deepEqual([timeoutsOf("120"), timeoutsOf(""), timeoutsOf()], [both(120), both(), both()]);
	for (const wrong of ["0", "-1", "two minutes"]) {
		assert.throws(() => timeoutsOf(wrong), /LIMEN_SHELL_TIMEOUT_SECONDS must be a number of seconds above 0/);
	}
});

test("the working folder is the checkout below the folder where the run starts", () => {
	assert.equal(runOptionsFrom({ LIMEN_RUN_DIR: recordDir }, "/run/work")?.workingFolder, "/run/work/code");
});

test("the extension reads the sandbox settings from the file that the host wrote in the record, and from no variable", () => {
	assert.deepEqual(runOptionsFrom({ LIMEN_RUN_DIR: recordDir }, "/run/work")?.sandbox, SETTINGS_OF_NO_SANDBOX);
	const variablesOfTheSandboxBeforeItsFile = {
		LIMEN_SANDBOX: "sandbox-exec",
		LIMEN_SANDBOX_READ_ONLY: "/",
		LIMEN_SANDBOX_WRITABLE: "/",
		LIMEN_SANDBOX_HIDDEN: "/hidden",
		LIMEN_SANDBOX_MACH_SERVICES: "com.apple.windowserver.active",
		LIMEN_SANDBOX_LOCAL_SOCKETS: "/private/var/run/docker.sock",
		LIMEN_SANDBOX_COMMAND_VARIABLES: '{"TOOL_HOME":"/from/outside"}',
		LIMEN_SANDBOX_SHARED: "/shared",
	};
	const environment = { LIMEN_RUN_DIR: recordDir, ...variablesOfTheSandboxBeforeItsFile };
	assert.deepEqual(runOptionsFrom(environment, "/run/work")?.sandbox, SETTINGS_OF_NO_SANDBOX);
});

test("a record with no sandbox settings file stops the start, and the error names the file and who writes it", () => {
	const record = mkdtempSync(join(tmpdir(), "limen-run-"));
	assert.throws(() => runOptionsFrom({ LIMEN_RUN_DIR: record }, "/run/work"), {
		message: `The sandbox settings of the run are missing: ${join(record, "sandbox.json")} does not exist. The host writes this file before it starts the engine, and no run starts without it.`,
	});
});

test("a broken sandbox settings file stops the start, and the error names the file, the field and the rule", () => {
	const record = mkdtempSync(join(tmpdir(), "limen-run-"));
	const file = join(record, "sandbox.json");
	const startWith = (content: unknown) => () => {
		writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
		return runOptionsFrom({ LIMEN_RUN_DIR: record }, "/run/work");
	};
	const whole = SETTINGS_OF_NO_SANDBOX;
	const { name: _name, ...withNoName } = whole;
	const { hidden: _hidden, ...withNoHiddenFolders } = whole;
	const { commandVariables: _variables, ...withNoCommandVariables } = whole;
	const aListOfTexts = "must be a list of texts, none of them empty";
	const fields =
		"name, readOnly, writable, hidden, machServices, localSockets, commandVariables, shared, artifactCommit, skills, references, knowledge, builderRepository, scoutRepository, scoutIssue";
	const refusals: readonly (readonly [unknown, string])[] = [
		["[]", "the file must hold one JSON object"],
		["null", "the file must hold one JSON object"],
		[{ ...whole, readOnlyFolders: [] }, `the field "readOnlyFolders" is not known; the known fields are ${fields}`],
		[{ ...whole, name: "docker" }, 'the field "name" must be one of sandbox-exec, bwrap, none'],
		[withNoName, 'the field "name" must be one of sandbox-exec, bwrap, none'],
		[{ ...whole, references: [] }, 'the field "references" needs a sandbox'],
		[{ ...whole, builderRepository: "a/b" }, 'the field "builderRepository" needs a sandbox and a repository name'],
		[{ ...whole, artifactCommit: "../other" }, 'the field "artifactCommit" needs a sandbox and a full base commit'],
		[{ ...whole, skills: ["/other"] }, 'the field "skills" must name only skill sources of the run'],
		[{ ...whole, scoutIssue: 7 }, 'the field "scoutIssue" needs a scout repository and a positive issue number'],
		[{ ...whole, scoutRepository: "a/b" }, 'the field "scoutRepository" needs a sandbox and a repository name'],
		[withNoHiddenFolders, `the field "hidden" ${aListOfTexts}`],
		[{ ...whole, readOnly: "/opt/node" }, `the field "readOnly" ${aListOfTexts}`],
		[{ ...whole, writable: ["/lab", 7] }, `the field "writable" ${aListOfTexts}`],
		[{ ...whole, machServices: null }, `the field "machServices" ${aListOfTexts}`],
		[{ ...whole, localSockets: [""] }, `the field "localSockets" ${aListOfTexts}`],
		[{ ...whole, shared: "" }, 'the field "shared" must be text that is not empty, or absent'],
		[withNoCommandVariables, 'the field "commandVariables" must be an object from the name of a variable to its text'],
		[
			{ ...whole, commandVariables: { HOME: "/x" } },
			'the field "commandVariables" names HOME, which the environment of a command sets itself',
		],
	];
	for (const [content, reason] of refusals) {
		assert.throws(startWith(content), { message: `The sandbox settings of the run in ${file} are wrong: ${reason}.` });
	}
	assert.throws(startWith('{"name": "none",'), (error: Error) =>
		error.message.startsWith(`The sandbox settings of the run in ${file} are not JSON: `),
	);
	assert.deepEqual(startWith(whole)()?.sandbox, whole);
});
