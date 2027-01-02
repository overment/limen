import type { Answer } from "../host/exec.ts";
import {
	type Api,
	branchHead,
	type FakeGitHub,
	type FakeIssue,
	type FakePullRequest,
	failed,
	fieldOf,
	ok,
} from "./fake-gh.ts";
import { blockedByOnGitHub, withTheErrorsOfHiddenLinks } from "./fake-gh-links.ts";
import { headOf } from "./fake-gh-pulls.ts";
import { rollupAnswer } from "./fake-gh-rollup.ts";

const SUFFIX_THAT_GRAPHQL_LEAVES_OUT = /\[bot\]$/;
const ISSUE_THAT_THE_QUERY_NAMES = /(issue\d+): issue\(number: (\d+)\)/g;

function issueNodeOf(github: FakeGitHub, issue: FakeIssue) {
	return {
		number: issue.number,
		id: `issue-${issue.number}`,
		parent: issue.parent === undefined ? null : { id: `issue-${issue.parent}` },
		title: issue.title,
		lastEditedAt: null,
		timelineItems: { totalCount: 0 },
		author: { __typename: issue.user.type, id: issue.user.login, login: issue.user.login },
		updatedAt: issue.updated_at,
		comments: { totalCount: github.comments.filter((comment) => comment.issue === issue.number).length },
		labels: { nodes: issue.labels.map((name) => ({ name })) },
		blockedBy: blockedByOnGitHub(github, issue),
	};
}

function pullNodeOf(github: FakeGitHub, pull: FakePullRequest, bare: string) {
	const tip = pull.polledTip ?? branchHead(bare, pull.head);
	const ofAnApp = SUFFIX_THAT_GRAPHQL_LEAVES_OUT.test(pull.author);
	return {
		number: pull.number,
		isDraft: pull.draft === true,
		headRefOid: pull.polledHead ?? headOf(pull, bare),
		headRef: tip ? { target: { oid: tip } } : null,
		headRefName: pull.head,
		baseRefName: pull.base,
		updatedAt: pull.updated_at,
		headRepository: { nameWithOwner: github.repository, databaseId: github.databaseId },
		author: { __typename: ofAnApp ? "Bot" : "User", login: pull.author.replace(SUFFIX_THAT_GRAPHQL_LEAVES_OUT, "") },
		labels: { nodes: pull.labels.map((name) => ({ name })) },
		reviews: { totalCount: pull.reviews.length },
	};
}

const tipOf = (bare: string, reference: string) => ({
	target: { oid: branchHead(bare, reference.replace("refs/heads/", "")) },
});

function pageOf<T>(all: readonly T[], after: string | undefined, size: number) {
	const start = after === undefined ? 0 : Number(after);
	const end = start + size;
	const pageInfo = { hasNextPage: end < all.length, endCursor: end < all.length ? String(end) : null };
	return { pageInfo, nodes: all.slice(start, end) };
}

function landingFamilyNode(github: FakeGitHub, number: number, query: string, depth = 0): object | undefined {
	const issue = github.issues.get(number);
	if (!issue) {
		return undefined;
	}
	const identity = (n: number) => ({ number: n, id: `issue-${n}`, repository: { databaseId: github.databaseId } });
	if (!query.includes("subIssues(")) {
		const fields = query.split(`issue${number}: issue(number: ${number})`)[1]?.split("\n")[0];
		const body = fields?.includes(" body") ? issue.body : undefined;
		const author = { __typename: issue.user.type, login: issue.user.login };
		return {
			...identity(number),
			title: issue.title,
			state: issue.state.toUpperCase(),
			body,
			author,
			timelineItems: { nodes: [] },
			lastEditedAt: null,
			editor: null,
		};
	}
	if (depth === 5) {
		return { id: identity(number).id };
	}
	const parent = issue.parent === undefined ? null : landingFamilyNode(github, issue.parent, query, depth + 1);
	const children = [...github.issues.values()].filter((child) => child.parent === number);
	const limit = Number(/subIssues\(first: (\d+)\)/.exec(query)?.[1]);
	const nodes = children.slice(0, limit).map((child) => identity(child.number));
	return { ...identity(number), parent, subIssues: { totalCount: children.length, nodes } };
}

export function graphqlApi({ path, call, github }: Api, bare: string): Answer | undefined {
	if (path !== "graphql") {
		return undefined;
	}
	const field = (name: string) => fieldOf(call.argv, name, call.stdin);
	const named = `${field("owner")}/${field("name")}`;
	if (named !== github.repository) {
		return failed(`GraphQL: Could not resolve to a Repository with the name '${named}'.`);
	}
	const rollup = rollupAnswer(field("query") ?? "", (commit) => ({
		runs: github.checks.get(commit) ?? [],
		statuses: github.combinedStatuses.get(commit)?.statuses ?? [],
	}));
	if (rollup) {
		return rollup;
	}
	const issues = [...github.issues.values()]
		.filter((issue) => issue.state === "open")
		.sort((a, b) => a.number - b.number)
		.map((issue) => issueNodeOf(github, issue));
	const pullRequests = github.pullRequests
		.filter((pull) => pull.state === "open")
		.sort((a, b) => a.number - b.number)
		.map((pull) => pullNodeOf(github, pull, bare));
	const scope = {
		databaseId: github.databaseId,
		nameWithOwner: github.repository,
		owner: github.organizationId
			? { __typename: "Organization", id: github.organizationId }
			: { __typename: "User", id: field("owner") },
		visibility: "PRIVATE",
	};
	const query = field("query") ?? "";
	const issuesInTheQuery = [...query.matchAll(ISSUE_THAT_THE_QUERY_NAMES)];
	if (issuesInTheQuery.length > 0) {
		const repository = Object.fromEntries(
			issuesInTheQuery.map(([, alias, number]) => {
				if (query.startsWith("query LandingFamily(")) {
					return [alias, landingFamilyNode(github, Number(number), query)];
				}
				const issue = issues.find((each) => each.number === Number(number));
				return [alias, issue && { ...issue, repository: scope, timelineItems: { nodes: [] } }];
			}),
		);
		return ok({ data: { repository: { ...scope, ...repository } } });
	}
	const name = github.defaultBranch ?? "main";
	const repository = {
		...scope,
		defaultBranchRef: { name, ...(github.pollNamesTheBases ? tipOf(bare, `refs/heads/${name}`) : {}) },
		...(field("hasTarget") === "true" ? { targetRef: tipOf(bare, field("target") ?? "") } : {}),
		...(field("issues") === "true" ? { issues: pageOf(issues, field("issuesAfter"), Number(field("issueSize"))) } : {}),
		...(field("pullRequests") === "true"
			? { pullRequests: pageOf(pullRequests, field("pullRequestsAfter"), Number(field("pullSize"))) }
			: {}),
	};
	return withTheErrorsOfHiddenLinks(github, { rateLimit: { cost: 1 }, repository });
}
