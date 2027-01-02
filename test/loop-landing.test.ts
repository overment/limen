import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import { GRACE_OF_A_NEW_HEAD_MS, needsTheMergeState, readsItsPullRequest } from "../loop/landing.ts";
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

import {
	FILES_OF_PULL_REQUEST_11,
	FILES_OF_PULL_REQUEST_12,
	PROJECT_TEXT_OF_DEMO,
	PROTECTED_FILE_OF_PULL_REQUEST_11,
} from "./pull-requests-of-demo.ts";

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
const BLOCKERS_THAT_GITHUB_REPORTS = ["conflict", "checks-failed"] as const;
const PROJECT_TEXT = ["AGENTS.md", "spec/vision.md"];
const APPROVED: RepositoryRule = { review: "label", merge: "approved", method: "squash" };
const pull = (fields: Partial<PullRequestView> = {}): PullRequestView => ({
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
});
const issue = (landing: Landing | undefined, fields: Partial<IssueView> = {}): IssueView => ({
	number: 7,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: false,
	inputs: [request],
	runs: [ready],
	...(landing ? { landing } : {}),
	...fields,
});
const landing = (rule: Partial<RepositoryRule> = {}, fields: Partial<PullRequestView> = {}): Landing => ({
	rule: { ...APPROVED, ...rule },
	projectText: PROJECT_TEXT,
	pullRequest: pull(fields),
	reviewerRuns: false,
});
const decided = (view: IssueView) => decide([view], machine, limits, NOW);
const mergeOf = (method = "squash", head = "abc1234") => ({ kind: "merge", issue: 7, pullRequest: 12, head, method });

test("merge: approved merges a pull request with an approval on its head that GitHub reports clean, with the head of the view and the method of the rule", () => {
	assert.deepEqual(decided(issue(landing())), [mergeOf()]);
	assert.deepEqual(decided(issue(landing({ method: "rebase" }))), [mergeOf("rebase")]);
});

test("merge: approved does not merge a pull request with no approval on its head, so an approval on an older commit or one followed by changes requested waits", () => {
	assert.deepEqual(decided(issue(landing({}, { approvedOnHead: false }))), []);
	assert.deepEqual(decided(issue(landing({ review: "never" }, { approvedOnHead: false }))), []);
});

test("merge: owner never merges, also with an approval", () => {
	assert.deepEqual(decided(issue(landing({ merge: "owner" }))), []);
	assert.ok(
		decided(issue(landing({ merge: "owner" }, { mergeState: "conflict" }))).every(({ kind }) => kind !== "merge"),
	);
});

const kindsOf = (view: IssueView) => decided(view).map((action) => action.kind);
const askToMergeByHand = (...paths: string[]) => ({
	kind: "ask-owner",
	issue: 7,
	reason: `GitHub reports the pull request #12 clean and the rule of the repository allows its merge, but it changes ${paths.join(", ")}, and code never merges a change to the project text or to the rule file: the owner merges it by hand`,
	mergeByHand: { pullRequest: 12, paths },
});

test("a pull request that changes the rule file is never merged by code, under any rule: code asks the owner to merge it by hand, and names the rule file", () => {
	for (const merge of ["approved", "ready"] as const) {
		assert.deepEqual(decided(issue(landing({ merge, review: "never" }, { changesTheRule: true }))), [
			askToMergeByHand(".github/limen.json"),
		]);
	}
});

test("a pull request that changes the script that holds the secrets of bots is merged by a person, with an approval or a fast track too", () => {
	const changes = (...changedPaths: string[]) => ({ changedPaths, approvedOnHead: true });
	for (const rule of [{ merge: "approved" }, { merge: "ready" }] as const) {
		const [decision] = decided(issue(landing(rule, changes("src/a.ts", ".github/limen-wake.mjs"))));
		assert.equal(decision?.kind, "ask-owner");
		assert.match(JSON.stringify(decision), /limen-wake\.mjs, and code never merges a change to the script that holds/);
	}
	assert.deepEqual(decided(issue(landing({ merge: "ready" }, changes("docs/limen-wake.mjs")))), [mergeOf()]);
});

