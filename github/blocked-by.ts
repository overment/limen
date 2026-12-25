import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, graphqlResponse, listOf, numberIn, textIn } from "./api-json.ts";
import { sameName } from "./names.ts";

export type BlockingIssue = {
	readonly name: string;
	readonly number?: number;
	readonly state: "open" | "completed" | "not-planned" | "unreadable";
	readonly closedAt?: string;
};

const MOST_LINKS_THAT_GITHUB_ALLOWS_ON_AN_ISSUE = 50;
export const STATE_OF_AN_ISSUE = "number state stateReason closedAt repository { nameWithOwner }";
export const PART_WITH_THE_LINKS = "blockedBy";
export const BLOCKED_BY = `blockedBy(first: ${MOST_LINKS_THAT_GITHUB_ALLOWS_ON_AN_ISSUE}) { totalCount nodes { ${STATE_OF_AN_ISSUE} } }`;

const WHAT = "the links blocked by of an issue";
const REASON_THAT_NOTHING_LANDS = ["NOT_PLANNED", "DUPLICATE"];

export const nameOfAnIssue = (number: number) => `#${number}`;

const repositoryOf = (node: Fields) => textIn(fieldsOf(node.repository, WHAT), "nameWithOwner", WHAT);

export function stateOfAnIssue(node: Fields): Pick<BlockingIssue, "state" | "closedAt"> {
	if (node.state === "OPEN") {
		return { state: "open" };
	}
	if (node.state !== "CLOSED") {
		throw new Error(`An issue in ${WHAT} has no recognized state.`);
	}
	const state = REASON_THAT_NOTHING_LANDS.includes(String(node.stateReason)) ? "not-planned" : "completed";
	return { state, closedAt: textIn(node, "closedAt", WHAT) };
}

function blockingIssueOf(value: unknown, repository: string): BlockingIssue {
	const node = fieldsOf(value, WHAT);
	const number = numberIn(node, "number", WHAT);
	const itsRepository = repositoryOf(node);
	if (!sameName(itsRepository, repository)) {
		return { name: `${itsRepository}${nameOfAnIssue(number)}`, state: "unreadable" };
	}
	return { name: nameOfAnIssue(number), number, ...stateOfAnIssue(node) };
}

export function blockedByOf(issue: Fields, repository: string): BlockingIssue[] {
	const connection = fieldsOf(issue.blockedBy, WHAT);
	const shown = listOf(connection.nodes, WHAT).filter((node) => node !== null);
	const hidden = numberIn(connection, "totalCount", WHAT) - shown.length;
	const links = shown.map((node) => blockingIssueOf(node, repository));
	const name = hidden === 1 ? "a hidden issue" : `${hidden} hidden issues`;
	return hidden > 0 ? [...links, { name, state: "unreadable" }] : links;
}

const LINKS_OF_AN_ISSUE = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      ${BLOCKED_BY}
      timelineItems(last: 100, itemTypes: [BLOCKED_BY_ADDED_EVENT]) {
        nodes { ... on BlockedByAddedEvent { createdAt blockingIssue { number repository { nameWithOwner } } } }
      }
    }
  }
}`;

export function argvOfAQueryAboutAnIssue(query: string, repository: string, number: number): string[] {
	const [owner = "", name = ""] = repository.split("/");
	const variables = ["-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`];
	return ["api", "graphql", "-f", `query=${query}`, ...variables];
}

export type LinksOfAnIssue = {
	readonly blockedBy: readonly BlockingIssue[];
	readonly addedAt: ReadonlyMap<number, number>;
};

export function readLinksOfAnIssue(gh: Exec, repository: string, number: number): LinksOfAnIssue {
	const answer = gh({ argv: argvOfAQueryAboutAnIssue(LINKS_OF_AN_ISSUE, repository, number) });
	const data = fieldsOf(graphqlResponse(answer, WHAT, PART_WITH_THE_LINKS).data, WHAT);
	const issue = fieldsOf(fieldsOf(data.repository, WHAT).issue, WHAT);
	const addedAt = new Map<number, number>();
	for (const value of listOf(fieldsOf(issue.timelineItems, WHAT).nodes, WHAT)) {
		const event = fieldsOf(value, WHAT);
		const blocking = event.blockingIssue === null ? undefined : fieldsOf(event.blockingIssue, WHAT);
		if (blocking && sameName(repositoryOf(blocking), repository)) {
			addedAt.set(numberIn(blocking, "number", WHAT), Date.parse(textIn(event, "createdAt", WHAT)));
		}
	}
	return { blockedBy: blockedByOf(issue, repository), addedAt };
}

const inOrder = (links: readonly BlockingIssue[]) => links.map((link) => JSON.stringify(link)).sort();
export const sameLinks = (one: readonly BlockingIssue[], other: readonly BlockingIssue[]) =>
	inOrder(one).join("\n") === inOrder(other).join("\n");
