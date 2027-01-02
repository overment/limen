import { OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW } from "../extension/roles.ts";
import { repositoryHasWorkflows } from "../github/checks.ts";
import { assignmentForRoleQuestion, branchName, FAST_LABEL, REVIEW_LABEL } from "../github/names.ts";
import type { Poll, PolledPullRequest } from "../github/poll.ts";
import type { IssueRead } from "../github/read.ts";
import {
	FIRST_FILE_OF_THE_PROJECT_TEXT,
	RULE_FILE,
	type RuleRead,
	readRepositoryRule,
} from "../github/repository-rule.ts";
import { checkedTarget } from "../github/target-branch.ts";
import { isAReview } from "../loop/budget.ts";
import { needsTheMergeState, readsItsPullRequest } from "../loop/landing.ts";
import { fastTrackOf, whyAFastTrackHasNoEffect } from "../loop/merge-rule.ts";
import { currentRunOf, type Landing, type PullRequestView, type RepositoryRule } from "../loop/world.ts";
import { waitsAfterAFailedMerge } from "./act-merge.ts";
import { messageOf } from "./error-facts.ts";
import { withLandingFailure } from "./landing-diagnosis.ts";
import {
	factsNow,
	type PullRequestFacts,
	pullRequestMatch,
	type RememberedPullRequests,
	readForTheGate,
	samePolledHead,
	viewWithChecks,
} from "./pull-request-facts.ts";
import { withReconsideration } from "./reconsider.ts";
import type { Settings } from "./settings.ts";
import type { Host } from "./tick-state.ts";
import type { IssuesOfThisTick } from "./watch-reads.ts";

type RuleAndWorkflows = RuleRead & { readonly workflows: boolean };
type RuleMemory = { rule: { read: RuleAndWorkflows; at: number; base: string | undefined } | undefined };
type Print = (line: string) => void;

const MINUTE_MS = 60_000;
const RULE_IS_READ_AGAIN_AFTER_MS = 4 * MINUTE_MS;

const WITH_NO_RULE = "so code merges no pull request of this repository (merge: owner)";

function valuesOf({ rule, context, knowledge, maintainer, extensions }: RuleRead): string {
	const pins = knowledge ? `, knowledge ${JSON.stringify(knowledge)}` : "";
	const upkeep = maintainer ? `, maintainer ${maintainer}` : "";
	const requested = extensions ? `, extensions ${JSON.stringify(extensions)}` : "";
	return `review ${rule.review}, merge ${rule.merge}, method ${rule.method}, context ${JSON.stringify(context)}${pins}${upkeep}${requested}`;
}

function lineOfAChangedRule(repository: string, read: RuleRead, before: RuleRead | undefined): string | undefined {
	if (read.problem !== undefined) {
		const sameProblem = read.problem === before?.problem;
		return sameProblem ? undefined : `${repository}: ${RULE_FILE} ${read.problem}, ${WITH_NO_RULE}.`;
	}
	if (before?.problem !== undefined) {
		return `${repository}: ${RULE_FILE} holds a rule again: ${valuesOf(read)}.`;
	}
	const sameValues = before === undefined || valuesOf(before) === valuesOf(read);
	return sameValues ? undefined : `${repository}: ${RULE_FILE} holds a new rule: ${valuesOf(read)}.`;
}

const A_REPOSITORY_WHOSE_WORKFLOWS_ARE_UNKNOWN_WAITS_AS_ONE_WITH_WORKFLOWS = true;

function workflowsNow(host: Host, print: Print, commit?: string): boolean {
	try {
		return repositoryHasWorkflows(host.gh, host.repository, commit);
	} catch (error) {
		print(
			`${host.repository}: the folder .github/workflows is not read, so each new head of a pull request waits 60 seconds as in a repository with workflows: ${messageOf(error)}`,
		);
		return A_REPOSITORY_WHOSE_WORKFLOWS_ARE_UNKNOWN_WAITS_AS_ONE_WITH_WORKFLOWS;
	}
}

function ruleNow(host: Host, memory: RuleMemory, print: Print, base?: string): RuleAndWorkflows {
	const now = host.now();
	if (memory.rule && memory.rule.base === base && now - memory.rule.at < RULE_IS_READ_AGAIN_AFTER_MS) {
		return memory.rule.read;
	}
	const target = host.targetBranch ? checkedTarget(host.gh, host.repository, host.targetBranch) : undefined;
	const rule = target?.rule ?? readRepositoryRule(host.gh, host.repository);
	const read = { ...rule, workflows: workflowsNow(host, print, target?.commit) };
	const line = lineOfAChangedRule(host.repository, read, memory.rule?.read);
	if (line !== undefined) {
		print(line);
	}
	memory.rule = { read, at: now, base };
	return read;
}

