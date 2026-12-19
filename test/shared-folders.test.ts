import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commandEnvironment } from "../extension/sandbox-plan.ts";
import { readRunsFolder, removeOldRuns } from "../host/machine.ts";
import { commandVariablesLine, sandboxChoiceOf, sandboxLine } from "../host/sandbox-choice.ts";
import { settingsThatTheExtensionReads } from "./sandbox-settings-of-a-run.ts";

const MAC = { platform: "darwin", home: "/home/a" };
const PLAN = { path: "/usr/bin:/bin", home: "/runs/r1/work/home", temp: "/runs/r1/work/tmp" };
const VARIABLES_OF_THE_SHARED_FOLDER = {
	npm_config_cache: "/runs/.shared/npm-cache",
	PLAYWRIGHT_BROWSERS_PATH: "/runs/.shared/playwright-browsers",
	PLAYWRIGHT_SKIP_BROWSER_GC: "1",
};

test("the shared folder of a machine is .shared in its runs folder, where the loop reads no run", () => {
	assert.equal(sandboxChoiceOf({}, MAC).shared, "/home/a/.local/share/limen/runs/.shared");
	assert.equal(sandboxChoiceOf({ runsFolder: "/Volumes/Bench/runs" }, MAC).shared, "/Volumes/Bench/runs/.shared");
	const named = { ...MAC, environment: { LIMEN_RUNS_DIR: "/srv/runs" } };
	assert.equal(sandboxChoiceOf({ runsFolder: "/Volumes/Bench/runs" }, named).shared, "/srv/runs/.shared");
	assert.equal(
		sandboxChoiceOf({}, { platform: "linux", home: "/home/a" }).shared,
		"/home/a/.local/share/limen/runs/.shared",
	);
});

test("a run with no sandbox gets no shared folder, because its commands already share the home folder of the owner", () => {
	const none = sandboxChoiceOf({ sandbox: "none" }, MAC);
	assert.equal(none.shared, undefined);
	assert.equal(settingsThatTheExtensionReads(none, "darwin").shared, undefined);
	assert.doesNotMatch(sandboxLine(none, "/runs/r1/work/code"), /share/);
	assert.equal(sandboxChoiceOf({}, { ...MAC, environment: { LIMEN_RUNS_DIR: "runs" } }).shared, undefined);
});

test("the shared folder reaches the extension in the settings file of the run, and each command gets the cache of npm and the browsers of Playwright in it", () => {
	const choice = sandboxChoiceOf({ runsFolder: "/runs" }, MAC);
	const options = settingsThatTheExtensionReads(choice, "darwin");
	assert.equal(options.shared, "/runs/.shared");
	const environment = commandEnvironment({ ...PLAN, shared: options.shared ?? "" }, {}, "sandbox-exec", {});
	assert.deepEqual(Object.fromEntries(Object.entries(environment).filter(([name]) => /npm|PLAYWRIGHT/.test(name))), {
		...VARIABLES_OF_THE_SHARED_FOLDER,
		npm_config_logs_dir: "/runs/r1/work/home/.npm/_logs",
	});
});

test("a command of a run with no shared folder gets no variable of npm or Playwright", () => {
	const names = Object.keys(commandEnvironment(PLAN, {}, "bwrap", {}));
	assert.deepEqual(
		names.filter((name) => /npm|PLAYWRIGHT/.test(name)),
		[],
	);
});

test("a variable of the machine wins over the variable of the shared folder with the same name", () => {
	const ofTheMachine = { npm_config_cache: "/home/a/.npm", OTHER: "kept" };
	const environment = commandEnvironment({ ...PLAN, shared: "/runs/.shared" }, {}, "sandbox-exec", ofTheMachine);
	assert.equal(environment.npm_config_cache, "/home/a/.npm");
	assert.equal(environment.PLAYWRIGHT_BROWSERS_PATH, "/runs/.shared/playwright-browsers");
	assert.equal(environment.OTHER, "kept");
	assert.equal(environment.HOME, PLAN.home);
});

const CODE = "/runs/r1/work/code";
const WRITES = "A command can write only in /runs/r1/work/code, /runs/r1/work/home and /runs/r1/work/tmp";
const SHARED = ", and in /runs/.shared, the folder that each run of this machine shares.";
const PURPOSES = {
	npm_config_cache: "npm cache",
	PLAYWRIGHT_BROWSERS_PATH: "Playwright browsers",
	PLAYWRIGHT_SKIP_BROWSER_GC: "Playwright browser cleanup",
};

for (const commandVariables of [
	{},
	{ npm_config_cache: "npm-sentinel" },
	{ PLAYWRIGHT_BROWSERS_PATH: "browser-sentinel" },
	{ PLAYWRIGHT_SKIP_BROWSER_GC: "gc-sentinel" },
	{ npm_config_cache: "", PLAYWRIGHT_BROWSERS_PATH: "browser-sentinel" },
	{
		npm_config_cache: "npm-sentinel",
		PLAYWRIGHT_BROWSERS_PATH: "browser-sentinel",
		PLAYWRIGHT_SKIP_BROWSER_GC: "gc-sentinel",
	},
]) {
	const names = Object.keys(commandVariables);
	test(`the first message distinguishes shell defaults from machine settings: ${names.join(", ") || "none"}`, () => {
		const choice = sandboxChoiceOf({ runsFolder: "/runs", commandVariables }, MAC);
		const line = sandboxLine(choice, CODE);
		const machine = commandVariablesLine(choice) ?? "";
		const environment = commandEnvironment({ ...PLAN, shared: "/runs/.shared" }, {}, "sandbox-exec", commandVariables);
		assert.ok(line.includes(`${WRITES}${SHARED}`), line);
		assert.doesNotMatch(line + machine, /sentinel|downloads only|In the shared folder npm/);
		for (const [name, purpose] of Object.entries(PURPOSES)) {
			if (names.includes(name)) {
				assert.ok(!line.includes(name) && !line.includes(purpose), line);
				assert.ok(machine.includes(`${name} (${purpose})`), machine);
			} else {
				assert.ok(line.includes(`${name}='${environment[name]}' (${purpose})`), line);
				assert.ok(!machine.includes(name), machine);
			}
		}
		assert.equal(line.includes("Shell defaults:"), names.length < Object.keys(PURPOSES).length);
	});
}

test("the loop reads the shared folder as no run, names it in no line, and never deletes it", () => {
	const runs = mkdtempSync(join(tmpdir(), "limen-runs-"));
	const shared = sandboxChoiceOf({}, { ...MAC, environment: { LIMEN_RUNS_DIR: runs } }).shared ?? "";
	mkdirSync(join(shared, "npm-cache"), { recursive: true });
	assert.deepEqual(readRunsFolder(runs), { runs: [], others: [] });
	const printed: string[] = [];
	removeOldRuns(runs, Date.now() + 365 * 24 * 60 * 60 * 1000, (line) => printed.push(line));
	assert.deepEqual([existsSync(join(shared, "npm-cache")), printed], [true, []]);
});
