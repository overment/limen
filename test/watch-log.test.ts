import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { lockReference } from "../github/claim.ts";
import { timeWithOffset } from "../host/clock.ts";
import type { Exec } from "../host/exec.ts";
import { localRunsHere } from "../host/machine.ts";
import { watchCommand } from "../host/watch.ts";
import { watchLogOf } from "../host/watch-log.ts";
import { TIME_AT_THE_START_OF_A_LOG_LINE, withoutItsTime } from "./log-lines.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const NOON = Date.UTC(2026, 11, 10, 12, 0, 0);
const TICK_MS = 15_000;
const RENEW_ON_EACH_TICK_OF_THE_TEST_CLOCK_MS = 15_000;
const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const TICKS_THAT_THE_RENEW_FAILS = 4;
const RUN = "alpha-1-builder-1";
const RENEW_FAILED = `${ALPHA}#1: renew failed: The push of ${lockReference(1)} failed (exit 128) and no other write explains it: fatal: HTTP 502: Bad Gateway`;
const A_MOVE_OF_THE_LOCK = new RegExp(`^[0-9a-f]{40}:${lockReference(1)}$`);

function logOfATest() {
	const written: string[] = [];
	let now = NOON;
	const log = watchLogOf(
		(line) => written.push(line),
		() => now,
	);
	const tick = (...messages: string[]) => {
		messages.forEach(log.print);
		log.endOfTick();
		now += TICK_MS;
	};
	return { written, tick };
}

test("each line of the watch log starts with a time with its zone, and each line of a message of many lines too", () => {
	const { written, tick } = logOfATest();
	tick("limen watch on studio", "limen: unknown flag\nUsage: limen watch");
	const at = timeWithOffset(NOON);
	assert.match(at, /^2026-12-1[01]T\d\d:\d\d:00[+-]\d\d:\d\d$/);
	assert.deepEqual(written, [`${at} limen watch on studio`, `${at} limen: unknown flag\n${at} Usage: limen watch`]);
	assert.throws(() => withoutItsTime("a line with no time"), /has no time with its zone/);
});

test("a line that repeats on each tick is written one time, and one line says when it stopped and after how many ticks", () => {
	const { written, tick } = logOfATest();
	const failed = "octo/alpha#7: renew failed: HTTP 502";
	const lost = "octo/alpha#9: lost the claim of attempt 2 of #9: another machine holds it, so nothing starts here";
	tick(failed, lost);
	tick(failed, lost);
	tick(failed, lost, "octo/alpha#3: renewed alpha-3-builder-1");
	tick(lost);
	tick();
	assert.deepEqual(written.map(withoutItsTime), [
		failed,
		lost,
		"octo/alpha#3: renewed alpha-3-builder-1",
		`Not in this tick, after 3 ticks in a row: ${failed}`,
		`Not in this tick, after 4 ticks in a row: ${lost}`,
	]);
	assert.equal(written.at(-1)?.startsWith(timeWithOffset(NOON + 4 * TICK_MS)), true);
});

test("a line that comes again after a tick without it is written again, and a line of one tick gets no line when it stops", () => {
	const { written, tick } = logOfATest();
	const renewed = "octo/alpha#3: renewed alpha-3-builder-1";
	tick(renewed);
	tick();
	tick(renewed, renewed);
	tick();
	assert.deepEqual(written.map(withoutItsTime), [renewed, renewed, renewed]);
});

test(
	"a renew that fails on each tick of the watch writes one line, then one line when it works again, and each line of the watch has a time",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		const limits = { ...TIMES_LONGER_THAN_A_TEST, renewMs: RENEW_ON_EACH_TICK_OF_THE_TEST_CLOCK_MS };
		world.writeConfig({ repositories: [ALPHA], limits, engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 1, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
		let failedRenews = 0;
		const gitOfTheMachine = world.parts.git;
		const gitWhoseRenewFails: Exec = (call) => {
			const leaseOnALock = call.argv.some((each) => /^--force-with-lease=.*:[0-9a-f]{40}$/.test(each));
			const movesTheLock = leaseOnALock && A_MOVE_OF_THE_LOCK.test(call.argv.at(-1) ?? "");
			if (!movesTheLock || failedRenews >= TICKS_THAT_THE_RENEW_FAILS) {
				return gitOfTheMachine(call);
			}
			failedRenews += 1;
			return { status: 128, stdout: "", stderr: "fatal: HTTP 502: Bad Gateway\n" };
		};
		let saidGoOn = false;
		world.afterEachTick.push(() => {
			if (!saidGoOn && failedRenews >= TICKS_THAT_THE_RENEW_FAILS) {
				saidGoOn = true;
				writeFileSync(join(world.folderOf(RUN).record, "go-on"), "");
			}
			if (saidGoOn && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		const written: string[] = [];
		const parts = { ...world.parts, git: gitWhoseRenewFails, print: (line: string) => written.push(line) };
		assert.equal(await watchCommand([], parts, world.controller.signal), 0, written.join("\n"));
		const withNoTime = written
			.flatMap((each) => each.split("\n"))
			.filter((line) => !TIME_AT_THE_START_OF_A_LOG_LINE.test(line));
		assert.deepEqual(withNoTime, []);
		const lines = written.map(withoutItsTime);
		assert.equal(lines.filter((line) => line === RENEW_FAILED).length, 1, lines.join("\n"));
		const stopped = `Not in this tick, after ${TICKS_THAT_THE_RENEW_FAILS} ticks in a row: ${RENEW_FAILED}`;
		assert.equal(lines.filter((line) => line === stopped).length, 1, lines.join("\n"));
		assert.ok(lines.includes(`${ALPHA}#1: published ${RUN}: ready`), lines.join("\n"));
	},
);
