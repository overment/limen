import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import { needsTheMergeState, waitsForALanding } from "../loop/landing.ts";
import type {
	Input,
	IssueView,
	Landing,
	Limits,
	MachineView,
	PullRequestView,
	RepositoryRule,
	RunMark,
} from "../loop/world.ts";

const NOW = 10_000_000;
const limits: Limits = {
	leaseMs: 60_000,
	renewMs: 10_000,
	stallMs: 600_000,
	mostRunMs: 3_600_000,
	retryBackoffMs: [60_000, 180_000, 600_000],
	outageBackoffMs: [300_000, 900_000, 1_800_000],
	mostRunsForOneIssue: 8,
	mostReviewRounds: 2,
};
const machine: MachineView = { machine: "studio", places: ["mac"], mostRunsAtOneTime: 2, localRuns: [] };
const request: Input = { id: "issue", kind: "request", at: 5 };
const SECOND_BACKOFF_MS = 180_000;
const changes = (at: number, byTheReviewer = true): Input => ({
	id: `review-${at}`,
	kind: "review",
	at,
	byTheReviewer,
});
const run = (attempt: number, role: "builder" | "reviewer", outcome: string, sawUpTo: number): RunMark => ({
	run: `alpha-7-${role}-${attempt}`,
	role,
	machine: "studio",
	state: "ended",
	outcome,
	sawUpTo,
	lastSeen: NOW - 1000,
	endedAt: NOW - 1000 + attempt,
	attempt,
});
const LABEL: RepositoryRule = { review: "label", merge: "approved", method: "squash" };
const pull = (fields: Partial<PullRequestView> = {}): PullRequestView => ({
	number: 12,
	head: "h1",
	reviewLabel: true,
	approvedOnHead: false,
	reviewOnHead: undefined,
	changesTheRule: false,
	changedPaths: ["src/a.ts"],
	merged: false,
	mergeState: "clean",
	requiredChecks: "passed",
	...fields,
});
const landing = (fields: Partial<PullRequestView> = {}, rule: Partial<RepositoryRule> = {}, reviewerRuns = true) =>
	({
		rule: { ...LABEL, ...rule },
		projectText: ["AGENTS.md"],
		pullRequest: pull(fields),
		reviewerRuns,
	}) satisfies Landing;
const issue = (fields: Partial<IssueView> = {}): IssueView => ({
	number: 7,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: false,
	inputs: [request],
	runs: [run(1, "builder", "ready", 5)],
	landing: landing(),
	...fields,
});
const decided = (view: IssueView) => decide([view], machine, limits, NOW);
const reviewerStart = (attempt: number) => ({
	kind: "claim-and-start",
	issue: 7,
	attempt,
	review: { pullRequest: 12 },
});

test("a pull request of a run that must get a review by the label, with no review of the reviewer on its head, starts a reviewer run as the next attempt of the issue", () => {
	assert.deepEqual(decided(issue()), [reviewerStart(2)]);
	assert.deepEqual(decided(issue({ landing: landing({ reviewLabel: false }, { review: "always" }) })), [
		reviewerStart(2),
	]);
});

test("no reviewer run starts with the rule review never or with no label, when the reviewer reviewed the head, when no reviewer App works, or when an approval already allows the merge", () => {
	const none = [
		landing({}, { review: "never" }),
		landing({ reviewLabel: false }),
		landing({ reviewOnHead: "approved" }),
		landing({}, {}, false),
		landing({ approvedOnHead: true, mergeState: "waits" }),
	];
	for (const each of none) {
		assert.deepEqual(decided(issue({ landing: each })), [], JSON.stringify(each));
	}
});

test("a review that asks for changes is input for the builder: a builder run starts on the issue, with no review in the claim", () => {
	const view = issue({
		inputs: [request, changes(9)],
		runs: [run(1, "builder", "ready", 5), run(2, "reviewer", "request-changes", 5)],
	});
	assert.deepEqual(decided(view), [{ kind: "claim-and-start", issue: 7, attempt: 3 }]);
});

test("after the builder handled the changes, the new head has no review, so the reviewer starts again; the newest run that is not a review decides that the issue waits for its landing", () => {
	const runs = [run(1, "builder", "ready", 5), run(2, "reviewer", "request-changes", 5), run(3, "builder", "ready", 9)];
	assert.deepEqual(decided(issue({ inputs: [request, changes(9)], runs, landing: landing({ head: "h2" }) })), [
		reviewerStart(4),
	]);
});

