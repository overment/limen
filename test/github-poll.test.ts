import assert from "node:assert/strict";
import { test } from "node:test";
import { POLL_QUERY, pollRepository } from "../github/poll.ts";
import type { Call } from "../host/exec.ts";
import { pullRequestMatch } from "../host/pull-request-facts.ts";
import { fieldOf } from "./fake-gh.ts";
import { AT, gitHubWith, HEAD, issue, pullRequest, R } from "./poll-world.ts";

const FIRST_NUMBER_OF_A_PULL_REQUEST = 1000;

const variablesOf = (call: Call) =>
	["issues", "pullRequests", "issuesAfter", "pullRequestsAfter"].map((name) => fieldOf(call.argv, name, call.stdin));

const issuesNumbered = (count: number) => Array.from({ length: count }, (_, index) => issue(index + 1));
const pullRequestsNumbered = (count: number) =>
	Array.from({ length: count }, (_, index) => pullRequest(FIRST_NUMBER_OF_A_PULL_REQUEST + index));

function pollOf(issues: number, pullRequests: number) {
	const { gh, calls } = gitHubWith(issuesNumbered(issues), pullRequestsNumbered(pullRequests));
	const poll = pollRepository(gh, R);
	return { poll, requests: calls.map(variablesOf) };
}

test("one poll of a repository with 100 open issues and 40 open pull requests is one GraphQL request of both, and it gives the cost of that request", () => {
	const { poll, requests } = pollOf(100, 40);
	assert.match(POLL_QUERY, /\bdatabaseId\b/);
	assert.match(POLL_QUERY, /headRepository \{ nameWithOwner databaseId \}/);
	assert.equal(poll.repositoryId, 76543);
	assert.deepEqual(requests, [["true", "true", undefined, undefined]]);
	assert.deepEqual([poll.issues.length, poll.pullRequests.length, poll.cost, poll.requests], [100, 40, 1, 1]);
	assert.deepEqual(poll.issues[0], {
		number: 1,
		labels: ["run:mac"],
		change: JSON.stringify([AT, 2, ["run:mac"]]),
		comments: 2,
		updatedAt: AT,
		blockedBy: [],
	});
});

test("a poll has a repository ID only when every page identifies the same repository", () => {
	for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
		const { gh } = gitHubWith([], [], () => invalid);
		assert.equal(pollRepository(gh, R).repositoryId, undefined);
	}
	for (const other of [null, 67890]) {
		const { gh } = gitHubWith(issuesNumbered(201), [], (page) => (page === 2 ? other : 76543));
		assert.equal(pollRepository(gh, R).repositoryId, undefined);
	}
});

test("only a personal owner's unedited issue title is evidence, never a change mark or a reason for another call", () => {
	const owner = {
		author: { __typename: "User", id: "owner" },
		title: "A draft",
		lastEditedAt: null,
		timelineItems: { totalCount: 0 },
	};
	const unsafe = [
		{ author: null },
		{ author: {} },
		{ author: { __typename: "User", id: "outside" }, authorAssociation: "MEMBER" },
		{ author: { __typename: "Bot", id: "owner" } },
		{ lastEditedAt: AT },
		{ lastEditedAt: undefined },
		{ timelineItems: undefined },
		{ timelineItems: { totalCount: 1 } },
	];
	const rows = [{}, ...unsafe].map((fields, i) => ({ ...issue(i + 1), ...owner, ...fields }));
	const { gh, calls } = gitHubWith(rows, []);
	const poll = pollRepository(gh, R);
	const evidence = poll.forRun(R, "main", 100);
	assert.deepEqual([...(evidence?.ownerTitles ?? [])], [[1, "A draft"]]);
	assert.equal(poll.forRun("another/demo", "main", 100), undefined);
	assert.equal(poll.forRun(R, "next", 100), undefined);
	assert.deepEqual(poll.issues, pollOf(rows.length, 0).poll.issues);
	assert.equal(calls.length, 1);
	assert.doesNotMatch(POLL_QUERY, /collaborators/);
	assert.match(POLL_QUERY, /visibility\s+owner \{ __typename id \}/);
	assert.match(POLL_QUERY, /title lastEditedAt author \{ __typename \.\.\. on User \{ id \} \}/);
	assert.match(
		POLL_QUERY,
		/\[RENAMED_TITLE_EVENT TRANSFERRED_EVENT CONVERTED_NOTE_TO_ISSUE_EVENT CONVERTED_FROM_DRAFT_EVENT\]\) \{ totalCount \}/,
	);
});

test("with 101 open issues the poll reads a second page of the issues only, from the cursor of the first page", () => {
	const { poll, requests } = pollOf(101, 40);
	assert.deepEqual(requests, [
		["true", "true", undefined, undefined],
		["true", "false", "100", undefined],
	]);
	assert.deepEqual([poll.issues.length, poll.pullRequests.length, poll.cost, poll.requests], [101, 40, 2, 2]);
});

test("with 41 open pull requests the poll reads a second page of the pull requests only, from the cursor of the first page", () => {
	const { poll, requests } = pollOf(100, 41);
	assert.deepEqual(requests, [
		["true", "true", undefined, undefined],
		["false", "true", undefined, "40"],
	]);
	assert.deepEqual([poll.issues.length, poll.pullRequests.length, poll.cost, poll.requests], [100, 41, 2, 2]);
});

test("a further page is read only for the list whose page says hasNextPage, with its cursor, and the cost adds up", () => {
	const { poll, requests } = pollOf(201, 41);
	assert.deepEqual(requests, [
		["true", "true", undefined, undefined],
		["true", "true", "100", "40"],
		["true", "false", "200", undefined],
	]);
	assert.deepEqual([poll.issues.length, poll.pullRequests.length, poll.cost, poll.requests], [201, 41, 3, 3]);
});

