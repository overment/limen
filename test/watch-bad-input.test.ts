import assert from "node:assert/strict";
import { test } from "node:test";
import { lockReference } from "../github/claim.ts";
import { localRunsHere } from "../host/machine.ts";
import { apiPathOf, requestsOf } from "./fake-gh.ts";
import {
	aLockWithTheMessage,
	anOperatorDeletesTheLock,
	lockIn,
	lockOfAnotherMachine,
	shaOfTheLockIn,
} from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const HOUR_MS = 3_600_000;
const DATA_OF_A_PROBE = JSON.stringify(lockOfAnotherMachine("probe-03", Date.now() + HOUR_MS));
const THE_LOCK_OF_156_IS_BAD = `${ALPHA}#156: skipped while its lock is bad: The lock ${lockReference(156)} names "probe-03", which is no run of that issue.`;

type WorldOfTheWatch = ReturnType<typeof watchWorld>;

const remoteOf = (world: WorldOfTheWatch, name: string) =>
	world.repositories.find((each) => each.name === name)?.bare ?? "";
const readsOfTheIssueInEachTick = (world: WorldOfTheWatch, repository: string, issue: number) =>
	world.ticks.map(
		(tick) => requestsOf(tick.calls).filter((path) => path === `repos/${repository}/issues/${issue}`).length,
	);
const linesOf = (world: WorldOfTheWatch, issue: number) => world.lines.filter((line) => line.includes(`#${issue}: `));

test(
	"a lock that names no run of its issue skips only that issue, with one line: the watch claims the other issue of the repository, starts no run on the skipped one, and leaves the bad lock where it is",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		const alpha = world.githubOf(ALPHA);
		alpha.addIssue({ number: 156, labels: ["run:mac"] });
		alpha.addIssue({ number: 7, labels: ["run:mac"] });
		const remote = remoteOf(world, ALPHA);
		const bad = aLockWithTheMessage(remote, 156, DATA_OF_A_PROBE);
		const notJson = aLockWithTheMessage(remote, 155, "not JSON");
		world.afterEachTick.push(() => {
			if (alpha.pullRequests.length === 1 && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		const { lines } = world;
		assert.ok(world.ticks.length > 1, "the bad lock is there in more than one tick");
		assert.deepEqual(linesOf(world, 156), [THE_LOCK_OF_156_IS_BAD], lines.join("\n"));
		assert.deepEqual(linesOf(world, 155), [
			`${ALPHA}#155: skipped while its lock is bad: The data of the lock ${lockReference(155)} is not JSON.`,
		]);
		assert.match(
			linesOf(world, 7)[0] ?? "",
			/^octo\/alpha#7: claimed attempt 1 of #7 and started alpha-7-builder-1: engine process \d+$/,
			lines.join("\n"),
		);
		assert.ok(lines.includes(`${ALPHA}#7: published alpha-7-builder-1: ready`), lines.join("\n"));
		assert.deepEqual(
			lines.filter((line) => line.includes("skipped in this tick")),
			[],
		);
		assert.ok(
			readsOfTheIssueInEachTick(world, ALPHA, 156).every((reads) => reads === 0),
			"an issue with a bad lock is not read",
		);
		assert.deepEqual(
			alpha.pullRequests.map((pull) => pull.title),
			["Issue 7"],
		);
		assert.deepEqual([shaOfTheLockIn(remote, 156), shaOfTheLockIn(remote, 155)], [bad, notJson]);
		assert.equal(lockIn(remote, 7), undefined);
	},
);

test("an issue with a bad lock is skipped with no read while the lock is bad, and the tick after an operator deleted the lock reads the issue and says nothing more", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
	world.githubOf(ALPHA).addIssue({ number: 156, labels: ["run:mac", "needs-owner"] });
	const remote = remoteOf(world, ALPHA);
	aLockWithTheMessage(remote, 156, DATA_OF_A_PROBE);
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			anOperatorDeletesTheLock(remote, 156);
		}
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(readsOfTheIssueInEachTick(world, ALPHA, 156), [0, 0, 1, 0]);
	assert.deepEqual(linesOf(world, 156), [THE_LOCK_OF_156_IS_BAD], world.lines.join("\n"));
});

test("an expired claim with pending launch evidence is left intact even with an issue in memory", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], engine: FAKE_MODEL });
	const alpha = world.githubOf(ALPHA);
	alpha.addIssue({ number: 7, labels: ["run:mac", "needs-owner"] });
	const remote = remoteOf(world, ALPHA);
	const expired = lockOfAnotherMachine("alpha-7-builder-1", 1);
	const message = JSON.stringify({ ...expired, intent: { effect: "launch", epoch: 1 } });
	let pinned = "";
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			pinned = aLockWithTheMessage(remote, 7, message);
		}
		if (tick.number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(linesOf(world, 7), [
		`${ALPHA}#7: skipped while its lock is bad: The data of the lock ${lockReference(7)} has unsupported or repeated fields.`,
	]);
	assert.deepEqual(readsOfTheIssueInEachTick(world, ALPHA, 7), [1, 0, 0]);
	assert.equal(shaOfTheLockIn(remote, 7), pinned);
	assert.equal(alpha.comments.length, 0);
	assert.equal(alpha.pullRequests.length, 0);
});

