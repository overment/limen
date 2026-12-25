import { handledInput } from "./budget.ts";
import type { StartDecision } from "./start.ts";
import type { IssueView, Prerequisite } from "./world.ts";

const STATES_THAT_ARE_MET: readonly Prerequisite["state"][] = ["landed", "no-change"];

export const holdsTheStart = ({ state, allowedBy }: Prerequisite) =>
	allowedBy === undefined && !STATES_THAT_ARE_MET.includes(state);

const inWords = (prerequisites: readonly Prerequisite[]) =>
	prerequisites.map(({ name, says }) => `${name} ${says}`).join("; ");

export function whyItWaits(issue: IssueView): StartDecision | undefined {
	const holding = (issue.prerequisites ?? []).filter(holdsTheStart);
	if (holding.length === 0) {
		return undefined;
	}
	const faults = holding.filter(({ fault }) => fault !== undefined);
	return faults.length > 0
		? { kind: "ask-owner", issue: issue.number, reason: inWords(faults), prerequisites: faults }
		: { kind: "waits", issue: issue.number, reason: inWords(holding) };
}

const NAMES_NOTHING = { issues: [], run: "", sawUpTo: Number.NEGATIVE_INFINITY };

export function namedByTheNewestHandoff(issue: IssueView) {
	const newest = issue.runs.filter(handledInput).at(-1);
	return newest?.waitsFor ? { issues: newest.waitsFor, run: newest.run, sawUpTo: newest.sawUpTo } : NAMES_NOTHING;
}

export type OpenIssue = {
	readonly number: number;
	readonly blockedBy: readonly number[];
	readonly mayAsk: boolean;
};

function shortestWay(links: ReadonlyMap<number, OpenIssue>, from: number, to: number): number[] | undefined {
	const seen = new Set([from]);
	let ways = [[from]];
	while (ways.length > 0) {
		const longer: number[][] = [];
		for (const way of ways) {
			for (const next of links.get(way.at(-1) ?? from)?.blockedBy ?? []) {
				if (next === to) {
					return [...way, next];
				}
				if (!seen.has(next)) {
					seen.add(next);
					longer.push([...way, next]);
				}
			}
		}
		ways = longer;
	}
	return undefined;
}

export type Loop = { readonly way: readonly number[]; readonly asks: number | undefined };

export function loopThrough(open: readonly OpenIssue[], issue: number, blocker: number): Loop | undefined {
	const links = new Map(open.map((each) => [each.number, each]));
	const back = shortestWay(links, blocker, issue);
	if (!back) {
		return undefined;
	}
	const inTheLoop = open.filter(
		({ number }) =>
			number === issue || (shortestWay(links, issue, number) !== undefined && shortestWay(links, number, issue)),
	);
	const mayAsk = inTheLoop.filter((each) => each.mayAsk).map(({ number }) => number);
	return { way: [issue, ...back], asks: mayAsk.length > 0 ? Math.min(...mayAsk) : undefined };
}
