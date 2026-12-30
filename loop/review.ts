import { questionBeforeStart, reviewerVerdictLimit, reviewsOfTheNewestRequest, withEarlierReviews } from "./budget.ts";
import { stepThatStartsNoBuilder } from "./failed-checks.ts";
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
import {
	isTheWorkOfAMaintainer,
	mustGetAReview,
	pathsThatCodeNeverMerges,
	ruleAllowsTheMergeButForItsPaths,
	SCRIPT_THAT_HOLDS_THE_SECRETS_OF_BOTS,
} from "./merge-rule.ts";
import { whyItWaits } from "./prerequisites.ts";
import { NOTHING, type StartDecision, startOrAsk, whyNoStartHere } from "./start.ts";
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

function whyAPersonMerges(issue: IssueView, paths: readonly string[]): string {
	if (isTheWorkOfAMaintainer(issue)) {
		return "and code never merges the work of a maintainer";
	}
	return paths.includes(SCRIPT_THAT_HOLDS_THE_SECRETS_OF_BOTS)
		? "and code never merges a change to the script that holds the secrets of bots"
		: "and code never merges a change to the project text or to the rule file";
}

function askToMergeByHandOnce(issue: IssueView): StartDecision {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || pullRequest.merged || !waitsForALanding(issue)) {
		return NOTHING;
	}
	const paths = pathsThatCodeNeverMerges(issue, landing, pullRequest);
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
	const whyByHand = whyAPersonMerges(issue, paths);
	const reason = `GitHub reports the pull request #${pullRequest.number} clean and the rule of the repository allows its merge, but it changes ${paths.join(", ")}, ${whyByHand}: the owner merges it by hand`;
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
	const noBlockerForABuilder = step === "clear" || step === "failed-outside-the-code";
	if (!noBlockerForABuilder) {
		return step;
	}
	if (aStoppedBuilderRunHoldsTheLanding(issue)) {
		return "builder-run-after-a-stop";
	}
	return step === "clear" && pullRequestThatAReviewIsDueFor(issue) ? "review" : undefined;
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
	const failed = stepThatStartsNoBuilder(issue, pullRequest);
	if (failed) {
		return failed === "wait" ? NOTHING : { kind: "ask-owner", issue: issue.number, ...failed };
	}
	const due = startThatTheGateIsDueFor(issue, pullRequest);
	if (!due) {
		return NOTHING;
	}
	if (due === "behind") {
		return { kind: "update-branch", issue: issue.number, pullRequest: pullRequest.number, head: pullRequest.head };
	}
	const question = questionAtTheGate(issue, limits, pullRequest, due);
	if (question) {
		return { kind: "ask-owner", issue: issue.number, ...question };
	}
	const notHere = whyNoStartHere(issue, machine);
	if (notHere) {
		return notHere;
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
		const reason = `${question.reason}, and the task is not done: the builder run ${continued.run} ended ${continued.outcome}`;
		return { kind: "ask-owner", issue: issue.number, ...question, reason };
	}
	const notHere = whyNoStartHere(issue, machine);
	if (notHere) {
		return notHere;
	}
	const oldestUnseen = issue.runs.at(-1)?.endedAt ?? now;
	return { kind: "wants-a-start", issue: issue.number, attempt: issue.runs.length + 1, oldestUnseen };
}

export function startWithNoPrerequisite(
	issue: IssueView,
	machine: MachineView,
	limits: Limits,
	now: number,
): StartDecision {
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

export function startOrReview(issue: IssueView, machine: MachineView, limits: Limits, now: number): StartDecision {
	const decision = startWithNoPrerequisite(issue, machine, limits, now);
	return decision.kind === "wants-a-start" || decision.kind === "update-branch"
		? (whyItWaits(issue) ?? decision)
		: decision;
}
