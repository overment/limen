import { isDeepStrictEqual } from "node:util";
import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, graphqlResponse, listOf, numberIn, textIn } from "./api-json.ts";
import { BLOCKED_BY, type BlockingIssue, blockedByOf, PART_WITH_THE_LINKS } from "./blocked-by.ts";
import { sameName } from "./names.ts";
import { type NearbyTitles, nearbyTitles, REPOSITORY_FIELDS, TITLE_FIELDS } from "./nearby-titles.ts";
import { observedParents, observeIdentity } from "./observed-parents.ts";
import { type PollSize, pollSize } from "./poll-size.ts";
import type { ListedPullRequest } from "./pull-requests.ts";

export const ISSUE_LABELS_IN_THE_POLL = 100;

const OLDEST_FIRST = "orderBy: {field: CREATED_AT, direction: ASC}";

export const POLL_QUERY = `query($owner: String!, $name: String!, $issues: Boolean!, $pullRequests: Boolean!,
  $issueSize: Int!, $pullSize: Int!, $target: String!, $hasTarget: Boolean!, $issuesAfter: String, $pullRequestsAfter: String) {
  rateLimit { cost }
  repository(owner: $owner, name: $name) {
    ${REPOSITORY_FIELDS}
    defaultBranchRef { name target { oid } }
    targetRef: ref(qualifiedName: $target) @include(if: $hasTarget) { target { oid } }
    issues(states: OPEN, first: $issueSize, after: $issuesAfter, ${OLDEST_FIRST}) @include(if: $issues) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id parent { id } ${BLOCKED_BY}
        number updatedAt comments { totalCount } labels(first: ${ISSUE_LABELS_IN_THE_POLL}) { nodes { name } }
        ${TITLE_FIELDS}
      }
    }
    pullRequests(states: OPEN, first: $pullSize, after: $pullRequestsAfter, ${OLDEST_FIRST})
      @include(if: $pullRequests) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number headRefOid headRefName baseRefName updatedAt isDraft
        headRef { target { oid } }
        headRepository { nameWithOwner databaseId }
        author { __typename login }
        labels(first: 100) { nodes { name } }
        reviews { totalCount }
      }
    }
  }
}`;

type PageToRead = { readonly after: string | undefined } | undefined;
type PagesToRead = { readonly issues: PageToRead; readonly pullRequests: PageToRead };

const FIRST_PAGES: PagesToRead = { issues: { after: undefined }, pullRequests: { after: undefined } };

const cursorField = (name: string, page: PageToRead) =>
	page?.after === undefined ? [] : ["-f", `${name}=${page.after}`];

function pollArgv(repository: string, pages: PagesToRead, size: PollSize, target = ""): string[] {
	const [owner = "", name = ""] = repository.split("/");
	return [
		"api",
		"graphql",
		...["-f", `query=${POLL_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`],
		...["-F", `issues=${pages.issues !== undefined}`, "-F", `pullRequests=${pages.pullRequests !== undefined}`],
		...["-f", `target=refs/heads/${target}`, "-F", `hasTarget=${target !== ""}`],
		...["-F", `issueSize=${size.issues}`, "-F", `pullSize=${size.pulls}`],
		...cursorField("issuesAfter", pages.issues),
		...cursorField("pullRequestsAfter", pages.pullRequests),
	];
}

const A_POLLED_PULL_REQUEST = "a pull request of the poll";
const TYPE_OF_AN_APP_IN_GRAPHQL = "Bot";
const SUFFIX_OF_THE_LOGIN_OF_AN_APP_IN_REST = "[bot]";
const LOGIN_OF_A_DELETED_ACCOUNT = "ghost";

const partOf = (fields: Fields, name: string) =>
	fieldsOf(fields[name], `the field "${name}" of ${A_POLLED_PULL_REQUEST}`);
const orUndefined = (fields: Fields, name: string) => (fields[name] === null ? undefined : partOf(fields, name));
const labelsOf = (node: Fields) =>
	listOf(partOf(node, "labels").nodes, A_POLLED_PULL_REQUEST).map((label) =>
		textIn(fieldsOf(label, A_POLLED_PULL_REQUEST), "name", A_POLLED_PULL_REQUEST),
	);

function authorOf(node: Fields): string {
	const author = orUndefined(node, "author");
	if (author === undefined) {
		return LOGIN_OF_A_DELETED_ACCOUNT;
	}
	const login = textIn(author, "login", A_POLLED_PULL_REQUEST);
	const ofAnApp =
		author.__typename === TYPE_OF_AN_APP_IN_GRAPHQL && !login.endsWith(SUFFIX_OF_THE_LOGIN_OF_AN_APP_IN_REST);
	return ofAnApp ? `${login}${SUFFIX_OF_THE_LOGIN_OF_AN_APP_IN_REST}` : login;
}

