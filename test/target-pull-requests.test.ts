import assert from "node:assert/strict";
import { test } from "node:test";
import { appReviews, builderComments } from "../github/owner-task.ts";
import { pullRequestsOfTheRun, readPullRequest } from "../github/pull-requests.ts";
import { pullRequestMatch } from "../host/pull-request-facts.ts";
import { ok } from "./fake-gh.ts";

const repository = "octo/alpha";
const targetBranch = "staging";
const run = { issue: 7, writer: "builder[bot]", branch: "run/7", base: targetBranch, targetBranch };
const head = "a".repeat(40);
const base = (ref: string, production = "main") => ({
	ref,
	repo: { full_name: repository, default_branch: production },
});
const pull = {
	number: 8,
	state: "open",
	merged: false,
	head: { ref: run.branch, sha: head, repo: { full_name: repository } },
	base: base(targetBranch),
	user: { login: run.writer, type: "Bot" },
	labels: [],
	updated_at: "2026-11-23T00:28:28Z",
};

test("publication matches the recorded target only when opted in and the base remains non-default", () => {
	const list = (...rows: object[]) => pullRequestsOfTheRun(() => ok([rows]), repository, run);
	const closed = { ...pull, state: "closed", base: base("main"), number: 6 };
	assert.deepEqual(list(closed), { closed: [6] });
	assert.deepEqual(list(closed, pull), { closed: [6], openPullRequest: 8, listedHead: head });
	const gh = () => ok([[pull]]);
	assert.throws(() => pullRequestsOfTheRun(gh, repository, { ...run, targetBranch: undefined }), /base/);
	assert.throws(() => pullRequestsOfTheRun(() => ok([[]]), repository, { ...run, base: "main" }), /recorded base/);
	for (const other of [base("main"), base("Staging"), base("staging", "staging"), base("staging", "STAGING")]) {
		const wrong = { ...pull, number: 9, base: other };
		assert.throws(() => list(wrong), /non-default base/);
		assert.throws(() => list(pull, wrong), /non-default base/);
	}
});

test("the gate rechecks the base, both repositories, author, number and source branch even at the same commit", () => {
	const read = (change: object) => readPullRequest(() => ok({ ...pull, ...change }), repository, 8, targetBranch, run);
	assert.equal(read({}).head, head);
	for (const change of [
		{ base: base("main") },
		{ base: base(targetBranch, targetBranch) },
		{ base: { ref: targetBranch } },
		{ base: { ref: targetBranch, repo: { full_name: "octo/fork", default_branch: "main" } } },
		{ head: { ...pull.head, repo: null } },
		{ head: { ...pull.head, ref: "run/70" } },
		{ user: { login: "another[bot]" } },
		{ number: 9 },
	]) {
		assert.throws(() => read(change));
	}
});

test("a second open PR on the same local branch to the wrong base blocks target selection in either order", () => {
	const matched = {
		number: 8,
		head,
		branchTip: head,
		branch: run.branch,
		fromThisRepository: true,
		toTheDefaultBranch: true,
		author: run.writer,
		labels: [],
		change: "",
	};
	const other = { ...matched, number: 9, toTheDefaultBranch: false, author: "octo" };
	for (const rows of [[matched, other], [other, matched], [{ ...matched, conflictingRows: [other] }]]) {
		assert.match(pullRequestMatch(rows, 7, run.writer, targetBranch).problem ?? "", /staging/);
		assert.equal(pullRequestMatch(rows, 7, run.writer).pull?.number, 8);
	}
	const fork = { ...other, fromThisRepository: false };
	assert.equal(pullRequestMatch([matched, fork], 7, run.writer, targetBranch).pull?.number, 8);
});

test("pinned reviews and builder comments verify the target rather than trusting a default-branch PR", () => {
	const repo = { nameWithOwner: repository, databaseId: 12 };
	const page = { nodes: [], totalCount: 0, pageInfo: { hasNextPage: false } };
	const source = (baseRefName: string, name = "main") => {
		const pullRequest = {
			number: 8,
			author: { __typename: "Bot", login: "builder" },
			headRepository: repo,
			headRefName: run.branch,
			baseRefName,
			comments: page,
			reviews: page,
		};
		const gh = () => ok({ data: { repository: { ...repo, defaultBranchRef: { name }, pullRequest } } });
		return { gh, repository, markAuthor: run.writer, targetBranch };
	};
	assert.deepEqual(builderComments(source(targetBranch), 7, 8), []);
	assert.deepEqual(appReviews(source(targetBranch), 7, 8, "reviewer[bot]"), []);
	for (const wrong of [source("main"), source("other"), source(targetBranch, targetBranch)]) {
		assert.throws(() => builderComments(wrong, 7, 8), /builder pull request/);
		assert.throws(() => appReviews(wrong, 7, 8, "reviewer[bot]"), /builder pull request/);
	}
});