test("a pull request that changes the project text is never merged by code, under any rule: the AGENTS.md at the root, a listed file, or a listed file that it renames; a file that is not listed is merged", () => {
	const changes = (...changedPaths: string[]) => ({ changedPaths, approvedOnHead: true });
	for (const merge of ["approved", "ready"] as const) {
		const rule = { merge, review: "never" } as const;
		assert.deepEqual(kindsOf(issue(landing(rule, changes("src/a.ts", "spec/vision.md")))), ["ask-owner"]);
		assert.deepEqual(kindsOf(issue(landing(rule, changes("spec/principles.md", "spec/vision.md")))), ["ask-owner"]);
		assert.deepEqual(kindsOf(issue(landing(rule, changes("AGENTS.md")))), ["ask-owner"]);
		for (const path of [".agents/skills/tides/SKILL.md", ".agents/skills/tides/data.txt", ".agents/skills"]) {
			assert.deepEqual(kindsOf(issue(landing(rule, changes(path, "docs/old.md")))), ["ask-owner"]);
		}
		assert.deepEqual(decided(issue(landing(rule, changes(".agents/skills-old/a.md")))), [mergeOf()]);
		assert.deepEqual(decided(issue(landing(rule, changes("spec/contract.md", "docs/AGENTS.md")))), [mergeOf()]);
	}
	const withNoApproval = { changedPaths: ["spec/vision.md"], approvedOnHead: false };
	assert.deepEqual(kindsOf(issue(landing({ merge: "ready", review: "never" }, withNoApproval))), ["ask-owner"]);
	assert.deepEqual(decided(issue(landing({ merge: "approved" }, withNoApproval))), []);
	assert.deepEqual(decided(issue(landing({ merge: "owner" }, changes("AGENTS.md")))), []);
});

const ruleOfDemo = { review: "always", merge: "approved" } as const;
const pullRequestOfDemo = (changedPaths: readonly string[], fields: Partial<PullRequestView> = {}): Landing => ({
	...landing(ruleOfDemo, { changedPaths, reviewOnHead: "approved", ...fields }),
	projectText: PROJECT_TEXT_OF_DEMO,
});
const pullRequest11 = (fields: Partial<PullRequestView> = {}) => pullRequestOfDemo(FILES_OF_PULL_REQUEST_11, fields);
const ASK_FOR_11 = askToMergeByHand(PROTECTED_FILE_OF_PULL_REQUEST_11);
const askedFor11 = { needsOwner: true, askedToMergeByHand: ASK_FOR_11.mergeByHand };

test("the files of #11, with an approval on the head and a clean state: code asks the owner once to merge by hand, names the blocking path, and never merges", () => {
	assert.deepEqual(decided(issue(pullRequest11())), [ASK_FOR_11]);
});

test("a carried App approval avoids a second review but still leaves protected paths to the owner", () => {
	const carried = (byReviewer: boolean) =>
		issue({
			...pullRequest11({
				reviewOnHead: undefined,
				carriedApproval: { base: "main-tip", commit: "reviewed", byReviewer },
			}),
			reviewerRuns: true,
		});
	assert.deepEqual(decided(carried(true)), [ASK_FOR_11]);
	assert.deepEqual(decided(carried(false)), [
		{ kind: "claim-and-start", issue: 7, attempt: 2, review: { pullRequest: 12 } },
	]);
});

test("the files of #12 give a merge, and so do the files of #11 without the styleguide", () => {
	const withoutTheStyleguide = FILES_OF_PULL_REQUEST_11.filter((path) => path !== PROTECTED_FILE_OF_PULL_REQUEST_11);
	assert.deepEqual(decided(issue(pullRequestOfDemo(FILES_OF_PULL_REQUEST_12))), [mergeOf()]);
	assert.deepEqual(decided(issue(pullRequestOfDemo(withoutTheStyleguide))), [mergeOf()]);
});

test("the question to merge by hand waits for a clean state, and for the approval that the rule asks for", () => {
	for (const mergeState of ["unknown", "waits", undefined] as const) {
		assert.deepEqual(decided(issue(pullRequest11({ mergeState }))), []);
	}
	assert.deepEqual(decided(issue(pullRequest11({ approvedOnHead: false, reviewOnHead: undefined }))), []);
});

