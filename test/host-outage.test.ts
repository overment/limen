import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { STATUS_FILE } from "../extension/record.ts";
import { outageMemoryOf, PAUSE_IS_OVER, toolCallsIn } from "../host/outage.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { commandWorld } from "./command-world.ts";
import { REPOSITORY } from "./host-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const MINUTE_MS = 60_000;
const START = Date.parse("2026-12-11T08:00:00Z");
const BEFORE_A_TOOL = true;
const AFTER_A_TOOL = false;
const newMemory = () => outageMemoryOf(PROPOSED_LIMITS.outageBackoffMs);
const local = (run: string, repository = REPOSITORY) => ({ repository, run });

test("the proposed limits hold three ceilings and two backoffs: a lease of 5 minutes, a stall of 15 and a run of 60, 8 runs for a request, a retry after 1, 3 and 10 minutes, and a pause of a machine of 5, 15 and 30", () => {
	const { leaseMs, stallMs, mostRunMs, mostRunsForOneIssue, retryBackoffMs, outageBackoffMs } = PROPOSED_LIMITS;
	assert.deepEqual(
		[leaseMs, stallMs, mostRunMs].map((ms) => ms / MINUTE_MS),
		[5, 15, 60],
	);
	assert.equal(mostRunsForOneIssue, 8);
	assert.deepEqual(
		retryBackoffMs.map((ms) => ms / MINUTE_MS),
		[1, 3, 10],
	);
	assert.deepEqual(
		outageBackoffMs.map((ms) => ms / MINUTE_MS),
		[5, 15, 30],
	);
	assert.ok(!("mostDeathsInARow" in PROPOSED_LIMITS) && !("accountWaitMs" in PROPOSED_LIMITS));
});

test("one local run that ended with an error before a tool call pauses nothing; the second in a row pauses the machine for 5 minutes, and the line says so once", () => {
	const outage = newMemory();
	assert.equal(outage.localRunEnded(local("alpha-1-builder-1"), BEFORE_A_TOOL, START), "");
	assert.equal(outage.pausedAt(START), false);
	const line = outage.localRunEnded(local("alpha-2-builder-1"), BEFORE_A_TOOL, START);
	assert.match(
		line,
		/^this machine starts no run for 5 minutes, until \S+ \S+: 2 runs in a row here ended with an error before their first tool call, the last of them alpha-2-builder-1\. Only this watch pauses\. Each death counts toward its request limit$/,
	);
	assert.equal(outage.pausedAt(START + 5 * MINUTE_MS - 1), true);
	assert.equal(outage.pausedAt(START + 5 * MINUTE_MS), false);
});

test("a run that fails while the machine is paused makes the pause no longer; each run that fails after a pause starts the next one: 15 minutes, then 30, then 30 again", () => {
	const outage = newMemory();
	outage.localRunEnded(local("a"), BEFORE_A_TOOL, START);
	outage.localRunEnded(local("b"), BEFORE_A_TOOL, START);
	assert.equal(
		outage.localRunEnded(local("c"), BEFORE_A_TOOL, START + MINUTE_MS),
		"",
		"a run that started before the pause",
	);
	assert.equal(outage.pausedAt(START + 5 * MINUTE_MS), false);
	let now = START + 5 * MINUTE_MS;
	for (const minutes of [15, 30, 30]) {
		assert.match(
			outage.localRunEnded(local("d"), BEFORE_A_TOOL, now),
			new RegExp(`starts no run for ${minutes} minutes`),
		);
		assert.equal(outage.pausedAt(now + minutes * MINUTE_MS - 1), true);
		now += minutes * MINUTE_MS;
		assert.equal(outage.pausedAt(now), false);
	}
});

