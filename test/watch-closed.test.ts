import assert from "node:assert/strict";
import { test } from "node:test";
import { lockReference } from "../github/claim.ts";
import { readIssue } from "../github/read.ts";
import type { Exec } from "../host/exec.ts";
import { withTokens } from "../host/github-token.ts";
import { anotherMachine, LONGER_THAN_THE_LEASE_MS } from "./crash-world.ts";
import { BUILDER_OF_THE_WORLDS, FAKE_TOKEN, type FakeGitHub, pollOf, requestsOf } from "./fake-gh.ts";
import { closeIssue } from "./fake-gh-issues.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	theLabelsOfTheMachineExistIn,
	watchWorld,
} from "./watch-world.ts";

const markOf = (github: FakeGitHub, issue: number) =>
	readIssue(
		withTokens(github.exec, () => FAKE_TOKEN),
		ALPHA,
		issue,
		BUILDER_OF_THE_WORLDS.login,
	).view.runs.map((mark) => `${mark.run} ${mark.state} ${mark.outcome}`);

test("a closed issue whose lock another machine holds is read only after the lock expired: this watch then ends its run died and deletes the lock, with no list of closed issues", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	theLabelsOfTheMachineExistIn(github, ["mac"]);
	const { bare } = world.repositories[0] ?? { bare: "" };
	github.addIssue({ number: 4, labels: ["run:mac"], created_at: minutesAgo(300) });
	github.addIssue({ number: 5, labels: ["run:mac"], created_at: minutesAgo(300) });
	closeIssue(github, 4, "completed", undefined);
	closeIssue(github, 5, "completed", undefined);
	anotherMachineLocks(bare, 4, lockOfAnotherMachine("alpha-4-builder-1", Date.now() - LONGER_THAN_THE_LEASE_MS));
	const live = lockOfAnotherMachine("alpha-5-builder-1", Date.now() + LONGER_THAN_THE_LEASE_MS);
	anotherMachineLocks(bare, 5, live);
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	const ended = `${ALPHA}#4: ended alpha-4-builder-1: died, because the lock of the run, which the machine other holds, expired at `;
	assert.ok(
		world.lines.some((line) => line.startsWith(ended)),
		world.lines.join("\n"),
	);
	assert.deepEqual(markOf(github, 4), ["alpha-4-builder-1 ended died"]);
	assert.deepEqual(github.issues.get(4)?.labels, ["run:mac"]);
	assert.equal(lockIn(bare, 4), undefined, "the machine that ended the run deleted its lock");
	assert.deepEqual(lockIn(bare, 5), live, "a lock that did not expire stays");
	const [first, second, third] = world.ticks.map((tick) => requestsOf(tick.calls));
	const startOfTheFirstTick = [`repos/${ALPHA}/labels`, pollOf(ALPHA), `repos/${ALPHA}/issues/4`];
	assert.deepEqual(first?.slice(0, startOfTheFirstTick.length), startOfTheFirstTick);
	assert.ok(!first?.includes(`repos/${ALPHA}/issues/5`), "the closed issue of a live lock is not read");
	assert.deepEqual(
		[second, third],
		[[pollOf(ALPHA)], [pollOf(ALPHA)]],
		"with no lock to end, a tick reads no closed issue",
	);
});

test(
	"a machine that stops between the mark and the delete of the lock of an end on a closed issue: another machine reads the lock, which outlived its run, and deletes it; the delete of the lock is the last write",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 20 });
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		const { bare } = world.repositories[0] ?? { bare: "" };
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: sleep", created_at: minutesAgo(10) });
		const gitOfTheMachine = world.parts.git;
		let stoppedBeforeTheDelete = false;
		const gitThatStopsBeforeTheDeleteOfALock: Exec = (call) => {
			if (call.argv.at(-1) === `:${lockReference(7)}`) {
				stoppedBeforeTheDelete = true;
				return { status: 128, stdout: "", stderr: "the machine stopped here\n" };
			}
			return gitOfTheMachine(call);
		};
		Object.assign(world.parts, { git: gitThatStopsBeforeTheDeleteOfALock });
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				closeIssue(github, 7, "completed", undefined);
			}
			if (stoppedBeforeTheDelete) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0);
			assert.deepEqual(markOf(github, 7), ["alpha-7-builder-1 ended stopped"]);
			assert.equal(lockIn(bare, 7)?.run, "alpha-7-builder-1", "the stop left the lock");
			Object.assign(world.parts, { git: gitOfTheMachine });
			const laptop = anotherMachine(world, github, 1);
			assert.equal(await laptop.watch(), 0);
			const released = `${ALPHA}#7: released the lock of alpha-7-builder-1: it ended stopped, and its lock outlived it`;
			assert.ok(laptop.lines.includes(released), laptop.lines.join("\n"));
			assert.equal(lockIn(bare, 7), undefined);
			assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);
