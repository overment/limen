import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exec } from "../host/exec.ts";
import { childDraft, recoverOutcome } from "../machine/outcome.ts";
import { fieldOf, ok } from "./fake-gh.ts";

const repository = "octo/desk";
const updatedAt = "2026-01-02T03:04:05Z";
const commit = "b".repeat(40);
function row(number: number, parent: number, children = 0) {
	return {
		number,
		parent: { id: `i${parent}` },
		id: `i${number}`,
		updatedAt,
		state: "OPEN",
		stateReason: null,
		repository: { id: "repo" },
		subIssuesSummary: { total: children },
		closedByPullRequestsReferences: { nodes: [], pageInfo: { hasNextPage: false } },
	};
}
function reply(number: number, nodes: unknown[], totalCount = nodes.length, next: string | null = null) {
	const subIssues = { totalCount, nodes, pageInfo: { hasNextPage: !!next, endCursor: next } };
	const issue = { number, id: `i${number}`, updatedAt, state: "OPEN", subIssues };
	return { data: { repository: { id: "repo", nameWithOwner: repository, visibility: "PRIVATE", issue } } };
}
function read(...responses: unknown[]) {
	const gh: Exec = ({ argv, timeoutMs }) => {
		assert.equal(timeoutMs, 10000);
		assert.deepEqual(argv.slice(0, 2), ["api", "graphql"]);
		assert.doesNotMatch(fieldOf(argv, "query", undefined) ?? "", /mutation|\bbody\b|\btitle\b|comments/);
		assert(responses.length);
		return ok(responses.shift());
	};
	const report = recoverOutcome(gh, repository, 7);
	assert.equal(responses.length, 0);
	return report;
}
const brief = {
	repository,
	parent: 7,
	child: 10,
	promise: "Keep the draft.",
	example: "Restart offline and read it.",
	task: "Test a restart.",
};

test("recover nested and paged work without transferring ownership or replaying a closed sibling", () => {
	const pr = { number: 42, repository: { id: "repo" }, merged: true, mergeCommit: { oid: commit } };
	const closed = {
		...row(9, 7),
		state: "CLOSED",
		stateReason: "COMPLETED",
		closedByPullRequestsReferences: { pageInfo: { hasNextPage: false }, nodes: [pr] },
	};
	const report = read(reply(7, [row(8, 7, 1)], 2, "more"), reply(7, [closed], 2), reply(8, [row(10, 8)]));
	assert.deepEqual(report.open, [8, 10]);
	assert.equal(report.pages, 3);
	assert.equal(report.completed, 1);
	assert.deepEqual(report.rows.find((x) => x.number === 9)?.merges, [{ pr: 42, commit }]);
	assert.equal(report.rows.find((x) => x.number === 10)?.parent, 8);
	assert.equal(report.acceptance, "unverified");
	assert.match(report.owner, /coordinator/);
	const draft = childDraft(report, 10, brief);
	assert.match(draft, /Test a restart\.[\s\S]*Outcome #7[\s\S]*Keep the draft\.[\s\S]*Restart offline/);
	assert.throws(() => childDraft(report, 9, { ...brief, child: 9 }));
	for (const change of [
		{ repository: "other/desk" },
		{ parent: 8 },
		{ child: 8 },
		{ example: "" },
		{ promise: "x".repeat(513) },
		{ task: "" },
	]) {
		assert.throws(() => childDraft(report, 10, { ...brief, ...change }));
	}
});

test("one closing PR may cover multiple pages but cannot change its merge commit", () => {
	const closed = (number: number, oid: string) => ({
		...row(number, 7),
		state: "CLOSED",
		stateReason: "COMPLETED",
		closedByPullRequestsReferences: {
			pageInfo: { hasNextPage: false },
			nodes: [{ number: 42, repository: { id: "repo" }, merged: true, mergeCommit: { oid } }],
		},
	});
	const first = reply(7, [closed(8, commit)], 2, "more");
	assert.equal(read(first, reply(7, [closed(9, commit)], 2)).completed, 2);
	assert.throws(() => read(first, reply(7, [closed(9, "a".repeat(40))], 2)), /inconsistent/);
});

test("all closed is not acceptance, even when every relationship is known", () => {
	const report = read(
		reply(7, [
			{ ...row(8, 7), state: "CLOSED", stateReason: "NOT_PLANNED" },
			{ ...row(9, 7), state: "CLOSED", stateReason: "COMPLETED" },
		]),
	);
	assert.equal(report.completed, 1);
	assert.deepEqual(report.open, []);
	assert.equal(report.acceptance, "unverified");
	assert.match(report.next, /original acceptance/);
});

test("missing pages, repeated identities, moved work, incomplete receipts and inconsistent scope stop recovery", () => {
	const first = reply(7, [row(8, 7)], 2, "more");
	for (const input of [
		[reply(7, [row(8, 7)], 2)],
		[first, first],
		[first, reply(7, [row(9, 7)], 3)],
		[first, reply(7, [row(8, 7)], 2)],
		[reply(7, [row(7, 7)])],
		[reply(7, [row(8, 9)])],
		[reply(7, [{ ...row(8, 7), repository: { id: "different" } }])],
		[reply(7, [row(8, 7, 1)]), reply(8, [])],
		[reply(7, [row(8, 7), { ...row(9, 7), id: "i8" }])],
		[reply(7, [{ ...row(8, 7), closedByPullRequestsReferences: { pageInfo: { hasNextPage: true }, nodes: [] } }])],
		[{ ...first, errors: [{ message: "partial" }] }],
		[{ data: { repository: { ...first.data.repository, visibility: "PUBLIC" } } }],
	]) {
		assert.throws(() => read(...input));
	}
});