test("the poll reads the branch tip apart from the pull request head and never substitutes that head for a missing tip", () => {
	assert.match(POLL_QUERY, /\bheadRef\s*\{\s*target\s*\{\s*oid\s*\}/);
	const tip = "a".repeat(40);
	const refs = [{ target: { oid: tip } }, null, { target: null }, { target: {} }, undefined];
	const { gh, calls } = gitHubWith(
		[],
		refs.map((headRef, i) => pullRequest(i + 1, { headRef })),
	);
	const { pullRequests } = pollRepository(gh, R);
	assert.deepEqual(
		pullRequests.map((pull) => pull.branchTip),
		[tip, undefined, undefined, undefined, undefined],
	);
	assert.ok(pullRequests.every((pull) => pull.head === HEAD));
	assert.equal(calls.length, 1);
});

test("only conflicting tips from the same head repository and branch invalidate the poll, in either order", () => {
	const other = "a".repeat(40);
	const target = pullRequest(1);
	const release = pullRequest(2, { baseRefName: "release", headRefName: "run/1", headRef: { target: { oid: other } } });
	const fork = { ...release, headRepository: { nameWithOwner: "someone/demo" } };
	const tips = (...pulls: readonly unknown[]) =>
		pollRepository(gitHubWith([], pulls).gh, R).pullRequests.map((pull) => pull.branchTip);
	assert.deepEqual(tips(target, release), [undefined, undefined]);
	assert.deepEqual(tips(release, target), [undefined, undefined]);
	assert.deepEqual(tips(target, fork), [HEAD, other]);
});

test("a repeated number with conflicting identities blocks only runs that a row matches", () => {
	const writer = "limen-builder-octo[bot]";
	const first = pullRequest(1);
	const unrelated = pullRequest(3);
	for (const change of [
		{ headRefName: "run/2" },
		{ headRepository: { nameWithOwner: "someone/demo" } },
		{ author: { __typename: "User", login: "octo" } },
	]) {
		const rows = [first, pullRequest(1, change), first, unrelated, unrelated];
		const { pullRequests } = pollRepository(gitHubWith([], rows).gh, R);
		assert.equal(pullRequests.length, 2);
		const match = (issue: number) => pullRequestMatch(pullRequests, issue, writer);
		assert.ok(match(1).problem);
		assert.equal(Boolean(match(2).problem), "headRefName" in change);
		assert.equal(match(3).pull?.number, 3);
		assert.equal(match(3).pull?.branchTip, HEAD);
	}
});

test("the query of the poll asks for no check status of a commit: no commits, no statusCheckRollup", () => {
	assert.doesNotMatch(POLL_QUERY, /commits|statusCheckRollup/);
});

test("a draft toggle changes the poll evidence even at the same updatedAt", () => {
	assert.match(POLL_QUERY, /\bisDraft\b/);
	const change = (isDraft: boolean) =>
		pollRepository(gitHubWith([], [pullRequest(1, { isDraft })]).gh, R).pullRequests[0]?.change;
	assert.notEqual(change(true), change(false));
});

test("the poll keeps the author, route and change evidence of a pull request", () => {
	const fork = pullRequest(2, { headRepository: null });
	const toNext = pullRequest(3, { baseRefName: "next", labels: { nodes: [{ name: "review" }] } });
	const byAPerson = pullRequest(4, { author: { __typename: "User", login: "octo" } });
	const ofADeletedAccount = pullRequest(5, { author: null, reviews: { totalCount: 3 } });
	const { gh } = gitHubWith([], [pullRequest(1), fork, toNext, byAPerson, ofADeletedAccount]);
	const [first, second, third, fourth, fifth] = pollRepository(gh, R).pullRequests;
	assert.deepEqual(first, {
		number: 1,
		head: HEAD,
		branchTip: HEAD,
		branch: "run/1",
		fromThisRepository: true,
		toTheDefaultBranch: true,
		author: "limen-builder-octo[bot]",
		labels: [],
		updatedAt: AT,
		reviewCount: 0,
		isDraft: false,
		change: JSON.stringify([HEAD, AT, [], 0, false]),
	});
	assert.equal(second?.fromThisRepository, false);
	assert.deepEqual([third?.toTheDefaultBranch, third?.labels], [false, ["review"]]);
	assert.equal(fourth?.author, "octo");
	assert.deepEqual([fifth?.author, fifth?.change], ["ghost", JSON.stringify([HEAD, AT, [], 3, false])]);
});

test("the poll names the newest commit of the default branch, or of the target branch when the machine has one, and names none that GitHub did not give", () => {
	const branch = (oid: string) => ({ target: { oid } });
	const fields = () => ({ defaultBranchRef: { name: "main", ...branch("a1") }, targetRef: branch("b2") });
	const github = gitHubWith([], [], undefined, fields);
	assert.deepEqual(pollRepository(github.gh, R).newestBase, { branch: "main", commit: "a1" });
	assert.deepEqual(pollRepository(github.gh, R, undefined, "next").newestBase, { branch: "next", commit: "b2" });
	const [ofTheDefault, ofTheTarget] = github.calls.map(({ argv }) =>
		argv.filter((word) => /^(hasT|t)arget=/.test(word)),
	);
	assert.deepEqual(ofTheDefault, ["target=refs/heads/", "hasTarget=false"]);
	assert.deepEqual(ofTheTarget, ["target=refs/heads/next", "hasTarget=true"]);
	assert.equal(pollRepository(gitHubWith([], []).gh, R).newestBase, undefined);
	const gone = gitHubWith([], [], undefined, () => ({ targetRef: null }));
	assert.equal(pollRepository(gone.gh, R, undefined, "next").newestBase, undefined);
});