export type PolledPullRequest = ListedPullRequest & {
	readonly isDraft?: boolean;
	readonly branchTip: string | undefined;
	readonly conflictingRows?: readonly ListedPullRequest[];
};

type ObservedPullRequest = PolledPullRequest & {
	readonly updatedAt: string;
	readonly reviewCount: number;
	readonly disputedObservation?: true;
};

function branchTipOf(node: Fields): string | undefined {
	const ref = node.headRef === undefined ? undefined : orUndefined(node, "headRef");
	if (ref?.target === undefined || ref.target === null) {
		return undefined;
	}
	const { oid } = partOf(ref, "target");
	return typeof oid === "string" && oid.length > 0 ? oid : undefined;
}

function polledPullRequestOf(value: unknown, repository: string, base: string | undefined): ObservedPullRequest {
	const node = fieldsOf(value, A_POLLED_PULL_REQUEST);
	const head = textIn(node, "headRefOid", A_POLLED_PULL_REQUEST);
	const labels = labelsOf(node);
	const headRepository = orUndefined(node, "headRepository");
	const updatedAt = textIn(node, "updatedAt", A_POLLED_PULL_REQUEST);
	const reviewCount = numberIn(partOf(node, "reviews"), "totalCount", A_POLLED_PULL_REQUEST);
	const isDraft = node.isDraft === true;
	return {
		number: numberIn(node, "number", A_POLLED_PULL_REQUEST),
		head,
		branchTip: branchTipOf(node),
		branch: textIn(node, "headRefName", A_POLLED_PULL_REQUEST),
		fromThisRepository:
			headRepository !== undefined &&
			sameName(textIn(headRepository, "nameWithOwner", A_POLLED_PULL_REQUEST), repository),
		toTheDefaultBranch: textIn(node, "baseRefName", A_POLLED_PULL_REQUEST) === base,
		author: authorOf(node),
		labels,
		updatedAt,
		reviewCount,
		isDraft,
		change: JSON.stringify([head, updatedAt, [...labels].sort(), reviewCount, isDraft]),
	};
}

export type ListedIssue = {
	readonly number: number;
	readonly labels: readonly string[];
	readonly change: string;
	readonly comments: number;
	readonly updatedAt: string;
	readonly blockedBy: readonly BlockingIssue[];
};
export type PollEvidence = NearbyTitles & {
	readonly parents: ReadonlyMap<number, number>;
	readonly defaultHead: string | undefined;
	readonly repeated: ReadonlySet<number>;
	readonly unverifiedPulls: ReadonlySet<number>;
	readonly localHeadsAgree: (branch: string, head: string) => boolean;
};
export type NewestBase = { readonly branch: string; readonly commit: string };
export type Poll = {
	readonly newestBase?: NewestBase | undefined;
	readonly forRun: (repository: string, defaultBranch: string, current: number) => PollEvidence | undefined;
	readonly forIndex: (repository: string, defaultBranch: string) => PollEvidence | undefined;
	readonly repositoryId: number | undefined;
	readonly issues: readonly ListedIssue[];
	readonly pullRequests: readonly ObservedPullRequest[];
	readonly cost: number;
	readonly requests: number;
};
type WhatChanges = { readonly updatedAt: string; readonly comments: number; readonly labels: readonly string[] };

const WHAT = "the poll of the open issues and pull requests";

const changeMarkOf = ({ updatedAt, comments, labels }: WhatChanges) =>
	JSON.stringify([updatedAt, comments, [...labels].sort()]);

const fieldsAt = (fields: Fields, name: string) => fieldsOf(fields[name], `the field "${name}" of ${WHAT}`);
const namesOfTheLabels = (node: Fields) =>
	listOf(fieldsAt(node, "labels").nodes, WHAT).map((label) => textIn(fieldsOf(label, WHAT), "name", WHAT));

function listedIssueOf(value: unknown, repository: string): ListedIssue {
	const node = fieldsOf(value, `an issue of ${WHAT}`);
	const labels = namesOfTheLabels(node);
	const updatedAt = textIn(node, "updatedAt", WHAT);
	const comments = numberIn(fieldsAt(node, "comments"), "totalCount", WHAT);
	const change = changeMarkOf({ updatedAt, comments, labels });
	return {
		number: numberIn(node, "number", WHAT),
		labels,
		change,
		comments,
		updatedAt,
		blockedBy: blockedByOf(node, repository),
	};
}