type LandingContext = {
	readonly rule: RepositoryRule;
	readonly projectText: readonly string[];
	readonly workflows: boolean;
	readonly listed: readonly PolledPullRequest[];
	readonly seenBeforeReview: ReadonlyMap<number, number>;
};
const viewOf = (facts: PullRequestFacts, read: IssueRead): PullRequestView => ({
	number: facts.number,
	head: facts.head,
	headSeenAt: facts.headSeenAt,
	reviewLabel: facts.labels.includes(REVIEW_LABEL) || read.issue.labels.includes(REVIEW_LABEL),
	approvedOnHead: facts.reviews.approvedOnHead || !!facts.proof?.approval,
	...(facts.proof?.approval && { carriedApproval: facts.proof.approval }),
	reviewOnHead: facts.reviews.reviewOnHead,
	changesTheRule: facts.changedPaths?.paths.includes(RULE_FILE) === true,
	changedPaths: facts.changedPaths?.paths ?? [],
	pathsAtBase: facts.changedPaths?.atBase,
	merged: facts.merged,
	mergeState: undefined,
	requiredChecks: undefined,
	...(read.fastLabel?.counts
		? { fastTrack: { source: "label", by: read.fastLabel.by, at: read.fastLabel.at } as const }
		: {}),
});

function withTheReviews(read: IssueRead, facts: PullRequestFacts | undefined, landing?: Landing): IssueRead {
	const inputs = [...read.view.inputs, ...(facts?.reviews.inputs ?? [])].sort((a, b) => a.at - b.at);
	const texts = new Map([...read.texts, ...(facts?.reviews.texts ?? []).map((text) => [text.id, text] as const)]);
	const review = facts?.reviews.blockingReview;
	const evidence = facts && review ? { blockingReview: { ...review, pullRequest: facts.number } } : {};
	return { ...read, ...evidence, texts, view: { ...read.view, inputs, ...(landing && { landing }) } };
}

function landingOf(
	host: Host,
	context: LandingContext,
	remembered: RememberedPullRequests,
	read: IssueRead,
	print: Print,
) {
	const issue = read.view.number;
	const facts = factsNow(host, context, remembered, issue);
	if (facts?.whyWait) {
		print(`${host.repository}#${issue}: ${facts.whyWait}`);
		return withTheReviews(read, facts);
	}
	const reviewerRuns = host.whyNoReviewerRun === undefined;
	const { projectText, workflows } = context;
	const rule: RepositoryRule = host.taskOwnerId ? { ...context.rule, review: "always", merge: "owner" } : context.rule;
	const landing: Landing = { rule, projectText, pullRequest: facts && viewOf(facts, read), reviewerRuns, workflows };
	const withReviews = withTheReviews(read, facts, landing);
	if (!facts || facts.merged || !needsTheMergeState(withReviews.view)) {
		return withReviews;
	}
	if (waitsAfterAFailedMerge(host, facts.number, facts.head)) {
		return withReviews;
	}
	const gate = readForTheGate(host, remembered, withReviews.view);
	if ("whyWait" in gate) {
		print(`${host.repository}#${issue}: ${gate.whyWait}`);
		return withTheReviews(read, facts);
	}
	if ("view" in gate) {
		return { ...withReviews, view: gate.view };
	}
	const pullRequest = viewOf(gate.facts, read);
	const current = withTheReviews(read, gate.facts, { ...landing, pullRequest });
	if (!needsTheMergeState(current.view)) {
		return current;
	}
	return { ...current, view: viewWithChecks(host, remembered, current.view, gate.mergeState) };
}

type HeadUnderReview = Pick<PullRequestFacts, "number" | "head" | "headSeenAt">;
export type LandingMemory = RuleMemory & {
	readonly repositoryId: number | undefined;
	readonly pulls: RememberedPullRequests;
	underReview: Map<number, HeadUnderReview>;
};

export const emptyLandingMemory = (repositoryId?: number): LandingMemory => ({
	repositoryId,
	rule: undefined,
	pulls: new Map(),
	underReview: new Map(),
});

export function observePullRequests(memory: LandingMemory, listed: readonly PolledPullRequest[], writer: string): void {
	const uniquePull = (issue: number) => pullRequestMatch(listed, issue, writer).pull;
	for (const [issue, known] of memory.pulls) {
		if (known.listed && !samePolledHead(known.listed, uniquePull(issue))) {
			memory.pulls.set(issue, { ...known, listed: undefined });
		}
	}
	for (const [issue, { number, head }] of memory.underReview) {
		if (!samePolledHead({ number, head, branchTip: head }, uniquePull(issue))) {
			memory.underReview.delete(issue);
		}
	}
}