test("the third request for changes by the reviewer asks the owner once and starts no builder run; requests by a person do not count as rounds", () => {
	const rounds = [changes(9), changes(11), changes(13)];
	const runs = [
		run(1, "builder", "ready", 5),
		run(2, "reviewer", "request-changes", 5),
		run(3, "builder", "ready", 9),
		run(4, "reviewer", "request-changes", 9),
		run(5, "builder", "ready", 11),
		run(6, "reviewer", "request-changes", 11),
	];
	const reason = "the reviewer asked for changes 3 times for the newest request, and the most rounds of a review is 2";
	const budget = { kind: "change-requests", count: 3, limit: 2 };
	assert.deepEqual(decided(issue({ inputs: [request, ...rounds], runs })), [
		{ kind: "ask-owner", issue: 7, reason, budget },
	]);
	assert.deepEqual(decided(issue({ inputs: [request, ...rounds], runs, needsOwner: true })), []);
	const byAPerson = [changes(9), changes(11, false), changes(13)];
	assert.deepEqual(decided(issue({ inputs: [request, ...byAPerson], runs })), [
		{ kind: "claim-and-start", issue: 7, attempt: 7 },
	]);
	const newRequest: Input = { id: "r2", kind: "request", at: 12 };
	assert.deepEqual(decided(issue({ inputs: [request, ...rounds, newRequest], runs })), [
		{ kind: "claim-and-start", issue: 7, attempt: 7 },
	]);
});

test("older rejections explain the next escalation without changing the reset or its budget", () => {
	const old = [request, changes(6), changes(7, false), changes(8)];
	for (const kind of ["request", "answer"] as const) {
		const inputs = [...old, { id: "new", kind, at: 9 }, changes(10), changes(11)];
		assert.deepEqual(decided(issue({ inputs })), [{ kind: "claim-and-start", issue: 7, attempt: 2 }]);
		const [action] = decided(issue({ inputs: [...inputs, changes(12)] }));
		assert.ok(action?.kind === "ask-owner");
		assert.deepEqual(action.budget, { kind: "change-requests", count: 3, limit: 2 });
		assert.match(
			action.reason,
			/PR #12 lifetime in view: 5 distinct reviewer App change requests; 3 for the newest request/,
		);
	}
});

test("one ceiling for each kind of run: a reviewer run counts against the runs of a request, with a verdict or after a death, so two rounds are five runs; a reviewer run that a person stopped does not count; and two deaths in a row start the next reviewer run after their backoff and ask nobody", () => {
	const healthy = [
		run(1, "builder", "ready", 5),
		run(2, "reviewer", "request-changes", 5),
		run(3, "builder", "ready", 9),
		run(4, "reviewer", "request-changes", 9),
		run(5, "builder", "ready", 11),
	];
	const view = issue({ inputs: [request, changes(9), changes(11)], runs: healthy, landing: landing({ head: "h3" }) });
	assert.deepEqual(decide([view], machine, { ...limits, mostRunsForOneIssue: 6 }, NOW), [reviewerStart(6)]);
	assert.deepEqual(decide([view], machine, { ...limits, mostRunsForOneIssue: 5 }, NOW), [
		{
			kind: "ask-owner",
			issue: 7,
			budgetRun: "alpha-7-builder-5",
			budget: { kind: "total-runs", count: 5, limit: 5 },
			reason: "the newest request had 5 runs",
		},
	]);
	const died = [run(1, "builder", "ready", 5), run(2, "reviewer", "died", 5), run(3, "reviewer", "died", 5)];
	const landed = landing({ head: "h3" });
	assert.deepEqual(decided(issue({ runs: died, landing: landed })), [], "inside the backoff of the second death");
	const later = NOW + SECOND_BACKOFF_MS;
	assert.deepEqual(decide([issue({ runs: died, landing: landed })], machine, limits, later), [reviewerStart(4)]);
	const stopped = [run(1, "builder", "ready", 5), run(2, "reviewer", "stopped", 5), run(3, "reviewer", "stopped", 5)];
	assert.deepEqual(decide([issue({ runs: stopped })], machine, { ...limits, mostRunsForOneIssue: 2 }, NOW), [
		reviewerStart(4),
	]);
});

