import { questionBeforeStart, reviewerVerdictLimit, reviewsOfTheNewestRequest, withEarlierReviews } from "./budget.ts";
import {
	aStoppedBuilderRunHoldsTheLanding,
	builderRunThatDiedAndNoRunFollowed,
	builderRunWhoseTaskGoesOn,
	isAtTheGate,
	pullRequestThatAReviewIsDueFor,
	stepOfTheGate,
	theGateIsClear,
	WHAT_A_BLOCKER_IS,
	waitsForALanding,
	whyAFastTrackCannotMerge,
} from "./landing.ts";
import { mustGetAReview, pathsThatCodeNeverMerges, ruleAllowsTheMergeButForItsPaths } from "./merge-rule.ts";
import { NOTHING, type StartDecision, servesThePlace, startOrAsk } from "./start.ts";
import type {
	Blocker,
	IssueView,
	Limits,
	MachineView,
	MergeByHand,
	PullRequestView,
	QuestionToTheOwner,
	WorkOnAPullRequest,
} from "./world.ts";

const STATE_THAT_GITHUB_MERGES = "clean";
const INPUT_THAT_ANSWERS_THE_OWNER = "answer";

function theNewestQuestionAskedForIt(issue: IssueView, { pullRequest, paths }: MergeByHand): boolean {
	const asked = issue.askedToMergeByHand;
	const forTheSamePaths = asked?.pullRequest === pullRequest && asked.paths.join("\n") === paths.join("\n");
	const theOwnerAnsweredIt = issue.inputs.some((input) => input.kind === INPUT_THAT_ANSWERS_THE_OWNER);
	return forTheSamePaths && !theOwnerAnsweredIt;
}

function askToMergeByHandOnce(issue: IssueView): StartDecision {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || pullRequest.merged || !waitsForALanding(issue)) {
		return NOTHING;
	}
	const paths = pathsThatCodeNeverMerges(landing, pullRequest);
	const onlyItsPathsHoldTheMerge =
		paths.length > 0 &&
		ruleAllowsTheMergeButForItsPaths(issue) &&
		pullRequest.mergeState === STATE_THAT_GITHUB_MERGES &&
		theGateIsClear(pullRequest);
	const mergeByHand = { pullRequest: pullRequest.number, paths };
	const aReviewOfTheHeadIsStillDue = pullRequestThatAReviewIsDueFor(issue) !== undefined;
	if (!onlyItsPathsHoldTheMerge || aReviewOfTheHeadIsStillDue || theNewestQuestionAskedForIt(issue, mergeByHand)) {
		return NOTHING;
	}
	const reason = `GitHub reports the pull request #${pullRequest.number} clean and the rule of the repository allows its merge, but it changes ${paths.join(", ")}, and code never merges a change to the project text or to the rule file: the owner merges it by hand`;
	return { kind: "ask-owner", issue: issue.number, reason, mergeByHand };
}

function headStayedAfterChangesWereRequested(issue: IssueView): string | undefined {
	const pullRequest = issue.landing?.pullRequest;
	if (!issue.landing || !pullRequest || pullRequest.merged || !waitsForALanding(issue)) {
		return undefined;
	}
	const reviewed = mustGetAReview(issue.landing.rule, pullRequest);
	return reviewed && pullRequest.reviewOnHead === "changes-requested" && !pullRequest.reconsider
		? `the loop read a change request on the head of pull request #${pullRequest.number}`
		: undefined;
}

function tooManyReviews(issue: IssueView, limits: Limits): QuestionToTheOwner | undefined {
	const reviews = reviewsOfTheNewestRequest(issue);
	const limit = reviewerVerdictLimit(limits);
	if (reviews < limit) {
		return undefined;
	}
	const reason = `the newest request had ${reviews} reviews, and the most is ${limit}`;
	return {
		reason: withEarlierReviews(reason, issue),
		budget: { kind: "reviewer-verdicts", count: reviews, limit },
	};
}

type StartOfTheGate = "review" | "builder-run-after-a-stop" | Blocker;

