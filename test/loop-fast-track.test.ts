import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import { whyAFastTrackHasNoEffect } from "../loop/merge-rule.ts";
import type {
	Action,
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
const LABELED_AT = 50;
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
const machine: MachineView = { machine: "studio", places: ["mac"], mostRunsAtOneTime: 2, localRuns: [] };
const request: Input = { id: "issue", kind: "request", at: 5 };
const ready: RunMark = {
	run: "alpha-7-builder-1",
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome: "ready",
	sawUpTo: 5,
	lastSeen: NOW - 1000,
	endedAt: NOW - 1000,
	attempt: 1,
};
const ALWAYS_AND_APPROVED: RepositoryRule = { review: "always", merge: "approved", method: "squash" };
const FAST = { fastTrack: { source: "label", by: "octo", at: LABELED_AT }, checksOfTheHead: "passed" } as const;
const pull = (fields: Partial<PullRequestView> = {}): PullRequestView => ({
	number: 12,
	head: "abc1234def",
	reviewLabel: false,
	approvedOnHead: false,
	reviewOnHead: undefined,
	changesTheRule: false,
	changedPaths: ["src/a.ts"],
	merged: false,
	mergeState: "clean",
	requiredChecks: "passed",
	...fields,
});
const landing = (fields: Partial<PullRequestView> = FAST, rule: Partial<RepositoryRule> = {}): Landing => ({
	rule: { ...ALWAYS_AND_APPROVED, ...rule },
	projectText: ["AGENTS.md", "spec/vision.md"],
	pullRequest: pull(fields),
	reviewerRuns: true,
});
const issue = (ofLanding: Landing, fields: Partial<IssueView> = {}): IssueView => ({
	number: 7,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: false,
	inputs: [request],
	runs: [ready],
	landing: ofLanding,
	...fields,
});
const decided = (view: IssueView) => decide([view], machine, limits, NOW);
const FAST_MERGE: Action = {
	kind: "merge",
	issue: 7,
	pullRequest: 12,
	head: "abc1234def",
	method: "squash",
	fastTrack: { source: "label", by: "octo" },
};
const kinds = (actions: readonly Action[]) => actions.map((action) => action.kind);
const reviewerStart = (actions: readonly Action[]) =>
	actions.find((action) => action.kind === "claim-and-start" && action.review !== undefined);
const mergesOf = (actions: readonly Action[]) => actions.filter((action) => action.kind === "merge");

test("with review always and merge approved, a pull request whose issue has a fast label that counts merges with no approval and no reviewer run, once GitHub reports it clean and its checks passed; the merge names who added the label", () => {
	assert.deepEqual(decided(issue(landing())), [FAST_MERGE]);
	assert.deepEqual(decided(issue(landing(FAST, { review: "label", method: "rebase" }))), [
		{ ...FAST_MERGE, method: "rebase" },
	]);
});

test("the same pull request with no label that counts still waits for its review: a reviewer run starts, and nothing merges", () => {
	const actions = decided(issue(landing({ checksOfTheHead: "passed" })));
	assert.deepEqual(mergesOf(actions), []);
	assert.deepEqual(reviewerStart(actions)?.kind, "claim-and-start");
});

test("the fast track applies only to an issue that waits for a landing: not while a run is current, not after a run that did not end ready, and not with needs-owner", () => {
	const current: RunMark = { ...ready, run: "alpha-7-builder-2", state: "claimed", outcome: "", attempt: 2 };
	const blocked: RunMark = { ...ready, outcome: "blocked" };
	assert.deepEqual(mergesOf(decided(issue(landing(), { runs: [ready, current] }))), []);
	assert.deepEqual(mergesOf(decided(issue(landing(), { runs: [blocked] }))), []);
	assert.deepEqual(decided(issue(landing(), { needsOwner: true })), []);
});

test("the fast track never applies when merge is owner, or to a pull request that changes the rule file, the AGENTS.md at the root or a file of context: those tests come first, so the review of the rule starts", () => {
	const never: [string, Landing][] = [
		["merge: owner", landing(FAST, { merge: "owner" })],
		["the rule file", landing({ ...FAST, changesTheRule: true, changedPaths: [".github/limen.json"] })],
		["AGENTS.md", landing({ ...FAST, changedPaths: ["src/a.ts", "AGENTS.md"] })],
		["a file of context", landing({ ...FAST, changedPaths: ["spec/vision.md"] })],
	];
	for (const [name, each] of never) {
		const actions = decided(issue(each));
		assert.deepEqual(mergesOf(actions), [], name);
		assert.ok(reviewerStart(actions), `${name}: the pull request gets its review`);
	}
});

test("a fast pull request merges only on checks that passed: checks that run, or a head that the watch saw first in this tick, wait with no action and no reviewer run", () => {
	assert.deepEqual(decided(issue(landing({ ...FAST, checksOfTheHead: "pending" }))), []);
	assert.deepEqual(decided(issue(landing({ fastTrack: FAST.fastTrack }))), []);
	assert.deepEqual(decided(issue(landing({ ...FAST, mergeState: "waits" }))), []);
	assert.deepEqual(decided(issue(landing({ ...FAST, mergeState: "unknown" }))), []);
});

test("a fast pull request behind its base gets an update, while conflicts and failed checks start a builder", () => {
	assert.deepEqual(kinds(decided(issue(landing({ ...FAST, mergeState: "behind" })))), ["update-branch"]);
	for (const reason of ["conflict", "checks-failed"] as const) {
		const actions = decided(issue(landing({ ...FAST, mergeState: reason })));
		assert.deepEqual(kinds(actions), ["claim-and-start"], reason);
		const [start] = actions;
		assert.deepEqual(start?.kind === "claim-and-start" && start.fix, { pullRequest: 12, blocker: reason });
	}
	assert.deepEqual(mergesOf(decided(issue(landing({ ...FAST, checksOfTheHead: "failed" })))), []);
});

test("a fast pull request whose head has no check run and no status is not merged: the owner is asked once, with the commit and the person who added the label", () => {
	const reason =
		"no check succeeded on commit abc1234, the head of the pull request #12: the label fast that octo added requires a successful check run or commit status. Code starts no review while the label counts";
	assert.deepEqual(decided(issue(landing({ ...FAST, checksOfTheHead: "no-check" }))), [
		{ kind: "ask-owner", issue: 7, reason, fastTrackHold: "no-check" },
	]);
	assert.deepEqual(decided(issue(landing({ ...FAST, checksOfTheHead: "no-check" }), { needsOwner: true })), []);
});

test("a fast pull request that GitHub holds after each check of its head passed is not merged and gets no reviewer run: the owner is asked once, with the commit and the person who added the label; while its checks run under the hold, nothing is asked, and a head with no check under the hold gets the question of no check", () => {
	const reason =
		"GitHub holds the pull request #12: it reports blocked or unstable, not clean, and each check of its head, commit abc1234, passed, so the checks do not explain it (a rule of the branch can ask for a review, or for a check that did not run); code does not merge it by the label fast that octo added, and no review of it starts while the label counts";
	const held = { ...FAST, mergeState: "held" } as const;
	assert.deepEqual(decided(issue(landing(held))), [{ kind: "ask-owner", issue: 7, reason, fastTrackHold: "held" }]);
	assert.deepEqual(decided(issue(landing(held), { needsOwner: true })), []);
	assert.deepEqual(decided(issue(landing({ ...held, checksOfTheHead: "pending" }))), []);
	const [noCheck] = decided(issue(landing({ ...held, checksOfTheHead: "no-check" })));
	assert.match(noCheck?.kind === "ask-owner" ? noCheck.reason : "", /^no check succeeded on commit abc1234/);
	const withNoLabel = decided(issue(landing({ mergeState: "held" })));
	assert.ok(reviewerStart(withNoLabel), "the same pull request with no label gets its reviewer run by the rule");
	const approvedAndHeld = landing({ fastTrack: FAST.fastTrack, approvedOnHead: true, mergeState: "held" });
	assert.deepEqual(decided(issue(approvedAndHeld)), [], "an approved pull request under a hold waits, as before");
});

test("a review that asks for changes ends the fast track, on the head or on an older commit, handled by a run or not: the pull request gets its review again by the rule", () => {
	const review: Input = { id: "review-1", kind: "review", at: 4, byTheReviewer: true };
	const handled = decided(issue(landing(), { inputs: [review, request] }));
	assert.deepEqual(mergesOf(handled), []);
	assert.ok(reviewerStart(handled), "a new head after a request for changes gets a reviewer run");
	const byAPerson: Input = { id: "review-2", kind: "review", at: 4 };
	assert.deepEqual(mergesOf(decided(issue(landing(), { inputs: [byAPerson, request] }))), []);
	const onTheHead = decided(
		issue(landing({ ...FAST, reviewOnHead: "changes-requested" }), { inputs: [review, request] }),
	);
	assert.deepEqual(kinds(onTheHead), ["ask-owner"]);
	const notHandled = decided(issue(landing(), { inputs: [request, { ...review, at: 60 }] }));
	assert.deepEqual(mergesOf(notHandled), []);
	assert.equal(notHandled.find((action) => action.kind === "claim-and-start" && action.review === undefined)?.issue, 7);
});

test("a comment of a person that no run handled holds the fast track, before the label or after it: a builder run starts for it, with no merge and no reviewer run; when a run handled it, the fast track merges", () => {
	const commentAfter: Input = { id: "comment-2", kind: "comment", at: LABELED_AT + 1 };
	const commentBefore: Input = { id: "comment-1", kind: "comment", at: LABELED_AT - 1 };
	for (const comment of [commentAfter, commentBefore]) {
		const waits = decided(issue(landing(), { inputs: [request, comment] }));
		assert.deepEqual(waits, [{ kind: "claim-and-start", issue: 7, attempt: 2 }]);
		assert.equal(reviewerStart(waits), undefined);
		assert.deepEqual(mergesOf(waits), []);
	}
	const seen: RunMark = { ...ready, sawUpTo: LABELED_AT + 1 };
	assert.deepEqual(decided(issue(landing(), { inputs: [request, commentAfter], runs: [seen] })), [FAST_MERGE]);
});

test("no reviewer run starts for a fast pull request in any state of its checks, and a label that was removed gives the pull request back to the rule: the reviewer run starts", () => {
	for (const checksOfTheHead of ["passed", "pending", "failed", "no-check"] as const) {
		assert.equal(reviewerStart(decided(issue(landing({ ...FAST, checksOfTheHead })))), undefined, checksOfTheHead);
	}
	const removed = decided(issue(landing({})));
	assert.ok(reviewerStart(removed));
	assert.deepEqual(mergesOf(removed), []);
});

test("an approval on the head merges as before, also with the label: the merge is no fast track and waits for no check read", () => {
	const approved = landing({ fastTrack: FAST.fastTrack, approvedOnHead: true });
	assert.deepEqual(decided(issue(approved)), [
		{ kind: "merge", issue: 7, pullRequest: 12, head: "abc1234def", method: "squash" },
	]);
});

test("a table of cases where the label gives no merge in the view of the loop: each rule, each protected file, each state of the checks, a conflict and a request for changes", () => {
	const review: Input = { id: "review-1", kind: "review", at: 4, byTheReviewer: true };
	const cases: [string, IssueView][] = [
		["an App or a person with no write access added it: the view holds no fast track", issue(landing({}))],
		["merge: owner", issue(landing(FAST, { merge: "owner" }))],
		["a change to the rule file", issue(landing({ ...FAST, changesTheRule: true }))],
		["a change to AGENTS.md", issue(landing({ ...FAST, changedPaths: ["AGENTS.md"] }))],
		["a change to a file of context", issue(landing({ ...FAST, changedPaths: ["spec/vision.md"] }))],
		["a failed check", issue(landing({ ...FAST, mergeState: "checks-failed" }))],
		["a failed check on a clean pull request", issue(landing({ ...FAST, checksOfTheHead: "failed" }))],
		["a pending check", issue(landing({ ...FAST, mergeState: "waits" }))],
		["a pending check on a clean pull request", issue(landing({ ...FAST, checksOfTheHead: "pending" }))],
		["no check at all", issue(landing({ ...FAST, checksOfTheHead: "no-check" }))],
		["a hold of GitHub after the checks passed", issue(landing({ ...FAST, mergeState: "held" }))],
		["a conflict", issue(landing({ ...FAST, mergeState: "conflict" }))],
		["a pending request for changes", issue(landing(), { inputs: [request, { ...review, at: 60 }] })],
		["a request for changes that a run handled", issue(landing(), { inputs: [review, request] })],
	];
	for (const [name, view] of cases) {
		assert.deepEqual(mergesOf(decided(view)), [], name);
	}
});

test("a label that counts and skips no review has a reason for the log: merge owner, a change to the rule file or to the project text, a review that asked for changes, or an input after the label that no run handled; a label that holds, a label that no merge needs and a merged pull request have none", () => {
	const review: Input = { id: "review-1", kind: "review", at: 4, byTheReviewer: true };
	const commentAfter: Input = { id: "comment-2", kind: "comment", at: LABELED_AT + 1 };
	const ruleFileAndReview = issue(landing({ ...FAST, changesTheRule: true }), { inputs: [review, request] });
	const reasons: [string | undefined, IssueView][] = [
		[
			"the rule of the repository has merge: owner",
			issue(landing({ ...FAST, changesTheRule: true }, { merge: "owner" })),
		],
		["the pull request #12 changes the rule file", ruleFileAndReview],
		["the pull request #12 changes the project text", issue(landing({ ...FAST, changedPaths: ["spec/vision.md"] }))],
		[
			"a review asked for changes on the pull request #12",
			issue(landing(), { inputs: [review, request, commentAfter] }),
		],
		["an input came after the label, and no run handled it", issue(landing(), { inputs: [request, commentAfter] })],
		[undefined, issue(landing())],
		[undefined, issue(landing({ ...FAST, checksOfTheHead: "failed", mergeState: "conflict" }))],
		[undefined, issue(landing({}), { inputs: [review, request] })],
		[undefined, issue(landing({ ...FAST, approvedOnHead: true }, { merge: "owner" }))],
		[undefined, issue(landing(FAST, { review: "never", merge: "ready" }), { inputs: [review, request] })],
		[undefined, issue(landing({ ...FAST, merged: true }), { inputs: [review, request] })],
	];
	for (const [why, view] of reasons) {
		assert.equal(whyAFastTrackHasNoEffect(view), why);
	}
});

const READY_FAST_RUN = "alpha-7-builder-1";
const readyFast: RunMark = { ...ready, outcome: "ready-fast" };
const NO_READ_OF_THE_REQUIRED_CHECKS = { requiredChecks: undefined } as const;
const CHECKS_PASSED = { ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "passed" } as const;
const READY_FAST_MERGE: Action = {
	kind: "merge",
	issue: 7,
	pullRequest: 12,
	head: "abc1234def",
	method: "squash",
	fastTrack: { source: "run", by: READY_FAST_RUN },
};
const endedReadyFast = (ofLanding: Landing = landing(CHECKS_PASSED), fields: Partial<IssueView> = {}) =>
	issue(ofLanding, { runs: [readyFast], ...fields });
const laterRun = (attempt: number, fields: Partial<RunMark>): RunMark => ({
	...ready,
	run: `alpha-7-builder-${attempt}`,
	attempt,
	...fields,
});
const questionsOf = (actions: readonly Action[]) => actions.filter((action) => action.kind === "ask-owner");

test("with review always and merge approved, a pull request whose newest builder run ended ready-fast merges with no approval, no label and no reviewer run, once GitHub reports it clean and its checks passed; the merge names the run, and the label fast of a person comes first when the issue has both", () => {
	assert.deepEqual(decided(endedReadyFast()), [READY_FAST_MERGE]);
	assert.deepEqual(decided(endedReadyFast(landing(CHECKS_PASSED, { review: "label", method: "merge" }))), [
		{ ...READY_FAST_MERGE, method: "merge" },
	]);
	assert.deepEqual(decided(endedReadyFast(landing(FAST))), [FAST_MERGE]);
	const aReviewerRunThatDied: RunMark = { ...laterRun(2, { outcome: "died" }), role: "reviewer" };
	assert.deepEqual(decided(endedReadyFast(undefined, { runs: [readyFast, aReviewerRunThatDied] })), [READY_FAST_MERGE]);
});

test("a ready-fast pull request merges only on checks that passed, with at least one check: checks that run, a head that the watch saw first in this tick, and a pull request that GitHub does not report clean yet wait with no action and no reviewer run", () => {
	assert.deepEqual(
		decided(endedReadyFast(landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "pending" }))),
		[],
	);
	assert.deepEqual(decided(endedReadyFast(landing(NO_READ_OF_THE_REQUIRED_CHECKS))), []);
	assert.deepEqual(decided(endedReadyFast(landing({ ...CHECKS_PASSED, mergeState: "waits" }))), []);
	assert.deepEqual(decided(endedReadyFast(landing({ ...CHECKS_PASSED, mergeState: "unknown" }))), []);
	assert.deepEqual(
		decided(
			endedReadyFast(landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, mergeState: "held", checksOfTheHead: "pending" })),
		),
		[],
	);
});

