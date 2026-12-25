import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import { loopThrough, type OpenIssue } from "../loop/prerequisites.ts";
import type {
	Input,
	IssueView,
	Landing,
	Limits,
	MachineView,
	Prerequisite,
	PullRequestView,
	RunMark,
} from "../loop/world.ts";

const NOW = 10_000_000;
const limits: Limits = {
	leaseMs: 60_000,
	renewMs: 10_000,
	stallMs: 600_000,
	mostRunMs: 3_600_000,
	retryBackoffMs: [],
	outageBackoffMs: [],
	mostRunsForOneIssue: 4,
	mostReviewRounds: 2,
};
const machine: MachineView = { machine: "studio", places: ["mac"], mostRunsAtOneTime: 1, localRuns: [] };
const request: Input = { id: "issue", kind: "request", at: 5 };
const open: Prerequisite = { name: "#7", state: "open", says: "is open" };
const notPlanned: Prerequisite = {
	name: "#6",
	state: "not-planned",
	says: "was closed as not planned",
	fault: "#6 not-planned",
};
const landed: Prerequisite = { name: "#5", state: "landed", says: "landed on main" };
const issue = (fields: Partial<IssueView> = {}): IssueView => ({
	number: 8,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: false,
	inputs: [request],
	runs: [],
	...fields,
});
const decided = (...issues: readonly IssueView[]) => decide(issues, machine, limits, NOW);
const claimOf = (number: number, attempt = 1) => ({ kind: "claim-and-start", issue: number, attempt });

test("an issue that waits takes no slot from the next one, and a met or allowed prerequisite holds nothing", () => {
	const next = issue({ number: 9, inputs: [{ ...request, at: 6 }] });
	assert.deepEqual(decided(issue({ prerequisites: [landed, open] }), next), [claimOf(9)]);
	assert.deepEqual(decided(issue({ prerequisites: [landed, { ...open, allowedBy: "comment-1" }] }), next), [
		claimOf(8),
	]);
	assert.deepEqual(decided(issue({ prerequisites: [{ name: "#7", state: "unknown", says: "is not read" }] })), []);
});

test("a prerequisite that only the owner resolves is one question with only those facts, and needs-owner ends it", () => {
	const view = issue({ prerequisites: [open, notPlanned] });
	assert.deepEqual(decided(view), [
		{ kind: "ask-owner", issue: 8, reason: "#6 was closed as not planned", prerequisites: [notPlanned] },
	]);
	assert.deepEqual(decided({ ...view, needsOwner: true }), []);
});

const ended = (outcome: string, fields: Partial<RunMark> = {}): RunMark => ({
	run: "alpha-8-builder-1",
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome,
	sawUpTo: 5,
	lastSeen: NOW - 1000,
	endedAt: NOW - 1000,
	attempt: 1,
	...fields,
});
const pull: PullRequestView = {
	number: 12,
	head: "abc1234",
	reviewLabel: false,
	approvedOnHead: false,
	reviewOnHead: undefined,
	changesTheRule: false,
	changedPaths: ["src/a.ts"],
	merged: false,
	mergeState: "clean",
	requiredChecks: "passed",
};
const landing = (review: "always" | "never", fields: Partial<PullRequestView> = {}): Landing => ({
	rule: { review, merge: "ready", method: "squash" },
	projectText: [],
	pullRequest: { ...pull, ...fields },
	reviewerRuns: true,
});

test("an open prerequisite holds the review and the repair of a pull request too, because each is a claim, and it holds no merge", () => {
	const runs = [ended("ready")];
	const review = issue({ runs, landing: landing("always") });
	assert.deepEqual(decided(review), [{ ...claimOf(8, 2), review: { pullRequest: 12 } }]);
	assert.deepEqual(decided({ ...review, prerequisites: [open] }), []);
	const repair = issue({ runs, landing: landing("never", { mergeState: "conflict" }) });
	assert.deepEqual(decided(repair), [{ ...claimOf(8, 2), fix: { pullRequest: 12, blocker: "conflict" } }]);
	assert.deepEqual(decided({ ...repair, prerequisites: [open] }), []);
	const merge = issue({ runs, landing: landing("never"), prerequisites: [open] });
	assert.deepEqual(
		decided(merge).map(({ kind }) => kind),
		["merge"],
	);
});

test("a builder run that ended blocked goes on by itself only when its mark names what it waits for", () => {
	assert.deepEqual(decided(issue({ runs: [ended("blocked")] })), []);
	const waits = issue({ runs: [ended("blocked", { waitsFor: [7] })] });
	assert.deepEqual(decided(waits), [claimOf(8, 2)]);
	assert.deepEqual(decided({ ...waits, prerequisites: [open] }), []);
});

const link = (number: number, ...blockedBy: number[]): OpenIssue => ({ number, blockedBy, mayAsk: true });

test("a loop is found from each of its issues, names its shortest way and has one issue that asks; a chain and a diamond are no loop", () => {
	const loop = [link(3, 5), link(4, 3), link(5, 9, 4), link(9, 4), link(10, 3)];
	assert.deepEqual(loopThrough(loop, 5, 4), { way: [5, 4, 3, 5], asks: 3 });
	assert.deepEqual(loopThrough(loop, 5, 9), { way: [5, 9, 4, 3, 5], asks: 3 });
	assert.deepEqual(loopThrough(loop, 3, 5), { way: [3, 5, 4, 3], asks: 3 });
	assert.equal(loopThrough(loop, 10, 3), undefined, "an issue that waits for a loop is not in it");
	const lowestMayNot = loop.map((each) => ({ ...each, mayAsk: each.number > 4 && each.number !== 10 }));
	assert.equal(loopThrough(lowestMayNot, 4, 3)?.asks, 5);
	assert.equal(loopThrough([link(1, 2, 3), link(2, 4), link(3, 4), link(4)], 1, 2), undefined);
	assert.equal(loopThrough([], 1, 2), undefined);
});
