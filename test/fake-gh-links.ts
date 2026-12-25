import { spawnSync } from "node:child_process";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import type { Answer, Call } from "../host/exec.ts";
import { type Api, type FakeGitHub, type FakeIssue, type FakePullRequest, failed, fieldOf, ok } from "./fake-gh.ts";

const LINE_THAT_NAMES_AN_ISSUE_TO_CLOSE = /^Closes #(\d+)(?![\d])/m;

const reasonOnGitHub = (issue: FakeIssue) => issue.state_reason?.toUpperCase() ?? null;
const stateOnGitHub = (repository: string, issue: FakeIssue) => ({
	number: issue.number,
	state: issue.state.toUpperCase(),
	stateReason: reasonOnGitHub(issue),
	closedAt: issue.closed_at,
	repository: { nameWithOwner: repository },
});

export function blockedByOnGitHub(github: FakeGitHub, issue: FakeIssue) {
	const nodes = issue.blockedBy.flatMap(({ issue: number, repository }) => {
		if (repository) {
			const open = { number, state: "OPEN", stateReason: null, closedAt: null };
			return [{ ...open, repository: { nameWithOwner: repository } }];
		}
		const blocker = github.issues.get(number);
		return blocker ? [stateOnGitHub(github.repository, blocker)] : [];
	});
	const hidden = Array.from({ length: issue.hiddenLinks }, () => null);
	return { totalCount: nodes.length + hidden.length, nodes: [...nodes, ...hidden] };
}

export function withTheErrorsOfHiddenLinks(github: FakeGitHub, data: object): Answer {
	const hides = [...github.issues.values()].some(({ hiddenLinks }) => hiddenLinks > 0);
	const message = "Resource not accessible by integration";
	const errors = [{ type: "FORBIDDEN", path: ["repository", "issues", "nodes", 0, "blockedBy", "nodes", 0], message }];
	return hides ? { ...failed(`gh: ${message}`), stdout: JSON.stringify({ data, errors }) } : ok({ data });
}

function linksOnGitHub(github: FakeGitHub, issue: FakeIssue) {
	const nodes = issue.blockedBy.map((link) => ({
		createdAt: link.at ?? issue.created_at,
		blockingIssue: { number: link.issue, repository: { nameWithOwner: link.repository ?? github.repository } },
	}));
	return { blockedBy: blockedByOnGitHub(github, issue), timelineItems: { nodes } };
}

const stateOfThePull = (pull: FakePullRequest) => (pull.mergedHead ? "MERGED" : pull.state.toUpperCase());
const pullOnGitHub = (github: FakeGitHub) => (pull: FakePullRequest) => ({
	number: pull.number,
	state: stateOfThePull(pull),
	isCrossRepository: false,
	repository: { nameWithOwner: github.repository },
	mergeCommit: pull.mergedHead ? { oid: pull.mergeCommit ?? pull.mergedHead } : null,
});

function changeOnGitHub(github: FakeGitHub, issue: FakeIssue) {
	const { closingCommit } = issue;
	const repository = { nameWithOwner: github.repository };
	const closer = closingCommit ? { __typename: "Commit", oid: closingCommit, repository } : null;
	const linked = github.pullRequests.filter(
		({ body }) => LINE_THAT_NAMES_AN_ISSUE_TO_CLOSE.exec(body)?.[1] === String(issue.number),
	);
	return {
		...stateOnGitHub(github.repository, issue),
		timelineItems: { nodes: issue.state === "closed" ? [{ closer }] : [] },
		closedByPullRequestsReferences: { nodes: linked.map(pullOnGitHub(github)) },
	};
}

const isInTheHistoryOf = (bare: string, branch: string, commit: string) =>
	spawnSync("git", ["merge-base", "--is-ancestor", commit, branch], {
		cwd: bare,
		env: withoutLocalGitVariables(),
	}).status === 0;

function comparison({ path, method, github }: Api, bare: string): Answer | undefined {
	const compared = new RegExp(`^repos/${github.repository}/compare/(.+)\\.\\.\\.([0-9a-f]{40})\\?per_page=1$`);
	const [, base, commit] = compared.exec(path) ?? [];
	if (method !== "GET" || !base || !commit) {
		return undefined;
	}
	return ok({ status: isInTheHistoryOf(bare, decodeURIComponent(base), commit) ? "behind" : "diverged" });
}

export function linkReadOf(call: Pick<Call, "argv" | "stdin">): "links" | "change" | undefined {
	const query = fieldOf(call.argv, "query", call.stdin) ?? "";
	if (query.includes("[BLOCKED_BY_ADDED_EVENT]")) {
		return "links";
	}
	return query.includes("[CLOSED_EVENT]") ? "change" : undefined;
}

export function linksApi(api: Api, bare: string): Answer | undefined {
	const { call, github } = api;
	const reads = linkReadOf(call);
	if (!reads) {
		return comparison(api, bare);
	}
	const number = Number(fieldOf(call.argv, "number", call.stdin));
	const issue = github.issues.get(number);
	const defaultBranchRef = { name: "main" };
	if (!issue) {
		const message = `Could not resolve to an Issue with the number of ${number}.`;
		const errors = [{ type: "NOT_FOUND", path: ["repository", "issue"], message }];
		const answer = JSON.stringify({ data: { repository: { defaultBranchRef, issue: null } }, errors });
		return { ...failed(`gh: ${message}`), stdout: answer };
	}
	const pulls = github.pullRequests.filter((pull) => pull.head === `run/${number}`).map(pullOnGitHub(github));
	const read = reads === "links" ? linksOnGitHub(github, issue) : changeOnGitHub(github, issue);
	const data = { repository: { defaultBranchRef, issue: read, pullRequests: { nodes: pulls } } };
	return reads === "links" ? withTheErrorsOfHiddenLinks(github, data) : ok({ data });
}
