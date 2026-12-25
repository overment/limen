import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { decide } from "../loop/decide.ts";
import type { Input, IssueView, Limits, LocalRun, MachineView, RunMark } from "../loop/world.ts";

const NOW = 10_000_000;
const limits: Limits = {
	leaseMs: 60_000,
	renewMs: 10_000,
	stallMs: 600_000,
	mostRunMs: 3_600_000,
	retryBackoffMs: [60_000, 180_000, 600_000],
	outageBackoffMs: [300_000, 900_000, 1_800_000],
	mostRunsForOneIssue: 4,
	mostReviewRounds: 2,
};
const [FIRST_BACKOFF_MS, SECOND_BACKOFF_MS, LAST_BACKOFF_MS] = [60_000, 180_000, 600_000];
const request: Input = { id: "r1", kind: "request", at: 5 };
const comment: Input = { id: "c1", kind: "comment", at: 7 };
const review: Input = { id: "v1", kind: "review", at: 9 };
const newRequest: Input = { id: "r2", kind: "request", at: 11 };

const mark = (attempt: number, fields: Partial<RunMark> = {}): RunMark => ({
	run: `alpha-1712-builder-${attempt}`,
	role: "builder",
	machine: "studio",
	state: "claimed",
	outcome: "",
	sawUpTo: request.at,
	lastSeen: NOW - 1000,
	endedAt: null,
	attempt,
	...fields,
});
const ended = (attempt: number, outcome: string, fields: Partial<RunMark> = {}) =>
	mark(attempt, { state: "ended", outcome, endedAt: NOW - 1000, ...fields });
const diedAt = (attempt: number, endedAt: number, fields: Partial<RunMark> = {}) =>
	ended(attempt, "died", { endedAt, ...fields });
const issue = (fields: Partial<IssueView> = {}): IssueView => ({
	number: 1712,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: false,
	inputs: [request],
	runs: [],
	...fields,
});
const local = (fields: Partial<LocalRun> = {}): LocalRun => ({
	issue: 1712,
	run: "alpha-1712-builder-1",
	processAlive: true,
	hasResult: false,
	branchMoved: false,
	startedAt: NOW - 60_000,
	lastOutputAt: NOW - 1000,
	...fields,
});
const machine = (fields: Partial<MachineView> = {}): MachineView => ({
	machine: "studio",
	places: ["mac"],
	mostRunsAtOneTime: 2,
	localRuns: [],
	...fields,
});
const onRun = (attempt = 1) => ({ issue: 1712, run: `alpha-1712-builder-${attempt}` });

const died = (attempt = 1) => ({ kind: "end-run", ...onRun(attempt), outcome: "died" });
const stopped = (attempt = 1) => ({ kind: "end-run", ...onRun(attempt), outcome: "stopped" });

test("rule 1: a closed issue ends its current local run as stopped and stops its process in the same pass, and stops or cleans each local run that is not current", () => {
	const closed = issue({ open: false, inputs: [request, review], runs: [ended(1, "ready"), mark(2)] });
	const localRuns = [local(), local({ run: "alpha-1712-builder-2", processAlive: false })];
	assert.deepEqual(decide([closed], machine({ localRuns }), limits, NOW), [
		{ kind: "stop-local", ...onRun(1) },
		stopped(2),
	]);
	const deadOldRun = [local({ processAlive: false }), local({ run: "alpha-1712-builder-2" })];
	assert.deepEqual(decide([closed], machine({ localRuns: deadOldRun }), limits, NOW), [
		{ kind: "clean-local", ...onRun(1) },
		stopped(2),
		{ kind: "stop-local", ...onRun(2) },
	]);
});

test("rule 1: on the next pass the mark of a closed issue is ended, so its local run is stopped or cleaned", () => {
	const endedStopped = issue({ open: false, runs: [ended(1, "stopped")] });
	assert.deepEqual(decide([endedStopped], machine({ localRuns: [local()] }), limits, NOW), [
		{ kind: "stop-local", ...onRun() },
	]);
	const gone = machine({ localRuns: [local({ processAlive: false })] });
	assert.deepEqual(decide([endedStopped], gone, limits, NOW), [{ kind: "clean-local", ...onRun() }]);
});

