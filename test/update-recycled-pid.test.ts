import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { updateFactsOf } from "../bin/parts.ts";
import { LOCAL_RUN_FILE, OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { cleanup } from "../host/cleanup.ts";
import { lockLineOf, WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { drainFileIn, readRunsFolder, runsToDrain } from "../host/machine.ts";
import { localRunText, markOver, readLocalRun, runFolderOf } from "../host/run-folder.ts";
import { legacyDotRuns } from "../machine/update-legacy.ts";
import { restoreCopy } from "../machine/update-rollback.ts";
import { gitIn } from "./project-repository.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { GOOD_CONFIG, remoteWithAnOlderAndThisLimen, updateWorld } from "./update-world.ts";

const fileClock = Date.now;
const now = fileClock();
const later = now + DAY_MS;
const result = JSON.stringify({ role: "builder", outcome: "ready", summary: "private handoff" });

function processTable(t: TestContext) {
	const { spawnSync } = childProcess;
	const ps = { born: later, status: 0, output: "", onRead: () => {} };
	t.mock.method(Date, "now", () => later + DAY_MS);
	t.mock.method(childProcess, "spawnSync", (...args: Parameters<typeof spawnSync>) => {
		const [binary, argv, options] = args;
		if (binary !== "/bin/ps") {
			return spawnSync(...args);
		}
		assert.deepEqual(argv, ["-p", String(process.pid), "-o", "pid=", "-o", "lstart="]);
		assert.equal(options?.env?.LC_ALL, "C");
		assert.equal(options?.env?.TZ, "UTC");
		ps.onRead();
		const date = new Date(ps.born).toUTCString().split(" ");
		const start = `${date[0]?.slice(0, 3)} ${date[2]} ${Number(date[1])} ${date[4]} ${date[3]}`;
		const stdout = ps.output || `  ${process.pid} ${start}    \n`;
		return { status: ps.status, stdout: Buffer.from(stdout) };
	});
	syncBuiltinESMExports();
	t.after(() => {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	});
	return ps;
}

function closed(runs: string, repository = "octo/alpha", layout: "scoped" | "legacy" = "scoped") {
	const name = putRun(runs, { repository, issue: 7, pid: process.pid, started: now - DAY_MS }, layout);
	const { record } = runFolderOf(runs, name);
	const facts = readLocalRun(record);
	assert.ok(facts);
	const local = join(record, LOCAL_RUN_FILE);
	const handoff = join(record, RESULT_FILE);
	const over = join(record, OVER_FILE);
	writeFileSync(local, localRunText({ ...facts, pushed: "a".repeat(40), branchOnRemote: true }));
	writeFileSync(handoff, result);
	markOver(record, fileClock());
	return { local, handoff, over, record };
}

test("only a later birth for the same PID clears closed runs, without changing history or retention", async (t) => {
	const ps = processTable(t);
	const runs = tempFolderOfATest("limen-pid-");
	const { local, handoff, over } = closed(runs);
	closed(runs, "octo/beta", "legacy");
	closed(runs, "octo/.github", "legacy");
	const history = () => [local, handoff, over].map((path) => readFileSync(path, "utf8"));
	const before = history();
	const signals = t.mock.method(process, "kill", () => true);
	assert.deepEqual(runsToDrain(runs), []);
	assert.deepEqual(legacyDotRuns(runs), { pending: [], uncertain: [] });
	const cleaner = cleanup(runs, "studio", assert.fail);
	cleaner.expire(readRunsFolder(runs).runs, now + 30 * DAY_MS);
	await cleaner.settled();
	assert.deepEqual(history(), before);
	for (const born of [now - 1000, now, now + 1000, later + 2 * DAY_MS]) {
		ps.born = born;
		assert.equal(runsToDrain(runs).length, 2);
		assert.equal(legacyDotRuns(runs).pending.length, 1);
	}
	ps.born = later;
	ps.status = 1;
	assert.equal(runsToDrain(runs).length, 2);
	ps.status = 0;
	for (const output of ["bad", `${process.pid} Mon Feb 31 12:00:00 2025`, "1 Thu Jan  1 00:00:00 1970"]) {
		ps.output = output;
		assert.equal(runsToDrain(runs).length, 2);
	}
	assert.ok(signals.mock.calls.every(({ arguments: [pid, signal] }) => pid === process.pid && signal === 0));
});

function deniedProbe(): never {
	throw Object.assign(new Error("signal permission denied"), { code: "EPERM" });
}

test("EPERM requires independent proof of reuse for closed runs, including legacy dot names", (t) => {
	const ps = processTable(t);
	const runs = tempFolderOfATest("limen-pid-");
	const { handoff } = closed(runs);
	const legacy = closed(runs, "octo/.github", "legacy");
	const probe = t.mock.method(process, "kill", deniedProbe);
	assert.deepEqual(runsToDrain(runs), []);
	assert.deepEqual(legacyDotRuns(runs), { pending: [], uncertain: [] });
	const blocked = () => {
		assert.deepEqual(
			runsToDrain(runs).map((run) => run.processAlive),
			[true],
		);
		assert.deepEqual(legacyDotRuns(runs), { pending: [], uncertain: [dirname(legacy.record)] });
	};
	ps.born = now + 1000;
	blocked();
	ps.born = later;
	ps.status = 1;
	blocked();
	ps.status = 0;
	probe.mock.mockImplementation(() => {
		throw Object.assign(new Error("unknown probe failure"), { code: "EIO" });
	});
	blocked();
	probe.mock.mockImplementation(deniedProbe);
	ps.onRead = () => rmSync(handoff);
	rmSync(legacy.over);
	blocked();
	assert.ok(probe.mock.calls.every(({ arguments: [pid, signal] }) => pid === process.pid && signal === 0));
});

for (const presence of ["live", "denied"]) {
	for (const file of ["handoff", "local", "over"] as const) {
		test(`a ${presence} PID stays pending if ${file} is replaced at the final handoff read`, (t) => {
			processTable(t);
			t.mock.method(process, "kill", presence === "denied" ? deniedProbe : () => true);
			const runs = tempFolderOfATest("limen-pid-");
			const files = closed(runs);
			assert.deepEqual(runsToDrain(runs), []);
			const replacement = join(files.record, "replacement");
			writeFileSync(replacement, readFileSync(files[file]));
			if (file === "handoff") {
				writeFileSync(files.handoff, "invalid");
				markOver(files.record, fileClock());
			}
			const read = fs.readFileSync;
			let replaced = false;
			t.mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
				if (args[0] === files.handoff && !replaced) {
					renameSync(replacement, files[file]);
					replaced = true;
				}
				return read(...args);
			});
			syncBuiltinESMExports();
			const pending = runsToDrain(runs);
			assert.ok(replaced);
			assert.equal(pending.length, 1);
		});
	}
}