const rowsOf = (page?: Fields) => listOf(page?.nodes ?? [], WHAT);

function nextPageOf(connection: Fields): PageToRead {
	const info = fieldsAt(connection, "pageInfo");
	if (typeof info.hasNextPage !== "boolean" || (info.hasNextPage && (!info.endCursor || !rowsOf(connection).length))) {
		throw new Error(`Missing pagination evidence in ${WHAT}`);
	}
	return info.hasNextPage ? { after: textIn(info, "endCursor", WHAT) } : undefined;
}

type OnePage = { readonly repository: Fields; readonly cost: number; readonly partial: boolean };

export type Observation = OnePage & { readonly issues: Fields | undefined; readonly pulls: Fields | undefined };

function incomplete(connection: Fields | undefined) {
	return (
		connection &&
		(!Array.isArray(connection.nodes) || typeof fieldsAt(connection, "pageInfo").hasNextPage !== "boolean")
	);
}

function readOnePage(gh: Exec, argv: string[]): OnePage {
	const response = graphqlResponse(gh({ argv }), WHAT, PART_WITH_THE_LINKS);
	const data = fieldsAt(response, "data");
	const partial = response.errors !== undefined && !(Array.isArray(response.errors) && response.errors.length === 0);
	return {
		repository: fieldsAt(data, "repository"),
		cost: numberIn(fieldsAt(data, "rateLimit"), "cost", WHAT),
		partial,
	};
}

const defaultBranchOf = (repository: Fields) =>
	repository.defaultBranchRef === null ? undefined : textIn(fieldsAt(repository, "defaultBranchRef"), "name", WHAT);

const sameIdentity = (a: ListedPullRequest, b: ListedPullRequest) =>
	a.branch === b.branch &&
	a.fromThisRepository === b.fromThisRepository &&
	a.toTheDefaultBranch === b.toTheDefaultBranch &&
	sameName(a.author, b.author);

function pullRequestsByNumber(listed: readonly ObservedPullRequest[]) {
	const tips = new Map<string, string | undefined>();
	for (const pull of listed) {
		if (pull.fromThisRepository) {
			const { branch, branchTip } = pull;
			const conflict = tips.has(branch) && tips.get(branch) !== branchTip;
			tips.set(branch, conflict ? undefined : branchTip);
		}
	}
	const pulls: ObservedPullRequest[] = [];
	for (const rows of Map.groupBy(listed, (pull) => pull.number).values()) {
		const pull = rows.at(-1);
		if (!pull) {
			continue;
		}
		if (rows.some((row) => !sameIdentity(pull, row))) {
			pulls.push({ ...pull, branchTip: undefined, conflictingRows: rows });
			continue;
		}
		const agrees = rows.every((row) => row.head === pull.head && row.branchTip === pull.branchTip);
		const confirmed = agrees && (!pull.fromThisRepository || tips.get(pull.branch) === pull.branchTip);
		const observed = confirmed ? pull : { ...pull, branchTip: undefined };
		const disputed = rows.some((row) => row.change !== pull.change);
		pulls.push(disputed ? { ...observed, disputedObservation: true } : observed);
	}
	return pulls;
}

function scopeOf(pages: readonly Observation[], repository: string, base: string) {
	const first = pages[0]?.repository;
	const confirmsScope = ({ repository: page, partial, issues, pulls }: Observation) =>
		!partial &&
		!incomplete(issues) &&
		!incomplete(pulls) &&
		typeof page.nameWithOwner === "string" &&
		sameName(page.nameWithOwner, repository) &&
		defaultBranchOf(page) === base &&
		isDeepStrictEqual(page.owner, first?.owner);
	return pages.every(confirmsScope) ? first : undefined;
}

const defaultHeadOf = ({ repository }: Observation) => commitOf(fieldsAt(repository, "defaultBranchRef"));

function newestBaseOf({ repository }: OnePage, branch: string | undefined, target: string | undefined) {
	const ref = target === undefined ? repository.defaultBranchRef : repository.targetRef;
	const commit = ref ? commitOf(fieldsOf(ref, `the base branch in ${WHAT}`)) : undefined;
	return branch !== undefined && commit !== undefined ? { branch, commit } : undefined;
}

function commitOf({ target }: Fields) {
	return target && typeof target === "object" && "oid" in target && typeof target.oid === "string"
		? target.oid
		: undefined;
}

