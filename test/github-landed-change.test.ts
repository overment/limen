import assert from "node:assert/strict";
import { test } from "node:test";
import { blockedByOf, sameLinks } from "../github/blocked-by.ts";
import { changeOfAnIssue } from "../github/landed-change.ts";
import type { Exec } from "../host/exec.ts";
import { apiPathOf, failed, ok } from "./fake-gh.ts";

const R = "octo/demo";
const COMMIT = "a".repeat(40);
const closedAt = "2026-12-25T10:00:00Z";
const here = { nameWithOwner: R };
const closed = { number: 7, state: "CLOSED", stateReason: "COMPLETED", closedAt, repository: here };
const merged = {
	number: 9,
	state: "MERGED",
	isCrossRepository: false,
	repository: here,
	mergeCommit: { oid: COMMIT },
};

type Read = { readonly linked?: readonly object[]; readonly ofTheBranch?: readonly object[]; readonly closer?: object };

function gitHubWith({ linked = [], ofTheBranch = [], closer }: Read, status = "behind") {
	const paths: string[] = [];
	const gh: Exec = ({ argv }) => {
		const path = apiPathOf(argv) ?? "";
		paths.push(path);
		if (path !== "graphql") {
			return ok({ status });
		}
		const issue = {
			...closed,
			timelineItems: { nodes: [{ closer: closer ?? null }] },
			closedByPullRequestsReferences: { nodes: linked },
		};
		const repository = { defaultBranchRef: { name: "main" }, issue, pullRequests: { nodes: ofTheBranch } };
		return ok({ data: { repository } });
	};
	return { gh, paths };
}

test("the change is compared with the branch that runs start from: the default branch, or the target branch of the repository", () => {
	const { gh, paths } = gitHubWith({ linked: [merged], ofTheBranch: [merged] });
	assert.equal(changeOfAnIssue(gh, R, 7).says, `landed on main with commit ${COMMIT} of pull request #9`);
	assert.equal(changeOfAnIssue(gh, R, 7, "next/v2").says, `landed on next/v2 with commit ${COMMIT} of pull request #9`);
	const compared = paths.filter((path) => path !== "graphql");
	assert.deepEqual(compared, [
		`repos/${R}/compare/main...${COMMIT}?per_page=1`,
		`repos/${R}/compare/next%2Fv2...${COMMIT}?per_page=1`,
	]);
});

test("one commit on the base meets the blocker also when another pull request of it merged elsewhere or is open", () => {
	const { gh } = gitHubWith({ linked: [merged, { ...merged, number: 10, state: "OPEN", mergeCommit: null }] });
	assert.equal(changeOfAnIssue(gh, R, 7).state, "landed");
	const elsewhere = gitHubWith({ closer: { __typename: "PullRequest", ...merged } }, "diverged");
	assert.deepEqual(changeOfAnIssue(elsewhere.gh, R, 7), {
		state: "not-landed",
		closedAt,
		says: `is closed, but commit ${COMMIT} of pull request #9 is not on main`,
	});
});

test("a pull request of a fork or of another repository, and a commit of another repository, are not the change of the blocker", () => {
	const other = { nameWithOwner: "octo/other" };
	const { gh } = gitHubWith({
		linked: [{ ...merged, repository: other }],
		ofTheBranch: [{ ...merged, isCrossRepository: true }],
		closer: { __typename: "Commit", oid: COMMIT, repository: other },
	});
	assert.equal(changeOfAnIssue(gh, R, 7).state, "no-change");
});

test("only an issue that GitHub does not find is unreadable: each other failure is an error, so nobody is asked about it", () => {
	const path = ["repository", "issue"];
	const notFound =
		(repository: object | null, path: string[], type = "NOT_FOUND"): Exec =>
		() => ({
			...failed("GraphQL: Could not resolve"),
			stdout: JSON.stringify({ data: { repository }, errors: [{ type, path }] }),
		});
	const known = { defaultBranchRef: { name: "main" }, issue: null };
	assert.equal(changeOfAnIssue(notFound(known, path), R, 7).state, "unreadable");
	assert.equal(changeOfAnIssue(notFound(known, path, "FORBIDDEN"), R, 7).state, "unreadable");
	assert.throws(() => changeOfAnIssue(notFound(null, ["repository"]), R, 7), /Could not resolve/);
	assert.throws(() => changeOfAnIssue(notFound(known, path, "SERVICE_UNAVAILABLE"), R, 7), /Could not resolve/);
	assert.throws(() => changeOfAnIssue(() => failed("HTTP 502"), R, 7), /HTTP 502/);
});

test("the links of an issue: a link that GitHub hides or that leads to another repository is there and unreadable, and a missing field is an error", () => {
	const elsewhere = {
		...closed,
		number: 3,
		state: "OPEN",
		closedAt: null,
		repository: { nameWithOwner: "octo/other" },
	};
	const links = blockedByOf({ blockedBy: { totalCount: 5, nodes: [closed, elsewhere, null] } }, "Octo/Demo");
	assert.deepEqual(links, [
		{ name: "#7", number: 7, state: "completed", closedAt },
		{ name: "octo/other#3", state: "unreadable" },
		{ name: "3 hidden issues", state: "unreadable" },
	]);
	assert.ok(sameLinks(links, [...links].reverse()));
	assert.ok(!sameLinks(links, links.slice(1)));
	assert.throws(() => blockedByOf({}, R), /is not an object/);
});
