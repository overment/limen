import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LOOK_FOR_OLD_RUNS_EACH_MS, removeOldRuns, removerOfOldRuns } from "../host/machine.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const foldersIn = (runsRoot: string) =>
	readdirSync(runsRoot)
		.filter((name) => !name.startsWith("."))
		.sort();

function runsFolder() {
	const runsRoot = join(mkdtempSync(join(tmpdir(), "limen-old-runs-")), "runs");
	mkdirSync(runsRoot);
	const lines: string[] = [];
	const ended = (issue: number, daysAgo: number, pid?: number) =>
		putRun(runsRoot, {
			repository: ALPHA,
			issue,
			started: NOW - (daysAgo + 1) * DAY_MS,
			over: NOW - daysAgo * DAY_MS,
			...(pid === undefined ? {} : { pid }),
		});
	return { runsRoot, lines, print: (line: string) => lines.push(line), ended };
}

test("a local end alone never authorizes removing work or records, even after 14 days", () => {
	const { runsRoot, lines, print, ended } = runsFolder();
	const old = ended(1, 15);
	const young = ended(2, 13);
	removeOldRuns(runsRoot, NOW, print);
	assert.deepEqual(foldersIn(runsRoot), [old, young]);
	assert.deepEqual(lines, []);
});

test("a live run stays, and so does a run whose end is not on GitHub yet, however old", () => {
	const { runsRoot, lines, print, ended } = runsFolder();
	const lives = ended(1, 30, process.pid);
	const notEnded = putRun(runsRoot, { repository: ALPHA, issue: 2, started: NOW - 30 * DAY_MS });
	removeOldRuns(runsRoot, NOW, print);
	assert.deepEqual(foldersIn(runsRoot), [lives, notEnded].sort());
	assert.deepEqual(lines, []);
});

test("a folder that is not a run stays, and nothing goes from a runs folder that is a link", () => {
	const { runsRoot, lines, print, ended } = runsFolder();
	mkdirSync(join(runsRoot, "notes", "record"), { recursive: true });
	const old = ended(1, 30);
	const link = `${runsRoot}-link`;
	symlinkSync(runsRoot, link);
	removeOldRuns(link, NOW, print);
	assert.deepEqual(foldersIn(runsRoot), [old, "notes"].sort());
	removeOldRuns(runsRoot, NOW, print);
	assert.deepEqual(foldersIn(runsRoot), [old, "notes"].sort());
	assert.equal(lines.length, 0);
});

test("the watch looks for old runs at its start and then at most once an hour", () => {
	const { runsRoot, lines, print, ended } = runsFolder();
	let now = NOW;
	const removeOld = removerOfOldRuns(runsRoot, { now: () => now, print, retention: { acquire: () => undefined } });
	ended(1, 20);
	removeOld();
	ended(2, 20);
	now += LOOK_FOR_OLD_RUNS_EACH_MS - 1;
	removeOld();
	assert.equal(lines.length, 1);
	now += 1;
	removeOld();
	assert.equal(foldersIn(runsRoot).length, 2);
	assert.equal(lines.length, 3);
});

test("limen watch keeps an unverified end on its first tick", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
	const now = Date.now();
	const old = putRun(world.runsRoot, {
		repository: ALPHA,
		issue: 1,
		started: now - 20 * DAY_MS,
		over: now - 19 * DAY_MS,
	});
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(foldersIn(world.runsRoot), [old]);
});
