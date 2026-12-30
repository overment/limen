import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { drainFileIn } from "../host/machine.ts";
import { pollProof, pollReceipt, systemDrain, systemGuard } from "../host/system-drain.ts";
import { watchCommand } from "../host/watch.ts";
import { pollOf, requestOf } from "./fake-gh.ts";
import { ALPHA, BETA, FAKE_MODEL, watchWorld } from "./watch-world.ts";

test("a guarded Linux restart polls every repository under drain before acknowledging this lock", async () => {
	const world = watchWorld([ALPHA, BETA]);
	const { runsRoot, controller } = world;
	const repositories = [ALPHA, BETA];
	world.writeConfig({ repositories, engine: FAKE_MODEL });
	mkdirSync(systemGuard(runsRoot), { recursive: true });
	writeFileSync(drainFileIn(runsRoot), "");
	const drain = systemDrain(runsRoot);
	world.githubOf(ALPHA).addIssue({ number: 7, labels: ["run:linux"] });
	world.githubOf(BETA).failWhen = (argv) =>
		requestOf({ argv }) === pollOf(BETA) && !world.ticks.length ? "HTTP 502" : undefined;
	world.afterEachTick.push(({ number }) => {
		assert.equal(systemDrain(runsRoot), drain);
		assert.equal(existsSync(world.folderOf("alpha-7-builder-1").root), false);
		if (number === 1) {
			assert.equal(existsSync(pollReceipt(runsRoot)), false);
			return;
		}
		const lock = readFileSync(join(runsRoot, WATCH_LOCK_FILE), "utf8");
		assert.equal(readFileSync(pollReceipt(runsRoot), "utf8"), pollProof(drain, lock, repositories));
		rmSync(drainFileIn(runsRoot));
		controller.abort();
	});
	assert.equal(await watchCommand([], { ...world.parts, platform: "linux" }, controller.signal), 0);
	assert.equal(world.ticks.length, 2);
});
