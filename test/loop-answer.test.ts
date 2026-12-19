import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import type { Input, IssueView, Limits, MachineView, RunMark } from "../loop/world.ts";

const NOW = 10_000_000;
const limits: Limits = {
	leaseMs: 60_000,
	renewMs: 10_000,
	stallMs: 600_000,
	mostRunMs: 3_600_000,
	retryBackoffMs: [60_000, 180_000, 600_000],
	outageBackoffMs: [300_000, 900_000, 1_800_000],
	mostRunsForOneIssue: 2,
	mostReviewRounds: 2,
};
const machine: MachineView = { machine: "studio", places: ["mac"], mostRunsAtOneTime: 2, localRuns: [] };
const request: Input = { id: "issue", kind: "request", at: 5 };
const answer: Input = { id: "comment-9", kind: "answer", at: 9 };
const comment: Input = { id: "comment-8", kind: "comment", at: 8 };
const ended = (attempt: number, outcome: string, sawUpTo = 5): RunMark => ({
	run: `alpha-7-builder-${attempt}`,
	role: "builder",
	machine: "studio",
	state: "ended",
	outcome,
	sawUpTo,
	lastSeen: NOW - 1000,
	endedAt: NOW - 1000,
	attempt,
});
const issue = (fields: Partial<IssueView> = {}): IssueView => ({
	number: 7,
	open: true,
	place: "mac",
	role: "builder",
	needsOwner: true,
	inputs: [request],
	runs: [ended(1, "blocked")],
	...fields,
});
const decided = (view: IssueView) => decide([view], machine, limits, NOW);

test("on an issue with needs-owner, an answer that no run handled removes the label and starts a run in the same pass", () => {
	assert.deepEqual(decided(issue({ inputs: [request, answer] })), [
		{ kind: "owner-answered", issue: 7 },
		{ kind: "claim-and-start", issue: 7, attempt: 2 },
	]);
});

test("a plain comment on an issue with needs-owner changes nothing, as before", () => {
	assert.deepEqual(decided(issue({ inputs: [request, comment] })), []);
});

test("an answer gives a new budget: a request whose runs used the budget, or whose last runs died, starts again after the answer", () => {
	const usedUp = [ended(1, "ready"), ended(2, "blocked")];
	assert.deepEqual(decided(issue({ inputs: [request, answer], runs: usedUp })), [
		{ kind: "owner-answered", issue: 7 },
		{ kind: "claim-and-start", issue: 7, attempt: 3 },
	]);
	const died = [ended(1, "died"), ended(2, "died")];
	assert.equal(decided(issue({ inputs: [request, answer], runs: died })).length, 2);
});

test("an answer that a run already handled does not lift a newer question to the owner", () => {
	const runs = [ended(1, "blocked"), ended(2, "blocked", answer.at)];
	assert.deepEqual(decided(issue({ inputs: [request, answer], runs })), []);
});

test("with no needs-owner, an answer starts a run as a request does and removes no label", () => {
	assert.deepEqual(decided(issue({ needsOwner: false, inputs: [request, answer] })), [
		{ kind: "claim-and-start", issue: 7, attempt: 2 },
	]);
});