function startThatTheGateIsDueFor(issue: IssueView, pullRequest: PullRequestView): StartOfTheGate | undefined {
	const step = stepOfTheGate(pullRequest, builderRunThatDiedAndNoRunFollowed(issue) !== undefined);
	if (step === "wait") {
		return undefined;
	}
	if (step !== "clear") {
		return step;
	}
	if (aStoppedBuilderRunHoldsTheLanding(issue)) {
		return "builder-run-after-a-stop";
	}
	return pullRequestThatAReviewIsDueFor(issue) ? "review" : undefined;
}

function questionAtTheGate(
	issue: IssueView,
	limits: Limits,
	pullRequest: PullRequestView,
	due: StartOfTheGate,
): QuestionToTheOwner | undefined {
	const question = questionBeforeStart(issue, limits);
	if (due === "review") {
		return question ?? tooManyReviews(issue, limits);
	}
	if (!question) {
		return undefined;
	}
	const blocker =
		due === "builder-run-after-a-stop"
			? `code merges no head of the pull request #${pullRequest.number} until a builder run ends ready after the run that was stopped`
			: `the pull request #${pullRequest.number} still has ${WHAT_A_BLOCKER_IS[due]}`;
	return { ...question, reason: `${question.reason}, and ${blocker}` };
}

function workOnThePullRequest(pullRequest: PullRequestView, due: StartOfTheGate): WorkOnAPullRequest {
	if (due === "review") {
		const { number, reconsider } = pullRequest;
		return { review: { pullRequest: number, ...(reconsider && { reconsider }) } };
	}
	return due === "builder-run-after-a-stop" ? {} : { fix: { pullRequest: pullRequest.number, blocker: due } };
}

function stepOrAsk(issue: IssueView, machine: MachineView, limits: Limits, now: number): StartDecision {
	const stayed = headStayedAfterChangesWereRequested(issue);
	if (stayed) {
		return { kind: "ask-owner", issue: issue.number, reason: stayed, changesRequestedOnHead: true };
	}
	const fast = whyAFastTrackCannotMerge(issue);
	if (fast) {
		return { kind: "ask-owner", issue: issue.number, ...fast };
	}
	const pullRequest = issue.landing?.pullRequest;
	if (!pullRequest || pullRequest.merged || !isAtTheGate(issue)) {
		return NOTHING;
	}
	const due = startThatTheGateIsDueFor(issue, pullRequest);
	if (!due) {
		return NOTHING;
	}
	const question = questionAtTheGate(issue, limits, pullRequest, due);
	if (question) {
		return { kind: "ask-owner", issue: issue.number, ...question };
	}
	if (!servesThePlace(issue, machine)) {
		return NOTHING;
	}
	return {
		kind: "wants-a-start",
		issue: issue.number,
		attempt: issue.runs.length + 1,
		oldestUnseen: issue.runs.at(-1)?.endedAt ?? now,
		...workOnThePullRequest(pullRequest, due),
	};
}

function goOnOrAsk(issue: IssueView, machine: MachineView, limits: Limits, now: number): StartDecision {
	const continued = builderRunWhoseTaskGoesOn(issue);
	if (!continued) {
		return NOTHING;
	}
	const question = questionBeforeStart(issue, limits);
	if (question) {
		const reason = `${question.reason}, and the task is not done: the builder run ${continued.run} ended continue`;
		return { kind: "ask-owner", issue: issue.number, ...question, reason };
	}
	if (!servesThePlace(issue, machine)) {
		return NOTHING;
	}
	const oldestUnseen = issue.runs.at(-1)?.endedAt ?? now;
	return { kind: "wants-a-start", issue: issue.number, attempt: issue.runs.length + 1, oldestUnseen };
}

export function startOrReview(issue: IssueView, machine: MachineView, limits: Limits, now: number): StartDecision {
	const decision = startOrAsk(issue, machine, limits);
	if (decision.kind !== "nothing") {
		return decision;
	}
	const next = goOnOrAsk(issue, machine, limits, now);
	if (next.kind !== "nothing") {
		return next;
	}
	const step = stepOrAsk(issue, machine, limits, now);
	return step.kind === "nothing" ? askToMergeByHandOnce(issue) : step;
}
