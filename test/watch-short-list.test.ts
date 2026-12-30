import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NOTES_GOT_FILE } from "../extension/record.ts";
import type { Exec } from "../host/exec.ts";
import { processAlive, stopProcessTree } from "../host/process.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import { MOST_WAIT_FOR_A_COUNTED_COMMENT_MS } from "../host/watch-reads.ts";
import { requestOf, requestsOf, secondsOnly } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { mergeWorld } from "./merge-world.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES, until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { ALPHA } from "./watch-world.ts";

const COMMENTS = `repos/${ALPHA}/issues/7/comments`;
const MERGED = `${ALPHA}#7: merged the pull request #1 at 1111111 by squash, and deleted its branch`;
const WAITS = `${ALPHA}#7: the poll counted 2 comments, but the list holds 1: waits and reads the issue again`;
const GOES_ON = `${ALPHA}#7: the poll counted 2 comments, but the list holds 1: goes on with that list, because it stayed short`;
const MERGE_WHEN_A_BUILDER_RUN_ENDED_READY = '{ "review": "never", "merge": "ready" }';
const FIRST = "alpha-7-builder-1";
const SECOND = "alpha-7-builder-2";
const REQUEST = "@limen Add a test before this lands.";
const COMMENT_AFTER_THE_REQUEST = "Please also keep the file short.";
const FILE_OF_AN_ENGINE_THAT_STARTED = "engine-call.json";
const TICKS_IN_WHICH_THE_NEXT_RUN_STARTS = 3;
const A_RENEW_IN_EACH_TICK = { renewMs: 15_000 };

const api = await fakeGitHubOfThisFile();

function aListThatCanBeShort(parts: WatchParts) {
	const hidden = new Set<number>();
	const beforeAList: (() => void)[] = [];
	const exec = parts.gh;
	const gh: Exec = (call) => {
		if (requestOf(call) !== COMMENTS) {
			return exec(call);
		}
		for (const each of beforeAList.splice(0)) {
			each();
		}
		const answer = exec(call);
		const pages: { readonly id: number }[][] = JSON.parse(answer.stdout);
		const shown = pages.map((page) => page.filter(({ id }) => !hidden.has(id)));
		return { ...answer, stdout: JSON.stringify(shown) };
	};
	Object.assign(parts, { gh });
	return { hidden, beforeAList };
}

function worldWhoseListCanBeShort(rule = MERGE_WHEN_A_BUILDER_RUN_ENDED_READY) {
	const merge = mergeWorld(api, { rule });
	const { world, github } = merge;
	const ticksThat = (does: (calls: readonly string[]) => boolean) =>
		world.ticks.filter((tick) => does(requestsOf(tick.calls))).map((tick) => tick.number);
	return {
		...merge,
		...aListThatCanBeShort(world.parts),
		ticksThatReadTheList: () => ticksThat((calls) => calls.includes(COMMENTS)),
		ticksThatMerge: () => ticksThat((calls) => calls.includes(`repos/${ALPHA}/pulls/1/merge`)),
		theOwnerAsks: () => github.addComment(7, REQUEST),
	};
}

function aRunGetsACommentWhileAnOlderRequestIsHidden(then: "the run goes on" | "the run dies") {
	const choices = { labels: ["run:mac"], limits: A_RENEW_IN_EACH_TICK };
	const review = reviewWorld(api, "Fake engine: wait-after-a-note", choices);
	const { world, github, bare } = review;
	const { hidden } = aListThatCanBeShort(world.parts);
	const inTheRecordOfTheRun = (name: string) => join(world.folderOf(FIRST).record, name);
	const said = () => world.lines.join("\n");
	const lockAfterEachTick: ReturnType<typeof lockIn>[] = [];
	let requestedAt = 0;
	let tickWithTheNote = 0;
	let listedInTick = 0;
	let endedInTick = 0;
	world.afterEachTick.push((tick) => {
		lockAfterEachTick.push(lockIn(bare, ISSUE));
		if (requestedAt === 0 && existsSync(inTheRecordOfTheRun(FILE_OF_AN_ENGINE_THAT_STARTED))) {
			const request = github.addComment(ISSUE, REQUEST);
			hidden.add(request.id);
			requestedAt = Date.parse(request.created_at);
			github.addComment(ISSUE, COMMENT_AFTER_THE_REQUEST, { created_at: secondsOnly(requestedAt + 1000) });
		}
		const listItNow = then === "the run dies" ? tick.number === tickWithTheNote : said().includes(GOES_ON);
		if (listedInTick === 0 && listItNow) {
			listedInTick = tick.number;
			hidden.clear();
			Object.assign(github.issues.get(ISSUE) ?? {}, { body: "Fake engine: commit-and-finish" });
			writeFileSync(inTheRecordOfTheRun("go-on"), "");
		}
		endedInTick ||= /(published|ended) alpha-7-builder-1: /.test(said()) ? tick.number : 0;
		if (endedInTick > 0 && tick.number === endedInTick + TICKS_IN_WHICH_THE_NEXT_RUN_STARTS) {
			world.controller.abort();
		}
	});
	const { sleep } = world.parts;
	const sleepUntilTheRunGotTheNote: WatchParts["sleep"] = async (ms, stop) => {
		await sleep(ms, stop);
		if (tickWithTheNote > 0 || !said().includes(`wrote 1 note(s) for ${FIRST}`)) {
			return;
		}
		const got = () => existsSync(inTheRecordOfTheRun(NOTES_GOT_FILE));
		await until(got, "the run gets the comment", WAIT_FOR_A_CHILD_PROCESS_MS);
		tickWithTheNote = world.ticks.length + 1;
		if (then === "the run dies") {
			const { pid } = world.localRun(FIRST);
			stopProcessTree(pid, "SIGKILL");
			await until(() => !processAlive(pid), "the engine ends", WAIT_FOR_A_CHILD_PROCESS_MS);
		}
	};
	Object.assign(world.parts, { sleep: sleepUntilTheRunGotTheNote });
	return {
		...review,
		said,
		locksWhileItIsHidden: () => lockAfterEachTick.slice(tickWithTheNote - 2, listedInTick),
		requestedAt: () => requestedAt,
		sawUpToOfTheFirstRun: () => review.read().view.runs.find((mark) => mark.run === FIRST)?.sawUpTo,
	};
}

