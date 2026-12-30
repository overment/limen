import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import { readsItsPullRequest } from "../loop/landing.ts";
import { startOrReview } from "../loop/review.ts";
import type {
	Input,
	IssueView,
	Landing,
	Limits,
	LocalRun,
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
	mostRunsForOneIssue: 3,
	mostReviewRounds: 2,
};
const request: Input = { id: "issue", kind: "request", at: 5 };
const review: Input = { id: "review-1", kind: "review", at: 9, byTheReviewer: true };
const AFTER_EACH_BACKOFF_MS = 700_000;
const mark = (attempt: number, fields: Partial<RunMark> = {}): RunMark => ({
	run: `alpha-7-builder-${attempt}`,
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
	mark(attempt, { state: "ended", outcome, endedAt: NOW - AFTER_EACH_BACKOFF_MS + attempt, ...fields });
const RULE: RepositoryRule = { review: "label", merge: "approved", method: "squash" };
const landing = (fields: Partial<PullRequestView> = {}, rule: Partial<RepositoryRule> = {}): Landing => ({
	rule: { ...RULE, ...rule },
	projectText: ["AGENTS.md"],
	pullRequest: {
		number: 12,
		head: "abc1234",
		reviewLabel: false,
		approvedOnHead: true,
		reviewOnHead: undefined,
		changesTheRule: false,
		changedPaths: ["src/a.ts"],
		merged: false,
		mergeState: "clean",
		requiredChecks: "passed",
		...fields,
	},
	reviewerRuns: true,
});
const issue = (fields: Partial<IssueView> = {}): IssueView => ({
	number: 7,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: false,
	inputs: [request],
	runs: [],
	...fields,
});
const local = (fields: Partial<LocalRun> = {}): LocalRun => ({
	issue: 7,
	run: "alpha-7-builder-1",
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
const STOP_NOT_SAID = { stop: { said: false } };
const STOP_SAID = { stop: { said: true } };
const onRun = { issue: 7, run: "alpha-7-builder-1" };
const kindsOf = (view: IssueView, on = machine()) => decide([view], on, limits, NOW).map((action) => action.kind);

test("rule 1: an open issue with the label stop ends its current local run as stopped and stops its process in the same pass, whatever the run does; on the next pass the local run is cleaned", () => {
	const running = issue({ ...STOP_NOT_SAID, runs: [mark(1, { lastSeen: NOW - limits.renewMs })] });
	const stoppedAndKilled = [
		{ kind: "end-run", ...onRun, outcome: "stopped" },
		{ kind: "stop-local", ...onRun },
	];
	for (const localRun of [local(), local({ hasResult: true }), local({ branchMoved: true })]) {
		assert.deepEqual(decide([running], machine({ localRuns: [localRun] }), limits, NOW), stoppedAndKilled);
	}
	const processIsGone = machine({ localRuns: [local({ processAlive: false })] });
	assert.deepEqual(decide([running], processIsGone, limits, NOW), [{ kind: "end-run", ...onRun, outcome: "stopped" }]);
	const afterTheEnd = issue({ ...STOP_SAID, runs: [ended(1, "stopped")] });
	assert.deepEqual(decide([afterTheEnd], processIsGone, limits, NOW), [{ kind: "clean-local", ...onRun }]);
});

test("rule 1: the current run of an issue with the label stop that this machine does not hold ends died only after the lease, on any machine, and no comment of the stop is written while a run is current", () => {
	const onAnotherMachine = (lastSeen: number) =>
		issue({ ...STOP_NOT_SAID, runs: [mark(1, { machine: "other", lastSeen })] });
	assert.deepEqual(decide([onAnotherMachine(NOW - limits.leaseMs)], machine(), limits, NOW), []);
	assert.deepEqual(decide([onAnotherMachine(NOW - limits.leaseMs - 1)], machine(), limits, NOW), [
		{ kind: "end-run", ...onRun, outcome: "died" },
	]);
});

const READY = [ended(1, "ready")];
const TWO_DEATHS = [ended(1, "died"), ended(2, "died")];
const WHAT_STARTS_ASKS_OR_LANDS: [string, Partial<IssueView>, string][] = [
	["a request", {}, "claim-and-start"],
	["a review that asks for changes", { inputs: [request, review], runs: READY, landing: landing() }, "claim-and-start"],
	["a merge that the rule allows", { runs: READY, landing: landing() }, "merge"],
	["a fix", { runs: READY, landing: landing({ mergeState: "conflict" }) }, "claim-and-start"],
	[
		"a review that is due",
		{ runs: READY, landing: landing({ approvedOnHead: false, reviewLabel: true }) },
		"claim-and-start",
	],
	["a merged pull request", { runs: READY, landing: landing({ merged: true }) }, "close-landed"],
	["a row of deaths", { runs: TWO_DEATHS }, "claim-and-start"],
	["the runs of a request", { runs: [...TWO_DEATHS, ended(3, "died")] }, "ask-owner"],
];

test("while the label stop is on, nothing starts and nothing merges: no builder run, no reviewer run, no fix run, no merge, no close of a landed issue and no question to the owner; each starts in the pass after the label goes", () => {
	for (const [what, fields, kind] of WHAT_STARTS_ASKS_OR_LANDS) {
		assert.deepEqual(kindsOf(issue({ ...fields, ...STOP_SAID })), [], `${what}, with the label`);
		assert.deepEqual(kindsOf(issue(fields)), [kind], `${what}, after the label went`);
	}
	const waitsForItsLanding = { runs: READY, landing: landing() };
	assert.deepEqual(
		[
			readsItsPullRequest(issue({ ...waitsForItsLanding, ...STOP_SAID })),
			readsItsPullRequest(issue(waitsForItsLanding)),
		],
		[false, true],
		"the watch reads no pull request for an issue with the label",
	);
});

const MISSES_A_COMMENT = { missesACountedComment: true } as const;

test("while the list of an issue misses a comment that the poll counted, nothing starts, nothing merges, no issue closes, nobody is asked and no stop is said a second time", () => {
	for (const [what, fields, kind] of WHAT_STARTS_ASKS_OR_LANDS) {
		assert.deepEqual(kindsOf(issue({ ...fields, ...MISSES_A_COMMENT })), [], `${what}, with a short list`);
		assert.deepEqual(kindsOf(issue(fields)), [kind], `${what}, with the whole list`);
	}
	assert.deepEqual(kindsOf(issue({ ...STOP_NOT_SAID, ...MISSES_A_COMMENT })), []);
});

test("a run that finished while the list misses a counted comment keeps its lease and does not publish; a stop, a close, a death and an expired lease wait for no list", () => {
	const finished = machine({ localRuns: [local({ hasResult: true, processAlive: false })] });
	const runs = [mark(1)];
	const renewIsDue = [mark(1, { lastSeen: NOW - limits.renewMs })];
	assert.deepEqual(kindsOf(issue({ runs, ...MISSES_A_COMMENT }), finished), []);
	assert.deepEqual(kindsOf(issue({ runs: renewIsDue, ...MISSES_A_COMMENT }), finished), ["renew"]);
	assert.deepEqual(kindsOf(issue({ runs: renewIsDue }), finished), ["publish"]);
	assert.deepEqual(kindsOf(issue({ runs, ...STOP_NOT_SAID, ...MISSES_A_COMMENT }), finished), ["end-run"]);
	assert.deepEqual(kindsOf(issue({ runs, open: false, ...MISSES_A_COMMENT }), finished), ["end-run"]);
	const dead = machine({ localRuns: [local({ processAlive: false })] });
	assert.deepEqual(kindsOf(issue({ runs, ...MISSES_A_COMMENT }), dead), ["end-run"]);
	const expired = [mark(1, { machine: "other", lastSeen: NOW - limits.leaseMs - 1 })];
	assert.deepEqual(kindsOf(issue({ runs: expired, ...MISSES_A_COMMENT })), ["end-run"]);
});

test("an issue with the label stop and no current run gets one comment: the action say-stop while no comment of this stop exists, only from a machine that serves its place", () => {
	const notSaid = issue(STOP_NOT_SAID);
	assert.deepEqual(decide([notSaid], machine(), limits, NOW), [{ kind: "say-stop", issue: 7 }]);
	assert.deepEqual(decide([issue(STOP_SAID)], machine(), limits, NOW), []);
	assert.deepEqual(decide([notSaid], machine({ places: ["linux"] }), limits, NOW), []);
	assert.deepEqual(decide([issue({ ...STOP_NOT_SAID, open: false })], machine(), limits, NOW), []);
});

test("rule 4: a run that the label stop stopped handled no input, is no death and is no run of mostRunsForOneIssue: after the label goes the request starts a new run, also after more stops than the budget of runs and between two deaths", () => {
	const stoppedOften = [1, 2, 3, 4].map((attempt) => ended(attempt, "stopped"));
	assert.deepEqual(decide([issue({ runs: stoppedOften })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 5 },
	]);
	const betweenTwoDeaths = [ended(1, "died"), ended(2, "stopped"), ended(3, "died")];
	assert.deepEqual(decide([issue({ runs: betweenTwoDeaths })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 4 },
	]);
	const withRealRuns = [ended(1, "died"), ended(2, "stopped"), ended(3, "blocked"), ended(4, "died")];
	const [asked] = decide([issue({ inputs: [request, review], runs: withRealRuns })], machine(), limits, NOW);
	assert.deepEqual(asked, {
		kind: "ask-owner",
		issue: 7,
		budgetRun: "alpha-7-builder-4",
		budget: { kind: "total-runs", count: 3, limit: 3 },
		reason: "the newest request had 3 runs",
	});
});

test("a run that code started with no new input and that the label stopped is passed over at the gate, as a reviewer run is: after the label goes, the review that it had starts a builder run again, and the conflict that it had starts its run again; with no blocker, code does not merge the head after the stopped run, and a builder run starts again in place of the merge", () => {
	const afterAReview = [ended(1, "ready"), ended(2, "stopped", { sawUpTo: review.at })];
	const withTheReview = issue({ inputs: [request, review], runs: afterAReview, landing: landing() });
	assert.deepEqual(decide([withTheReview], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 3 },
	]);
	const forAConflict = [ended(1, "ready"), ended(2, "stopped")];
	const conflict = landing({ approvedOnHead: false, reviewLabel: true, mergeState: "conflict" });
	assert.deepEqual(decide([issue({ runs: forAConflict, landing: conflict })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 3, fix: { pullRequest: 12, blocker: "conflict" } },
	]);
	assert.deepEqual(decide([issue({ runs: [ended(1, "ready")], landing: landing() })], machine(), limits, NOW), [
		{ kind: "merge", issue: 7, pullRequest: 12, head: "abc1234", method: "squash" },
	]);
	assert.deepEqual(decide([issue({ runs: forAConflict, landing: landing() })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 3 },
	]);
});

const STOPPED_AFTER_READY = [ended(1, "ready"), ended(2, "stopped")];
const STARTS_AGAIN = [{ kind: "claim-and-start", issue: 7, attempt: 3 }];
const afterAStop = (fields: Partial<IssueView> = {}) =>
	issue({ runs: STOPPED_AFTER_READY, landing: landing(), ...fields });

test("a builder run that ended stopped after a run that ended ready starts again by itself in the pass after the label stop goes, when no input waits and the gate of the open pull request is clear: claim-and-start with no fix and no review, and with it no merge, no review and no question to merge by hand", () => {
	assert.deepEqual(decide([afterAStop()], machine(), limits, NOW), STARTS_AGAIN);
	const mergesByTheRule = landing({}, { merge: "ready", review: "never" });
	assert.deepEqual(kindsOf(issue({ runs: [ended(1, "ready")], landing: mergesByTheRule })), ["merge"]);
	assert.deepEqual(decide([afterAStop({ landing: mergesByTheRule })], machine(), limits, NOW), STARTS_AGAIN);
	const aReviewIsDue = landing({ approvedOnHead: false, reviewLabel: true });
	assert.deepEqual(decide([issue({ runs: [ended(1, "ready")], landing: aReviewIsDue })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 2, review: { pullRequest: 12 } },
	]);
	assert.deepEqual(decide([afterAStop({ landing: aReviewIsDue })], machine(), limits, NOW), STARTS_AGAIN);
	const onlyTheOwnerMergesIt = landing({ changedPaths: ["AGENTS.md"] });
	const [asked] = decide([issue({ runs: [ended(1, "ready")], landing: onlyTheOwnerMergesIt })], machine(), limits, NOW);
	assert.deepEqual(
		[asked?.kind, asked?.kind === "ask-owner" && asked.mergeByHand],
		["ask-owner", { pullRequest: 12, paths: ["AGENTS.md"] }],
	);
	assert.deepEqual(decide([afterAStop({ landing: onlyTheOwnerMergesIt })], machine(), limits, NOW), STARTS_AGAIN);
	const stoppedTwoTimes = [...STOPPED_AFTER_READY, ended(3, "stopped")];
	assert.deepEqual(decide([afterAStop({ runs: stoppedTwoTimes })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 4 },
	]);
	const aReviewerRunCameLast = [...STOPPED_AFTER_READY, ended(3, "ready", { role: "reviewer" })];
	assert.deepEqual(decide([afterAStop({ runs: aReviewerRunCameLast })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 4 },
	]);
});

test("a stopped builder run does not start again by itself while the label stop is on, on a closed issue, with needs-owner, on a machine that does not serve the place, with no room, while GitHub has not computed the merge state or the checks run, or after the owner merged the pull request", () => {
	assert.deepEqual(kindsOf(afterAStop(STOP_SAID)), []);
	assert.deepEqual(kindsOf(afterAStop(STOP_NOT_SAID)), ["say-stop"]);
	assert.deepEqual(kindsOf(afterAStop({ open: false })), []);
	assert.deepEqual(kindsOf(afterAStop({ needsOwner: true })), []);
	assert.deepEqual(kindsOf(afterAStop(), machine({ places: ["linux"] })), []);
	assert.deepEqual(kindsOf(afterAStop(), machine({ mostRunsAtOneTime: 0 })), []);
	assert.deepEqual(kindsOf(afterAStop({ landing: landing({ mergeState: "unknown" }) })), []);
	assert.deepEqual(kindsOf(afterAStop({ landing: landing({ requiredChecks: "pending" }) })), []);
	assert.deepEqual(kindsOf(afterAStop({ landing: landing({ merged: true }) })), ["close-landed"]);
	assert.deepEqual(kindsOf(afterAStop({ landing: { ...landing(), pullRequest: undefined } })), []);
});

test("after a stopped builder run a blocker of the gate still starts its builder run with fix, and a stopped builder run before any run ended ready still starts again from its input by rule 4", () => {
	assert.deepEqual(decide([afterAStop({ landing: landing({ mergeState: "behind" }) })], machine(), limits, NOW), [
		{ kind: "update-branch", issue: 7, pullRequest: 12, head: "abc1234" },
	]);
	const blockers = [
		["conflict", { mergeState: "conflict" }],
		["checks-failed", { requiredChecks: "failed" }],
	] as const;
	for (const [blocker, fields] of blockers) {
		assert.deepEqual(decide([afterAStop({ landing: landing(fields) })], machine(), limits, NOW), [
			{ kind: "claim-and-start", issue: 7, attempt: 3, fix: { pullRequest: 12, blocker } },
		]);
	}
	assert.deepEqual(decide([issue({ runs: [ended(1, "stopped")] })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 2 },
	]);
});

test("the budget of rule 4 holds for the builder run that starts again after a stop: after mostRunsForOneIssue runs of the newest request the owner is asked and no run starts, and a stopped run is no run of that budget", () => {
	const threeRunsAndAStop = [ended(1, "ready"), ended(2, "ready"), ended(3, "ready"), ended(4, "stopped")];
	assert.deepEqual(decide([afterAStop({ runs: threeRunsAndAStop })], machine(), limits, NOW), [
		{
			kind: "ask-owner",
			issue: 7,
			budgetRun: "alpha-7-builder-3",
			budget: { kind: "total-runs", count: 3, limit: 3 },
			reason:
				"the newest request had 3 runs, and code merges no head of the pull request #12 until a builder run ends ready after the run that was stopped",
		},
	]);
	const twoRunsAndThreeStops = [ended(1, "ready"), ended(2, "ready"), ...[3, 4, 5].map((n) => ended(n, "stopped"))];
	assert.deepEqual(decide([afterAStop({ runs: twoRunsAndThreeStops })], machine(), limits, NOW), [
		{ kind: "claim-and-start", issue: 7, attempt: 6 },
	]);
});

test("a comment that no run handled starts the run after a stopped builder run through rule 4 and not through the start after a stop: it starts while the gate waits, the comment is the oldest input of the start, and at the ceiling the owner is asked with the reason of rule 4; the same holds when the stopped run got the comment as a note, so that its mark holds the time of the comment", () => {
	const comment: Input = { id: "comment-1", kind: "comment", at: 20 };
	const theGateWaits = landing({ mergeState: "unknown" });
	const theStoppedRunGotTheComment = [ended(1, "ready"), ended(2, "stopped", { sawUpTo: comment.at })];
	for (const runs of [STOPPED_AFTER_READY, theStoppedRunGotTheComment]) {
		assert.deepEqual(
			kindsOf(afterAStop({ runs, landing: theGateWaits })),
			[],
			"the start after a stop waits for the gate",
		);
		const withTheComment = afterAStop({ runs, inputs: [request, comment], landing: theGateWaits });
		assert.deepEqual(decide([withTheComment], machine(), limits, NOW), STARTS_AGAIN);
		assert.deepEqual(startOrReview(withTheComment, machine(), limits, NOW), {
			kind: "wants-a-start",
			issue: 7,
			attempt: 3,
			oldestUnseen: comment.at,
		});
	}
	const threeRunsAndAStop = [ended(1, "ready"), ended(2, "ready"), ended(3, "ready"), ended(4, "stopped")];
	const atTheCeiling = afterAStop({ runs: threeRunsAndAStop, inputs: [request, comment] });
	assert.deepEqual(decide([atTheCeiling], machine(), limits, NOW), [
		{
			kind: "ask-owner",
			issue: 7,
			budgetRun: "alpha-7-builder-3",
			budget: { kind: "total-runs", count: 3, limit: 3 },
			reason: "the newest request had 3 runs",
		},
	]);
});