function evidenceForRun(
	gh: Exec | undefined,
	pages: readonly Observation[],
	rows: readonly PolledPullRequest[],
	first: Fields,
	current: number | undefined,
) {
	const candidates = new Map<number, Fields>();
	const numbers = new Map<string, number | undefined>();
	const repeated = new Set<number>();
	const unverifiedPulls = new Set<number>();
	for (const { issues, pulls } of pages) {
		for (const value of listOf(issues?.nodes ?? [], WHAT)) {
			const node = fieldsOf(value, WHAT);
			const number = numberIn(node, "number", WHAT);
			observeIdentity(numbers, node, number);
			if (candidates.has(number)) {
				repeated.add(number);
			}
			candidates.set(number, node);
		}
		for (const value of listOf(pulls?.nodes ?? [], WHAT)) {
			const node = fieldsOf(value, WHAT);
			const source = orUndefined(node, "headRepository");
			if (
				source?.databaseId !== first.databaseId ||
				orUndefined(node, "author")?.__typename !== TYPE_OF_AN_APP_IN_GRAPHQL
			) {
				unverifiedPulls.add(numberIn(node, "number", WHAT));
			}
		}
	}
	const localHeadsAgree = (branch: string, head: string) =>
		rows.every((row) => !row.fromThisRepository || row.branch !== branch || row.head === head);
	for (const number of [...repeated, ...rows.map((row) => row.number)]) {
		candidates.delete(number);
	}
	const consistent = pages.every((page) => page.repository.visibility === first.visibility);
	const parents =
		consistent && first.visibility === "PRIVATE" ? observedParents(candidates, numbers) : new Map<number, number>();
	if (current !== undefined) {
		candidates.delete(current);
	}
	const titles = nearbyTitles(gh, consistent ? first : {}, candidates);
	const heads = new Set(pages.map(defaultHeadOf));
	const defaultHead = heads.size === 1 ? heads.values().next().value : undefined;
	return { ...titles, parents, repeated, unverifiedPulls, localHeadsAgree, defaultHead };
}

type CheckPage = (page: Observation) => void;
export function pollRepository(
	gh: Exec,
	repository: string,
	check?: CheckPage,
	target?: string,
	previous?: PollSize,
): Poll {
	const issues: ListedIssue[] = [];
	const pullRequests: ObservedPullRequest[] = [];
	let repositoryId: number | undefined;
	let newestBase: NewestBase | undefined;
	let cost = 0;
	let requests = 0;
	const observations: Observation[] = [];
	let pages: PagesToRead = FIRST_PAGES;
	while (pages.issues !== undefined || pages.pullRequests !== undefined) {
		const read = { issues: issues.length, pulls: pullRequests.length };
		const size = pollSize(previous, read, !!pages.pullRequests, !!pages.issues);
		const page = readOnePage(gh, pollArgv(repository, pages, size, target));
		const { databaseId } = page.repository;
		if (requests === 0 && typeof databaseId === "number" && Number.isSafeInteger(databaseId) && databaseId > 0) {
			repositoryId = databaseId;
		} else if (repositoryId !== databaseId) {
			repositoryId = undefined;
		}
		cost += page.cost;
		requests += 1;
		const issuesOfThePage = pages.issues && fieldsAt(page.repository, "issues");
		const pullsOfThePage = pages.pullRequests && fieldsAt(page.repository, "pullRequests");
		const observation = { ...page, issues: issuesOfThePage, pulls: pullsOfThePage };
		check?.(observation);
		observations.push(observation);
		const production = defaultBranchOf(page.repository);
		const invalid = target && (!production || sameName(target, production));
		const base = invalid ? undefined : (target ?? production);
		newestBase = newestBaseOf(page, base, target);
		issues.push(...rowsOf(issuesOfThePage).map((node) => listedIssueOf(node, repository)));
		pullRequests.push(...rowsOf(pullsOfThePage).map((node) => polledPullRequestOf(node, repository, base)));
		pages = {
			issues: issuesOfThePage && nextPageOf(issuesOfThePage),
			pullRequests: pullsOfThePage && nextPageOf(pullsOfThePage),
		};
	}
	const uniqueIssues = [...new Map(issues.map((issue) => [issue.number, issue])).values()];
	const evidence = (name: string, base: string, current?: number) => {
		if (target || repositoryId === undefined || !sameName(name, repository)) {
			return undefined;
		}
		const first = scopeOf(observations, name, base);
		const atStart = current !== undefined ? gh : undefined;
		return first && evidenceForRun(atStart, observations, pullRequests, first, current);
	};
	return {
		newestBase,
		repositoryId,
		issues: uniqueIssues,
		pullRequests: pullRequestsByNumber(pullRequests),
		cost,
		requests,
		forRun: evidence,
		forIndex: (name, base) => evidence(name, base),
	};
}
