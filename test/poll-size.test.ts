import assert from "node:assert/strict";
import { test } from "node:test";
import { POLL_QUERY, pollRepository } from "../github/poll.ts";
import { type PollSize, pollSize } from "../github/poll-size.ts";
import { checkWatchPage } from "../github/watch-page.ts";
import { failed, fieldOf, ok } from "./fake-gh.ts";
import { gitHubWith, issue, pullRequest, R } from "./poll-world.ts";

function fixture(issues: number, pulls: number) {
	return gitHubWith(
		Array.from({ length: issues }, (_, i) => issue(i + 1)),
		Array.from({ length: pulls }, (_, i) => pullRequest(i + 1000)),
	);
}

function compare(issues: number, pulls: number, previous: PollSize = { issues, pulls }) {
	const { gh, calls } = fixture(issues, pulls);
	const poll = pollRepository(gh, R, checkWatchPage({ repository: R, taskOwnerId: 1 }), undefined, previous);
	const before = pollRepository(fixture(issues, pulls).gh, R);
	assert.deepEqual(poll.issues, before.issues);
	assert.deepEqual(poll.pullRequests, before.pullRequests);
	assert.deepEqual(poll.forIndex(R, "main")?.defaultHead, before.forIndex(R, "main")?.defaultHead);
	return calls.map(({ argv, stdin }) => [
		Number(fieldOf(argv, "issueSize", stdin)),
		Number(fieldOf(argv, "pullSize", stdin)),
	]);
}

test("the watch can ask for fewer rows without omitting any issue, PR or field", () => {
	assert.match(POLL_QUERY, /issues\(states: OPEN, first: \$issueSize,/);
	assert.match(POLL_QUERY, /pullRequests\(states: OPEN, first: \$pullSize,/);
	assert.deepEqual(compare(54, 3), [[67, 12]]);
	assert.deepEqual(compare(139, 10), [
		[67, 12],
		[73, 1],
	]);
	assert.deepEqual(compare(0, 0), [[67, 12]]);
	assert.deepEqual(compare(100, 40), [[100, 40]]);
});

test("size guesses never stop pagination, even if both lists grow or shrink between ticks", () => {
	assert.deepEqual(compare(205, 87, { issues: 0, pulls: 0 }), [
		[67, 12],
		[100, 40],
		[100, 40],
	]);
	assert.equal(compare(1, 0, { issues: 205, pulls: 87 }).length, 1);
	assert.equal(compare(68, 0, { issues: 67, pulls: 0 }).length, 2);
	assert.deepEqual(compare(0, 40, { issues: 0, pulls: 12 }), [
		[67, 12],
		[100, 40],
	]);
	assert.equal(compare(160, 0, { issues: 67, pulls: 0 }).length, 2);
});

test("a stable repository takes no more requests than full pages", () => {
	for (let issues = 0; issues <= 402; issues++) {
		for (let pulls = 0; pulls <= 163; pulls++) {
			const read = { issues: 0, pulls: 0 };
			let left = Math.max(1, Math.ceil(issues / 100), Math.ceil(pulls / 40));
			do {
				const first = read.issues + read.pulls === 0;
				const size = pollSize({ issues, pulls }, read, first || read.pulls < pulls, first || read.issues < issues);
				assert.ok(size.issues >= 1 && size.issues <= 100 && size.pulls >= 1 && size.pulls <= 40);
				read.issues += Math.min(size.issues, issues - read.issues);
				read.pulls += Math.min(size.pulls, pulls - read.pulls);
				assert.ok(left-- > 0, `${issues} issues, ${pulls} PRs`);
			} while (read.issues < issues || read.pulls < pulls);
		}
	}
});

test("the watch never treats an absent continuation flag or cursor as the last page", () => {
	for (const pageInfo of [{}, { hasNextPage: true, endCursor: "" }]) {
		const { gh } = gitHubWith([issue(1)], [], undefined, () => ({ issues: { pageInfo, nodes: [issue(1)] } }));
		assert.throws(() => pollRepository(gh, R), /pagination evidence/);
	}
});

test("a failed or malformed later page gives the watch no partial result", () => {
	for (const broken of [failed("HTTP 502"), ok({ data: {} })]) {
		const { gh, calls } = fixture(75, 4);
		assert.throws(() =>
			pollRepository((call) => (calls.length ? broken : gh(call)), R, undefined, undefined, { issues: 8, pulls: 1 }),
		);
	}
});