test("a person approved the head of the files of #11 and a review of that head is still due: no machine asks to merge by hand before the review, also one that does not serve the place or that waits for the checks", () => {
	const approvedByAPerson = (fields: Partial<PullRequestView> = {}): Landing => ({
		...pullRequest11({ reviewOnHead: undefined, ...fields }),
		reviewerRuns: true,
	});
	const elsewhere = { ...machine, places: ["linux"] };
	const reviewerStarts = decided(issue(approvedByAPerson())).map((action) => "review" in action && action.review);
	assert.deepEqual(reviewerStarts, [{ pullRequest: 12 }]);
	assert.deepEqual(decide([issue(approvedByAPerson())], elsewhere, limits, NOW), []);
	assert.deepEqual(decided(issue(approvedByAPerson({ requiredChecks: "pending" }))), []);
	assert.deepEqual(decided(issue(approvedByAPerson({ reviewOnHead: "approved" }))), [ASK_FOR_11]);
	assert.deepEqual(decide([issue(approvedByAPerson({ reviewOnHead: "approved" }))], elsewhere, limits, NOW), [
		ASK_FOR_11,
	]);
	assert.deepEqual(decided(issue({ ...approvedByAPerson(), reviewerRuns: false })), [ASK_FOR_11], "no reviewer App");
});

test("a label fast that counts stands in for no approval on the files of #11: with no approval on the head the review of the rule starts, and with an approval code asks the owner to merge by hand; a blocker starts the fix run in both cases, with no merge and no question", () => {
	const fast = { fastTrack: { source: "label", by: "octo", at: 50 }, checksOfTheHead: "passed" } as const;
	const withNoApproval = (fields: Partial<PullRequestView> = {}): Landing => ({
		...pullRequest11({ ...fast, approvedOnHead: false, reviewOnHead: undefined, ...fields }),
		reviewerRuns: true,
	});
	const startsOf = (view: IssueView) =>
		decided(view).flatMap((action) => (action.kind === "claim-and-start" ? [action] : []));
	assert.deepEqual(
		startsOf(issue(withNoApproval())).map((start) => start.review),
		[{ pullRequest: 12 }],
	);
	for (const mergeState of BLOCKERS_THAT_GITHUB_REPORTS) {
		for (const view of [issue(withNoApproval({ mergeState })), issue(pullRequest11({ ...fast, mergeState }))]) {
			assert.deepEqual(decided(view), [
				{ kind: "claim-and-start", issue: 7, attempt: 2, fix: { pullRequest: 12, blocker: mergeState } },
			]);
		}
	}
	assert.deepEqual(decided(issue(pullRequest11(fast))), [ASK_FOR_11]);
});

test("the question to merge by hand is asked once: the same head, and a new head with the same blocking paths, get no second question, with the label or after a person removed it", () => {
	assert.deepEqual(decided(issue(pullRequest11(), askedFor11)), []);
	assert.deepEqual(decided(issue(pullRequest11({ head: "def5678" }), askedFor11)), []);
	assert.deepEqual(decided(issue(pullRequest11({ head: "def5678" }), { ...askedFor11, needsOwner: false })), []);
});

test("a new question to merge by hand comes when the blocking paths change, for another pull request, and after the owner answered the old one; while needs-owner is on, none comes", () => {
	const labelRemoved = { ...askedFor11, needsOwner: false };
	const withTheVision = [...FILES_OF_PULL_REQUEST_11, "spec/vision.md"];
	assert.deepEqual(decided(issue(pullRequestOfDemo(withTheVision), askedFor11)), []);
	assert.deepEqual(decided(issue(pullRequestOfDemo(withTheVision), labelRemoved)), [
		askToMergeByHand(".agents/styleguide.md", "spec/vision.md"),
	]);
	const forAnother = { ...labelRemoved, askedToMergeByHand: { ...ASK_FOR_11.mergeByHand, pullRequest: 11 } };
	assert.deepEqual(decided(issue(pullRequest11(), forAnother)), [ASK_FOR_11]);
	const answer: Input = { id: "comment-3", kind: "answer", at: 9 };
	const builtTheAnswer = { ...ready, attempt: 2, run: "alpha-7-builder-2", sawUpTo: 9 };
	const answered = {
		askedToMergeByHand: ASK_FOR_11.mergeByHand,
		inputs: [request, answer],
		runs: [ready, builtTheAnswer],
	};
	assert.deepEqual(decided(issue(pullRequest11({ head: "def5678" }), answered)), [ASK_FOR_11]);
});