test("a reviewer run handles no input: a request that reached a live reviewer run still starts a builder run after it", () => {
	const later: Input = { id: "c9", kind: "request", at: 9 };
	const runs = [run(1, "builder", "ready", 5), run(2, "reviewer", "approve", 9)];
	assert.deepEqual(decided(issue({ inputs: [request, later], runs, landing: landing({ reviewOnHead: "approved" }) })), [
		{ kind: "claim-and-start", issue: 7, attempt: 3 },
	]);
});

test("a builder run that ends ready after changes were requested, with the same head, asks the owner once", () => {
	const runs = [run(1, "builder", "ready", 5), run(2, "reviewer", "request-changes", 5), run(3, "builder", "ready", 9)];
	const view = issue({ inputs: [request, changes(9)], runs, landing: landing({ reviewOnHead: "changes-requested" }) });
	const reason = "the loop read a change request on the head of pull request #12";
	assert.deepEqual(decided(view), [{ kind: "ask-owner", issue: 7, reason, changesRequestedOnHead: true }]);
});

test("a reviewer run starts only on a machine that serves the place of the issue", () => {
	assert.deepEqual(decide([issue()], { ...machine, places: ["linux"] }, limits, NOW), []);
});

test("a reviewer run, a repair and a run after a continue need the engine profile of the issue, as the first builder run does, and two engine labels ask the owner", () => {
	const broken = landing({ mergeState: "conflict" });
	const engines = ["deep"];
	const waiting = [issue(), issue({ landing: broken }), withNoPullRequest({ runs: [continued(1)] })];
	for (const view of waiting) {
		const [start, ...more] = decided(view);
		assert.equal(start?.kind, "claim-and-start");
		assert.deepEqual(more, []);
		const labelled = { ...view, engines };
		assert.deepEqual(decide([labelled], machine, limits, NOW), []);
		assert.deepEqual(decide([labelled], { ...machine, engines: ["other"] }, limits, NOW), []);
		assert.deepEqual(decide([labelled], { ...machine, engines }, limits, NOW), [start]);
		const [asked] = decide([{ ...view, engines: ["deep", "other"] }], { ...machine, engines }, limits, NOW);
		assert.equal(asked?.kind, "ask-owner");
	}
	const approved = issue({ engines, landing: landing({ approvedOnHead: true, reviewOnHead: "approved" }) });
	assert.deepEqual(
		decided(approved).map((action) => action.kind),
		["merge"],
		"a merge needs no engine",
	);
});

test("reviewer runs that end with a verdict have their own bound: after mostReviewRounds + 1 reviews for one request, a head with no review asks the owner and starts no fourth reviewer run", () => {
	const runs = [
		run(1, "builder", "ready", 5),
		run(2, "reviewer", "approve", 5),
		run(3, "reviewer", "approve", 5),
		run(4, "reviewer", "approve", 5),
	];
	const reason = "the newest request had 3 reviews, and the most is 3";
	const budget = { kind: "reviewer-verdicts", count: 3, limit: 3 };
	assert.deepEqual(decided(issue({ runs })), [{ kind: "ask-owner", issue: 7, reason, budget }]);
	assert.deepEqual(decided(issue({ runs: runs.slice(0, 3) })), [reviewerStart(4)]);
	const inputs = [changes(3), changes(3), request];
	const history = "PR #12 lifetime in view: 1 distinct reviewer App change request; 0 for the newest request.";
	assert.deepEqual(decided(issue({ runs, inputs })), [
		{ kind: "ask-owner", issue: 7, reason: `${reason}. ${history}`, budget },
	]);
});

test("an issue whose reviewer run is current does not wait for a landing, so the watch reads no pull request for it while the run lives", () => {
	const live = { ...run(2, "reviewer", "", 5), state: "claimed" as const, endedAt: null };
	assert.equal(waitsForALanding(issue({ runs: [run(1, "builder", "ready", 5), live] })), false);
	assert.equal(waitsForALanding(issue()), true);
});

test("no reviewer run starts while the required checks of the head are pending or were not read, and one starts when they passed", () => {
	assert.deepEqual(decided(issue({ landing: landing({ requiredChecks: "pending" }) })), []);
	assert.deepEqual(decided(issue({ landing: landing({ requiredChecks: undefined }) })), []);
	assert.deepEqual(decided(issue({ landing: landing({ requiredChecks: "passed" }) })), [reviewerStart(2)]);
});

