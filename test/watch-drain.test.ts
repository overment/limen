import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { takeWatchLock } from "../host/lock-file.ts";
import { DRAIN_FILE } from "../host/machine.ts";
import { releasePaths } from "../host/release-path.ts";
import { LONGER_THAN_THE_LEASE_MS } from "./crash-world.ts";
import { runMarksOf } from "./fake-gh.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const CONFIG = { repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL };
const LIVE_RUN = "alpha-7-builder-1";
const RUN_OF_ANOTHER_MACHINE = "alpha-9-builder-1";
const DRAINS = "studio drains: it starts no new run";
const NO_LIVE_RUN = "studio drains and has no live run: an update can start.";
const TICK_THAT_LETS_THE_LIVE_RUN_FINISH = 3;

const marksOf = (issues: ReturnType<ReturnType<typeof watchWorld>["githubOf"]>, issue: number) =>
	runMarksOf(issues, issue).map((mark) => `${mark.run} ${mark.state} ${mark.outcome}`);

test(
	"a machine drains while a file .drain is in its runs folder: its live run goes on and ends as usual, it starts no run, takes over no expired lock and writes nothing to the issues that wait, its log says once that it drains and once that it has no live run, and the drain ends when a person deletes the file",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 20 });
		world.writeConfig(CONFIG);
		const github = world.githubOf(ALPHA);
		const bare = world.repositories[0]?.bare ?? "";
		const drainFile = join(world.runsRoot, DRAIN_FILE);
		github.addIssue({
			number: 7,
			labels: ["run:mac"],
			body: "Fake engine: wait-for-the-test",
			created_at: minutesAgo(10),
		});
		const whileItHadNoLiveRun = { lockOf8: "not seen", lockOf9: "not seen", comments: -1, labels: [""] };
		let drainedAt = 0;
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				assert.equal(lockIn(bare, 7)?.run, LIVE_RUN);
				writeFileSync(drainFile, "");
				github.addIssue({ number: 8, labels: ["run:mac"], body: "Fake engine: sleep", created_at: minutesAgo(5) });
				github.addIssue({ number: 9, labels: ["run:mac"], body: "Fake engine: sleep", created_at: minutesAgo(5) });
				const expired = lockOfAnotherMachine(RUN_OF_ANOTHER_MACHINE, Date.now() - LONGER_THAN_THE_LEASE_MS);
				anotherMachineLocks(bare, 9, expired);
			}
			if (tick.number === TICK_THAT_LETS_THE_LIVE_RUN_FINISH) {
				writeFileSync(join(world.folderOf(LIVE_RUN).record, "go-on"), "");
			}
			if (drainedAt === 0 && world.lines.includes(NO_LIVE_RUN)) {
				drainedAt = tick.number;
				whileItHadNoLiveRun.lockOf8 = lockIn(bare, 8)?.run ?? "none";
				whileItHadNoLiveRun.lockOf9 = `${lockIn(bare, 9)?.machine} ${lockIn(bare, 9)?.run}`;
				whileItHadNoLiveRun.comments = github.comments.filter((each) => [8, 9].includes(each.issue)).length;
				whileItHadNoLiveRun.labels = [8, 9].flatMap((issue) => github.issues.get(issue)?.labels ?? []);
				rmSync(drainFile);
			}
			const bothWentOn = lockIn(bare, 8) !== undefined && marksOf(github, 9).length > 0;
			if (drainedAt > 0 && bothWentOn) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0);
			const log = world.lines.join("\n");
			assert.deepEqual(marksOf(github, 7), [`${LIVE_RUN} ended ready`], log);
			assert.deepEqual(whileItHadNoLiveRun, {
				lockOf8: "none",
				lockOf9: `other ${RUN_OF_ANOTHER_MACHINE}`,
				comments: 0,
				labels: ["run:mac", "run:mac"],
			});
			assert.equal(world.lines.filter((line) => line.startsWith(DRAINS)).length, 1, log);
			assert.equal(world.lines.filter((line) => line === NO_LIVE_RUN).length, 1, log);
			const drains = world.lines.findIndex((line) => line.startsWith(DRAINS));
			const ended = world.lines.findIndex((line) => line.includes(`published ${LIVE_RUN}: ready`));
			assert.ok(drains < ended && ended < world.lines.indexOf(NO_LIVE_RUN), log);
			const endsTheDrain = world.lines.indexOf(`studio ends its drain: ${drainFile} is gone, so it starts runs again.`);
			const claims = world.lines.findIndex((line) => line.includes("claimed attempt 1 of #8"));
			assert.ok(world.lines.indexOf(NO_LIVE_RUN) < endsTheDrain && endsTheDrain < claims, log);
			assert.equal(lockIn(bare, 8)?.run, "alpha-8-builder-1");
			assert.deepEqual(marksOf(github, 9), [`${RUN_OF_ANOTHER_MACHINE} ended died`]);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test("a Mac watch starting during a release switch preserves a drain without a matching receipt", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(CONFIG);
	const drain = join(world.runsRoot, DRAIN_FILE);
	mkdirSync(world.runsRoot, { recursive: true });
	mkdirSync(releasePaths(world.parts).guard, { recursive: true });
	writeFileSync(drain, "owner");
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0);
	assert.equal(existsSync(drain), true);
	assert.ok(world.lines.includes(NO_LIVE_RUN));
});

test("a watch that starts ends the drain of its machine with one line, and a watch that cannot take the runs folder leaves the drain alone", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(CONFIG);
	const drainFile = join(world.runsRoot, DRAIN_FILE);
	mkdirSync(world.runsRoot, { recursive: true });
	writeFileSync(drainFile, "");
	const another = takeWatchLock(world.runsRoot, process.pid);
	assert.ok(typeof another === "object", String(another));
	try {
		assert.equal(await world.watch(), 0);
	} finally {
		another.release();
	}
	assert.equal(existsSync(drainFile), true, world.lines.join("\n"));
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0);
	assert.equal(existsSync(drainFile), false);
	const ends = `studio ends its drain, because limen watch starts again: it removed ${drainFile}.`;
	assert.deepEqual(
		world.lines.filter((line) => line.includes("drain")),
		[ends],
	);
});
