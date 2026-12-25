import assert from "node:assert/strict";
import { test } from "node:test";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { decide } from "../loop/decide.ts";
import { GRACE_OF_A_NEW_HEAD_MS } from "../loop/landing.ts";
import type { FailedCheck, Input, IssueView, MachineView, PullRequestView, RunMark } from "../loop/world.ts";

const NOW = 10_000_000;
const HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);
const machine: MachineView = { machine: "studio", places: ["mac"], mostRunsAtOneTime: 2, localRuns: [] };
const request: Input = { id: "issue", kind: "request", at: 5 };

const run = (attempt: number, fields: Partial<RunMark> = {}): RunMark => ({
	run: `alpha-7-builder-${attempt}`,
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome: "ready",
	sawUpTo: 5,
	lastSeen: 1000,
	endedAt: 1000,
	attempt,
	...fields,
});
const repairOf = (attempt: number, checks: readonly string[], fields: Partial<RunMark> = {}) =>
	run(attempt, { checksRepair: { head: HEAD, checks }, ...fields });

const check = (key: string, outsideTheCode = false): FailedCheck => ({
	key,
	name: key,
	conclusion: outsideTheCode ? "cancelled" : "failure",
	link: "",
	checkRun: 1,
	outsideTheCode,
	words: [],
});
const CODE = check("test");
const OUTSIDE = check("deploy", true);

function view(checks: readonly FailedCheck[], fields: Partial<IssueView> = {}, pull: Partial<PullRequestView> = {}) {
	const pullRequest: PullRequestView = {
		number: 12,
		head: HEAD,
		reviewLabel: false,
		approvedOnHead: false,
		reviewOnHead: undefined,
		changesTheRule: false,
		changedPaths: ["src/a.ts"],
		merged: false,
		mergeState: "waits",
		requiredChecks: "failed",
		failedChecks: { checks, othersRun: false },
		...pull,
	};
	const issue: IssueView = {
		number: 7,
		open: true,
		place: "mac",
		role: "builder",
		needsOwner: false,
		inputs: [request],
		runs: [run(1)],
		landing: {
			rule: { review: "always", merge: "ready", method: "squash" },
			projectText: [],
			pullRequest,
			reviewerRuns: true,
		},
		...fields,
	};
	return issue;
}

const decided = (issue: IssueView, on = machine) => decide([issue], on, PROPOSED_LIMITS, NOW);
const repairs = (issue: IssueView) =>
	decided(issue).map((action) => (action.kind === "claim-and-start" ? (action.fix?.blocker ?? "no fix") : action.kind));
const whyAsked = (issue: IssueView) =>
	decided(issue).map((action) => (action.kind === "ask-owner" ? action.failedChecks?.why : action.kind));

test("a failure that can be of the code starts a builder at once, also while other checks run, beside a job that never started, and when nothing says which check failed", () => {
	assert.deepEqual(repairs(view([CODE])), ["checks-failed"]);
	assert.deepEqual(repairs(view([OUTSIDE, CODE])), ["checks-failed"]);
	assert.deepEqual(repairs(view([], {}, { failedChecks: { checks: [CODE, OUTSIDE], othersRun: true } })), [
		"checks-failed",
	]);
	assert.deepEqual(repairs(view([])), ["checks-failed"]);
	assert.deepEqual(repairs(view([], {}, { failedChecks: undefined })), ["checks-failed"]);
});

test("when each failed check is outside the code no builder starts, on any track and under any rule: the owner is asked once, with the checks, and also on a machine that does not serve the place", () => {
	const asked = {
		kind: "ask-owner",
		issue: 7,
		reason:
			"each failed check of the pull request #12 never started, was cancelled or timed out, so no builder run starts for it",
		failedChecks: { pullRequest: 12, head: HEAD, why: "outside-the-code", checks: [OUTSIDE] },
	};
	assert.deepEqual(decided(view([OUTSIDE])), [asked]);
	assert.deepEqual(decided(view([OUTSIDE]), { ...machine, places: ["linux"] }), [asked]);
	assert.deepEqual(decided(view([OUTSIDE], { needsOwner: true })), []);
	const fast = { runs: [run(1, { outcome: "ready-fast" })] };
	const failedHeadOfAFastTrack = { requiredChecks: undefined, checksOfTheHead: "failed" } as const;
	assert.deepEqual(decided(view([OUTSIDE], fast, { ...failedHeadOfAFastTrack, mergeState: "clean" })), [asked]);
	const held = { requiredChecks: undefined, mergeState: "checks-failed" } as const;
	assert.deepEqual(decided(view([OUTSIDE], fast, held)), [asked]);
	for (const merge of ["owner", "approved", "ready"] as const) {
		const { landing, ...issue } = view([OUTSIDE], {}, { approvedOnHead: true, mergeState: "clean" });
		assert.ok(landing);
		const rule = { ...landing.rule, merge };
		assert.deepEqual(decided({ ...issue, landing: { ...landing, rule } }), [asked], merge);
	}
});

