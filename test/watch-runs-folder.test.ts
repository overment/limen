import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createRunFolder } from "../host/run-folder.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 20;

test(
	"a folder in the runs folder that is not a readable run never stops the loop: the other runs go on, and the watch names each such folder once",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Add hello.txt.", created_at: minutesAgo(5) });
		createRunFolder(world.runsRoot, "alpha-4-reviewer-1");
		mkdirSync(join(world.runsRoot, "alpha-5-builder-1", "record"), { recursive: true });
		writeFileSync(join(world.runsRoot, "alpha-5-builder-1", "record", "local.json"), "{ not json");
		mkdirSync(join(world.runsRoot, "alpha-6-builder-1", "record"), { recursive: true });
		world.afterEachTick.push(() => {
			if (github.pullRequests.length > 0) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(
			github.pullRequests.map((pull) => pull.title),
			["Issue 7"],
			world.lines.join("\n"),
		);
		const namedOnce = (name: string) => world.lines.filter((line) => line.includes(name));
		assert.deepEqual(namedOnce("alpha-4-reviewer-1"), [
			"Skipping alpha-4-reviewer-1: it holds only record/ and work/, both empty. Leaving it in place.",
		]);
		const notJson = namedOnce("alpha-5-builder-1");
		assert.equal(notJson.length, 1, world.lines.join("\n"));
		assert.match(
			notJson[0] ?? "",
			/^The runs folder holds alpha-5-builder-1, which is not a run that this machine can read, so the loop leaves it alone: its record\/local\.json cannot be read: .*alpha-5-builder-1\/record\/local\.json is not JSON/,
		);
		assert.deepEqual(namedOnce("alpha-6-builder-1"), [
			"The runs folder holds alpha-6-builder-1, which is not a run that this machine can read, so the loop leaves it alone: it has no record/local.json.",
		]);
		assert.deepEqual(
			world.lines.filter((line) => line.includes("skipped in this tick")),
			[],
		);
	},
);
