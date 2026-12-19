import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { localRunsHere } from "../host/machine.ts";
import { isOver } from "../host/run-folder.ts";
import { watchCommand } from "../host/watch.ts";
import { WATCH_BUILD_FILE, watchCommit } from "../host/watch-build.ts";
import { runMarksOf } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

test(
	"a replacement watch starts new work while the previous builder lives and publishes each handoff once",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA]);
		world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST });
		const previous = "a".repeat(40);
		const current = "b".repeat(40);
		const receipt = (file: string) => readFileSync(join(world.runsRoot, file), "utf8");
		const issue = { number: 7, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" };
		world.githubOf(ALPHA).addIssue(issue);
		const old = world.folderOf("alpha-7-builder-1").record;
		const fresh = world.folderOf("beta-7-builder-1", BETA).record;
		const build = (fullBuild: string) => ({ ...world.parts, fullBuild, build: fullBuild.slice(0, 7) });
		const stop = new AbortController();
		world.afterEachTick.push(({ number }) => {
			const active = watchCommit(receipt(WATCH_LOCK_FILE), receipt(WATCH_BUILD_FILE));
			assert.equal(active, number === 1 ? previous : current);
			if (number === 1) {
				stop.abort();
			}
			if (number === 2) {
				const live = localRunsHere(world.runsRoot).filter((run) => run.processAlive);
				assert.deepEqual(live.map((run) => run.facts.releaseCommit).sort(), [previous, current]);
				writeFileSync(join(fresh, "go-on"), "");
			}
			if (isOver(fresh) && !isOver(old)) {
				writeFileSync(join(old, "go-on"), "");
			}
			if (isOver(old) && isOver(fresh)) {
				world.controller.abort();
			}
		});
		assert.equal(await watchCommand([], build(previous), stop.signal), 0);
		assert.equal(localRunsHere(world.runsRoot)[0]?.processAlive, true);
		world.githubOf(BETA).addIssue(issue);
		assert.equal(await watchCommand([], build(current), world.controller.signal), 0);
		for (const { name, bare, github } of world.repositories) {
			const started = name === ALPHA ? previous : current;
			assert.deepEqual(
				runMarksOf(github, 7).map(({ outcome, build }) => [outcome, build]),
				[["ready", started.slice(0, 7)]],
			);
			assert.deepEqual(
				github.pullRequests.map((pull) => pull.comments.length),
				[1],
			);
			assert.equal(lockIn(bare, 7), undefined);
		}
		assert.deepEqual(localRunsHere(world.runsRoot), []);
	},
);