test("the label review on the pull request or on its issue ends the ready-fast track: a reviewer run starts, and nothing merges before its approval", () => {
	for (const review of ["always", "label"] as const) {
		const actions = decided(endedReadyFast(landing({ ...CHECKS_PASSED, reviewLabel: true }, { review })));
		assert.deepEqual(mergesOf(actions), [], review);
		assert.ok(reviewerStart(actions), review);
	}
	const approved = landing({ ...CHECKS_PASSED, reviewLabel: true, approvedOnHead: true });
	assert.deepEqual(decided(endedReadyFast(approved)), [
		{ kind: "merge", issue: 7, pullRequest: 12, head: "abc1234def", method: "squash" },
	]);
});

test("ready-fast never merges when merge is owner, or a pull request that changes the rule file, the AGENTS.md at the root or a file of context: the review of the rule starts", () => {
	const never: [string, Landing][] = [
		["merge: owner", landing(CHECKS_PASSED, { merge: "owner" })],
		["the rule file", landing({ ...CHECKS_PASSED, changesTheRule: true, changedPaths: [".github/limen.json"] })],
		["AGENTS.md", landing({ ...CHECKS_PASSED, changedPaths: ["src/a.ts", "AGENTS.md"] })],
		["a file of context", landing({ ...CHECKS_PASSED, changedPaths: ["spec/vision.md"] })],
	];
	for (const [name, each] of never) {
		const actions = decided(endedReadyFast(each));
		assert.deepEqual(mergesOf(actions), [], name);
		assert.ok(reviewerStart(actions), `${name}: the pull request gets its review`);
	}
});