const AFTER_EACH_BACKOFF_MS = 600_000;
const FIRST_BACKOFF_MS = 60_000;
const fixRun = (attempt: number, outcome = "ready"): RunMark => ({
	...ready,
	attempt,
	run: `alpha-7-builder-${attempt}`,
	outcome,
	endedAt: outcome === "died" ? NOW - AFTER_EACH_BACKOFF_MS : ready.endedAt,
});
const fixOf = (view: IssueView) => decided(view).map((action) => "fix" in action && action.fix);

test("a branch only behind its base updates without an attempt, even at the run limit, but not on hold", () => {
	const behind = { mergeState: "behind" } as const;
	const update = [{ kind: "update-branch", issue: 7, pullRequest: 12, head: "abc1234" }];
	for (const merge of ["owner", "approved", "ready"] as const) {
		const pull = landing({ merge }, { ...behind, approvedOnHead: false });
		assert.deepEqual(decided(issue(pull)), update);
		assert.deepEqual(decided(issue(pull, { runs: [ready, fixRun(2), fixRun(3), fixRun(4)] })), update);
		assert.deepEqual(decided(issue(pull, { needsOwner: true })), []);
	}
	assert.deepEqual(decided(issue(pullRequest11(behind))), update);
});

for (const blocker of BLOCKERS_THAT_GITHUB_REPORTS) {
	test(`the one gate: ${blocker} on a pull request starts a builder run with that blocker, under each rule and with or without an approval, on the files of #11 too; needs-owner parks it; and after the runs of the newest request the owner is asked`, () => {
		const fix = [{ pullRequest: 12, blocker }];
		const broken = blocker === "checks-failed" ? { requiredChecks: "failed" as const } : { mergeState: blocker };
		for (const merge of ["owner", "approved", "ready"] as const) {
			assert.deepEqual(fixOf(issue(landing({ merge }, broken))), fix, merge);
			assert.deepEqual(fixOf(issue(landing({ merge }, { ...broken, approvedOnHead: false }))), fix, merge);
		}
		assert.deepEqual(fixOf(issue(pullRequest11(broken))), fix);
		assert.deepEqual(fixOf(issue(pullRequest11({ mergeState: blocker }))), fix);
		assert.deepEqual(decided(issue(pullRequest11(broken), askedFor11)), []);
		assert.deepEqual(decided(issue(landing({}, broken), { needsOwner: true })), []);
		assert.deepEqual(decide([issue(landing({}, broken))], { ...machine, places: ["linux"] }, limits, NOW), []);
		const usedUp = [ready, fixRun(2), fixRun(3), fixRun(4)];
		assert.deepEqual(fixOf(issue(landing({}, broken), { runs: usedUp.slice(0, 3) })), fix);
		const [asked, ...more] = decided(issue(landing({}, broken), { runs: usedUp }));
		assert.deepEqual(more, []);
		assert.equal(asked?.kind, "ask-owner");
		assert.match(
			asked?.kind === "ask-owner" ? asked.reason : "",
			/^the newest request had 4 runs, and the pull request #12 still has /,
		);
	});
}

test("the one gate waits while GitHub has not computed the merge state and while the checks of the head run or were not read: no fix run, no review, no merge and no question; a conflict does not wait for checks, because GitHub starts none on it", () => {
	const reviewed = (fields: Partial<PullRequestView>): Landing => ({
		...landing({ review: "always" }, { approvedOnHead: false, ...fields }),
		reviewerRuns: true,
	});
	for (const requiredChecks of ["pending", undefined] as const) {
		assert.deepEqual(decided(issue(landing({}, { requiredChecks }))), []);
		assert.deepEqual(decided(issue(landing({}, { requiredChecks, mergeState: "behind" }))), []);
		assert.deepEqual(decided(issue(pullRequest11({ requiredChecks }))), []);
		assert.deepEqual(decided(issue(reviewed({ requiredChecks }))), []);
		assert.deepEqual(fixOf(issue(landing({}, { requiredChecks, mergeState: "conflict" }))), [
			{ pullRequest: 12, blocker: "conflict" },
		]);
	}
	assert.deepEqual(decided(issue(reviewed({ mergeState: "unknown", requiredChecks: "failed" }))), []);
	assert.deepEqual(kindsOf(issue(reviewed({}))), ["claim-and-start"]);
});