test("rule 1: a closed issue with no local run here ends its current run as died only after the lease ran out", () => {
	const withinLease = issue({ open: false, runs: [mark(1, { machine: "other", lastSeen: NOW - limits.leaseMs })] });
	const leaseRanOut = issue({ open: false, runs: [mark(1, { machine: "other", lastSeen: NOW - limits.leaseMs - 1 })] });
	assert.deepEqual(decide([withinLease], machine(), limits, NOW), []);
	assert.deepEqual(decide([leaseRanOut], machine(), limits, NOW), [died()]);
});

test("rule 1: a closed issue never gets publish, renew, claim-and-start or ask-owner", () => {
	const due = mark(1, { lastSeen: NOW - limits.renewMs });
	const withResult = issue({ open: false, inputs: [request, review], runs: [due] });
	assert.deepEqual(decide([withResult], machine({ localRuns: [local({ hasResult: true })] }), limits, NOW), [
		stopped(),
		{ kind: "stop-local", ...onRun() },
	]);
	assert.deepEqual(decide([issue({ open: false })], machine(), limits, NOW), []);
	const twoDeaths = issue({ open: false, runs: [ended(1, "died"), ended(2, "died")] });
	assert.deepEqual(decide([twoDeaths], machine(), limits, NOW), []);
});

test("rule 2a: a local run whose mark is ended is stopped when its process lives, and cleaned when it is gone", () => {
	const markedDied = issue({ runs: [ended(1, "died")] });
	assert.deepEqual(decide([markedDied], machine({ localRuns: [local({ hasResult: true })] }), limits, NOW), [
		{ kind: "stop-local", ...onRun() },
	]);
	const gone = machine({ localRuns: [local({ processAlive: false })] });
	assert.deepEqual(decide([markedDied], gone, limits, NOW), [{ kind: "clean-local", ...onRun() }]);
});

test("rule 2a: a local run that is not the current run of its issue is stopped, so a machine that lost its lease is fenced", () => {
	const takenOver = issue({ runs: [ended(1, "died"), mark(2, { machine: "other" })] });
	assert.deepEqual(decide([takenOver], machine({ localRuns: [local()] }), limits, NOW), [
		{ kind: "stop-local", ...onRun() },
	]);
	assert.deepEqual(decide([issue()], machine({ localRuns: [local()] }), limits, NOW), [
		{ kind: "stop-local", ...onRun() },
	]);
});

test("rule 2a: a local run whose lock another machine took over is not the current run here: it is stopped and then cleaned, with or without a result, also on a closed issue, and it is not ended, published or renewed", () => {
	const lockOfTheTaker = mark(1, { machine: "laptop", lastSeen: NOW - limits.renewMs });
	for (const open of [true, false]) {
		const taken = issue({ open, runs: [lockOfTheTaker] });
		for (const hasResult of [true, false]) {
			assert.deepEqual(decide([taken], machine({ localRuns: [local({ hasResult })] }), limits, NOW), [
				{ kind: "stop-local", ...onRun() },
			]);
			const gone = machine({ localRuns: [local({ hasResult, processAlive: false })] });
			assert.deepEqual(decide([taken], gone, limits, NOW), [{ kind: "clean-local", ...onRun() }]);
		}
	}
	const expired = issue({ runs: [mark(1, { machine: "laptop", lastSeen: NOW - limits.leaseMs - 1 })] });
	assert.deepEqual(decide([expired], machine(), limits, NOW), [{ kind: "end-run", ...onRun(), outcome: "died" }]);
});

test("rule 2b: a local run with a result is published, even while its process still lives", () => {
	const current = issue({ runs: [mark(1)] });
	assert.deepEqual(decide([current], machine({ localRuns: [local({ hasResult: true })] }), limits, NOW), [
		{ kind: "publish", ...onRun() },
	]);
	const deadWithResult = machine({ localRuns: [local({ hasResult: true, processAlive: false })] });
	assert.deepEqual(decide([current], deadWithResult, limits, NOW), [{ kind: "publish", ...onRun() }]);
});

test("rule 2c: a local run whose process is gone and that has no result is ended as died", () => {
	const current = issue({ runs: [mark(1)] });
	assert.deepEqual(decide([current], machine({ localRuns: [local({ processAlive: false })] }), limits, NOW), [died()]);
});