test("a failure outside the code waits while other checks run, so that a real failure among them still starts its builder", () => {
	const others = { failedChecks: { checks: [OUTSIDE], othersRun: true } };
	assert.deepEqual(decided(view([], {}, others)), []);
	assert.deepEqual(repairs(view([OUTSIDE, CODE])), ["checks-failed"]);
});

test("a failed check does not hold what starts for another reason: a conflict, a builder run that died and one that a person stopped", () => {
	assert.deepEqual(repairs(view([OUTSIDE], {}, { mergeState: "conflict" })), ["conflict"]);
	assert.deepEqual(repairs(view([OUTSIDE], { runs: [run(1), run(2, { outcome: "died" })] })), ["run-died"]);
	assert.deepEqual(repairs(view([OUTSIDE], { runs: [run(1), run(2, { outcome: "stopped" })] })), ["no fix"]);
	assert.deepEqual(repairs(view([OUTSIDE], {}, { mergeState: "behind" })), ["ask-owner"]);
});

test("a repair that ended with no new commit is the only one for that failure on that commit: the owner is asked, before the runs of the request are used up", () => {
	const left = { runs: [run(1), repairOf(2, ["test"])] };
	assert.deepEqual(whyAsked(view([CODE], left)), ["repaired-with-no-new-commit"]);
	assert.deepEqual(whyAsked(view([OUTSIDE, CODE], left)), ["repaired-with-no-new-commit"]);
	assert.deepEqual(whyAsked(view([OUTSIDE], left)), ["outside-the-code"]);
	const goneOn = { runs: [run(1), repairOf(2, ["test"], { outcome: "continue" }), run(3)] };
	assert.deepEqual(whyAsked(view([CODE], goneOn)), ["repaired-with-no-new-commit"]);
	const answer: Input = { id: "comment-1", kind: "answer", at: 2000 };
	const afterAnAnswer = { inputs: [request, answer], runs: [...left.runs, run(3, { sawUpTo: 2000 })] };
	assert.deepEqual(whyAsked(view([CODE], afterAnAnswer)), ["repaired-with-no-new-commit"]);
	const others = { failedChecks: { checks: [CODE], othersRun: true } };
	assert.deepEqual(decided(view([], left, others)), [], "the others can still fail for a reason of the code");
});

test("another failure on that commit, a new commit, a repair that died or whose commits did not reach GitHub, and a first run that opened the pull request each start a builder", () => {
	const left = { runs: [run(1), repairOf(2, ["test"])] };
	assert.deepEqual(repairs(view([CODE, check("lint")], left)), ["checks-failed"]);
	const bothTried = { runs: [...left.runs, repairOf(3, ["lint"])] };
	assert.deepEqual(whyAsked(view([CODE, check("lint")], bothTried)), ["repaired-with-no-new-commit"]);
	assert.deepEqual(repairs(view([CODE], left, { head: NEXT_HEAD })), ["checks-failed"]);
	assert.deepEqual(repairs(view([CODE], { runs: [run(1), repairOf(2, ["test"], { outcome: "died" })] })), [
		"checks-failed",
	]);
	const notPublished = repairOf(2, ["test"], { publicationFailed: true });
	assert.deepEqual(repairs(view([CODE], { runs: [run(1), notPublished] })), ["checks-failed"]);
	assert.deepEqual(repairs(view([CODE], { runs: [run(1, { commit: HEAD })] })), ["checks-failed"]);
});

test("a new comment of a person, a passing rerun and a rerun that works take the normal way again", () => {
	const left = { runs: [run(1), repairOf(2, ["test"])] };
	for (const [checks, runs] of [
		[[OUTSIDE], [run(1)]],
		[[CODE], left.runs],
	] as const) {
		const comment: Input = { id: "comment-1", kind: "answer", at: 2000 };
		assert.deepEqual(decided(view(checks, { runs, needsOwner: true, inputs: [request, comment] })), [
			{ kind: "owner-answered", issue: 7 },
			{ kind: "claim-and-start", issue: 7, attempt: runs.length + 1 },
		]);
		const passed = { requiredChecks: "passed", failedChecks: undefined, mergeState: "clean" } as const;
		assert.deepEqual(decided(view([], { runs }, passed)), [
			{ kind: "claim-and-start", issue: 7, attempt: runs.length + 1, review: { pullRequest: 12 } },
		]);
		const works = { requiredChecks: "pending", failedChecks: undefined } as const;
		assert.deepEqual(decided(view([], { runs }, works)), []);
	}
});

test("the grace of a new head holds a failure outside the code too", () => {
	const { landing, ...issue } = view([OUTSIDE], {}, { headSeenAt: NOW - GRACE_OF_A_NEW_HEAD_MS + 1 });
	assert.ok(landing);
	assert.deepEqual(decided({ ...issue, landing: { ...landing, workflows: true } }), []);
});
