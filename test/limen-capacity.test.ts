import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { ENGINE_OUTPUT_FILE, LOCAL_RUN_FILE, OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { bootTimeMs, WATCH_LOCK_FILE } from "../extension/watch-lock.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { lockLineOf } from "../host/lock-file.ts";
import { DRAIN_FILE } from "../host/machine.ts";
import { createRunFolder, runFolderName, runFolderOf, writeLocalRun } from "../host/run-folder.ts";
import { MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE } from "../host/settings.ts";
import { WATCH_BUILD_FILE } from "../host/watch-build.ts";
import { limenWorld } from "./limen-world.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const NOW = Date.parse("2026-12-12T00:00:00Z");
const REPOSITORY = "private/hidden";
const RUN = { repository: REPOSITORY, issue: 7, started: NOW - 30 * DAY_MS };
const SETTINGS = { repositories: [REPOSITORY], limits: { mostRunsAtOneTime: 5 } };
const JSON_FLAGS = ["--capacity", "--json"];

function fixture() {
	const { parts, calls } = limenWorld();
	const home = realpathSync(parts.watch.home);
	const root = join(home, "runs");
	const config = join(home, "settings");
	const environment: Record<string, string> = { LIMEN_CONFIG: config, LIMEN_RUNS_DIR: root };
	mkdirSync(root);
	writeFileSync(config, JSON.stringify(SETTINGS));
	let forbiddenCalls = 0;
	const forbidden = () => {
		forbiddenCalls++;
		return assert.fail("Local evidence only");
	};
	const watch = { ...parts.watch, environment, home, now: () => NOW, store: forbidden, gh: forbidden, git: forbidden };
	async function call(args = JSON_FLAGS, expected = 0) {
		const script = scriptedTerminal();
		const code = await dispatch(["doctor", ...args], {
			...parts,
			terminal: script.terminal,
			watch,
			stopSignal: forbidden,
		});
		assert.deepEqual(calls, []);
		assert.equal(forbiddenCalls, 0);
		assert.equal(code, expected, script.raw());
		assert.ok(!script.raw().includes(home));
		assert.doesNotMatch(script.raw(), /private|hidden|secret/);
		return script.raw();
	}
	const report = async (expected = 0) => JSON.parse(await call(JSON_FLAGS, expected));
	return { home, root, config, environment, call, report };
}

function historicalRun(root: string, role: string, { repository = REPOSITORY, issue = 11, now = NOW } = {}) {
	const run = `${basename(repository)}-${issue}-${role}-2`;
	const record = join(root, run, "record");
	const local = join(record, LOCAL_RUN_FILE);
	const over = join(record, OVER_FILE);
	const facts = {
		repository,
		issue,
		run,
		attempt: 2,
		pid: 2 ** 22 + 1,
		branch: `run/${issue}`,
		defaultBranch: "main",
		base: "a".repeat(40),
		pushed: "a".repeat(40),
		branchOnRemote: false,
		started: now - 5_000,
		model: "fake-model high",
		sandbox: "sandbox-exec",
	};
	mkdirSync(record, { recursive: true });
	writeFileSync(local, `${JSON.stringify(facts, null, 2)}\n`);
	writeFileSync(over, `${new Date(now - 1_000).toISOString()}\n`);
	return { local, over, facts };
}

function liveRunOf(root: string, role: "reviewer" | "maintainer") {
	const run = `hidden-9-${role}-2`;
	const { record } = createRunFolder(root, run);
	writeLocalRun(record, {
		...RUN,
		run,
		issue: 9,
		attempt: 2,
		branch: "run/9",
		pid: process.pid,
		base: "a",
		pushed: "b",
		defaultBranch: "main",
		branchOnRemote: true,
		model: "secret",
		sandbox: "none",
		...(role === "reviewer" ? { review: { pullRequest: 11, commit: "b" } } : {}),
	});
}

test("a live maintainer takes a place of the machine and has its own count, which is absent when there is none", async () => {
	const { root, call, report } = fixture();
	const before = await report();
	assert.equal("liveMaintainers" in before, false);
	liveRunOf(root, "maintainer");
	const after = await report();
	assert.deepEqual([after.liveBuilders, after.liveMaintainers], [0, 1]);
	assert.equal(after.physicalHeadroom, before.physicalHeadroom - 1);
	assert.match(await call(["--capacity"]), /Live by PID: builders 0, reviewers 0, maintainers 1\./);
});

test("the text and JSON count unfinished records across owners and layouts, not handoffs or retained ends", async () => {
	const { root, call, report, config } = fixture();
	for (const repository of [REPOSITORY, "other/hidden"]) {
		putRun(root, { ...RUN, repository, pid: process.pid }, "scoped");
	}
	liveRunOf(root, "reviewer");
	putRun(root, { ...RUN, issue: 10, pid: process.pid, over: NOW - 29 * DAY_MS });
	const pending = runFolderOf(root, putRun(root, { ...RUN, issue: 12 }));
	writeFileSync(join(pending.record, RESULT_FILE), JSON.stringify({ outcome: "ready", summary: "secret" }));
	writeFileSync(join(root, WATCH_LOCK_FILE), lockLineOf(process.pid));
	writeFileSync(join(root, DRAIN_FILE), "");
	const control = await report();
	historicalRun(root, "manager");
	historicalRun(root, "researcher", { issue: 13 });
	assert.deepEqual(await report(), control);
	assert.deepEqual(control, {
		observedAt: "2026-12-12T00:00:00.000Z",
		configuredCeiling: 5,
		watchLock: "live-pid",
		watchCommit: null,
		liveRunCommits: ["unknown", "unknown", "unknown"],
		drain: "present",
		liveBuilders: 2,
		liveReviewers: 1,
		unfinishedWithoutLiveEngine: 1,
		physicalHeadroom: 2,
		eligibility: "not-checked",
		diagnostics: [],
	});
	assert.equal(
		await call(["--capacity"]),
		[
			"Local capacity at 2026-12-12T00:00:00.000Z",
			"Configured ceiling: 5 (on disk, not necessarily active)",
			"Watch lock: live-pid (not a heartbeat). Drain marker: present.",
			"Live by PID: builders 2, reviewers 1.",
			"Unfinished without live engine: 1.",
			"Physical headroom: 2. Eligibility: not-checked.",
			"",
		].join("\n"),
	);
	writeFileSync(config, JSON.stringify({ repositories: [REPOSITORY] }));
	const lower = await report();
	assert.equal(lower.configuredCeiling, MOST_RUNS_AT_ONE_TIME_ON_A_MACHINE);
	assert.equal(lower.physicalHeadroom, 0);
});

test("an ended manager leaves the live builder count and headroom unchanged", async () => {
	const { root, report } = fixture();
	putRun(root, { ...RUN, issue: 12, pid: process.pid });
	const control = await report();
	assert.equal(control.liveBuilders, 1);
	assert.equal(control.physicalHeadroom, 4);
	historicalRun(root, "manager");
	assert.deepEqual(await report(), control);
});

test("a manager needs a reliable local end and a gone PID, even for a dot repository", async (t) => {
	const { root, report, home } = fixture();
	const { local, over, facts } = historicalRun(root, "manager", { repository: "octo/.github" });
	assert.equal((await report()).physicalHeadroom, 5);
	const marker = readFileSync(over, "utf8");
	const outside = join(home, "secret");
	renameSync(over, outside);
	assert.equal((await report(1)).physicalHeadroom, null);
	symlinkSync(outside, over);
	assert.equal((await report(1)).physicalHeadroom, null);
	unlinkSync(over);
	const outsideRun = [facts.started - 1, NOW + 1].map((time) => `${new Date(time).toISOString()}\n`);
	for (const text of ["", "secret", marker.trim(), `${marker}\n`, ...outsideRun]) {
		writeFileSync(over, text);
		assert.equal((await report(1)).physicalHeadroom, null);
	}
	writeFileSync(over, marker);
	writeFileSync(local, JSON.stringify({ ...facts, pid: process.pid }));
	assert.equal((await report(1)).physicalHeadroom, null);
	t.mock.method(process, "kill", () => {
		throw Object.assign(new Error("secret"), { code: "EPERM" });
	});
	assert.equal((await report(1)).physicalHeadroom, null);
});

test("an end cannot excuse an unknown role or inconsistent legacy identity", async () => {
	const { root, report } = fixture();
	putRun(root, { ...RUN, pid: process.pid });
	for (const repository of [REPOSITORY, "octo/.github"]) {
		const { facts } = historicalRun(root, "invented", { repository });
		assert.equal((await report(1)).physicalHeadroom, null);
		rmSync(join(root, facts.run), { recursive: true });
	}
	const { local, facts } = historicalRun(root, "manager");
	for (const change of [
		{ run: "hidden-11-researcher-2" },
		{ repository: "octo/other" },
		{ issue: 12, branch: "run/12" },
		{ branch: "run/12" },
		{ attempt: 1 },
		{ review: { pullRequest: 12, commit: facts.base } },
		{ pid: 0 },
	]) {
		writeFileSync(local, JSON.stringify({ ...facts, ...change }));
		const result = await report(1);
		assert.equal(result.liveBuilders, null);
		assert.equal(result.liveReviewers, null);
		assert.equal(result.unfinishedWithoutLiveEngine, null);
		assert.equal(result.physicalHeadroom, null);
		assert.deepEqual(result.diagnostics, ["Run inventory incomplete."]);
	}
	writeFileSync(local, JSON.stringify(facts));
	renameSync(join(root, facts.run), join(root, runFolderName(facts.repository, facts.run)));
	assert.equal((await report(1)).physicalHeadroom, null);
});

test("capacity rejects mixed modes before ordinary checks and never echoes unsupported arguments", async () => {
	const { call } = fixture();
	for (const args of [["--engine"], ["--repo", REPOSITORY], ["--repo=secret"], ["--secret"], ["secret"]]) {
		await call([...args, "--capacity"], 2);
	}
	await call(["--capacity=secret"], 2);
	await call(["--json", "--capacity"]);
});

test("an empty root, a stale watch and a missing root are distinct; nothing takes or repairs the lock", async () => {
	const { root, report } = fixture();
	const lock = join(root, WATCH_LOCK_FILE);
	const empty = await report();
	assert.equal(empty.watchLock, "absent");
	assert.equal(empty.drain, "absent");
	assert.equal(empty.liveBuilders, 0);
	assert.equal(empty.physicalHeadroom, 5);
	assert.equal(existsSync(lock), false);
	for (const line of [lockLineOf(2 ** 22 + 1), `${process.pid} ${bootTimeMs() - DAY_MS}\n`]) {
		writeFileSync(lock, line);
		const before = lstatSync(lock, { bigint: true }).ctimeNs;
		const stale = await report();
		assert.equal(stale.watchLock, "stale");
		assert.equal(stale.physicalHeadroom, 5);
		assert.equal(lstatSync(lock, { bigint: true }).ctimeNs, before);
	}
	rmSync(root, { recursive: true });
	const missing = await report(1);
	assert.equal(missing.configuredCeiling, 5);
	assert.equal(missing.watchLock, "unknown");
	assert.equal(missing.drain, "unknown");
	assert.equal(missing.liveBuilders, null);
	assert.equal(missing.liveReviewers, null);
	assert.equal(missing.unfinishedWithoutLiveEngine, null);
	assert.equal(missing.physicalHeadroom, null);
	assert.equal(existsSync(root), false);
});

test("environment, configured and XDG runs folders keep their precedence; a bad config gives no default", async () => {
	const { home, root, config, environment, report } = fixture();
	const configured = join(home, "configured");
	putRun(configured, RUN);
	writeFileSync(config, JSON.stringify({ ...SETTINGS, runsFolder: configured }));
	assert.equal((await report()).unfinishedWithoutLiveEngine, 0);
	Reflect.deleteProperty(environment, "LIMEN_RUNS_DIR");
	assert.equal((await report()).unfinishedWithoutLiveEngine, 1);
	environment.XDG_DATA_HOME = home;
	const places = limenPlacesOf({ home, environment });
	putRun(places.runs, { ...RUN, pid: process.pid });
	writeFileSync(config, JSON.stringify(SETTINGS));
	assert.equal((await report()).liveBuilders, 1);
	for (const content of ["secret", '{"repositories":[]}', " ".repeat(256 * 1024) + JSON.stringify(SETTINGS)]) {
		writeFileSync(config, content);
		const invalid = await report(1);
		assert.equal(invalid.configuredCeiling, null);
		assert.equal(invalid.liveBuilders, null);
		assert.equal(invalid.physicalHeadroom, null);
	}
	rmSync(config);
	environment.LIMEN_RUNS_DIR = root;
	assert.equal((await report(1)).configuredCeiling, null);
});

test("a duplicate reference key leaves capacity and the configured runs folder unknown", async () => {
	const { root, config, environment, report } = fixture();
	Reflect.deleteProperty(environment, "LIMEN_RUNS_DIR");
	const references = { [REPOSITORY]: [{ id: "alpha", sha256: "a".repeat(64) }] };
	const valid = JSON.stringify({ ...SETTINGS, runsFolder: root, references });
	writeFileSync(config, valid);
	assert.equal((await report()).physicalHeadroom, 5);
	writeFileSync(config, valid.replace('"id":', '"id":"old","id":'));
	const invalid = await report(1);
	assert.equal(invalid.configuredCeiling, null);
	assert.equal(invalid.liveBuilders, null);
	assert.equal(invalid.physicalHeadroom, null);
	assert.ok(invalid.diagnostics.includes("Configuration unavailable or invalid."));
});

test("a configuration path ending in a directory component cannot select a ceiling or runs folder", async () => {
	const { root, config, environment, report } = fixture();
	writeFileSync(config, JSON.stringify({ ...SETTINGS, runsFolder: root }));
	Reflect.deleteProperty(environment, "LIMEN_RUNS_DIR");
	for (const suffix of ["/", "/."]) {
		environment.LIMEN_CONFIG = config + suffix;
		const invalid = await report(1);
		assert.equal(invalid.configuredCeiling, null);
		assert.equal(invalid.liveBuilders, null);
		assert.equal(invalid.physicalHeadroom, null);
	}
});

for (const variable of ["LIMEN_CONFIG", "LIMEN_RUNS_DIR"]) {
	test(`an overlong ${variable} cannot become readable by collapsing separators`, async () => {
		const { root, config, environment, report } = fixture();
		const path = variable === "LIMEN_CONFIG" ? config : root;
		environment[variable] = `${dirname(path)}//${basename(path)}`;
		assert.equal((await report()).physicalHeadroom, 5);
		const overlong = dirname(path) + "/".repeat(5_000) + basename(path);
		assert.throws(() => lstatSync(overlong), { code: "ENAMETOOLONG" });
		environment[variable] = overlong;
		assert.equal((await report(1)).physicalHeadroom, null);
	});
}

test("only an uncertain interrupted start makes the live count a lower bound", async () => {
	const { root, report } = fixture();
	putRun(root, { ...RUN, pid: process.pid });
	const { folder } = createRunFolder(root, runFolderName(REPOSITORY, "hidden-8-reviewer-1"));
	const partial = createRunFolder(root, "hidden-9-builder-1").folder;
	const file = join(partial.record, ".local.json.tmp");
	writeFileSync(file, "");
	const uncertain = await report(1);
	assert.equal(uncertain.interrupted, 1);
	assert.equal(uncertain.liveBuilders, 1);
	assert.equal(uncertain.physicalHeadroom, null);
	rmSync(file);
	const complete = await report();
	assert.equal(complete.interrupted, undefined);
	assert.equal(complete.liveBuilders, 1);
	assert.equal(complete.physicalHeadroom, 4);
	assert.deepEqual(complete.liveRunCommits, ["unknown"]);
	rmSync(folder.work, { recursive: true });
	assert.equal((await report(1)).interrupted, 1);
	symlinkSync(partial.work, folder.work);
	assert.equal((await report(1)).physicalHeadroom, null);
});

test("invalid, missing, oversized or inconsistent run evidence makes counts and headroom unknown", async () => {
	const { root, report, call } = fixture();
	putRun(root, { ...RUN, pid: process.pid });
	const name = putRun(root, { ...RUN, repository: "other/hidden" }, "scoped");
	const { record } = runFolderOf(root, name);
	const local = join(record, LOCAL_RUN_FILE);
	const over = join(record, OVER_FILE);
	for (const marker of ["", "secret", "x".repeat(26), `${new Date(NOW + 1).toISOString()}\n`]) {
		writeFileSync(over, marker);
		assert.equal((await report(1)).physicalHeadroom, null);
	}
	rmSync(over);
	const original = join(root, "hidden-7-builder-1");
	renameSync(original, join(root, runFolderName("third/hidden", "hidden-7-builder-1")));
	assert.equal((await report(1)).liveBuilders, null);
	rmSync(join(root, runFolderName("third/hidden", "hidden-7-builder-1")), { recursive: true });
	for (const pid of [0, -1, 0.5, 2 ** 32 + process.pid]) {
		putRun(root, { ...RUN, pid });
		assert.equal((await report(1)).physicalHeadroom, null);
	}
	putRun(root, { ...RUN, pid: process.pid });
	const oversized = " ".repeat(65_536) + readFileSync(local, "utf8");
	for (const content of ["secret", "{}", oversized]) {
		writeFileSync(local, content);
		assert.equal((await report(1)).liveBuilders, null);
	}
	rmSync(local);
	const partial = await report(1);
	assert.equal(partial.liveBuilders, 1);
	assert.equal(partial.interrupted, 1);
	assert.equal(partial.physicalHeadroom, null);
	assert.match(await call(["--capacity"], 1), /Counts are lower bounds/);
});

test("links and unsafe control files cannot supply evidence", async () => {
	const { home, root, config, report } = fixture();
	const { record } = runFolderOf(root, putRun(root, RUN));
	const local = join(record, LOCAL_RUN_FILE);
	const lock = join(root, WATCH_LOCK_FILE);
	for (const text of ["", "secret", "1 2 3\n", "0\n", "x".repeat(129)]) {
		writeFileSync(lock, text);
		const invalid = await report(1);
		assert.equal(invalid.watchLock, "unknown");
		assert.equal(invalid.physicalHeadroom, null);
	}
	writeFileSync(lock, lockLineOf(process.pid));
	writeFileSync(join(root, DRAIN_FILE), "");
	writeFileSync(join(record, OVER_FILE), `${new Date(NOW).toISOString()}\n`);
	const external = join(home, "secret");
	linkSync(local, external);
	assert.equal((await report(1)).physicalHeadroom, null);
	rmSync(external);
	for (const path of [
		config,
		lock,
		join(root, DRAIN_FILE),
		local,
		join(record, OVER_FILE),
		record,
		dirname(record),
		root,
	]) {
		renameSync(path, external);
		symlinkSync(external, path);
		assert.equal((await report(1)).physicalHeadroom, null);
		unlinkSync(path);
		renameSync(external, path);
	}
});

function changeUntilTheClockOfTheFileSystemMoves(folder: string) {
	const changedAt = () => lstatSync(folder, { bigint: true }).ctimeNs;
	const before = changedAt();
	for (let change = 0; changedAt() === before; change++) {
		mkdirSync(join(folder, `.new-${change}`));
	}
}

test("a changing root or a denied PID probe cannot advertise slots", async (t) => {
	const { root, report } = fixture();
	putRun(root, { ...RUN, pid: process.pid });
	const probe = t.mock.method(process, "kill", (pid: number, signal: number) => {
		assert.equal(pid, process.pid);
		assert.equal(signal, 0);
		changeUntilTheClockOfTheFileSystemMoves(root);
		return true;
	});
	assert.equal((await report(1)).watchLock, "unknown");
	probe.mock.mockImplementation(() => {
		throw Object.assign(new Error("secret"), { code: "EPERM" });
	});
	assert.equal((await report(1)).liveBuilders, null);
});

test("a legacy run for a dot repository counts towards slot use and needs a readable record", async () => {
	const { root, report } = fixture();
	const name = putRun(root, { ...RUN, repository: "octo/.github", pid: process.pid }, "legacy");
	const live = await report();
	assert.equal(live.liveBuilders, 1);
	assert.equal(live.physicalHeadroom, 4);
	unlinkSync(join(runFolderOf(root, name).record, LOCAL_RUN_FILE));
	assert.equal((await report(1)).physicalHeadroom, null);
});

test("capacity separates the active watch receipt from the starting build of a detached engine", async () => {
	const { root, report } = fixture();
	const boot = bootTimeMs();
	const commit = "a".repeat(40);
	const releaseCommit = "b".repeat(40);
	const name = putRun(root, { ...RUN, pid: process.pid });
	const local = join(root, name, "record", LOCAL_RUN_FILE);
	writeFileSync(local, JSON.stringify({ ...JSON.parse(readFileSync(local, "utf8")), releaseCommit }));
	writeFileSync(join(root, WATCH_LOCK_FILE), lockLineOf(process.pid, boot));
	const receipt = join(root, WATCH_BUILD_FILE);
	writeFileSync(receipt, JSON.stringify({ pid: process.pid, bootTimeMs: boot, commit }), { mode: 0o600 });
	const result = await report();
	assert.equal(result.watchCommit, commit);
	assert.deepEqual(result.liveRunCommits, [releaseCommit]);
	chmodSync(receipt, 0o644);
	assert.equal((await report()).watchCommit, null);
	chmodSync(receipt, 0o600);
	const uid = process.getuid;
	assert.ok(uid);
	try {
		process.getuid = () => lstatSync(receipt).uid + 1;
		assert.equal((await report()).watchCommit, null);
	} finally {
		process.getuid = uid;
	}
	writeFileSync(receipt, JSON.stringify({ pid: process.pid, bootTimeMs: boot - 1, commit }));
	assert.equal((await report()).watchCommit, null);
});

test("the root scan counts dot names towards its limit but never descends into shared data", async () => {
	const { root, report } = fixture();
	putRun(join(root, ".shared"), { ...RUN, pid: process.pid });
	assert.equal((await report()).liveBuilders, 0);
	for (let i = 0; i < 2_000; i++) {
		writeFileSync(join(root, `.other-${i}`), "");
	}
	const partial = await report(1);
	assert.equal(partial.truncated, true);
	assert.equal(partial.physicalHeadroom, null);
	assert.equal(partial.liveBuilders, 0);
});

test("only bounded metadata is opened, not ordinary doctor inputs, transcripts, handoffs or work", async (t) => {
	const { root, report } = fixture();
	const { work, record } = runFolderOf(root, putRun(root, RUN));
	writeFileSync(join(work, "secret"), "secret");
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), "secret");
	writeFileSync(join(record, RESULT_FILE), "secret");
	const network = t.mock.method(globalThis, "fetch", () => assert.fail("No network"));
	const whole = t.mock.method(fs, "readFileSync");
	const opens = t.mock.method(fs, "openSync");
	const listings = t.mock.method(fs, "opendirSync");
	const lists = t.mock.method(fs, "readdirSync");
	syncBuiltinESMExports();
	try {
		assert.equal((await report()).unfinishedWithoutLiveEngine, 1);
		assert.equal(network.mock.callCount(), 0);
		assert.equal(whole.mock.callCount(), 0);
		assert.equal(listings.mock.callCount(), 1);
		assert.equal(lists.mock.callCount(), 0);
		const names = opens.mock.calls
			.filter(({ arguments: [, flags] }) => !(Number(flags) & fs.constants.O_DIRECTORY))
			.map(({ arguments: [path] }) => basename(String(path)));
		assert.ok(names.includes(LOCAL_RUN_FILE));
		for (const name of ["work", "secret", ENGINE_OUTPUT_FILE, RESULT_FILE]) {
			assert.ok(!names.includes(name));
		}
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("the entry runs without child processes or write permission, leaving an old run and the drain intact", () => {
	const { home, root, environment } = fixture();
	const now = Date.now();
	const name = putRun(root, { ...RUN, started: now - 30 * DAY_MS, over: now - 29 * DAY_MS });
	historicalRun(root, "manager", { now });
	historicalRun(root, "researcher", { now, issue: 13 });
	putRun(root, { ...RUN, issue: 12, started: now, pid: process.pid });
	const drain = join(root, DRAIN_FILE);
	writeFileSync(drain, "");
	const child = spawnSync(
		process.execPath,
		["--permission", "--allow-fs-read=*", "bin/limen.ts", "doctor", ...JSON_FLAGS],
		{
			env: { ...environment, HOME: home },
			encoding: "utf8",
		},
	);
	assert.equal(child.status, 0, child.stderr);
	const result = JSON.parse(child.stdout);
	assert.equal(result.drain, "present");
	assert.equal(result.liveBuilders, 1);
	assert.equal(result.physicalHeadroom, 4);
	assert.ok(existsSync(drain));
	assert.ok(existsSync(join(root, name)));
	assert.equal(existsSync(join(root, WATCH_LOCK_FILE)), false);
});