test("rule 2d: a live local run is renewed once renewMs passed since its last renewal, and not before", () => {
	const fresh = issue({ runs: [mark(1, { lastSeen: NOW - limits.renewMs + 1 })] });
	const due = issue({ runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	const live = machine({ localRuns: [local()] });
	assert.deepEqual(decide([fresh], live, limits, NOW), []);
	assert.deepEqual(decide([due], live, limits, NOW), [{ kind: "renew", ...onRun() }]);
});

test("rule 2e: a live local run whose branch moved is pushed at once, whatever the time since its renewal; a run with a result, a dead one, one over a limit and one that is not current are not", () => {
	const fresh = issue({ runs: [mark(1, { lastSeen: NOW })] });
	const due = issue({ inputs: [request, comment], runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	const moved = machine({ localRuns: [local({ branchMoved: true })] });
	assert.deepEqual(decide([fresh], moved, limits, NOW), [{ kind: "push", ...onRun() }]);
	assert.deepEqual(
		decide([due], moved, limits, NOW).map((action) => action.kind),
		["renew", "push"],
		"the renew comes first, so a machine whose renew is refused pushes nothing",
	);
	const kindsFor = (fields: Partial<LocalRun>) =>
		decide([fresh], machine({ localRuns: [local({ branchMoved: true, ...fields })] }), limits, NOW).map(
			(action) => action.kind,
		);
	assert.deepEqual(kindsFor({ hasResult: true }), ["publish"]);
	assert.deepEqual(kindsFor({ processAlive: false }), ["end-run"]);
	assert.deepEqual(kindsFor({ lastOutputAt: NOW - limits.stallMs - 1 }), ["end-run"]);
	const fenced = issue({ runs: [ended(1, "died"), mark(2, { lastSeen: NOW })] });
	assert.deepEqual(decide([fenced], moved, limits, NOW), [{ kind: "stop-local", ...onRun() }]);
});

test("rule 2d: a live local run gets no input while it works: a comment, a review or a request newer than what it saw gives no action, and its mark does not change", () => {
	const current = issue({ inputs: [request, comment, review, newRequest], runs: [mark(1)] });
	assert.deepEqual(decide([current], machine({ localRuns: [local()] }), limits, NOW), []);
	const due = issue({ inputs: [request, comment, review], runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	assert.deepEqual(decide([due], machine({ localRuns: [local()] }), limits, NOW), [{ kind: "renew", ...onRun() }]);
});

test("rule 4: a comment of a person that arrives while a run works starts the next run when that run ended with a handoff, and no run while it works", () => {
	const whileItWorks = issue({ inputs: [request, comment], runs: [mark(1)] });
	assert.deepEqual(decide([whileItWorks], machine({ localRuns: [local()] }), limits, NOW), []);
	const afterItsHandoff = issue({ inputs: [request, comment], runs: [ended(1, "ready")] });
	assert.deepEqual(decide([afterItsHandoff], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 2 },
	]);
	const theNextRunSawIt = [ended(1, "ready"), ended(2, "ready", { sawUpTo: comment.at })];
	assert.deepEqual(decide([issue({ inputs: [request, comment], runs: theNextRunSawIt })], machine(), limits, NOW), []);
});

test("rule 4: a review that arrives while a builder run works starts the next builder run, and a review in the same second as the newest input that a run saw counts as seen", () => {
	const inTheSameSecond: Input = { id: "v0", kind: "review", at: comment.at };
	const inputs = [request, comment, inTheSameSecond, review];
	const sawTheComment = [ended(1, "ready"), ended(2, "ready", { sawUpTo: comment.at })];
	assert.deepEqual(decide([issue({ inputs, runs: sawTheComment })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 3 },
	]);
	const sawIt = [ended(1, "ready"), ended(2, "ready", { sawUpTo: review.at })];
	assert.deepEqual(decide([issue({ inputs, runs: sawIt })], machine(), limits, NOW), []);
});

test("rule 22: a live local run whose engine wrote nothing for more than stallMs is ended as died, with the limit and the reason", () => {
	const current = issue({ inputs: [request, newRequest], runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	const stalled = machine({ localRuns: [local({ lastOutputAt: NOW - limits.stallMs - 1 })] });
	const reason = "the engine of the run wrote nothing for 10 minutes";
	assert.deepEqual(decide([current], stalled, limits, NOW), [{ ...died(), overLimit: { limit: "stallMs", reason } }]);
	const atTheLimit = machine({ localRuns: [local({ lastOutputAt: NOW - limits.stallMs })] });
	assert.deepEqual(
		decide([current], atTheLimit, limits, NOW).map((action) => action.kind),
		["renew"],
	);
});

test("rule 22: a live local run that started more than mostRunMs ago is ended as died, also while its engine writes", () => {
	const current = issue({ runs: [mark(1)] });
	const old = machine({ localRuns: [local({ startedAt: NOW - limits.mostRunMs - 1, lastOutputAt: NOW })] });
	const reason = "the run took more than 60 minutes";
	assert.deepEqual(decide([current], old, limits, NOW), [{ ...died(), overLimit: { limit: "mostRunMs", reason } }]);
	const atTheLimit = machine({ localRuns: [local({ startedAt: NOW - limits.mostRunMs })] });
	assert.deepEqual(decide([current], atTheLimit, limits, NOW), []);
});

test("rule 22: a local run with a result is published, however long it took and however long its engine was silent", () => {
	const current = issue({ runs: [mark(1)] });
	const overBoth = { startedAt: NOW - limits.mostRunMs - 1, lastOutputAt: NOW - limits.stallMs - 1 };
	assert.deepEqual(decide([current], machine({ localRuns: [local({ ...overBoth, hasResult: true })] }), limits, NOW), [
		{ kind: "publish", ...onRun() },
	]);
	assert.deepEqual(
		decide([current], machine({ localRuns: [local({ ...overBoth, processAlive: false })] }), limits, NOW),
		[died()],
	);
});

test("rule 3: a current run of another machine is ended as died only after its lease ran out", () => {
	const withinLease = issue({ runs: [mark(1, { machine: "other", lastSeen: NOW - limits.leaseMs })] });
	const leaseRanOut = issue({ runs: [mark(1, { machine: "other", lastSeen: NOW - limits.leaseMs - 1 })] });
	assert.deepEqual(decide([withinLease], machine(), limits, NOW), []);
	assert.deepEqual(decide([leaseRanOut], machine(), limits, NOW), [died()]);
});

test("rule 3, changed: a current run of this machine with no local run here is ended as died after the lease too, so a machine that lost its runs never blocks the issue", () => {
	const withinLease = issue({ runs: [mark(1, { lastSeen: NOW - limits.leaseMs })] });
	const leaseRanOut = issue({ runs: [mark(1, { lastSeen: NOW - limits.leaseMs - 1 })] });
	assert.deepEqual(decide([withinLease], machine(), limits, NOW), []);
	assert.deepEqual(decide([leaseRanOut], machine(), limits, NOW), [died()]);
});

test("rule 4: a start claims the next attempt", () => {
	assert.deepEqual(decide([issue()], machine(), limits, NOW), [{ kind: "claim-and-start", issue: 1712, attempt: 1 }]);
	const second = issue({ inputs: [request, review], runs: [ended(1, "ready")] });
	assert.deepEqual(decide([second], machine(), limits, NOW), [{ kind: "claim-and-start", issue: 1712, attempt: 2 }]);
});

test("rule 4: a plain comment of a person alone starts a run, and a comment on an issue that needs the owner starts none", () => {
	const onlyAComment = issue({ inputs: [request, comment], runs: [ended(1, "ready")] });
	assert.deepEqual(decide([onlyAComment], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 2 },
	]);
	assert.deepEqual(decide([{ ...onlyAComment, needsOwner: true }], machine(), limits, NOW), []);
	assert.deepEqual(decide([{ ...onlyAComment, place: "linux" }], machine(), limits, NOW), []);
});

test("rule 4: input that a run saw and ended with a handoff for starts no new run", () => {
	const handled = issue({ inputs: [request, review], runs: [ended(1, "ready", { sawUpTo: review.at })] });
	assert.deepEqual(decide([handled], machine(), limits, NOW), []);
});

test("rule 4, changed: a run that died handled no input, so the input it saw still wants a run", () => {
	const afterADeath = issue({ runs: [diedAt(1, NOW - FIRST_BACKOFF_MS)] });
	assert.deepEqual(decide([afterADeath], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 2 },
	]);
});

test("rule 4: a run that stopped handled no input, so a reopened issue gets a new run for the input that it saw", () => {
	const reopened = issue({ runs: [ended(1, "stopped")] });
	assert.deepEqual(decide([reopened], machine(), limits, NOW), [{ kind: "claim-and-start", issue: 1712, attempt: 2 }]);
});

test("rule 34: after a death the issue starts no run on any machine for the backoff of its row of deaths: 1 minute after the first, 3 after the second, 10 after the third and each later one", () => {
	const [first, second, third] = [FIRST_BACKOFF_MS, SECOND_BACKOFF_MS, LAST_BACKOFF_MS];
	const rowOf = (deaths: number, endedAt: number) =>
		issue({ runs: Array.from({ length: deaths }, (_each, index) => diedAt(index + 1, endedAt)) });
	const laptop = machine({ machine: "laptop" });
	const startOf = (attempt: number) => [{ kind: "claim-and-start", issue: 1712, attempt }];
	assert.deepEqual(limits.retryBackoffMs, [first, second, third]);
	for (const [deaths, wait] of [
		[1, first],
		[2, second],
		[3, third],
	] as const) {
		assert.deepEqual(decide([rowOf(deaths, NOW - wait + 1)], machine(), limits, NOW), [], `${deaths} deaths`);
		assert.deepEqual(decide([rowOf(deaths, NOW - wait + 1)], laptop, limits, NOW), [], `${deaths} deaths, elsewhere`);
		assert.deepEqual(decide([rowOf(deaths, NOW - wait)], laptop, limits, NOW), startOf(deaths + 1));
	}
	const big = { ...limits, mostRunsForOneIssue: 8 };
	assert.deepEqual(decide([rowOf(7, NOW - third + 1)], machine(), big, NOW), [], "a later death waits the last step");
	assert.deepEqual(decide([rowOf(7, NOW - third)], machine(), big, NOW), startOf(8));
});

test("rule 34: a death that the lease found waited the lease already: a run that ended more than leaseMs after its last renew, as after a takeover, starts the next run at once, on each machine and in a row of deaths too", () => {
	const justNow = NOW - 1;
	const takenOver = (attempt: number) => diedAt(attempt, justNow, { lastSeen: justNow - limits.leaseMs - 1 });
	const atTheEdge = diedAt(1, justNow, { lastSeen: justNow - limits.leaseMs });
	const start = (attempt: number) => [{ kind: "claim-and-start", issue: 1712, attempt }];
	assert.deepEqual(decide([issue({ runs: [takenOver(1)] })], machine({ machine: "laptop" }), limits, NOW), start(2));
	assert.deepEqual(decide([issue({ runs: [atTheEdge] })], machine(), limits, NOW), [], "a local death waits");
	const afterTwoLocalDeaths = [diedAt(1, justNow), diedAt(2, justNow), takenOver(3)];
	assert.deepEqual(decide([issue({ runs: afterTwoLocalDeaths })], machine(), limits, NOW), start(4));
	const aLocalDeathAfterIt = [takenOver(1), diedAt(2, NOW - FIRST_BACKOFF_MS)];
	assert.deepEqual(decide([issue({ runs: aLocalDeathAfterIt })], machine(), limits, NOW), [], "the row is 2 deaths");
	const later = NOW - FIRST_BACKOFF_MS + SECOND_BACKOFF_MS;
	assert.deepEqual(decide([issue({ runs: aLocalDeathAfterIt })], machine(), limits, later), start(3));
});

test("rule 34: a run that did not die ends the row of deaths, and a new request starts with no backoff", () => {
	const justNow = NOW - 1;
	const stoppedBetween = issue({ runs: [diedAt(1, justNow), ended(2, "stopped"), diedAt(3, NOW - 60_000)] });
	assert.deepEqual(decide([stoppedBetween], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 4 },
	]);
	const afterAHandoff = issue({ inputs: [request, review], runs: [diedAt(1, justNow), ended(2, "ready")] });
	assert.deepEqual(decide([afterAHandoff], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 3 },
	]);
	const asksAgain = issue({ inputs: [request, newRequest], runs: [diedAt(1, justNow), diedAt(2, justNow)] });
	assert.deepEqual(decide([asksAgain], machine(), limits, NOW), [{ kind: "claim-and-start", issue: 1712, attempt: 3 }]);
});

const FOUR_RUNS = { kind: "total-runs", count: 4, limit: 4 };
const ASK_AFTER_FOUR_RUNS = {
	kind: "ask-owner",
	issue: 1712,
	budgetRun: "alpha-1712-builder-4",
	budget: FOUR_RUNS,
	reason: "the newest request had 4 runs",
};

test("rule 4: a row of deaths asks nobody: the owner is asked only when the newest request had mostRunsForOneIssue runs, also inside a backoff", () => {
	const longAgo = NOW - LAST_BACKOFF_MS;
	const threeDeaths = issue({ runs: [1, 2, 3].map((attempt) => diedAt(attempt, longAgo)) });
	assert.deepEqual(decide([threeDeaths], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 4 },
	]);
	const fourDeaths = issue({ runs: [1, 2, 3, 4].map((attempt) => diedAt(attempt, NOW - 1)) });
	assert.deepEqual(decide([fourDeaths], machine({ places: ["linux"] }), limits, NOW), [ASK_AFTER_FOUR_RUNS]);
});

test("deaths before a tool call wait the same backoff across machines and stop at eight, even during a machine pause", () => {
	const runs: RunMark[] = [];
	let now = NOW;
	for (const [index, wait] of [0, 1, 3, 10, 10, 10, 10, 10].entries()) {
		const here = machine({ machine: index % 2 === 0 ? "studio" : "laptop" });
		now += wait * 60_000;
		if (wait > 0) {
			assert.deepEqual(decide([issue({ runs })], here, PROPOSED_LIMITS, now - 1), []);
		}
		const attempt = index + 1;
		assert.deepEqual(decide([issue({ runs })], here, PROPOSED_LIMITS, now), [
			{ kind: "claim-and-start", issue: 1712, attempt },
		]);
		runs.push(diedAt(attempt, now, { lastSeen: now, machine: here.machine, cause: "no-tool-call" }));
	}
	const paused = machine({ machine: "laptop", pausedForAnOutage: true });
	const other = issue({ number: 1713 });
	const reason =
		"the newest request had 8 runs (limit: 8; 8 died before the first tool call; see the comment for alpha-1712-builder-8)";
	const budget = { kind: "total-runs", count: 8, limit: 8 };
	const ask = { kind: "ask-owner", issue: 1712, reason, budgetRun: "alpha-1712-builder-8", budget };
	assert.deepEqual(decide([issue({ runs }), other], paused, PROPOSED_LIMITS, now), [ask]);
	assert.deepEqual(decide([issue({ runs })], machine(), PROPOSED_LIMITS, now + LAST_BACKOFF_MS), [ask]);
	const parked = issue({ runs, needsOwner: true });
	assert.deepEqual(decide([parked, other], machine(), PROPOSED_LIMITS, now), [
		{ kind: "claim-and-start", issue: 1713, attempt: 1 },
	]);
	assert.deepEqual(decide([parked], machine(), PROPOSED_LIMITS, now + LAST_BACKOFF_MS), []);
	const start = { kind: "claim-and-start", issue: 1712, attempt: 9 };
	const fresh = issue({ runs, inputs: [request, { ...newRequest, at: now + 1 }] });
	assert.deepEqual(decide([fresh], machine(), PROPOSED_LIMITS, now + 1), [start]);
	const answer: Input = { id: "a1", kind: "answer", at: now + 1 };
	assert.deepEqual(decide([{ ...parked, inputs: [request, answer] }], machine(), PROPOSED_LIMITS, now + 1), [
		{ kind: "owner-answered", issue: 1712 },
		start,
	]);
});

test("deaths with and without a tool call and a handoff share the configured request limit; a stop costs nothing", () => {
	const runs = [
		diedAt(1, NOW - 4 * FIRST_BACKOFF_MS, { cause: "no-tool-call" }),
		ended(2, "stopped", { endedAt: NOW - 3 * FIRST_BACKOFF_MS }),
		ended(3, "ready", { endedAt: NOW - 2 * FIRST_BACKOFF_MS }),
		diedAt(4, NOW - FIRST_BACKOFF_MS, { sawUpTo: comment.at }),
	];
	const inputs = [request, comment];
	assert.deepEqual(decide([issue({ inputs, runs })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 5 },
	]);
	runs.push(diedAt(5, NOW, { sawUpTo: comment.at, cause: "no-tool-call" }));
	const reason =
		"the newest request had 4 runs (limit: 4; 2 died before the first tool call; see the comment for alpha-1712-builder-5)";
	assert.deepEqual(decide([issue({ inputs, runs })], machine(), limits, NOW), [
		{ kind: "ask-owner", issue: 1712, reason, budgetRun: "alpha-1712-builder-5", budget: FOUR_RUNS },
	]);
});

test("rule 35: a machine that is paused for an outage claims nothing, and it still ends, renews and publishes its local runs", () => {
	const paused = machine({ pausedForAnOutage: true });
	assert.deepEqual(decide([issue()], paused, limits, NOW), []);
	const current = issue({ runs: [mark(1)] });
	const gone = machine({ pausedForAnOutage: true, localRuns: [local({ processAlive: false })] });
	assert.deepEqual(decide([current], gone, limits, NOW), [died()]);
	const withResult = machine({ pausedForAnOutage: true, localRuns: [local({ hasResult: true })] });
	assert.deepEqual(decide([current], withResult, limits, NOW), [{ kind: "publish", ...onRun() }]);
});

test("rule 4: an issue that needs the owner starts no run", () => {
	assert.deepEqual(decide([issue({ needsOwner: true })], machine(), limits, NOW), []);
});

test("rule 4: the owner is asked when the newest request already had mostRunsForOneIssue runs", () => {
	const reviews = [6, 7, 8].map((at): Input => ({ id: `v-${at}`, kind: "review", at }));
	const runs = [5, 6, 7, 8].map((sawUpTo, index) => ended(index + 1, "ready", { sawUpTo }));
	const full = issue({ inputs: [request, ...reviews, review], runs });
	assert.deepEqual(decide([full], machine(), limits, NOW), [ASK_AFTER_FOUR_RUNS]);
});

test("rule 4: after a new request, with needsOwner false, a run starts again: both budgets count for the newest request", () => {
	const twoDeaths = issue({ inputs: [request, newRequest], runs: [ended(1, "died"), ended(2, "died")] });
	assert.deepEqual(decide([twoDeaths], machine(), limits, NOW), [{ kind: "claim-and-start", issue: 1712, attempt: 3 }]);
	const handled = { sawUpTo: review.at };
	const fourRuns = [1, 2, 3, 4].map((attempt) => ended(attempt, "ready", handled));
	const full = issue({ inputs: [request, review, newRequest], runs: fourRuns });
	assert.deepEqual(decide([full], machine(), limits, NOW), [{ kind: "claim-and-start", issue: 1712, attempt: 5 }]);
});

test("rule 4: a run that saw the newest request counts for it: its deaths are the row of the backoff, and the deaths before the request are not", () => {
	const sawIt = { sawUpTo: newRequest.at };
	const longAgo = NOW - SECOND_BACKOFF_MS;
	const runs = [diedAt(1, longAgo), diedAt(2, longAgo), diedAt(3, NOW - FIRST_BACKOFF_MS, sawIt)];
	assert.deepEqual(decide([issue({ inputs: [request, newRequest], runs })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 1712, attempt: 4 },
	]);
	const withTheSecond = [...runs, diedAt(4, NOW - FIRST_BACKOFF_MS, sawIt)];
	assert.deepEqual(decide([issue({ inputs: [request, newRequest], runs: withTheSecond })], machine(), limits, NOW), []);
});

test("rule 4: a review gives no new budget", () => {
	const runs = [diedAt(1, NOW - FIRST_BACKOFF_MS), diedAt(2, NOW - FIRST_BACKOFF_MS, { sawUpTo: review.at })];
	assert.deepEqual(decide([issue({ inputs: [request, review], runs })], machine(), limits, NOW), []);
	const reviews = [6, 8].map((at): Input => ({ id: `v-${at}`, kind: "review", at }));
	const fourRuns = [5, 6, 8, 9].map((sawUpTo, index) => ended(index + 1, "ready", { sawUpTo }));
	const laterInput: Input = { id: "v2", kind: "review", at: 12 };
	const inputs = [request, ...reviews, review, laterInput];
	assert.deepEqual(decide([issue({ inputs, runs: fourRuns })], machine(), limits, NOW), [ASK_AFTER_FOUR_RUNS]);
});

test("rule 4: an issue with no input of the kind request counts every run", () => {
	const runs = [1, 2, 3, 4].map((attempt) => ended(attempt, "died", { sawUpTo: 0 }));
	assert.deepEqual(decide([issue({ inputs: [review], runs })], machine(), limits, NOW), [ASK_AFTER_FOUR_RUNS]);
});

test("rule 4: a machine starts no run for a place that it does not serve, or for an issue with no place", () => {
	assert.deepEqual(decide([issue({ place: "linux" })], machine(), limits, NOW), []);
	assert.deepEqual(decide([issue({ place: undefined })], machine(), limits, NOW), []);
});

test("rule 4: a machine starts a run for an issue with an engine label only when it defines that profile, in any case of the letters", () => {
	const start = [{ kind: "claim-and-start", issue: 1712, attempt: 1 }];
	const engines = ["deep", "quick"];
	assert.deepEqual(decide([issue({ engines: ["deep"] })], machine({ engines }), limits, NOW), start);
	assert.deepEqual(decide([issue({ engines: ["Deep"] })], machine({ engines }), limits, NOW), start);
	assert.deepEqual(decide([issue()], machine({ engines }), limits, NOW), start, "no label takes the default engine");
	assert.deepEqual(decide([issue({ engines: ["other"] })], machine({ engines }), limits, NOW), []);
	assert.deepEqual(decide([issue({ engines: ["deep"] })], machine(), limits, NOW), [], "a machine with no profile");
	assert.deepEqual(decide([issue({ engines: [""] })], machine({ engines }), limits, NOW), [], "a label with no name");
	const elsewhere = machine({ engines, places: ["linux"] });
	assert.deepEqual(decide([issue({ engines: ["deep"] })], elsewhere, limits, NOW), []);
});

test("rule 4: two engine labels ask the owner in place of a start, on a machine that serves the place, and leave a live run alone", () => {
	const engines = ["deep", "quick"];
	const conflicting = { engines };
	const reason = "the issue has more than one engine label";
	const ask = { kind: "ask-owner", issue: 1712, reason, conflictingEngines: engines };
	assert.deepEqual(decide([issue(conflicting)], machine({ engines }), limits, NOW), [ask]);
	assert.deepEqual(decide([issue(conflicting)], machine(), limits, NOW), [ask]);
	assert.deepEqual(decide([issue(conflicting)], machine({ places: ["linux"] }), limits, NOW), []);
	assert.deepEqual(decide([issue({ ...conflicting, needsOwner: true })], machine(), limits, NOW), []);
	const live = issue({ ...conflicting, runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	assert.deepEqual(decide([live], machine({ localRuns: [local()] }), limits, NOW), [{ kind: "renew", ...onRun() }]);
});

test("rule 4: a machine starts no more runs than its room: its most runs at one time, minus its live local runs, minus the claims of this pass", () => {
	const issues = [1, 2, 3, 4].map((number) => issue({ number, inputs: [{ ...request, at: number }] }));
	const claimed = (numbers: number[]) =>
		numbers.map((number) => ({ kind: "claim-and-start", issue: number, attempt: 1 }));
	assert.deepEqual(decide(issues, machine(), limits, NOW), claimed([1, 2]));
	const oneLive = [local({ issue: 99, run: "a" }), local({ issue: 98, run: "b", processAlive: false })];
	const others = [99, 98].map((number) => issue({ number, open: false }));
	assert.deepEqual(
		decide([...issues, ...others], machine({ localRuns: oneLive }), limits, NOW).slice(-1),
		claimed([1]),
	);
});

test("rule 4: the issue with the oldest unseen input starts first", () => {
	const newer = issue({ number: 1, inputs: [{ ...request, at: 50 }] });
	const older = issue({ number: 2, inputs: [{ ...request, at: 10 }] });
	const oldest = issue({ number: 3, inputs: [{ ...request, at: 3 }] });
	assert.deepEqual(decide([newer, older, oldest], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 3, attempt: 1 },
		{ kind: "claim-and-start", issue: 2, attempt: 1 },
	]);
});

test("rule 36: a draining machine claims nothing, takes over no expired lock and writes to no issue that waits, and it still ends, renews, publishes and stops its local runs", () => {
	const answer: Input = { id: "a1", kind: "answer", at: 13 };
	const expired = mark(1, { machine: "laptop", lastSeen: NOW - limits.leaseMs - 1 });
	const waiting = [
		issue(),
		issue({ number: 1713, runs: [expired] }),
		issue({ number: 1714, open: false, runs: [expired] }),
		issue({
			number: 1715,
			inputs: [request, review],
			runs: [ended(1, "ready"), ended(2, "died"), ended(3, "died"), ended(4, "died")],
		}),
		issue({ number: 1716, needsOwner: true, inputs: [request, answer], runs: [ended(1, "blocked")] }),
		issue({ number: 1717, stop: { said: false } }),
	];
	assert.equal(decide(waiting, machine(), limits, NOW).length, 7, "each issue gets an action when it does not drain");
	assert.deepEqual(decide(waiting, machine({ drains: true }), limits, NOW), []);
	const current = issue({ runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	const drains = (localRun: LocalRun) => machine({ drains: true, localRuns: [localRun] });
	assert.deepEqual(decide([current], drains(local({ processAlive: false })), limits, NOW), [died()]);
	assert.deepEqual(decide([current], drains(local({ hasResult: true })), limits, NOW), [
		{ kind: "publish", ...onRun() },
	]);
	assert.deepEqual(decide([current], drains(local()), limits, NOW), [{ kind: "renew", ...onRun() }]);
	const closed = { ...current, open: false };
	assert.deepEqual(decide([closed], drains(local()), limits, NOW), [stopped(), { kind: "stop-local", ...onRun() }]);
});