test("an issue with the retired label role:researcher prints one line in the first tick and is not read in the ticks after it; when the label is gone the issue is read once, with no line", async () => {
	const world = watchWorld([BETA]);
	world.writeConfig({ repositories: [BETA], engine: FAKE_MODEL });
	const beta = world.githubOf(BETA);
	beta.addIssue({ number: 6, labels: ["run:mac", "role:researcher", "needs-owner"] });
	const linesAfterEachTick: number[] = [];
	world.afterEachTick.push((tick) => {
		linesAfterEachTick.push(linesOf(world, 6).length);
		if (tick.number === 2) {
			beta.addComment(6, "A comment changes the issue, and its labels are still bad.");
		}
		if (tick.number === 3) {
			beta.issues.get(6)?.labels.splice(1, 1);
		}
		if (tick.number === 5) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(beta.issues.get(6)?.labels, ["run:mac", "needs-owner"]);
	assert.deepEqual(linesOf(world, 6), [
		`${BETA}#6: skipped while its labels are bad: The role "researcher" does not exist. The roles are: builder, maintainer.`,
	]);
	assert.deepEqual(linesAfterEachTick, [1, 1, 1, 1, 1]);
	const restRequestsOf6 = world.ticks.map(
		(tick) => tick.calls.filter((call) => apiPathOf(call.argv)?.startsWith(`repos/${BETA}/issues/6`)).length,
	);
	assert.deepEqual(restRequestsOf6.slice(0, 3), [0, 0, 0]);
	assert.deepEqual(readsOfTheIssueInEachTick(world, BETA, 6), [0, 0, 0, 1, 0]);
});

test(
	"a corrected role resumes the builder only after the owner releases the hold",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([BETA]);
		world.writeConfig({ repositories: [BETA], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST });
		const beta = world.githubOf(BETA);
		const issue = beta.addIssue({ number: 6, labels: ["run:mac", "role:researcher"] });
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				assert.deepEqual(issue.labels, ["run:mac", "role:researcher", "needs-owner"]);
				issue.labels[1] = "role:builder";
			}
			if (tick.number === 2) {
				assert.deepEqual(localRunsHere(world.runsRoot), []);
				issue.labels.pop();
			}
			if (tick.number === 3) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(
			localRunsHere(world.runsRoot).map((run) => run.facts.run),
			["beta-6-builder-1"],
		);
		assert.equal(beta.comments.length, 1);
	},
);

test("a failed hold retries only the label and a correction during the mention lookup cancels the question", async () => {
	const world = watchWorld([BETA]);
	world.writeConfig({ repositories: [BETA], engine: FAKE_MODEL });
	const beta = world.githubOf(BETA);
	const corrected = beta.addIssue({ number: 5, labels: ["run:mac", "role:reviewer"] });
	const held = beta.addIssue({ number: 6, labels: ["run:mac", "role:researcher"] });
	beta.failWhen = (argv) => {
		if (apiPathOf(argv)?.endsWith("/octo/permission")) {
			corrected.labels = ["run:linux", "role:builder"];
		}
		return argv.includes("--add-label") ? "HTTP 502 from the fake" : undefined;
	};
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			assert.deepEqual(
				beta.comments.map(({ issue }) => issue),
				[6],
			);
			assert.ok(!held.labels.includes("needs-owner"));
			beta.failWhen = () => undefined;
		}
		if (tick.number === 2) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(
		beta.comments.map(({ issue }) => issue),
		[6],
	);
	assert.ok(held.labels.includes("needs-owner"));
	assert.deepEqual(corrected.labels, ["run:linux", "role:builder"]);
});

test("an issue whose read fails on the network is read again in each tick until the read works, and the failure prints one line", async () => {
	const world = watchWorld([BETA]);
	world.writeConfig({ repositories: [BETA], engine: FAKE_MODEL });
	const beta = world.githubOf(BETA);
	beta.addIssue({ number: 5, labels: ["run:mac", "needs-owner"] });
	beta.failWhen = (argv) => (apiPathOf(argv) === `repos/${BETA}/issues/5` ? "HTTP 500 from the fake" : undefined);
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			beta.failWhen = () => undefined;
		}
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(readsOfTheIssueInEachTick(world, BETA, 5), [1, 1, 1, 0]);
	assert.deepEqual(linesOf(world, 5), [
		`${BETA}#5: the read failed: the issue read failed (exit 1): HTTP 500 from the fake`,
	]);
});
