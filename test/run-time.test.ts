import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { LOCAL_RUN_FILE, SESSION_FOLDER } from "../extension/record.ts";
import { runFolderOf } from "../host/run-folder.ts";
import { runTime } from "../machine/run-time.ts";
import { putRun } from "./runs-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const from = "2026-12-12";
const until = "2026-12-13";
const startOfTheRange = Date.parse(from);
const NOON = 12 * 60;
const repository = "octo/alpha";
const at = (minute: number) => startOfTheRange + minute * 60_000;
const line = (minute: number, message?: object) =>
	JSON.stringify({ type: message ? "message" : "session", timestamp: new Date(at(minute)).toISOString(), message });
const call = (minute: number, id: string, name: string, args: object) =>
	line(minute, { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] });
const result = (minute: number, toolCallId: string, text = "") =>
	line(minute, { role: "toolResult", toolCallId, content: [{ type: "text", text }] });
const rootOfTest = () => realpathSync(tempFolderOfATest("run-time-"));

type RunOfTest = {
	readonly issue: number;
	readonly lines?: readonly string[];
	readonly started?: number;
	readonly over?: number | null;
	readonly facts?: object;
};

function put(root: string, { issue, lines, started = NOON, over = NOON + 60, facts = {} }: RunOfTest) {
	const ended = over === null ? {} : { over: at(over) };
	const name = putRun(root, { repository, issue, started: at(started), ...ended }, "scoped");
	const { record } = runFolderOf(root, name);
	const local = join(record, LOCAL_RUN_FILE);
	writeFileSync(local, JSON.stringify({ ...JSON.parse(readFileSync(local, "utf8")), ...facts }));
	if (lines) {
		mkdirSync(join(record, SESSION_FOLDER));
		writeFileSync(join(record, SESSION_FOLDER, "one.jsonl"), `${lines.join("\n")}\n`);
	}
	return record;
}

const startFacts = (trigger: string) => ({
	trigger,
	issueDigest: "a".repeat(64),
	fixedPromptDigest: "b".repeat(64),
	initialHead: "c".repeat(40),
	nodeVersion: "v24.0.0",
	workspaceReadyAt: at(NOON),
});

test("calls that overlap count once, as tests before waiting before other commands, and the rest is thinking", async () => {
	const root = rootOfTest();
	const lines = [
		line(NOON),
		call(NOON + 6, "a", "bash", { command: "cd app && npm run check" }),
		call(NOON + 6, "b", "bash", { command: "sleep 1080" }),
		call(NOON + 6, "c", "read", { path: "notes.md" }),
		result(NOON + 18, "a"),
		result(NOON + 24, "b"),
		result(NOON + 30, "c"),
		line(NOON + 60),
	];
	put(root, { issue: 1, lines });
	const report = await runTime(root, from, until);
	assert.equal(report.runs, 1);
	assert.equal(report.incompleteRuns, 0);
	assert.deepEqual(report.hours, { total: 1, tests: 0.2, waiting: 0.1, otherCommands: 0.1, thinkingAndWriting: 0.6 });
});

test("a wait for a background job counts once as the kind of that job, and only while the agent waits", async () => {
	const root = rootOfTest();
	const lines = [
		line(NOON),
		call(NOON, "a", "job", { action: "start", command: "pytest -q" }),
		call(NOON, "b", "job", { action: "start", command: "build-assets" }),
		result(NOON + 6, "a", "Job 1 still runs after 360 s: pytest -q"),
		result(NOON + 6, "b", "Job 2 still runs after 360 s: build-assets"),
		call(NOON + 18, "c", "job", { action: "check", job: 1, wait_seconds: 300 }),
		call(NOON + 18, "d", "job", { action: "check", job: 2, wait_seconds: 300 }),
		result(NOON + 30, "c", "Job 1 ended with exit code 0 after 1800 s: pytest -q"),
		result(NOON + 36, "d", "Job 2 ended with exit code 0 after 2160 s: build-assets"),
		call(NOON + 36, "e", "job", { action: "check", job: 9, wait_seconds: 300 }),
		result(NOON + 42, "e", "No such job."),
		line(NOON + 60),
	];
	put(root, { issue: 1, lines });
	const { hours } = await runTime(root, from, until);
	assert.deepEqual(hours, { total: 1, tests: 0.3, waiting: 0.1, otherCommands: 0.1, thinkingAndWriting: 0.5 });
});

test("only the part of a run inside the range counts, and a run outside it does not", async () => {
	const root = rootOfTest();
	const testFrom = (start: number, end: number) => [
		line(start - 30),
		call(start, "a", "bash", { command: "cargo test" }),
		result(end, "a"),
		line(end + 30),
	];
	put(root, { issue: 1, started: -120, over: 120, lines: testFrom(-60, 60) });
	put(root, { issue: 2, started: 1380, over: 1560, lines: testFrom(1410, 1500) });
	put(root, { issue: 3, started: -300, over: -100, lines: testFrom(-240, -150) });
	put(root, { issue: 4, started: 1500, over: 1700, lines: testFrom(1550, 1600) });
	const report = await runTime(root, from, until);
	assert.equal(report.runs, 2);
	assert.deepEqual(report.hours, { total: 2.5, tests: 1.5, waiting: 0, otherCommands: 0, thinkingAndWriting: 1 });
});