function headsBeforeReview(memory: LandingMemory, waiting: ReadonlySet<number>) {
	const previous = memory.repositoryId === undefined ? undefined : memory.underReview;
	for (const [issue, known] of memory.pulls) {
		if (waiting.has(issue)) {
			continue;
		}
		memory.pulls.delete(issue);
		const { number, head, headSeenAt, branchTip, merged } = known.facts;
		if (known.listed && !merged && !known.headContradicted && head === branchTip) {
			previous?.set(issue, { number, head, headSeenAt });
		}
	}
	return previous;
}

function timesBeforeReview(host: Host, issues: IssuesOfThisTick, memory: LandingMemory, waiting: ReadonlySet<number>) {
	const previous = headsBeforeReview(memory, waiting);
	memory.underReview = new Map();
	const times = new Map<number, number>();
	for (const [issue, before] of previous ?? []) {
		const view = issues.get(issue)?.view;
		if (!view?.open || view.stop || host.branchesToConfirm.has(before.number)) {
			continue;
		}
		const run = currentRunOf(view);
		if (run && isAReview(run)) {
			memory.underReview.set(issue, before);
		} else if (!run && waiting.has(issue)) {
			times.set(issue, before.headSeenAt);
		}
	}
	return times;
}

function sayWhyThereIsNoFastTrack(host: Host, { fastLabel, view }: IssueRead, print: Print): void {
	const ofTheIssue = `${host.repository}#${view.number}:`;
	if (fastLabel?.counts === false) {
		print(`${ofTheIssue} the label ${FAST_LABEL} does not count: ${fastLabel.why}`);
	}
	const fastTrack = fastTrackOf(view);
	const whyNoEffect = whyAFastTrackHasNoEffect(view);
	if (!fastTrack || !whyNoEffect) {
		return;
	}
	const what =
		fastTrack.source === "label"
			? `the label ${FAST_LABEL} that ${fastTrack.by} added`
			: `the outcome ${OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW} of the builder run ${fastTrack.by}`;
	print(`${ofTheIssue} ${what} has no effect: ${whyNoEffect}`);
}

function withItsLanding(host: Host, context: LandingContext, memory: LandingMemory, read: IssueRead, print: Print) {
	try {
		const current = landingOf(host, context, memory.pulls, read, print);
		const landed = withReconsideration(host, withLandingFailure(host, current));
		sayWhyThereIsNoFastTrack(host, landed, print);
		return landed;
	} catch (error) {
		print(`${host.repository}#${read.view.number}: its pull request is not read in this tick: ${messageOf(error)}`);
		return read;
	}
}

export function otherAssignments(
	host: Host,
	settings: Settings,
	poll: Poll,
	landing: LandingMemory | undefined,
	print: Print,
) {
	const issues = new Set<number>();
	if (!landing || !poll.pullRequests.length || host.targetBranch || host.taskOwnerId) {
		return issues;
	}
	const branches = new Set(poll.pullRequests.map((pull) => pull.branch));
	for (const { number, labels } of poll.issues) {
		const place = assignmentForRoleQuestion(labels)?.place;
		if (place && !settings.machine.places.includes(place) && branches.has(branchName(number))) {
			issues.add(number);
		}
	}
	if (!issues.size) {
		return issues;
	}
	try {
		const { rule } = ruleNow(host, landing, print, poll.newestBase?.commit);
		if (rule.merge !== "owner") {
			return issues;
		}
	} catch (error) {
		print(`${host.repository}: cannot read the merge rule: ${messageOf(error)}`);
	}
	return new Set<number>();
}

export function withLandings(
	host: Host,
	issues: IssuesOfThisTick,
	listed: readonly PolledPullRequest[],
	memory: LandingMemory,
	print: Print,
	issuesWhoseRunGotNotes: readonly number[] = [],
	base?: string,
): IssuesOfThisTick {
	const reads = (read: IssueRead) =>
		readsItsPullRequest(read.view) ||
		(read.view.stop === undefined && issuesWhoseRunGotNotes.includes(read.view.number));
	const waiting = new Set([...issues.values()].filter(reads).map((read) => read.view.number));
	const seenBeforeReview = timesBeforeReview(host, issues, memory, waiting);
	if (waiting.size === 0) {
		return issues;
	}
	let context: LandingContext;
	try {
		const { rule, context: paths, workflows } = ruleNow(host, memory, print, base);
		context = { rule, projectText: [FIRST_FILE_OF_THE_PROJECT_TEXT, ...paths], workflows, listed, seenBeforeReview };
	} catch (error) {
		print(`${host.repository}: the pull requests are not read in this tick: ${messageOf(error)}`);
		return issues;
	}
	const landed: IssuesOfThisTick = new Map();
	for (const [number, read] of issues) {
		landed.set(number, waiting.has(number) ? withItsLanding(host, context, memory, read, print) : read);
	}
	return landed;
}