test("a review that asked for changes ends the ready-fast track, on the head or on an older commit, by the reviewer or by a person: the pull request gets its review by the rule", () => {
	const byTheReviewer: Input = { id: "review-1", kind: "review", at: 4, byTheReviewer: true };
	const byAPerson: Input = { id: "review-2", kind: "review", at: 4 };
	for (const review of [byTheReviewer, byAPerson]) {
		const actions = decided(endedReadyFast(undefined, { inputs: [review, request] }));
		assert.deepEqual(mergesOf(actions), []);
		assert.ok(reviewerStart(actions));
	}
});

test("an input that no run handled holds the ready-fast track: a builder run starts for it, with no merge and no reviewer run", () => {
	const comment: Input = { id: "comment-1", kind: "comment", at: 60 };
	const waits = decided(endedReadyFast(undefined, { inputs: [request, comment] }));
	assert.deepEqual(waits, [{ kind: "claim-and-start", issue: 7, attempt: 2 }]);
});

test("the ready-fast track is of the newest builder run only: a later builder run that ended ready gives the pull request its review, and after a later run that was stopped or that died nothing merges and a builder run starts", () => {
	const afterALaterReady = decided(endedReadyFast(undefined, { runs: [readyFast, laterRun(2, {})] }));
	assert.deepEqual(mergesOf(afterALaterReady), []);
	assert.ok(reviewerStart(afterALaterReady));
	const longAgo = NOW - 3_600_000;
	for (const outcome of ["stopped", "died"]) {
		const later = laterRun(2, { outcome, lastSeen: longAgo, endedAt: longAgo });
		const actions = decided(endedReadyFast(undefined, { runs: [readyFast, later] }));
		assert.deepEqual(kinds(actions), ["claim-and-start"], outcome);
		assert.equal(reviewerStart(actions), undefined, outcome);
	}
	const readyFastAgain = [laterRun(1, {}), laterRun(2, { outcome: "ready-fast" })];
	assert.deepEqual(decided(endedReadyFast(undefined, { runs: readyFastAgain })), [
		{ ...READY_FAST_MERGE, fastTrack: { source: "run", by: "alpha-7-builder-2" } },
	]);
});