const fixStart = (attempt: number, blocker: string) => ({
	kind: "claim-and-start",
	issue: 7,
	attempt,
	fix: { pullRequest: 12, blocker },
});

test("checks that failed on the head start a builder run with that blocker and no reviewer run, also when no review is wanted or a person approved the head; the green head of that run gets its review", () => {
	const failed = landing({ requiredChecks: "failed" });
	assert.deepEqual(decided(issue({ landing: failed })), [fixStart(2, "checks-failed")]);
	const never = landing({ requiredChecks: "failed" }, { review: "never" });
	assert.deepEqual(decided(issue({ landing: never })), [fixStart(2, "checks-failed")]);
	const approved = landing({ requiredChecks: "failed", approvedOnHead: true, mergeState: "waits" });
	assert.deepEqual(decided(issue({ landing: approved })), [fixStart(2, "checks-failed")]);
	const runs = [run(1, "builder", "ready", 5), run(2, "builder", "ready", 5)];
	assert.deepEqual(decided(issue({ runs, landing: landing({ head: "h2" }) })), [reviewerStart(3)]);
});

test("needs-owner parks the issue: code never removes the label when the checks pass later, so no reviewer run, no fix run and no merge start until a person removes it or answers", () => {
	const runs = [run(1, "builder", "ready", 5), run(2, "builder", "ready", 5)];
	const parked = (fields: Partial<PullRequestView>) => issue({ runs, landing: landing(fields), needsOwner: true });
	for (const requiredChecks of ["passed", "failed", "pending", undefined] as const) {
		assert.deepEqual(decided(parked({ requiredChecks })), [], String(requiredChecks));
	}
	assert.deepEqual(decided(parked({ mergeState: "conflict" })), []);
	assert.deepEqual(decided(parked({ approvedOnHead: true })), []);
	assert.equal(needsTheMergeState(parked({})), false);
	const answer: Input = { id: "comment-9", kind: "answer", at: 9 };
	assert.deepEqual(
		decided({ ...parked({}), inputs: [request, answer] }).map((action) => action.kind),
		["owner-answered", "claim-and-start"],
	);
	assert.deepEqual(decided({ ...parked({}), needsOwner: false }), [reviewerStart(3)]);
});

test("a pull request with a conflict starts a builder run for the conflict and no reviewer run, also with no reviewer App and when no review is wanted; while GitHub computes the state nothing starts", () => {
	const forTheConflict = fixStart(2, "conflict");
	assert.deepEqual(decided(issue({ landing: landing({ mergeState: "conflict" }) })), [forTheConflict]);
	assert.deepEqual(decided(issue({ landing: landing({ mergeState: "unknown" }) })), []);
	assert.deepEqual(decided(issue({ landing: landing({ mergeState: "conflict" }, {}, false) })), [forTheConflict]);
	assert.deepEqual(decided(issue({ landing: landing({ mergeState: "conflict", reviewLabel: false }) })), [
		forTheConflict,
	]);
});

test("each builder run for a conflict counts against the runs of its request, so a conflict that stays asks the owner and starts no run without end", () => {
	const runs = [1, 2, 3, 4, 5, 6, 7, 8].map((attempt) => run(attempt, "builder", "ready", 5));
	const view = (count: number) => issue({ runs: runs.slice(0, count), landing: landing({ mergeState: "conflict" }) });
	assert.deepEqual(decided(view(7)), [fixStart(8, "conflict")]);
	const reason = "the newest request had 8 runs, and the pull request #12 still has a conflict with its base branch";
	const budget = { kind: "total-runs", count: 8, limit: 8 };
	assert.deepEqual(decided(view(8)), [{ kind: "ask-owner", issue: 7, reason, budgetRun: "alpha-7-builder-8", budget }]);
});

test("the required checks gate no step that starts no reviewer run: a conflict starts its builder run, and an unknown merge state waits, whatever they say", () => {
	for (const requiredChecks of ["pending", "failed", undefined] as const) {
		const conflict = landing({ mergeState: "conflict", requiredChecks });
		assert.deepEqual(decided(issue({ landing: conflict })), [fixStart(2, "conflict")]);
		assert.deepEqual(decided(issue({ landing: landing({ mergeState: "unknown", requiredChecks }) })), []);
	}
});