test("a run with no readable session, a record with no identity and a run with no end are counted, never as zero hours", async () => {
	const root = rootOfTest();
	put(root, { issue: 1 });
	put(root, { issue: 2, lines: ["broken"] });
	writeFileSync(join(put(root, { issue: 3 }), LOCAL_RUN_FILE), "broken");
	put(root, { issue: 4, over: null, lines: [line(NOON), line(NOON + 60)] });
	put(root, { issue: 5, started: -300, over: -100 });
	const report = await runTime(root, from, until);
	assert.deepEqual(report.notMeasured, { noEnd: 1, unreadable: 2, unidentified: 1, runsFolderChanged: false });
	assert.deepEqual([report.runs, report.hours, report.byRole, report.byStart], [0, null, {}, {}]);
});

test("a session with a broken line or a call with no result is measured and counted as incomplete", async () => {
	const root = rootOfTest();
	const open = call(NOON + 30, "a", "bash", { command: "npm test" });
	put(root, { issue: 1, lines: [line(NOON), open, line(NOON + 60)] });
	put(root, { issue: 2, lines: [line(NOON), "{", line(NOON + 60)] });
	put(root, { issue: 3, lines: [line(NOON), line(NOON + 60)] });
	const report = await runTime(root, from, until);
	assert.deepEqual([report.runs, report.incompleteRuns], [3, 2]);
	assert.equal(report.hours?.tests, 0.5);
	assert.equal(report.hours?.total, 3);
});

test("a line longer than one read of the file is read whole", async () => {
	const root = rootOfTest();
	const long = "\u00e9".repeat(1_500_000);
	const lines = [
		line(NOON),
		call(NOON, "a", "bash", { command: `npm test ${long}` }),
		result(NOON + 30, "a", long),
		line(NOON + 60),
	];
	put(root, { issue: 1, lines });
	const report = await runTime(root, from, until);
	assert.deepEqual([report.incompleteRuns, report.hours?.tests], [0, 0.5]);
});

test("hours are grouped by role and by reason of the start, and an older record has an unknown reason", async () => {
	const root = rootOfTest();
	const lines = [line(NOON), line(NOON + 30)];
	const review = { pullRequest: 3, commit: "a".repeat(40) };
	put(root, { issue: 1, lines });
	put(root, { issue: 2, lines, facts: { startFacts: startFacts("conflict") } });
	put(root, { issue: 3, lines, facts: { startFacts: startFacts("review"), review } });
	const { byRole, byStart } = await runTime(root, from, until);
	const summary = (groups: typeof byRole) =>
		Object.entries(groups).map(([name, { runs, hours }]) => [name, runs, hours.total]);
	assert.deepEqual(summary(byRole), [
		["builder", 2, 1],
		["reviewer", 1, 0.5],
	]);
	assert.deepEqual(summary(byStart), [
		["conflict", 1, 0.5],
		["review", 1, 0.5],
		["unknown", 1, 0.5],
	]);
});

test("the script takes a repository and a test pattern, and prints no command, path or cause of a failure", () => {
	const root = rootOfTest();
	const command = "studio-private run-level";
	const lines = [line(NOON), call(NOON, "a", "bash", { command }), result(NOON + 60, "a", "private-output")];
	put(root, { issue: 1, lines });
	const run = (...args: string[]) =>
		spawnSync(process.execPath, ["bin/run-time.ts", ...args], { env: { LIMEN_RUNS_DIR: root }, encoding: "utf8" });
	const general = run(from, until, "OCTO/alpha");
	assert.equal(general.status, 0, general.stderr);
	assert.equal(JSON.parse(general.stdout).hours.otherCommands, 1);
	const named = run(from, until, repository, "--tests", "run-(level|room)");
	assert.equal(JSON.parse(named.stdout).hours.tests, 1);
	assert.equal(JSON.parse(named.stdout).testPattern, "run-(level|room)");
	assert.equal(JSON.parse(run(from, until, "octo/beta").stdout).runs, 0);
	assert.doesNotMatch(general.stdout + named.stdout, /private/);
	assert.ok(!general.stdout.includes(root));
	for (const failure of [
		run(from),
		run("2026-02-31", until),
		run(from, until, "private-name"),
		run(from, until, "--tests", "private("),
	]) {
		assert.equal(failure.status, 1);
		assert.equal(failure.stdout, "");
		assert.doesNotMatch(failure.stderr, /private|\.ts:|Error:/);
	}
});