test("a local run that ended in another way ends the row and the steps: one failure after it pauses nothing, and the next pause is 5 minutes again", () => {
	const outage = newMemory();
	outage.localRunEnded(local("a"), BEFORE_A_TOOL, START);
	assert.equal(outage.localRunEnded(local("b"), AFTER_A_TOOL, START), "");
	assert.equal(outage.localRunEnded(local("c"), BEFORE_A_TOOL, START), "", "one failure after a run that worked");
	assert.match(outage.localRunEnded(local("d"), BEFORE_A_TOOL, START), /for 5 minutes/);
	const afterThePause = START + 5 * MINUTE_MS;
	outage.localRunEnded(local("e"), AFTER_A_TOOL, afterThePause);
	outage.localRunEnded(local("f"), BEFORE_A_TOOL, afterThePause);
	assert.match(outage.localRunEnded(local("g"), BEFORE_A_TOOL, afterThePause), /for 5 minutes/);
});

test("the end of a pause is said once, in the first tick after it, and never with no pause", () => {
	const outage = newMemory();
	assert.equal(outage.lineWhenThePauseIsOver(START), undefined);
	outage.localRunEnded(local("a"), BEFORE_A_TOOL, START);
	outage.localRunEnded(local("b"), BEFORE_A_TOOL, START);
	assert.equal(outage.lineWhenThePauseIsOver(START + MINUTE_MS), undefined);
	assert.equal(outage.lineWhenThePauseIsOver(START + 5 * MINUTE_MS), PAUSE_IS_OVER);
	assert.equal(outage.lineWhenThePauseIsOver(START + 6 * MINUTE_MS), undefined);
});

test("the memory holds the exit of an engine until its run ended: a code, or null for a signal, and nothing for an engine that this watch did not start", () => {
	const outage = newMemory();
	const first = local("alpha-1-builder-1");
	const second = local(first.run, "rook/alpha");
	assert.equal(outage.exitOf(first), undefined);
	outage.engineExited(first, 1);
	outage.engineExited(second, null);
	assert.deepEqual([outage.exitOf({ ...first }), outage.exitOf(second)], [1, null]);
	outage.localRunEnded(first, BEFORE_A_TOOL, START);
	assert.equal(outage.exitOf(first), undefined);
	assert.equal(outage.exitOf(second), null);
});

test("the tool calls of a run are the count that its status file holds: 0 with no file, and unknown for a file with no count or one that does not parse", () => {
	const record = () => tempFolderOfATest("limen-tool-calls-");
	const withStatus = (content: string) => {
		const dir = record();
		writeFileSync(join(dir, STATUS_FILE), content);
		return toolCallsIn(dir);
	};
	assert.equal(toolCallsIn(record()), 0);
	assert.equal(withStatus('{"state":"working","detail":"","tools":0}\n'), 0);
	assert.equal(withStatus('{"state":"working","detail":"bash","tools":3}\n'), 3);
	assert.equal(withStatus('{"state":"working","detail":"bash"}\n'), undefined);
	assert.equal(withStatus('{"state":"wor'), undefined);
	assert.equal(withStatus("null\n"), undefined);
});

test("a pause that begins in a tick, after the tick decided its starts, holds these starts too: nothing is claimed and no engine starts", async () => {
	const command = commandWorld("commit-and-finish", ["run:mac"]);
	const memory = newMemory();
	let asked = 0;
	const pausedAfterTheDecision = () => {
		asked += 1;
		return asked > 1;
	};
	assert.equal(await command.run({ outage: { ...memory, pausedAt: pausedAfterTheDecision } }), 0);
	assert.ok(asked > 1, "the start asks again");
	assert.deepEqual(command.lines.slice(1), [`This machine holds no local run of ${REPOSITORY}#7.`]);
	assert.deepEqual(command.world.github.comments, []);
	const started = commandWorld("commit-and-finish", ["run:mac"]);
	assert.equal(await started.run({ outage: { ...memory, pausedAt: () => false } }), 0);
	assert.ok(started.lines.some((line) => line.startsWith("claimed attempt 1 of #7 and started")));
});