const FIRST_BACKOFF_MS = 60_000;
const builderStart = (attempt: number) => ({ kind: "claim-and-start", issue: 7, attempt });
const withNoPullRequest = (fields: Partial<IssueView> = {}): IssueView => {
	const { landing: _noPullRequestIsOpen, ...view } = issue(fields);
	return view;
};
const continued = (attempt: number, sawUpTo = 5) => run(attempt, "builder", "continue", sawUpTo);

test("after a builder run ended continue, the loop starts the next builder run with no fix and no review, at once and with no input that waits: with no pull request, with an open pull request, and after a continue of a run that the gate started for a blocker", () => {
	assert.deepEqual(decided(withNoPullRequest({ runs: [continued(1)] })), [builderStart(2)]);
	const afterAReady = [run(1, "builder", "ready", 5), continued(2)];
	assert.deepEqual(decided(issue({ runs: afterAReady })), [builderStart(3)]);
	const conflict = landing({ mergeState: "conflict" });
	assert.deepEqual(decided(issue({ landing: conflict })), [fixStart(2, "conflict")]);
	assert.deepEqual(decided(issue({ runs: afterAReady, landing: conflict })), [builderStart(3)]);
	const afterAReview = [run(1, "builder", "ready", 5), run(2, "reviewer", "request-changes", 5), continued(3, 9)];
	assert.deepEqual(decided(issue({ inputs: [request, changes(9)], runs: afterAReview })), [builderStart(4)]);
});

test("a run that ended continue is a run of mostRunsForOneIssue: a request whose runs all end continue starts the next run up to the limit, and at the limit the loop asks the owner once and starts nothing; a new request or an answer of the owner gives a new budget", () => {
	const sevenInARow = [1, 2, 3, 4, 5, 6, 7].map((attempt) => continued(attempt));
	assert.deepEqual(decided(withNoPullRequest({ runs: sevenInARow })), [builderStart(8)]);
	const eightInARow = [...sevenInARow, continued(8)];
	const reason =
		"the newest request had 8 runs, and the task is not done: the builder run alpha-7-builder-8 ended continue";
	const budget = { kind: "total-runs", count: 8, limit: 8 };
	const asked = [{ kind: "ask-owner", issue: 7, reason, budgetRun: "alpha-7-builder-8", budget }];
	assert.deepEqual(decided(withNoPullRequest({ runs: eightInARow })), asked);
	assert.deepEqual(decided(withNoPullRequest({ runs: eightInARow, needsOwner: true })), []);
	const sixOfAnotherOutcome = [1, 2, 3, 4, 5, 6].map((attempt) => run(attempt, "builder", "ready", 5));
	assert.deepEqual(decided(issue({ runs: [...sixOfAnotherOutcome, continued(7)] })), [builderStart(8)]);
	assert.deepEqual(decided(issue({ runs: [...sixOfAnotherOutcome, continued(7), continued(8)] })), asked);
	const newRequest: Input = { id: "r2", kind: "request", at: 9 };
	assert.deepEqual(decided(withNoPullRequest({ inputs: [request, newRequest], runs: eightInARow })), [builderStart(9)]);
	const answer: Input = { id: "comment-9", kind: "answer", at: 9 };
	assert.deepEqual(
		decided(withNoPullRequest({ inputs: [request, answer], runs: eightInARow, needsOwner: true })).map(
			(action) => action.kind,
		),
		["owner-answered", "claim-and-start"],
	);
});

test("after a continue nothing starts on an issue with needs-owner, with the label stop, that is closed, whose run is current, or on a machine that does not serve its place or has no room; an answer of the owner starts the run", () => {
	const runs = [continued(1)];
	assert.deepEqual(decided(withNoPullRequest({ runs, needsOwner: true })), []);
	assert.deepEqual(decided(withNoPullRequest({ runs, stop: { said: true } })), []);
	assert.deepEqual(decided(withNoPullRequest({ runs, open: false })), []);
	const live = { ...run(2, "builder", "", 5), state: "claimed" as const, endedAt: null };
	assert.deepEqual(decided(withNoPullRequest({ runs: [...runs, live] })), []);
	const view = withNoPullRequest({ runs });
	assert.deepEqual(decide([view], { ...machine, places: ["linux"] }, limits, NOW), []);
	assert.deepEqual(decide([view], { ...machine, mostRunsAtOneTime: 0 }, limits, NOW), []);
	assert.deepEqual(decide([view], { ...machine, drains: true }, limits, NOW), []);
	const answer: Input = { id: "comment-9", kind: "answer", at: 9 };
	assert.deepEqual(
		decided(withNoPullRequest({ runs, needsOwner: true, inputs: [request, answer] })).map((action) => action.kind),
		["owner-answered", "claim-and-start"],
	);
});