test("the grace of a new head: in a repository with .github/workflows the gate waits 60 seconds after the watch first read the head, so a head with no check yet is not merged, reviewed or sent to a builder; after 60 seconds, and in a repository with no workflow, a head with no check goes on at once", () => {
	const seenAt = (ms: number) => ({ headSeenAt: NOW - ms });
	const withWorkflows = (fields: Partial<PullRequestView>, rule: Partial<RepositoryRule> = {}): Landing => ({
		...landing(rule, fields),
		workflows: true,
		reviewerRuns: true,
	});
	assert.equal(GRACE_OF_A_NEW_HEAD_MS, 60_000);
	assert.deepEqual(decided(issue(withWorkflows(seenAt(59_999)))), []);
	assert.deepEqual(decided(issue(withWorkflows(seenAt(60_000)))), [mergeOf()]);
	assert.deepEqual(decided(issue({ ...withWorkflows(seenAt(1_000)), workflows: false })), [mergeOf()]);
	assert.deepEqual(decided(issue(landing({}, seenAt(1_000)))), [mergeOf()]);
	const noReviewYet = { approvedOnHead: false };
	assert.deepEqual(decided(issue(withWorkflows({ ...noReviewYet, ...seenAt(15_000) }, { review: "always" }))), []);
	assert.deepEqual(kindsOf(issue(withWorkflows({ ...noReviewYet, ...seenAt(60_000) }, { review: "always" }))), [
		"claim-and-start",
	]);
	assert.deepEqual(decided(issue(withWorkflows({ mergeState: "conflict", ...seenAt(15_000) }))), []);
	assert.deepEqual(decided(issue({ ...pullRequest11(seenAt(15_000)), workflows: true })), []);
	assert.deepEqual(decided(issue({ ...pullRequest11(seenAt(60_000)), workflows: true })), [ASK_FOR_11]);
	assert.deepEqual(decided(issue(withWorkflows({ merged: true, ...seenAt(1_000) }))), [
		{ kind: "close-landed", issue: 7, pullRequest: 12 },
	]);
});

test("known gap 73: a builder run for a conflict that died is not left with no step: a builder run starts for the blocker that GitHub reports after the backoff of the death, a row of deaths asks nobody, and the owner is asked after the runs of the request", () => {
	const conflict = landing({ review: "always" }, { approvedOnHead: false, mergeState: "conflict" });
	const died = [ready, fixRun(2, "died")];
	assert.ok(readsItsPullRequest(issue(undefined, { runs: died })));
	assert.ok(needsTheMergeState(issue(conflict, { runs: died })));
	assert.deepEqual(decided(issue(conflict, { runs: died })), [
		{ kind: "claim-and-start", issue: 7, attempt: 3, fix: { pullRequest: 12, blocker: "conflict" } },
	]);
	const diedNow = [ready, { ...fixRun(2, "died"), endedAt: NOW - FIRST_BACKOFF_MS + 1 }];
	assert.deepEqual(decided(issue(conflict, { runs: diedNow })), [], "inside the backoff of the death");
	assert.deepEqual(decided(issue(conflict, { runs: [...died, fixRun(3, "died")] })), [
		{ kind: "claim-and-start", issue: 7, attempt: 4, fix: { pullRequest: 12, blocker: "conflict" } },
	]);
	assert.deepEqual(decided(issue(conflict, { runs: [...died, fixRun(3, "died"), fixRun(4, "died")] })), [
		{
			kind: "ask-owner",
			issue: 7,
			budgetRun: "alpha-7-builder-4",
			budget: { kind: "total-runs", count: 4, limit: 4 },
			reason: "the newest request had 4 runs, and the pull request #12 still has a conflict with its base branch",
		},
	]);
	assert.deepEqual(decided(issue(conflict, { runs: died, needsOwner: true })), []);
});