test("a ready-fast pull request whose head has no check, or that GitHub holds after its checks passed, gets the normal review and no question to the owner: a reviewer run starts, the same decision comes in each tick for the same view, and with no reviewer App the pull request waits for a person", () => {
	const noCheck = landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "no-check" });
	const held = landing({ ...CHECKS_PASSED, mergeState: "held" });
	const noCheckUnderAHold = landing({
		...NO_READ_OF_THE_REQUIRED_CHECKS,
		checksOfTheHead: "no-check",
		mergeState: "held",
	});
	for (const each of [noCheck, held, noCheckUnderAHold]) {
		const actions = decided(endedReadyFast(each));
		assert.deepEqual(actions, [{ kind: "claim-and-start", issue: 7, attempt: 2, review: { pullRequest: 12 } }]);
		assert.deepEqual(decided(endedReadyFast(each)), actions, "the next tick decides the same");
		assert.deepEqual(decided(endedReadyFast({ ...each, reviewerRuns: false })), []);
		assert.deepEqual(questionsOf(decided(endedReadyFast(each, { needsOwner: true }))), []);
	}
	const underAnotherRule = landing(
		{ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "no-check" },
		{ review: "never" },
	);
	assert.deepEqual(decided(endedReadyFast(underAnotherRule)), [], "no review is due, so it waits for an approval");
	const approvedWithNoCheck = landing({
		...NO_READ_OF_THE_REQUIRED_CHECKS,
		checksOfTheHead: "no-check",
		approvedOnHead: true,
	});
	assert.deepEqual(kinds(decided(endedReadyFast(approvedWithNoCheck))), ["merge"]);
});