test("a continue is no death: it ends a row of deaths, so the next run waits for no backoff; a run that died or was stopped after a continue left no handoff, so the task still goes on: after a death the next run waits for the backoff of that death and the death counts against the request as the continue does, and after a stop it starts when the label is gone and the stopped run does not count", () => {
	const afterADeath = [run(1, "builder", "died", 5), continued(2)];
	assert.deepEqual(decided(withNoPullRequest({ runs: afterADeath })), [builderStart(3)]);
	const thenDied = [continued(1), run(2, "builder", "died", 5)];
	assert.deepEqual(decided(withNoPullRequest({ runs: thenDied })), [], "inside the backoff of the death");
	assert.deepEqual(decide([withNoPullRequest({ runs: thenDied })], machine, limits, NOW + FIRST_BACKOFF_MS), [
		builderStart(3),
	]);
	const twoRunsForARequest = { ...limits, mostRunsForOneIssue: 2 };
	const reason =
		"the newest request had 2 runs, and the task is not done: the builder run alpha-7-builder-1 ended continue";
	assert.deepEqual(decide([withNoPullRequest({ runs: thenDied })], machine, twoRunsForARequest, NOW), [
		{
			kind: "ask-owner",
			issue: 7,
			reason,
			budgetRun: "alpha-7-builder-2",
			budget: { kind: "total-runs", count: 2, limit: 2 },
		},
	]);
	const thenStopped = [continued(1), run(2, "builder", "stopped", 5)];
	assert.deepEqual(decided(withNoPullRequest({ runs: thenStopped, stop: { said: true } })), []);
	assert.deepEqual(decided(withNoPullRequest({ runs: thenStopped })), [builderStart(3)]);
	assert.deepEqual(decide([withNoPullRequest({ runs: thenStopped })], machine, twoRunsForARequest, NOW), [
		builderStart(3),
	]);
});

test("a newest builder run that ended continue holds the landing and ends the fast track of an earlier ready-fast: code merges nothing and starts no review until a later builder run ends ready or ready-fast", () => {
	const mergedBy = (by: string) => ({
		kind: "merge",
		issue: 7,
		pullRequest: 12,
		head: "h1",
		method: "squash",
		fastTrack: { source: "run", by },
	});
	const green = landing({ reviewLabel: false, checksOfTheHead: "passed" }, { review: "always" });
	const fast = [run(1, "builder", "ready-fast", 5)];
	assert.deepEqual(decided(issue({ runs: fast, landing: green })), [mergedBy("alpha-7-builder-1")]);
	const thenContinue = issue({ runs: [...fast, continued(2)], landing: green });
	assert.deepEqual(decided(thenContinue), [builderStart(3)]);
	assert.equal(waitsForALanding(thenContinue), false);
	assert.deepEqual(decide([thenContinue], { ...machine, places: ["linux"] }, limits, NOW), []);
	const approved = landing({ approvedOnHead: true });
	assert.deepEqual(
		decided(issue({ landing: approved })).map(({ kind }) => kind),
		["merge"],
	);
	const approvedThenContinue = issue({ runs: [run(1, "builder", "ready", 5), continued(2)], landing: approved });
	assert.deepEqual(decided(approvedThenContinue), [builderStart(3)]);
	assert.deepEqual(decide([approvedThenContinue], { ...machine, mostRunsAtOneTime: 0 }, limits, NOW), []);
	const reviewed = [run(1, "builder", "ready", 5), continued(2)];
	assert.deepEqual(decide([issue({ runs: reviewed })], { ...machine, mostRunsAtOneTime: 0 }, limits, NOW), []);
	const fastAgain = [...fast, continued(2), run(3, "builder", "ready-fast", 5)];
	assert.deepEqual(decided(issue({ runs: fastAgain, landing: green })), [mergedBy("alpha-7-builder-3")]);
	const readyAgain = [run(1, "builder", "ready", 5), continued(2), run(3, "builder", "ready", 5)];
	assert.deepEqual(decided(issue({ runs: readyAgain })), [reviewerStart(4)]);
});