test("after a builder run that died, code merges no head and starts no review of it, also when GitHub reports it clean: a builder run starts for the head that no run ended ready on, when its merge state and its checks are known", () => {
	const died = [ready, fixRun(2, "died")];
	const clean = { ...landing({ review: "always", merge: "ready" }), reviewerRuns: true };
	assert.deepEqual(decided(issue(clean, { runs: died })), [
		{ kind: "claim-and-start", issue: 7, attempt: 3, fix: { pullRequest: 12, blocker: "run-died" } },
	]);
	const noReview = landing({ review: "always" }, { approvedOnHead: false });
	assert.deepEqual(fixOf(issue({ ...noReview, reviewerRuns: true }, { runs: died })), [
		{ pullRequest: 12, blocker: "run-died" },
	]);
	assert.deepEqual(decided(issue(landing({}, { mergeState: "unknown" }), { runs: died })), []);
	assert.deepEqual(decided(issue(landing({}, { requiredChecks: "pending" }), { runs: died })), []);
	assert.deepEqual(decided(issue(landing({}, { merged: true }), { runs: died })), [
		{ kind: "close-landed", issue: 7, pullRequest: 12 },
	]);
});

test("a builder run that ended stopped after a run that ended ready blocks the merge by code and the review of the head, also after the label stop went and when GitHub reports the head clean: a builder run starts again in their place, with no fix and no review; a later builder run that ends ready allows the merge again; a blocker of the gate still starts its builder run, and a pull request that the owner merged still closes its issue", () => {
	const stopped = [ready, fixRun(2, "stopped")];
	const startsAgain = (attempt: number) => [{ kind: "claim-and-start", issue: 7, attempt }];
	assert.deepEqual(decided(issue(landing())), [mergeOf()], "with no stopped run, code merges");
	assert.deepEqual(decided(issue(landing(), { runs: stopped })), startsAgain(3));
	assert.deepEqual(decided(issue(landing({ merge: "ready", review: "never" }), { runs: stopped })), startsAgain(3));
	const reviewIsDue = { ...landing({ review: "always" }, { approvedOnHead: false }), reviewerRuns: true };
	assert.deepEqual(kindsOf(issue(reviewIsDue)), ["claim-and-start"], "with no stopped run, the review starts");
	assert.deepEqual(decided(issue(reviewIsDue, { runs: stopped })), startsAgain(3));
	const aReviewerRunAfterTheStop: RunMark = { ...fixRun(3, "ready"), role: "reviewer", run: "alpha-7-reviewer-3" };
	assert.deepEqual(decided(issue(landing(), { runs: [...stopped, aReviewerRunAfterTheStop] })), startsAgain(4));
	assert.deepEqual(decided(issue(landing(), { runs: [...stopped, fixRun(3, "ready")] })), [mergeOf()]);
	const stoppedAgain = [...stopped, fixRun(3, "ready"), fixRun(4, "stopped")];
	assert.deepEqual(decided(issue(landing(), { runs: stoppedAgain })), startsAgain(5));
	assert.deepEqual(decided(issue(landing(), { runs: stopped, needsOwner: true })), []);
	assert.deepEqual(decided(issue(landing({}, { mergeState: "unknown" }), { runs: stopped })), []);
	assert.ok(needsTheMergeState(issue(landing({}, { mergeState: "conflict" }), { runs: stopped })));
	assert.deepEqual(decided(issue(landing({}, { mergeState: "conflict" }), { runs: stopped })), [
		{ kind: "claim-and-start", issue: 7, attempt: 3, fix: { pullRequest: 12, blocker: "conflict" } },
	]);
	assert.deepEqual(decided(issue(landing({}, { merged: true }), { runs: stopped })), [
		{ kind: "close-landed", issue: 7, pullRequest: 12 },
	]);
});

test("known gap 80: a builder run that a review started and that died is not left with no run: the watch reads the pull request, so the review is an input that no run handled, and rule 4 starts the next builder run with it", () => {
	const review: Input = { id: "review-1", kind: "review", at: 9, byTheReviewer: true };
	const diedOnTheReview = { ...fixRun(3, "died"), sawUpTo: 9 };
	const reviewer = {
		...ready,
		attempt: 2,
		run: "alpha-7-reviewer-2",
		role: "reviewer" as const,
		outcome: "request-changes",
	};
	const runs = [ready, reviewer, diedOnTheReview];
	assert.ok(readsItsPullRequest(issue(undefined, { runs })));
	const changesRequested = landing({ review: "always" }, { approvedOnHead: false, reviewOnHead: "changes-requested" });
	assert.deepEqual(decided(issue(changesRequested, { runs, inputs: [request, review] })), [
		{ kind: "claim-and-start", issue: 7, attempt: 4 },
	]);
	const twoDeaths = [...runs, { ...fixRun(4, "died"), sawUpTo: 9 }];
	assert.deepEqual(decided(issue(changesRequested, { runs: twoDeaths, inputs: [request, review] })), [
		{
			kind: "ask-owner",
			issue: 7,
			budgetRun: "alpha-7-builder-4",
			budget: { kind: "total-runs", count: 4, limit: 4 },
			reason: "the newest request had 4 runs",
		},
	]);
});