test("ready-fast still updates a behind branch and starts a builder for a conflict or failed checks", () => {
	assert.deepEqual(kinds(decided(endedReadyFast(landing({ ...CHECKS_PASSED, mergeState: "behind" })))), [
		"update-branch",
	]);
	for (const reason of ["conflict", "checks-failed"] as const) {
		const actions = decided(endedReadyFast(landing({ ...CHECKS_PASSED, mergeState: reason })));
		assert.deepEqual(actions, [
			{ kind: "claim-and-start", issue: 7, attempt: 2, fix: { pullRequest: 12, blocker: reason } },
		]);
	}
	assert.deepEqual(decided(endedReadyFast(landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "failed" }))), [
		{ kind: "claim-and-start", issue: 7, attempt: 2, fix: { pullRequest: 12, blocker: "checks-failed" } },
	]);
});

test("a ready-fast outcome that skips no review has a reason for the log: merge owner, a protected file, a review that asked for changes, the label review, no check on the head, or a hold of GitHub; one that holds, one that no merge needs, and a later ready run have none", () => {
	const review: Input = { id: "review-1", kind: "review", at: 4, byTheReviewer: true };
	const reasons: [string | undefined, IssueView][] = [
		["the rule of the repository has merge: owner", endedReadyFast(landing(CHECKS_PASSED, { merge: "owner" }))],
		["the pull request #12 changes the rule file", endedReadyFast(landing({ ...CHECKS_PASSED, changesTheRule: true }))],
		[
			"the pull request #12 changes the project text",
			endedReadyFast(landing({ ...CHECKS_PASSED, changedPaths: ["spec/vision.md"] })),
		],
		["a review asked for changes on the pull request #12", endedReadyFast(undefined, { inputs: [review, request] })],
		[
			"the label review is on the pull request #12 or on its issue",
			endedReadyFast(landing({ ...CHECKS_PASSED, reviewLabel: true })),
		],
		[
			"no check succeeded on the head of the pull request #12",
			endedReadyFast(landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "no-check" })),
		],
		[
			"GitHub holds the pull request #12 after the checks of its head passed",
			endedReadyFast(landing({ ...CHECKS_PASSED, mergeState: "held" })),
		],
		[undefined, endedReadyFast()],
		[undefined, endedReadyFast(landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "pending" }))],
		[undefined, endedReadyFast(landing({ ...CHECKS_PASSED, approvedOnHead: true }, { merge: "owner" }))],
		[
			undefined,
			endedReadyFast(landing({ ...NO_READ_OF_THE_REQUIRED_CHECKS, checksOfTheHead: "no-check" }), {
				runs: [readyFast, laterRun(2, {})],
			}),
		],
	];
	for (const [why, view] of reasons) {
		assert.equal(whyAFastTrackHasNoEffect(view), why);
	}
});