test("a later birth cannot excuse an open, inconsistent or unreadable handoff", (t) => {
	const ps = processTable(t);
	t.mock.method(process, "kill", () => true);
	const runs = tempFolderOfATest("limen-pid-");
	const { local, handoff, over, record } = closed(runs);
	const pending = () => assert.equal(runsToDrain(runs).length, 1);
	for (const marker of ["", "bad\n", new Date(now).toISOString(), `${new Date(now - 2 * DAY_MS).toISOString()}\n`]) {
		writeFileSync(over, marker);
		pending();
	}
	rmSync(over);
	pending();
	for (const text of ["bad", JSON.stringify({ role: "reviewer", verdict: "approve" })]) {
		writeFileSync(handoff, text);
		markOver(record, fileClock());
		pending();
	}
	rmSync(handoff);
	pending();
	symlinkSync(local, handoff);
	pending();
	rmSync(handoff);
	writeFileSync(handoff, result);
	markOver(record, fileClock());
	ps.onRead = () => rmSync(over);
	pending();
	ps.onRead = () => {};
	const facts = readLocalRun(record);
	assert.ok(facts);
	writeFileSync(local, localRunText({ ...facts, pushing: "b".repeat(40) }));
	markOver(record, fileClock());
	pending();
});

test("preview and drain exclude proven reuse despite EPERM but recheck a raced handoff after stopping", async (t) => {
	const remote = remoteWithAnOlderAndThisLimen();
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG, platform: "linux" });
	const { runs } = world.places;
	const service = join(world.home, ".config/systemd/user/limen-watch.service");
	mkdirSync(dirname(service), { recursive: true });
	writeFileSync(service, "");
	const { handoff } = closed(runs);
	closed(runs, "octo/.github", "legacy");
	const drain = drainFileIn(runs);
	const lock = join(runs, WATCH_LOCK_FILE);
	writeFileSync(drain, "owner");
	writeFileSync(lock, lockLineOf(process.pid));
	const steps: string[] = [];
	world.hooks.service = ({ call }) => {
		if (call.argv.includes("stop")) {
			steps.push("stop");
			rmSync(lock);
			const name = putRun(runs, { repository: "rook/beta", issue: 8, started: now, pid: process.pid });
			writeFileSync(join(runs, name, "record", RESULT_FILE), result);
		} else {
			steps.push("start");
			rmSync(drain);
			writeFileSync(lock, lockLineOf(process.pid));
		}
		return { status: 0, stdout: "", stderr: "" };
	};
	processTable(t);
	t.mock.method(process, "kill", deniedProbe);
	const real = world.parts.machine.program;
	const program: typeof real = (binary) =>
		binary === process.execPath ? () => ({ status: 0, stdout: "", stderr: "" }) : real(binary);
	const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
	assert.equal(await dispatch(["update", "--yes"], parts), 1);
	const shown = world.script.shown().replace(/\s+/g, " ");
	assert.match(shown, /Live runs \(none\)/);
	assert.match(shown, /Work remains after the stop: beta-8-builder-1 \(rook\/beta\)\./);
	assert.deepEqual(steps, ["stop", "start"]);
	assert.equal(gitIn(world.copy, "rev-parse", "HEAD"), remote.older);
	assert.equal(readFileSync(drain, "utf8"), "owner");
	assert.equal(readFileSync(handoff, "utf8"), result);
});

test("recovery after a failed launch requires fresh proof of PID reuse despite EPERM", (t) => {
	const remote = remoteWithAnOlderAndThisLimen();
	const world = updateWorld(remote, { at: "newer", config: GOOD_CONFIG });
	const { runs } = world.places;
	closed(runs);
	closed(runs, "octo/.github", "legacy");
	const ps = processTable(t);
	t.mock.method(process, "kill", deniedProbe);
	const restore = () => restoreCopy(updateFactsOf(world.parts), remote.newer, remote.older);
	ps.status = 1;
	assert.match(restore() ?? "", /Cannot confirm that all work is closed/);
	assert.equal(gitIn(world.copy, "rev-parse", "HEAD"), remote.newer);
	ps.status = 0;
	assert.equal(restore(), undefined);
	assert.equal(gitIn(world.copy, "rev-parse", "HEAD"), remote.older);
});