test("needs-owner parks the issue, also after the question to merge by hand: a new head gets no review and a review that asks for changes starts no run while the label is on; after a person removes the label both go on, and the question is not asked again", () => {
	const newHead = { head: "def5678", approvedOnHead: false, reviewOnHead: undefined };
	const reviewed = { ...pullRequest11(newHead), reviewerRuns: true };
	const changesRequested: Input = { id: "review-1", kind: "review", at: 9 };
	const withAReview = { inputs: [request, changesRequested] };
	assert.deepEqual(decided(issue(reviewed, askedFor11)), []);
	assert.deepEqual(decided(issue(pullRequest11(), { ...askedFor11, ...withAReview })), []);
	const labelRemoved = { ...askedFor11, needsOwner: false };
	const [start] = decided(issue(reviewed, labelRemoved));
	assert.deepEqual(start?.kind === "claim-and-start" && start.review, { pullRequest: 12 });
	assert.deepEqual(kindsOf(issue(pullRequest11(), { ...labelRemoved, ...withAReview })), ["claim-and-start"]);
	const answer: Input = { id: "comment-3", kind: "answer", at: 9 };
	assert.deepEqual(kindsOf(issue(pullRequest11(), { ...askedFor11, inputs: [request, answer] })), [
		"owner-answered",
		"claim-and-start",
	]);
});

test("after the owner merges by hand, the issue closes as completed, also with the label of the question", () => {
	const closed = [{ kind: "close-landed", issue: 7, pullRequest: 12 }];
	assert.deepEqual(decided(issue(pullRequest11({ merged: true }), askedFor11)), closed);
	assert.deepEqual(decided(issue(pullRequest11({ merged: true }))), closed);
});

test("needs-owner of any question parks the issue: no fix run, no review, no merge and no question", () => {
	assert.deepEqual(decided(issue(pullRequest11({ mergeState: "conflict" }), { needsOwner: true })), []);
	assert.deepEqual(decided(issue(pullRequest11(), { needsOwner: true })), []);
	assert.deepEqual(decided(issue(landing(), { needsOwner: true })), []);
});

test("the watch reads the pull request and its merge state for each pull request at the gate, also under merge: owner and with no approval; under needs-owner it reads the pull request, so a merge by the owner closes the issue, and no merge state", () => {
	const atTheGate = [
		issue(pullRequest11()),
		issue(landing({ merge: "owner" })),
		issue(landing({}, { approvedOnHead: false })),
	];
	for (const view of atTheGate) {
		assert.ok(readsItsPullRequest(view) && needsTheMergeState(view));
	}
	const parked = issue(pullRequest11(), askedFor11);
	assert.deepEqual([readsItsPullRequest(parked), needsTheMergeState(parked)], [true, false]);
});

test("the watch reads the pull request of an issue whose newest builder run ended ready and that has an input no run handled, so the next run gets its reviews, and it reads no merge state for it; with a current run, with the label stop, on a closed issue or when no run ended ready it reads none", () => {
	const aComment: Input = { id: "comment-2", kind: "comment", at: 9 };
	const inputs = [request, aComment];
	const waitsForARun = issue(undefined, { inputs });
	assert.deepEqual([readsItsPullRequest(waitsForARun), needsTheMergeState(waitsForARun)], [true, false]);
	const withItsPullRequest = issue(landing(), { inputs });
	assert.deepEqual([readsItsPullRequest(withItsPullRequest), needsTheMergeState(withItsPullRequest)], [true, false]);
	const current: RunMark = { ...ready, attempt: 2, run: "alpha-7-builder-2", state: "claimed", outcome: "" };
	const readsNone: [string, Partial<IssueView>][] = [
		["a current run", { runs: [ready, current] }],
		["the label stop", { stop: { said: true } }],
		["a closed issue", { open: false }],
		["an end that published no pull request", { runs: [{ ...ready, outcome: "blocked" }] }],
		["no run yet", { runs: [] }],
	];
	for (const [what, fields] of readsNone) {
		assert.equal(readsItsPullRequest(issue(undefined, { inputs, ...fields })), false, what);
	}
});