test("a request that the poll counted and the list of comments misses holds back the merge: the watch reads again in the next tick, finds the request and starts a run for it", async () => {
	const late = worldWhoseListCanBeShort();
	const { world, github, hidden } = late;
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			hidden.add(late.theOwnerAsks().id);
		}
		if (tick.number === 2) {
			hidden.clear();
		}
	});
	late.stopAfter(3);
	assert.equal(await world.watch(), 0);
	const said = world.lines.join("\n");
	assert.deepEqual(late.ticksThatReadTheList().slice(0, 3), [1, 2, 3], said);
	assert.deepEqual(late.ticksThatMerge(), [], said);
	assert.equal(github.issues.get(7)?.state, "open");
	const [waits, next] = late.actionLines();
	assert.equal(waits, WAITS);
	assert.match(next ?? "", /alpha-7-builder-2/, said);
});

test("a comment that a person deletes between the poll and the list holds back the merge for one tick only", async () => {
	const late = worldWhoseListCanBeShort();
	const { world, github, beforeAList } = late;
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			const { id } = late.theOwnerAsks();
			beforeAList.push(() => {
				github.comments.splice(
					github.comments.findIndex((comment) => comment.id === id),
					1,
				);
			});
		}
	});
	late.stopAfter(4);
	assert.equal(await world.watch(), 0);
	assert.deepEqual(late.ticksThatMerge(), [4], world.lines.join("\n"));
	assert.deepEqual(late.actionLines(), [WAITS, MERGED]);
});

test("a short list still holds back landing after the watch resumes other work", async () => {
	const late = worldWhoseListCanBeShort();
	const { world, hidden } = late;
	hidden.add(late.theOwnerAsks().id);
	late.stopAfter(8);
	assert.equal(await world.watch(), 0);
	const said = world.lines.join("\n");
	assert.deepEqual(late.actionLines(), [WAITS, GOES_ON], said);
	assert.ok((world.ticks.at(-1)?.clockMs ?? 0) > MOST_WAIT_FOR_A_COUNTED_COMMENT_MS);
	assert.deepEqual(late.ticksThatMerge(), [], said);
});

test("after the wait the watch keeps the list that stayed short, and one more counted comment starts a new wait", async () => {
	const late = worldWhoseListCanBeShort('{ "review": "never", "merge": "owner" }');
	const { world, github, hidden } = late;
	hidden.add(late.theOwnerAsks().id);
	const TICK_OF_ANOTHER_COMMENT = 8;
	world.afterEachTick.push((tick) => {
		if (tick.number === TICK_OF_ANOTHER_COMMENT) {
			hidden.add(github.addComment(7, "@limen And one more.").id);
		}
	});
	late.stopAfter(TICK_OF_ANOTHER_COMMENT + 2);
	assert.equal(await world.watch(), 0);
	const said = world.lines.join("\n");
	assert.deepEqual(late.ticksThatReadTheList(), [1, 2, 3, 4, 5, 9, 10], said);
	assert.deepEqual(late.actionLines(), [WAITS, GOES_ON, WAITS.replace("counted 2", "counted 3")], said);
});

test(
	"a renewal while the list misses a request keeps the lease and does not pass the request, also when the run got a newer comment and when the watch goes on with the short list: the request starts the next run when the list holds it again",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const late = aRunGetsACommentWhileAnOlderRequestIsHidden("the run goes on");
		try {
			assert.equal(await late.world.watch(), 0, late.said());
			assert.equal(late.marks()[0], `${FIRST} ready`, late.said());
			assert.ok(late.said().includes("claimed attempt 2 of #7"), `the request is lost: ${late.said()}`);
			assert.ok(late.task(SECOND).includes(REQUEST));
			const [before, ...renewed] = late.locksWhileItIsHidden();
			assert.ok(before && renewed.length > 2, late.said());
			assert.deepEqual(
				renewed.map((lock) => lock?.sawUpTo),
				renewed.map(() => before.sawUpTo),
			);
			for (const [index, lock] of renewed.entries()) {
				assert.ok(lock && lock.expiresAt > (renewed[index - 1] ?? before).expiresAt, late.said());
			}
			assert.equal(late.sawUpToOfTheFirstRun(), before.sawUpTo);
			assert.ok(before.sawUpTo < late.requestedAt());
		} finally {
			late.stopTheEngines();
		}
	},
);

test(
	"a run that dies while the list misses a request ends with a mark that does not pass the request, also when the run got a newer comment, so the request is not charged for a run that never saw it",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const late = aRunGetsACommentWhileAnOlderRequestIsHidden("the run dies");
		try {
			assert.equal(await late.world.watch(), 0, late.said());
			assert.equal(late.marks()[0], `${FIRST} died`, late.said());
			const [before, afterTheEnd] = late.locksWhileItIsHidden();
			assert.ok(before && afterTheEnd === undefined, late.said());
			assert.equal(late.sawUpToOfTheFirstRun(), before.sawUpTo);
			assert.ok(before.sawUpTo < late.requestedAt());
			assert.ok(late.said().includes("claimed attempt 2 of #7"), late.said());
			assert.ok(late.task(SECOND).includes(REQUEST));
		} finally {
			late.stopTheEngines();
		}
	},
);
