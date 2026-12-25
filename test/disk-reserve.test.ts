import assert from "node:assert/strict";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { diskAdmission, diskReport, readDisk } from "../host/disk-reserve.ts";
import { drainFileIn } from "../host/machine.ts";
import { retentionPreview } from "../machine/retention-preview.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, stopTheLiveEnginesIn, watchWorld } from "./watch-world.ts";

const GIB = 1024n ** 3n;
const disk = (free: number) => ({ available: BigInt(free) * GIB, size: 100n * GIB });

test("the larger floor pauses claims, a restart in the warning band stays paused and recovery leaves drains alone", () => {
	const root = realpathSync(tempFolderOfATest("space-"));
	assert.ok(readDisk(root).size > 0n);
	const marker = drainFileIn(root);
	writeFileSync(marker, "owned");
	const messages: string[] = [];
	let free = 12;
	const guard = () =>
		diskAdmission(
			root,
			{ LIMEN_RESERVE_GIB: "10" },
			(line) => messages.push(line),
			(path) => {
				assert.equal(path, root);
				return disk(free);
			},
		);
	const first = guard();
	assert.ok(first());
	free = 10;
	assert.equal(first(), false);
	assert.equal(first(), false);
	assert.equal(messages.length, 1);
	const between = () => ({ available: 10n * GIB + 1n, size: 100n * GIB });
	const restarted = diskAdmission(root, { LIMEN_RESERVE_GIB: "10" }, () => {}, between);
	assert.equal(restarted(), false);
	free = 11;
	assert.ok(first());
	assert.ok(existsSync(marker));
	assert.equal(diskReport(root, {}, () => disk(5)).state, "low");
	assert.equal(diskReport(root, { LIMEN_RESERVE_GIB: "-1" }, () => disk(80)).state, "unknown");
	assert.equal(diskReport(root, { LIMEN_RESERVE_PERCENT: "99" }, () => disk(80)).state, "invalid");
	assert.equal(
		diskAdmission(
			root,
			{},
			() => {},
			() => {
				throw Error("no sample");
			},
		)(),
		false,
	);
});

test(
	"under pressure the watch spends no attempt; a new sample before each claim stops the second start",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL });
		const bare = world.repositories[0]?.bare ?? "";
		const github = world.githubOf(ALPHA);
		for (const number of [7, 8]) {
			github.addIssue({
				number,
				labels: ["run:mac"],
				body: "Fake engine: wait-for-the-test",
				created_at: minutesAgo(12 - number),
			});
		}
		let free = 1;
		Object.assign(world.parts, { readDisk: () => disk(lockIn(bare, 7) ? 1 : free) });
		world.afterEachTick.push(({ number }) => {
			if (number === 1) {
				assert.equal(lockIn(bare, 7), undefined);
				assert.equal(github.comments.length, 0);
				free = 12;
				return;
			}
			assert.equal(lockIn(bare, 7)?.run, "alpha-7-builder-1");
			assert.equal(lockIn(bare, 8), undefined);
			world.controller.abort();
		});
		try {
			assert.equal(await world.watch(), 0);
			assert.equal(world.ticks.length, 2);
			assert.ok(world.lines.some((line) => line.includes("new claims paused")));
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test("inventory-only accounts for unknown names and identifies records whose work is already absent", async () => {
	const root = realpathSync(tempFolderOfATest("inventory-"));
	mkdirSync(`${root}/private-name`);
	mkdirSync(`${root}/private-7-builder-1/record`, { recursive: true });
	mkdirSync(`${root}/.shared`);
	const report = await retentionPreview(root, Date.now(), false);
	assert.deepEqual(report.coverage, { matched: 1, unmatched: 1, hidden: 1 });
	assert.equal(report.unmatched.length, 1);
	assert.equal(report.runs[0]?.absent, true);
	assert.match(report.runs[0]?.retain ?? "", /unsafe or changing record/);
	assert.ok(report.observed.work.partial);
	assert.doesNotMatch(JSON.stringify(report), /private-name/);
});