test("merge: ready merges with no review a pull request that must get none, and waits for an approval on one that must get a review by the review rule and the label", () => {
	const noApproval = { approvedOnHead: false };
	assert.deepEqual(decided(issue(landing({ merge: "ready", review: "label" }, noApproval))), [mergeOf()]);
	assert.deepEqual(decided(issue(landing({ merge: "ready", review: "never" }, { ...noApproval, reviewLabel: true }))), [
		mergeOf(),
	]);
	assert.deepEqual(
		decided(issue(landing({ merge: "ready", review: "label" }, { ...noApproval, reviewLabel: true }))),
		[],
	);
	assert.deepEqual(decided(issue(landing({ merge: "ready", review: "always" }, noApproval))), []);
	assert.deepEqual(decided(issue(landing({ merge: "ready", review: "always" }))), [mergeOf()]);
});

test("while GitHub has not computed the state, or the pull request waits for checks or for a branch rule, nothing happens", () => {
	for (const mergeState of ["unknown", "waits", undefined] as const) {
		assert.deepEqual(decided(issue(landing({}, { mergeState }))), []);
	}
});

test("a pull request that only waits for an approval or for the owner asks nobody and starts nothing while GitHub reports no blocker", () => {
	assert.deepEqual(decided(issue(landing({}, { approvedOnHead: false }))), []);
	assert.deepEqual(decided(issue(landing({ merge: "owner" }, { mergeState: "waits" }))), []);
	assert.deepEqual(decided(issue(landing({ merge: "owner" }, { mergeState: "held" }))), []);
});

test("a merged pull request whose issue is still open closes the issue, and is never merged again", () => {
	assert.deepEqual(decided(issue(landing({}, { merged: true }))), [
		{ kind: "close-landed", issue: 7, pullRequest: 12 },
	]);
});

test("code merges only when the newest run ended ready, the issue is open with no needs-owner, and no request, comment or review waits for a run", () => {
	const allowed = landing();
	assert.deepEqual(decided(issue(undefined)), []);
	assert.deepEqual(decided(issue({ ...allowed, pullRequest: undefined })), []);
	assert.deepEqual(decided(issue(allowed, { needsOwner: true })), []);
	assert.deepEqual(decided(issue(allowed, { open: false })), []);
	for (const outcome of ["blocked", "died", "stopped", "nothing-to-do"]) {
		const ended = { ...ready, outcome };
		assert.ok(!decided(issue(allowed, { runs: [ended] })).some((action) => action.kind === "merge"), outcome);
	}
	const claimed = { ...ready, attempt: 2, run: "alpha-7-builder-2", state: "claimed" as const, outcome: "" };
	assert.deepEqual(decided(issue(allowed, { runs: [ready, { ...claimed, lastSeen: NOW }] })), []);
	const asked: Input = { id: "comment-1", kind: "request", at: 9 };
	assert.deepEqual(
		decided(issue(allowed, { inputs: [request, asked] })).map((action) => action.kind),
		["claim-and-start"],
	);
	const aComment: Input = { id: "comment-2", kind: "comment", at: 9 };
	assert.deepEqual(
		decided(issue(allowed, { inputs: [request, aComment] })).map((action) => action.kind),
		["claim-and-start"],
	);
	const sawTheComment = { ...ready, sawUpTo: aComment.at };
	assert.deepEqual(decided(issue(allowed, { inputs: [request, aComment], runs: [sawTheComment] })), [mergeOf()]);
});

test("a local run of the issue on this machine is cleaned first; the merge comes in a later pass", () => {
	const local = {
		issue: 7,
		run: ready.run,
		processAlive: false,
		hasResult: true,
		branchMoved: false,
		startedAt: NOW,
		lastOutputAt: NOW,
	};
	assert.deepEqual(decide([issue(landing())], { ...machine, localRuns: [local] }, limits, NOW), [
		{ kind: "clean-local", issue: 7, run: ready.run },
	]);
});
