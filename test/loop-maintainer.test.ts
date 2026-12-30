import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "../loop/decide.ts";
import {
	type IssueView,
	type Landing,
	type Limits,
	type MachineView,
	MERGE_RULES,
	type PullRequestView,
	REVIEW_RULES,
	type RepositoryRule,
	type RunMark,
} from "../loop/world.ts";

const NOW = 10_000_000;
const MAIN_GUIDES = ["AGENTS.md", "spec/vision.md"];
const LIMITS: Limits = {
	leaseMs: 60_000,
	renewMs: 10_000,
	stallMs: 600_000,
	mostRunMs: 3_600_000,
	retryBackoffMs: [60_000],
	outageBackoffMs: [300_000],
	mostRunsForOneIssue: 8,
	mostReviewRounds: 2,
};
const MACHINE: MachineView = { machine: "studio", places: ["mac"], mostRunsAtOneTime: 2, localRuns: [] };

const ended = (attempt: number, outcome: string, role: RunMark["role"] = "maintainer"): RunMark => ({
	run: `alpha-7-${role}-${attempt}`,
	role,
	machine: "studio",
	state: "ended",
	outcome,
	sawUpTo: 5,
	lastSeen: NOW - 1000,
	endedAt: NOW - 1000,
	attempt,
});
const pull = (fields: Partial<PullRequestView> = {}): PullRequestView => ({
	number: 12,
	head: "abc1234",
	reviewLabel: false,
	approvedOnHead: false,
	reviewOnHead: undefined,
	changesTheRule: false,
	changedPaths: ["docs/tides.md"],
	merged: false,
	mergeState: "clean",
	requiredChecks: "passed",
	checksOfTheHead: "passed",
	...fields,
});
const landing = (rule: Partial<RepositoryRule>, fields: Partial<PullRequestView> = {}): Landing => ({
	rule: { review: "never", merge: "ready", method: "squash", ...rule },
	projectText: MAIN_GUIDES,
	pullRequest: pull(fields),
	reviewerRuns: true,
});
const NO_PATH_WAS_READ: Partial<PullRequestView> = { changedPaths: [] };
const upkeep = (fields: Partial<IssueView> = {}): IssueView => ({
	number: 7,
	open: true,
	place: "mac",
	role: "maintainer",
	needsOwner: false,
	inputs: [{ id: "issue", kind: "request", at: 5 }],
	runs: [ended(1, "ready")],
	...fields,
});
const decided = (...issues: IssueView[]) => decide(issues, MACHINE, LIMITS, NOW);

test("no rule, no approval, no label fast and no outcome lets code merge the pull request of a maintainer, also when it changes only a page of one topic", () => {
	const fast = { fastTrack: { source: "label", by: "octo", at: 9 } } as const;
	const approved = { approvedOnHead: true, reviewOnHead: "approved" } as const;
	for (const merge of MERGE_RULES) {
		for (const review of REVIEW_RULES) {
			for (const fields of [
				{},
				approved,
				fast,
				{ ...fast, ...approved },
				{ changedPaths: ["AGENTS.md"] },
				NO_PATH_WAS_READ,
			]) {
				const theLabelIsGone: Partial<IssueView> = { role: "builder" };
				for (const more of [{}, theLabelIsGone, { runs: [ended(1, "ready-fast")] }]) {
					const actions = decided(upkeep({ ...more, landing: landing({ merge, review }, fields) }));
					assert.ok(!actions.some(({ kind }) => kind === "merge"), JSON.stringify({ merge, review, fields, more }));
				}
			}
		}
	}
	const byABuilder = upkeep({ role: "builder", runs: [ended(1, "ready", "builder")], landing: landing({}) });
	assert.deepEqual(
		decided(byABuilder).map(({ kind }) => kind),
		["merge"],
	);
});

test("the owner is asked once to merge the pull request of a maintainer by hand, with each file that it changes", () => {
	const paths = ["docs/tides.md"];
	const [question, ...more] = decided(upkeep({ landing: landing({}) }));
	assert.deepEqual(more, []);
	assert.ok(question?.kind === "ask-owner");
	assert.deepEqual(question.mergeByHand, { pullRequest: 12, paths });
	assert.match(question.reason, /code never merges the work of a maintainer: the owner merges it by hand$/);
	const asked = { askedToMergeByHand: { pullRequest: 12, paths } };
	assert.deepEqual(decided(upkeep({ ...asked, landing: landing({}) })), []);
	assert.deepEqual(decided(upkeep({ landing: landing({ merge: "owner" }) })), []);
});

test("a review that is due comes before the question, and an approval leads to the question and not to a merge", () => {
	const rule = { review: "always", merge: "approved" } as const;
	assert.deepEqual(decided(upkeep({ landing: landing(rule) })), [
		{ kind: "claim-and-start", issue: 7, attempt: 2, review: { pullRequest: 12 } },
	]);
	const approved = { approvedOnHead: true, reviewOnHead: "approved" } as const;
	assert.deepEqual(
		decided(upkeep({ landing: landing(rule, approved) })).map(({ kind }) => kind),
		["ask-owner"],
	);
});

test("a maintainer that found nothing more to change leaves its earlier pull request where it was: the owner is still asked to merge it", () => {
	const runs = [ended(1, "ready"), ended(2, "nothing-to-do")];
	const [question] = decided(upkeep({ runs, landing: landing({}) }));
	assert.ok(question?.kind === "ask-owner" && question.mergeByHand?.pullRequest === 12);
	assert.deepEqual(decided(upkeep({ runs: [ended(1, "nothing-to-do")] })), []);
});

test("an upkeep issue starts after each other issue that waits, however old it is", () => {
	const old = upkeep({ number: 3, runs: [], inputs: [{ id: "issue", kind: "request", at: 1 }] });
	const waits = (number: number): IssueView => ({ ...old, number, role: "builder", inputs: [{ ...REQUEST, at: 99 }] });
	const started = (...issues: IssueView[]) =>
		decided(...issues).flatMap((action) => (action.kind === "claim-and-start" ? [action.issue] : []));
	assert.deepEqual(started(old, waits(8)), [8, 3]);
	assert.deepEqual(started(old, waits(8), waits(9)), [8, 9]);
	assert.deepEqual(started(old), [3]);
});
const REQUEST = { id: "issue", kind: "request" } as const;
