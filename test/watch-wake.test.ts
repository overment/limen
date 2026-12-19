import assert from "node:assert/strict";
import { test } from "node:test";
import { outageMemoryOf } from "../host/outage.ts";
import { watchCommand } from "../host/watch.ts";
import { type ActivityOfATick, sleepOrStop, sleepThatAWakeEnds } from "../host/watch-wake.ts";
import { TEST_THAT_STARTS_PROCESSES, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const AN_HOUR_MS = 3_600_000;
const SHORT_SLEEP_MS = 30;
const A_TEST_GIVES_A_SLEEP_UP_AFTER_MS = 10_000;
const RUN = "alpha-1-builder-1";
const PUBLISHED = `${ALPHA}#1: published ${RUN}: ready`;

const ITS_SIGNAL_ENDED_IT = "its signal ended it";
const THE_TEST_GAVE_IT_UP = "the test gave it up";
const allOfItsTimePassed = (ms: number) => `all of its ${ms} ms passed`;

function sleepThatSaysHowItEnded() {
	const ends: string[] = [];
	const givenUp = new AbortController();
	const { wake, untilTheNextTick } = sleepThatAWakeEnds(async (ms, signal) => {
		await sleepOrStop(ms, AbortSignal.any([signal, givenUp.signal]));
		ends.push(signal.aborted ? ITS_SIGNAL_ENDED_IT : allOfItsTimePassed(ms));
	});
	const endOf = async (ms: number, stop: AbortSignal, during: () => void = () => undefined): Promise<string> => {
		const giveUp = setTimeout(() => givenUp.abort(), A_TEST_GIVES_A_SLEEP_UP_AFTER_MS);
		const sleeping = untilTheNextTick("active", ms, stop);
		during();
		await sleeping;
		clearTimeout(giveUp);
		return givenUp.signal.aborted ? THE_TEST_GAVE_IT_UP : (ends.at(-1) ?? THE_TEST_GAVE_IT_UP);
	};
	return { wake, endOf };
}

const neverStopped = () => new AbortController().signal;

test("a wake during the sleep between ticks ends it at once", async () => {
	const { wake, endOf } = sleepThatSaysHowItEnded();
	assert.equal(await endOf(AN_HOUR_MS, neverStopped(), wake), ITS_SIGNAL_ENDED_IT);
});

test("a wake that arrives during a tick, before the sleep starts, is not lost: the next sleep ends at once", async () => {
	const { wake, endOf } = sleepThatSaysHowItEnded();
	wake();
	wake();
	assert.equal(await endOf(AN_HOUR_MS, neverStopped()), ITS_SIGNAL_ENDED_IT);
});

test("a sleep with no wake lasts its whole time, and one wake ends one sleep only", async () => {
	const { wake, endOf } = sleepThatSaysHowItEnded();
	assert.equal(await endOf(SHORT_SLEEP_MS, neverStopped()), allOfItsTimePassed(SHORT_SLEEP_MS));
	assert.equal(await endOf(AN_HOUR_MS, neverStopped(), wake), ITS_SIGNAL_ENDED_IT);
	assert.equal(await endOf(SHORT_SLEEP_MS, neverStopped()), allOfItsTimePassed(SHORT_SLEEP_MS));
});

test("a stop ends the sleep that a wake can end: during the sleep, and before it starts", async () => {
	const { endOf } = sleepThatSaysHowItEnded();
	const stop = new AbortController();
	assert.equal(await endOf(AN_HOUR_MS, stop.signal, () => stop.abort()), ITS_SIGNAL_ENDED_IT);
	assert.equal(await endOf(AN_HOUR_MS, stop.signal), ITS_SIGNAL_ENDED_IT);
});

const TICK_MS = 15_000;

const UNTIL_THE_NEXT_TURN_OF_THE_EVENT_LOOP_MS = 0;

function sleepsOfAWatchWhoseClockIsTheTest() {
	const slept: string[] = [];
	const { wake, untilTheNextTick } = sleepThatAWakeEnds(async (ms, signal) => {
		await sleepOrStop(UNTIL_THE_NEXT_TURN_OF_THE_EVENT_LOOP_MS, signal);
		slept.push(signal.aborted ? `${ms} ms, ended at once` : `${ms} ms`);
	});
	const after = async (tick: ActivityOfATick, during: () => void = () => undefined): Promise<string> => {
		const sleeping = untilTheNextTick(tick, TICK_MS, neverStopped());
		during();
		await sleeping;
		return slept.at(-1) ?? "";
	};
	return { wake, after };
}

test("the sleep after a tick with activity is 1 time the tick time; after idle ticks in a row it is 2 times, then 4 times, and it stays at 4 times; one tick with activity sets it back to 1 time", async () => {
	const { after } = sleepsOfAWatchWhoseClockIsTheTest();
	const sleeps: string[] = [];
	for (const tick of ["active", "idle", "idle", "idle", "idle", "active", "active", "idle", "idle"] as const) {
		sleeps.push(await after(tick));
	}
	assert.deepEqual(sleeps, [
		"15000 ms",
		"30000 ms",
		"60000 ms",
		"60000 ms",
		"60000 ms",
		"15000 ms",
		"15000 ms",
		"30000 ms",
		"60000 ms",
	]);
});

test("a wake, the exit of a local engine, ends an idle sleep of 4 times the tick time at once; the tick that the wake started sleeps 1 time, also when it is idle, and the idle ticks after it step up again", async () => {
	const { wake, after } = sleepsOfAWatchWhoseClockIsTheTest();
	assert.deepEqual([await after("idle"), await after("idle")], ["30000 ms", "60000 ms"]);
	assert.equal(await after("idle", wake), "60000 ms, ended at once");
	assert.deepEqual(
		[await after("idle"), await after("idle"), await after("idle")],
		["15000 ms", "30000 ms", "60000 ms"],
	);
});

test("a wake that arrives during an idle tick ends the sleep after it at once, and the next tick sleeps 1 time", async () => {
	const { wake, after } = sleepsOfAWatchWhoseClockIsTheTest();
	assert.equal(await after("idle"), "30000 ms");
	wake();
	assert.equal(await after("idle"), "60000 ms, ended at once");
	assert.equal(await after("idle"), "15000 ms");
});

test(
	"the watch publishes a local run at the exit of its engine, in a tick that starts long before the sleep of one hour ends",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		world.githubOf(ALPHA).addIssue({ number: 1, labels: ["run:mac"] });
		const memory = outageMemoryOf([]);
		const events: string[] = [];
		const engineExited: typeof memory.engineExited = (local, exit) => {
			events.push(`the engine of ${local.run} exited`);
			memory.engineExited(local, exit);
		};
		const givenUp = new AbortController();
		const giveUp = setTimeout(() => {
			events.push("the test gave the watch up");
			givenUp.abort();
			world.controller.abort();
		}, WAIT_FOR_A_CHILD_PROCESS_MS);
		const sleep = async (ms: number, stop: AbortSignal = givenUp.signal) => {
			if (world.lines.includes(PUBLISHED)) {
				world.controller.abort();
			}
			events.push(`a sleep of ${ms} ms starts`);
			await sleepOrStop(ms, AbortSignal.any([stop, givenUp.signal]));
			events.push(stop.aborted ? "the sleep ended before its time" : "the sleep lasted its time");
		};
		const parts = { ...world.parts, sleep, tickMs: AN_HOUR_MS, outage: { ...memory, engineExited } };
		try {
			assert.equal(await watchCommand([], parts, world.controller.signal), 0);
		} finally {
			clearTimeout(giveUp);
		}
		assert.deepEqual(
			events,
			[
				`a sleep of ${AN_HOUR_MS} ms starts`,
				`the engine of ${RUN} exited`,
				"the sleep ended before its time",
				`a sleep of ${AN_HOUR_MS} ms starts`,
				"the sleep ended before its time",
			],
			world.lines.join("\n"),
		);
		assert.ok(world.lines.includes(PUBLISHED), world.lines.join("\n"));
		assert.equal(world.githubOf(ALPHA).pullRequests.length, 1);
	},
);
