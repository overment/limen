import assert from "node:assert/strict";
import { test } from "node:test";
import { isABadLock, type LockData, lockMessage, lockOrItsFault, withTheRunOfTheLock } from "../github/claim.ts";
import type { RunMark } from "../loop/world.ts";

const LEASE_MS = 600_000;
const lock: LockData = {
	machine: "laptop",
	run: "alpha-7-builder-2",
	role: "builder",
	expiresAt: 5_000_000,
	sawUpTo: 41,
	build: "b0b0b0b",
};
const ended = (attempt: number, outcome: string): RunMark => ({
	run: `alpha-7-builder-${attempt}`,
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome,
	sawUpTo: 40,
	lastSeen: 1,
	endedAt: 2,
	attempt,
});

const readOfTheLockOf = (issue: number) => lockOrItsFault(issue, "5e5e5e5", lockMessage(lock));

test("the runs of an issue are its ended marks and its lock: the lock is the current run, with its machine, sawUpTo and build, and last seen one lease before it expires", () => {
	const read = readOfTheLockOf(7);
	assert.ok(!isABadLock(read));
	assert.deepEqual(read, { issue: 7, sha: "5e5e5e5", data: lock, attempt: 2 });
	const runs = withTheRunOfTheLock([ended(1, "died")], read.data, read.attempt, LEASE_MS);
	assert.deepEqual(runs, [
		ended(1, "died"),
		{
			run: "alpha-7-builder-2",
			role: "builder",
			machine: "laptop",
			state: "claimed",
			outcome: "",
			sawUpTo: 41,
			lastSeen: 5_000_000 - LEASE_MS,
			endedAt: null,
			build: "b0b0b0b",
			attempt: 2,
		},
	]);
});

test("a richer or ambiguous claim never becomes an ordinary expired run", () => {
	const extras = [
		{ stopping: "label" },
		{ end: { commentId: 7 } },
		{ end: {}, publisher: "other" },
		{ budgetQuestion: true },
		{ nonce: "private-checkpoint", published: "" },
		{ intent: { effect: "launch", epoch: 1 } },
		{ end: { checks: ["saved"] } },
		{ format: 99, requires: ["unknown"] },
		{ build: { intent: true } },
		{ unknownField: null },
	];
	const messages = extras.map((extra) => JSON.stringify({ ...lock, ...extra }));
	const rest = lockMessage(lock).slice(1);
	messages.push(`{"expiresAt":0,${rest}`, `{"\\u0062uild":"older",${rest}`, `{"__proto__":{},${rest}`);
	for (const message of messages) {
		const got = lockOrItsFault(7, "pinned", message);
		assert.deepEqual(got, {
			issue: 7,
			sha: "pinned",
			reason: "The data of the lock refs/limen/lock/7 has unsupported or repeated fields.",
		});
	}
});

test("ordinary locks still allow an omitted build, quoted punctuation and different field ordering", () => {
	const { build: _build, sawUpTo, ...legacy } = lock;
	const data = { sawUpTo, ...legacy, machine: 'studio:"one"' };
	const got = lockOrItsFault(7, "pinned", `${JSON.stringify(data, null, 2)}\n`);
	assert.ok(!isABadLock(got));
	assert.deepEqual(got.data, data);
});

test("a lock whose run has an ended mark is still the current run: the end of a run is over when its lock is gone, so nothing starts before", () => {
	const marks = [ended(1, "died"), ended(2, "ready")];
	const runs = withTheRunOfTheLock(marks, lock, 2, LEASE_MS);
	assert.deepEqual(
		runs.map((mark) => `${mark.run} ${mark.state}`),
		["alpha-7-builder-1 ended", "alpha-7-builder-2 claimed"],
	);
	assert.equal(runs.length, marks.length, "one run for one attempt");
	assert.equal(runs.find((mark) => mark.state !== "ended")?.machine, "laptop");
});

test("a lock that names no run of its issue is a bad lock of that issue, with the reason", () => {
	assert.deepEqual(readOfTheLockOf(8), {
		issue: 8,
		sha: "5e5e5e5",
		reason: 'The lock refs/limen/lock/8 names "alpha-7-builder-2", which is no run of that issue.',
	});
});
