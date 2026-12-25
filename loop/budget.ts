import { whatTheOutcomeDoes } from "../extension/roles.ts";
import {
	type Input,
	type IssueView,
	type Limits,
	OUTCOME_OF_A_DEAD_RUN,
	OUTCOME_OF_A_STOPPED_RUN,
	OUTCOMES_THAT_THE_LOOP_WRITES,
	type QuestionBudget,
	type QuestionToTheOwner,
	type RunMark,
} from "./world.ts";

export const INPUTS_THAT_GIVE_A_NEW_BUDGET = ["request", "answer"];
const INPUT_OF_A_REVIEW = "review";
const ROLE_OF_A_REVIEW = "reviewer";

export const isAReview = (mark: RunMark) => mark.role === ROLE_OF_A_REVIEW;
export const wasStopped = (mark: RunMark) => mark.outcome === OUTCOME_OF_A_STOPPED_RUN;
const endedWithAHandoff = (mark: RunMark) =>
	mark.state === "ended" && !OUTCOMES_THAT_THE_LOOP_WRITES.includes(mark.outcome);
export const handledInput = (mark: RunMark) => endedWithAHandoff(mark) && !isAReview(mark);
export const newestSeen = (marks: readonly RunMark[]) =>
	Math.max(Number.NEGATIVE_INFINITY, ...marks.map((mark) => mark.sawUpTo));
const isByTheReviewer = (input: Input) => input.kind === INPUT_OF_A_REVIEW && input.byTheReviewer === true;

export function newestRequestAt(issue: IssueView): number {
	const requests = issue.inputs.filter((input) => INPUTS_THAT_GIVE_A_NEW_BUDGET.includes(input.kind));
	return Math.max(Number.NEGATIVE_INFINITY, ...requests.map((input) => input.at));
}

function runsOfTheNewestRequest(issue: IssueView) {
	const at = newestRequestAt(issue);
	return issue.runs.filter((mark) => mark.sawUpTo >= at);
}

export function changeRequestsOfTheNewestRequest(issue: IssueView): Input[] {
	const at = newestRequestAt(issue);
	return issue.inputs.filter((input) => isByTheReviewer(input) && input.at > at);
}

export function reviewHistoryInView(issue: IssueView) {
	const reviews = issue.inputs.filter(isByTheReviewer);
	const total = new Set(reviews.map(({ id }) => id)).size;
	const newest = new Set(changeRequestsOfTheNewestRequest(issue).map(({ id }) => id)).size;
	const pull = issue.landing?.pullRequest;
	const which = pull ? `PR #${pull.number}` : "PR";
	const count = `${total} distinct reviewer App change ${total === 1 ? "request" : "requests"}`;
	const text = `${which} lifetime in view: ${count}; ${newest} for the newest request.`;
	return { total, newest, text };
}

export function withEarlierReviews(reason: string, issue: IssueView): string {
	const { total, newest, text } = reviewHistoryInView(issue);
	return total > newest ? `${reason}. ${text}` : reason;
}

export const reviewerVerdictLimit = (limits: Limits) => limits.mostReviewRounds + 1;

export const reviewsOfTheNewestRequest = (issue: IssueView) =>
	runsOfTheNewestRequest(issue).filter((mark) => isAReview(mark) && endedWithAHandoff(mark)).length;

export const died = (mark: RunMark) => mark.outcome === OUTCOME_OF_A_DEAD_RUN;
export const diedBeforeATool = (mark: RunMark) => died(mark) && mark.cause === "no-tool-call";
const waitsForAnotherIssue = (mark: RunMark) => (mark.waitsFor?.length ?? 0) > 0;
export const endedWithTheTaskOpen = (mark: RunMark) =>
	mark.state === "ended" &&
	(whatTheOutcomeDoes(mark.role, mark.outcome).continuesTheTask === true || waitsForAnotherIssue(mark));
const countsAgainstTheRequest = (mark: RunMark) => !wasStopped(mark);

export const countedRunsOfTheNewestRequest = (issue: IssueView) =>
	runsOfTheNewestRequest(issue).filter(countsAgainstTheRequest);

export function runsAtTheLimit(issue: IssueView, limits: Limits): readonly RunMark[] | undefined {
	const counted = countedRunsOfTheNewestRequest(issue);
	return counted.length >= limits.mostRunsForOneIssue ? counted : undefined;
}

export function questionBeforeStart(
	issue: IssueView,
	limits: Limits,
	unseen: readonly Input[] = [],
): QuestionToTheOwner | undefined {
	const question = questionAtRunLimit(issue, limits);
	if (question || !unseen.some(isByTheReviewer)) {
		return question;
	}
	const rounds = changeRequestsOfTheNewestRequest(issue).length;
	const limit = limits.mostReviewRounds;
	if (rounds > limit) {
		const reason = `the reviewer asked for changes ${rounds} times for the newest request, and the most rounds of a review is ${limit}`;
		return {
			reason: withEarlierReviews(reason, issue),
			budget: { kind: "change-requests", count: rounds, limit },
		};
	}
	return undefined;
}

function questionAtRunLimit(issue: IssueView, limits: Limits): QuestionToTheOwner | undefined {
	const counted = runsAtTheLimit(issue, limits);
	const budgetRun = counted?.at(-1)?.run;
	if (!counted || !budgetRun) {
		return undefined;
	}
	const limit = limits.mostRunsForOneIssue;
	const budget: QuestionBudget = { kind: "total-runs", count: counted.length, limit };
	const reason = `the newest request had ${budget.count} runs`;
	const earlyDeaths = counted.filter(diedBeforeATool);
	const last = earlyDeaths.at(-1);
	if (!last) {
		return { reason, budgetRun, budget };
	}
	const details = `limit: ${limit}; ${earlyDeaths.length} died before the first tool call; see the comment for ${last.run}`;
	return { reason: `${reason} (${details})`, budgetRun, budget };
}

function deathsInARowOf(issue: IssueView): RunMark[] {
	const runs = runsOfTheNewestRequest(issue);
	return runs.slice(runs.findLastIndex((mark) => !died(mark)) + 1);
}

export function backoffOfTheStep(steps: readonly number[], failuresInARow: number): number {
	return steps[Math.min(failuresInARow, steps.length) - 1] ?? 0;
}

const endedAfterItsLockExpired = (mark: RunMark, limits: Limits) =>
	typeof mark.endedAt === "number" && mark.endedAt - mark.lastSeen > limits.leaseMs;

function retryAllowedAt(issue: IssueView, limits: Limits): number {
	const deaths = deathsInARowOf(issue);
	const newest = deaths.at(-1);
	if (!newest || typeof newest.endedAt !== "number" || endedAfterItsLockExpired(newest, limits)) {
		return 0;
	}
	return newest.endedAt + backoffOfTheStep(limits.retryBackoffMs, deaths.length);
}

export const waitsAfterADeath = (issue: IssueView, limits: Limits, now: number) => now < retryAllowedAt(issue, limits);
