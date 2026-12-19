import type { Call, Exec } from "../host/exec.ts";
import { fieldOf, ok } from "./fake-gh.ts";

export const R = "octo/demo";
export const HEAD = "1234567890abcdef1234567890abcdef12345678";
export const AT = "2026-12-11T09:00:00Z";
const COST_OF_ONE_REQUEST = 1;
const REPOSITORY_ID = 76543;

export const issue = (number: number) => ({
	number,
	updatedAt: AT,
	comments: { totalCount: 2 },
	labels: { nodes: [{ name: "run:mac" }] },
});

export const pullRequest = (number: number, fields: Record<string, unknown> = {}) => ({
	number,
	headRefOid: HEAD,
	headRef: { target: { oid: HEAD } },
	headRefName: `run/${number}`,
	baseRefName: "main",
	updatedAt: AT,
	headRepository: { nameWithOwner: R, databaseId: REPOSITORY_ID },
	author: { __typename: "Bot", login: "limen-builder-octo" },
	labels: { nodes: [] },
	reviews: { totalCount: 0 },
	...fields,
});

function pageOf(all: readonly unknown[], after: string | undefined, size: number) {
	const start = after === undefined ? 0 : Number(after);
	const hasNextPage = start + size < all.length;
	return {
		pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + size) : null },
		nodes: all.slice(start, start + size),
	};
}

const sizeOfAPageThatTheQueryAsksFor = (query: string, list: string) =>
	Number(new RegExp(`${list}\\(states: OPEN, first: (\\d+),`).exec(query)?.[1]);

export function gitHubWith(
	issues: readonly unknown[],
	pullRequests: readonly unknown[],
	databaseId: (page: number) => number | null = () => REPOSITORY_ID,
	fields: (page: number) => Record<string, unknown> = () => ({}),
): { gh: Exec; calls: Call[] } {
	const calls: Call[] = [];
	const gh: Exec = (call) => {
		calls.push(call);
		const field = (name: string) => fieldOf(call.argv, name, call.stdin);
		const sizeOf = (list: string) => sizeOfAPageThatTheQueryAsksFor(field("query") ?? "", list);
		const repository = {
			databaseId: databaseId(calls.length),
			nameWithOwner: R,
			owner: { __typename: "User", id: "owner" },
			visibility: "PUBLIC",
			defaultBranchRef: { name: "main" },
			...(field("issues") === "true" ? { issues: pageOf(issues, field("issuesAfter"), sizeOf("issues")) } : {}),
			...(field("pullRequests") === "true"
				? { pullRequests: pageOf(pullRequests, field("pullRequestsAfter"), sizeOf("pullRequests")) }
				: {}),
			...fields(calls.length),
		};
		return ok({ data: { rateLimit: { cost: COST_OF_ONE_REQUEST }, repository } });
	};
	return { gh, calls };
}
