import {
	type BlockingIssue,
	type LinksOfAnIssue,
	nameOfAnIssue,
	readLinksOfAnIssue,
	sameLinks,
} from "../github/blocked-by.ts";
import {
	type ChangeOfAnIssue,
	changeOfAnIssue,
	SAYS_THAT_IT_IS_OPEN,
	SAYS_THAT_IT_WAS_NOT_PLANNED,
} from "../github/landed-change.ts";
import { assignmentOf, faultOfTheLabels } from "../github/names.ts";
import type { ListedIssue, Poll } from "../github/poll.ts";
import { answerToAFault } from "../github/prerequisites-question.ts";
import type { IssueRead } from "../github/read.ts";
import { handledInput, newestSeen } from "../loop/budget.ts";
import {
	holdsTheStart,
	loopThrough,
	namedByTheNewestHandoff,
	type OpenIssue,
	whyItWaits,
} from "../loop/prerequisites.ts";
import type { IssueView, Prerequisite } from "../loop/world.ts";
import { messageOf } from "./error-facts.ts";
import type { Host } from "./tick-state.ts";

type Print = (line: string) => void;
export type PrerequisiteMemory = {
	readonly changes: Map<string, { readonly change: ChangeOfAnIssue; readonly readAt: number }>;
	readonly links: Map<number, { readonly key: string; readonly read: LinksOfAnIssue }>;
	readonly said: Map<number, string>;
	openPullRequests: string;
};

export const emptyPrerequisiteMemory = (): PrerequisiteMemory => ({
	changes: new Map(),
	links: new Map(),
	said: new Map(),
	openPullRequests: "",
});

const A_CHANGE_IS_READ_AGAIN_AFTER_MS = 4 * 60_000;
const STATES_THAT_ONLY_THE_OWNER_RESOLVES: readonly Prerequisite["state"][] = [
	"not-planned",
	"never-landed",
	"unreadable",
	"loop",
];

type Facts = Pick<Prerequisite, "state" | "says"> & { readonly closedAt?: string | undefined };
type Candidate = {
	readonly name: string;
	readonly number: number | undefined;
	readonly seenInThePoll: Facts | undefined;
	readonly heldSince: () => number;
	readonly namedBy: string | undefined;
	readonly closedAt?: string | undefined;
};
type OfThisTick = {
	readonly host: Host;
	readonly memory: PrerequisiteMemory;
	readonly linked: readonly OpenIssue[];
	readonly withHandoffs: readonly OpenIssue[];
};

function openIssueOf({ number, labels, blockedBy }: ListedIssue): OpenIssue {
	const assignment = faultOfTheLabels(labels) === undefined ? assignmentOf(labels) : undefined;
	const mayAsk = assignment?.place !== undefined && !assignment.stop;
	return { number, mayAsk, blockedBy: blockedBy.flatMap((link) => (link.state === "open" ? (link.number ?? []) : [])) };
}

function withTheHandoffsOf(linked: readonly OpenIssue[], reads: Iterable<IssueRead>): OpenIssue[] {
	const handoffs = new Map([...reads].map(({ view }) => [view.number, namedByTheNewestHandoff(view).issues]));
	return linked.map((issue) => {
		const named = handoffs.get(issue.number) ?? [];
		return { ...issue, blockedBy: [...issue.blockedBy, ...named], mayAsk: issue.mayAsk && named.length > 0 };
	});
}

function openPrerequisite({ linked, withHandoffs }: OfThisTick, issue: number, blocker: number): Facts {
	const loop = loopThrough(linked, issue, blocker) ?? loopThrough(withHandoffs, issue, blocker);
	if (!loop) {
		return { state: "open", says: SAYS_THAT_IT_IS_OPEN };
	}
	const way = loop.way.map(nameOfAnIssue).join(" → ");
	return loop.asks === issue
		? { state: "loop", says: `is part of a loop of prerequisites: ${way}` }
		: { state: "open", says: `is open, in the loop ${way}` };
}

const UNREADABLE: Facts = {
	state: "unreadable",
	says: "can't be read: Limen reads only the issues of this repository that GitHub shows it",
};

function seenInThePoll(tick: OfThisTick, issue: number, link: BlockingIssue): Facts | undefined {
	if (link.number === undefined || link.state === "unreadable") {
		return UNREADABLE;
	}
	if (link.state === "open") {
		return openPrerequisite(tick, issue, link.number);
	}
	return link.state === "not-planned"
		? { state: "not-planned", says: SAYS_THAT_IT_WAS_NOT_PLANNED, closedAt: link.closedAt }
		: undefined;
}

const requestsForARun = (view: IssueView) => view.inputs.filter(({ asksForARun }) => asksForARun === true);

function linksWithTheirTimes({ host, memory }: OfThisTick, { view, blockedBy = [] }: IssueRead): LinksOfAnIssue {
	const key = JSON.stringify([blockedBy, requestsForARun(view).at(-1)?.id]);
	const known = memory.links.get(view.number);
	if (known?.key === key) {
		return known.read;
	}
	const read = readLinksOfAnIssue(host.gh, host.repository, view.number);
	memory.links.set(view.number, { key, read });
	return read;
}

function candidatesOf(tick: OfThisTick, read: IssueRead): Candidate[] {
	const { view, blockedBy = [] } = read;
	const isOpen = (number: number) => tick.linked.some((each) => each.number === number);
	const afterEachHandledInput = newestSeen(view.runs.filter(handledInput)) + 1;
	const { issues, run, sawUpTo } = namedByTheNewestHandoff(view);
	const afterTheHandoff = sawUpTo + 1;
	const linked = blockedBy.map((link): Candidate => {
		const { name, number, closedAt } = link;
		const isNamed = number !== undefined && issues.includes(number);
		const linkedSince = () => linksWithTheirTimes(tick, read).addedAt.get(number ?? 0) ?? afterEachHandledInput;
		return {
			name,
			number,
			closedAt,
			seenInThePoll: seenInThePoll(tick, view.number, link),
			heldSince: () => (isNamed ? Math.max(linkedSince(), afterTheHandoff) : linkedSince()),
			namedBy: isNamed ? run : undefined,
		};
	});
	const named = issues
		.filter((number) => !blockedBy.some((link) => link.number === number))
		.map(
			(number): Candidate => ({
				name: nameOfAnIssue(number),
				number,
				seenInThePoll: isOpen(number) ? openPrerequisite(tick, view.number, number) : undefined,
				heldSince: () => afterTheHandoff,
				namedBy: run,
			}),
		);
	return [...linked, ...named];
}

function changeNow({ host, memory }: OfThisTick, { number = 0, closedAt = "" }: Candidate): ChangeOfAnIssue {
	const key = `${number} ${closedAt}`;
	const now = host.now();
	const known = memory.changes.get(key);
	if (known && now - known.readAt < A_CHANGE_IS_READ_AGAIN_AFTER_MS) {
		return known.change;
	}
	const change = changeOfAnIssue(host.gh, host.repository, number, host.targetBranch);
	memory.changes.set(key, { change, readAt: now });
	return change;
}

function prerequisiteOf({ host }: OfThisTick, read: IssueRead, candidate: Candidate, facts: Facts): Prerequisite {
	const { name, namedBy } = candidate;
	const { state, says, closedAt } = facts;
	const onlyTheOwnerResolvesIt = STATES_THAT_ONLY_THE_OWNER_RESOLVES.includes(state);
	const fault = [name, state, closedAt, namedBy].filter(Boolean).join(" ");
	const prerequisite: Prerequisite = { name, state, says, ...(onlyTheOwnerResolvesIt ? { fault } : {}) };
	if (!holdsTheStart(prerequisite)) {
		return prerequisite;
	}
	const answer = onlyTheOwnerResolvesIt ? answerToAFault(read, host.markAuthor, fault) : undefined;
	const request = answer === undefined ? requestsForARun(read.view).at(-1) : undefined;
	const allowedBy = answer ?? (request && request.at >= candidate.heldSince() ? request.id : undefined);
	return allowedBy === undefined ? prerequisite : { ...prerequisite, allowedBy };
}

function prerequisitesOf(tick: OfThisTick, read: IssueRead): Prerequisite[] {
	const candidates = candidatesOf(tick, read);
	const known = candidates.flatMap((candidate) =>
		candidate.seenInThePoll ? prerequisiteOf(tick, read, candidate, candidate.seenInThePoll) : [],
	);
	if (known.some(holdsTheStart)) {
		return known;
	}
	return candidates.map((candidate) =>
		prerequisiteOf(tick, read, candidate, candidate.seenInThePoll ?? changeNow(tick, candidate)),
	);
}

function prerequisitesOrWhyNot(tick: OfThisTick, read: IssueRead): readonly Prerequisite[] {
	try {
		return prerequisitesOf(tick, read);
	} catch (error) {
		return [{ name: "a prerequisite", state: "unknown", says: `is not read in this tick: ${messageOf(error)}` }];
	}
}

function sayWhyItWaitsOnce({ host, memory }: OfThisTick, view: IssueView, print: Print): void {
	const wait = whyItWaits(view);
	if (wait?.kind !== "waits") {
		memory.said.delete(view.number);
		return;
	}
	if (memory.said.get(view.number) !== wait.reason) {
		memory.said.set(view.number, wait.reason);
		print(`${host.repository}#${view.number}: waits, and spends no attempt: ${wait.reason}`);
	}
}

export function withPrerequisites(
	host: Host,
	issues: ReadonlyMap<number, IssueRead>,
	poll: Pick<Poll, "issues" | "pullRequests">,
	memory: PrerequisiteMemory,
	wantsAStart: (view: IssueView) => boolean,
	print: Print,
): Map<number, IssueRead> {
	const openPullRequests = poll.pullRequests.map(({ number }) => number).join(" ");
	if (memory.openPullRequests !== openPullRequests) {
		memory.openPullRequests = openPullRequests;
		memory.changes.clear();
	}
	const linked = poll.issues.map(openIssueOf);
	const tick = { host, memory, linked, withHandoffs: withTheHandoffsOf(linked, issues.values()) };
	const blockedBy = new Map(poll.issues.map((issue) => [issue.number, issue.blockedBy]));
	return new Map(
		[...issues].map(([number, issue]) => {
			if (!wantsAStart(issue.view)) {
				memory.said.delete(number);
				return [number, issue];
			}
			const read = { ...issue, blockedBy: blockedBy.get(number) ?? [] };
			const view = { ...read.view, prerequisites: prerequisitesOrWhyNot(tick, read) };
			sayWhyItWaitsOnce(tick, view, print);
			return [number, { ...read, view }];
		}),
	);
}

export const linksAreAsRead = (host: Host, { view, blockedBy = [] }: IssueRead): boolean =>
	sameLinks(readLinksOfAnIssue(host.gh, host.repository, view.number).blockedBy, blockedBy);

export function prerequisitesBlock({ prerequisites = [] }: IssueView): string[] {
	if (prerequisites.length === 0) {
		return [];
	}
	const lines = prerequisites.map(({ name, says, allowedBy }) => {
		const why = allowedBy === undefined ? "" : ` ${allowedBy} asked to go on without it.`;
		return `- ${name} ${says}.${why}`;
	});
	return [
		"## Prerequisites",
		"",
		"What this issue waited for, as GitHub showed it before the start. Facts, not added scope.",
		"",
		...lines,
	];
}
