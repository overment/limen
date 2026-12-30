import { whatTheOutcomeDoes } from "../extension/roles.ts";
import { endedWithTheTaskOpen, handledInput, isAReview, wasStopped } from "./budget.ts";
import { fastTrackThatAllowsTheMerge, mustGetAReview, ruleAllowsTheMerge } from "./merge-rule.ts";
import { inputsNoRunHandled } from "./start.ts";
import {
	type Action,
	type Blocker,
	type IssueView,
	type Landing,
	type MergeState,
	OUTCOME_OF_A_DEAD_RUN,
	type PullRequestView,
	type QuestionToTheOwner,
	type RunMark,
} from "./world.ts";

export const GRACE_OF_A_NEW_HEAD_MS = 60_000;
type StepOfTheGate = "wait" | "clear" | "failed-outside-the-code" | Blocker;

export const WHAT_A_BLOCKER_IS: Readonly<Record<Blocker, string>> = {
	conflict: "a conflict with its base branch",
	behind: "a branch that is behind its base branch, where the rules of that branch ask for an up-to-date branch",
	"checks-failed": "checks that failed on its head commit",
	"run-died": "a head commit that no run ended ready on, because the builder run before this one died",
};

export function headIsInItsGrace(landing: Landing | undefined, now: number): boolean {
	const seenAt = landing?.pullRequest?.headSeenAt;
	return landing?.workflows === true && seenAt !== undefined && now - seenAt < GRACE_OF_A_NEW_HEAD_MS;
}

export function withTheGraceOfANewHead(issue: IssueView, now: number): IssueView {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || pullRequest.merged || !headIsInItsGrace(landing, now)) {
		return issue;
	}
	const { checksOfTheHead: _notReadYet, failedChecks: _norThese, ...rest } = pullRequest;
	const notSettled: PullRequestView = { ...rest, mergeState: "unknown", requiredChecks: "pending" };
	return { ...issue, landing: { ...landing, pullRequest: notSettled } };
}

function stepOfFailedChecks({ failedChecks }: PullRequestView, afterARunThatDied: boolean): StepOfTheGate {
	const failed = failedChecks?.checks ?? [];
	const theCodeCanBeAtFault = failed.length === 0 || failed.some((check) => !check.outsideTheCode);
	if (theCodeCanBeAtFault) {
		return "checks-failed";
	}
	if (failedChecks?.othersRun) {
		return "wait";
	}
	return afterARunThatDied ? "run-died" : "failed-outside-the-code";
}

export function stepOfTheGate(pullRequest: PullRequestView, afterARunThatDied: boolean): StepOfTheGate {
	const { mergeState } = pullRequest;
	const checks = pullRequest.requiredChecks ?? pullRequest.checksOfTheHead;
	if (mergeState === undefined || mergeState === "unknown") {
		return "wait";
	}
	if (mergeState === "conflict") {
		return "conflict";
	}
	if (mergeState === "checks-failed" || checks === "failed") {
		return stepOfFailedChecks(pullRequest, afterARunThatDied);
	}
	if (checks === undefined || checks === "pending") {
		return "wait";
	}
	if (mergeState === "behind") {
		return "behind";
	}
	return afterARunThatDied ? "run-died" : "clear";
}

export const theGateIsClear = (pullRequest: PullRequestView) => stepOfTheGate(pullRequest, false) === "clear";

const STATE_THAT_GITHUB_MERGES = "clean";
const CHECKS_THAT_A_FAST_TRACK_MERGES_ON = "passed";

const endedReady = (mark: RunMark) =>
	mark.state === "ended" && whatTheOutcomeDoes(mark.role, mark.outcome).publishesAPullRequest === true;

const foundNothingToChange = (mark: RunMark) => whatTheOutcomeDoes(mark.role, mark.outcome).closesTheTask === true;

const builderRunsOf = (issue: IssueView) =>
	issue.runs.filter((mark) => !isAReview(mark) && !foundNothingToChange(mark));

const newestBuilderRun = (issue: IssueView) => builderRunsOf(issue).at(-1);

const newestBuilderRunThatWasNotStopped = (issue: IssueView) =>
	builderRunsOf(issue)
		.filter((mark) => !wasStopped(mark))
		.at(-1);

const aRunEndedReady = (issue: IssueView) => issue.runs.some(endedReady);

const noRunIsCurrent = (issue: IssueView) => issue.open && issue.runs.every((mark) => mark.state === "ended");

const noRunIsCurrentAndNoInputWaits = (issue: IssueView) =>
	noRunIsCurrent(issue) && inputsNoRunHandled(issue).length === 0;

const noOtherStepIsDue = (issue: IssueView) => noRunIsCurrentAndNoInputWaits(issue) && !issue.needsOwner;

function newestBuilderRunEndedReady(issue: IssueView): boolean {
	const newest = newestBuilderRun(issue);
	return newest !== undefined && endedReady(newest);
}

function aRunEndedReadyAndOnlyStoppedRunsFollowed(issue: IssueView): boolean {
	const newest = newestBuilderRunThatWasNotStopped(issue);
	return newest !== undefined && endedReady(newest);
}

function newestRunDiedOnAPullRequest(issue: IssueView): RunMark | undefined {
	const newest = newestBuilderRunThatWasNotStopped(issue);
	return newest?.outcome === OUTCOME_OF_A_DEAD_RUN && aRunEndedReady(issue) ? newest : undefined;
}

export function builderRunWhoseTaskGoesOn(issue: IssueView): RunMark | undefined {
	const newestWithAHandoff = issue.runs.filter(handledInput).at(-1);
	const goesOn = newestWithAHandoff !== undefined && endedWithTheTaskOpen(newestWithAHandoff);
	return goesOn && noRunIsCurrent(issue) && !issue.needsOwner ? newestWithAHandoff : undefined;
}

export const waitsForALanding = (issue: IssueView) => newestBuilderRunEndedReady(issue) && noOtherStepIsDue(issue);

export const builderRunThatDiedAndNoRunFollowed = (issue: IssueView) =>
	noOtherStepIsDue(issue) ? newestRunDiedOnAPullRequest(issue) : undefined;

export const isAtTheGate = (issue: IssueView) =>
	(aRunEndedReadyAndOnlyStoppedRunsFollowed(issue) && noOtherStepIsDue(issue)) ||
	builderRunThatDiedAndNoRunFollowed(issue) !== undefined;

export const aStoppedBuilderRunHoldsTheLanding = (issue: IssueView) =>
	isAtTheGate(issue) && !waitsForALanding(issue) && builderRunThatDiedAndNoRunFollowed(issue) === undefined;

export function pullRequestThatAReviewIsDueFor(issue: IssueView): PullRequestView | undefined {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || pullRequest.merged || !waitsForALanding(issue)) {
		return undefined;
	}
	const wanted = mustGetAReview(landing.rule, pullRequest) && !ruleAllowsTheMerge(issue);
	const notReviewed = pullRequest.reviewOnHead === undefined && !pullRequest.carriedApproval?.byReviewer;
	const due = notReviewed || pullRequest.reconsider !== undefined;
	return wanted && landing.reviewerRuns && due ? pullRequest : undefined;
}

function theWorkOfTheIssueIsOnItsPullRequest(issue: IssueView): boolean {
	const itsNewestRunLeftAPullRequest =
		aRunEndedReadyAndOnlyStoppedRunsFollowed(issue) || newestRunDiedOnAPullRequest(issue) !== undefined;
	return itsNewestRunLeftAPullRequest && noRunIsCurrentAndNoInputWaits(issue);
}

export function landingActions(issue: IssueView): Action[] {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest) {
		return [];
	}
	const onIt = { issue: issue.number, pullRequest: pullRequest.number };
	if (pullRequest.merged) {
		return theWorkOfTheIssueIsOnItsPullRequest(issue) ? [{ kind: "close-landed", ...onIt }] : [];
	}
	const gitHubMergesIt = pullRequest.mergeState === STATE_THAT_GITHUB_MERGES && theGateIsClear(pullRequest);
	if (!waitsForALanding(issue) || !ruleAllowsTheMerge(issue) || !gitHubMergesIt) {
		return [];
	}
	const merge = { kind: "merge", ...onIt, head: pullRequest.head, method: landing.rule.method } as const;
	const fastTrack = fastTrackThatAllowsTheMerge(issue);
	if (!fastTrack) {
		return [merge];
	}
	return pullRequest.checksOfTheHead === CHECKS_THAT_A_FAST_TRACK_MERGES_ON
		? [{ ...merge, fastTrack: { source: fastTrack.source, by: fastTrack.by } }]
		: [];
}

export const readsItsPullRequest = (issue: IssueView) =>
	issue.stop === undefined && noRunIsCurrent(issue) && aRunEndedReady(issue);

export function needsTheMergeState(issue: IssueView): boolean {
	const pullRequest = issue.landing?.pullRequest;
	return pullRequest !== undefined && !pullRequest.merged && isAtTheGate(issue);
}

const STATES_WHERE_THE_CHECKS_OF_A_FAST_TRACK_DECIDE: readonly (MergeState | undefined)[] = ["clean", "held"];
const STATE_OF_A_HOLD: MergeState = "held";
const CHARACTERS_OF_A_SHORT_COMMIT = 7;
const SOURCE_WHOSE_OWNER_IS_ASKED = "label";

const short = (commit: string) => commit.slice(0, CHARACTERS_OF_A_SHORT_COMMIT);

export function fastTrackThatWaitsForItsChecks(issue: IssueView): PullRequestView | undefined {
	const pullRequest = issue.landing?.pullRequest;
	const waits = pullRequest !== undefined && !pullRequest.merged && waitsForALanding(issue);
	const itsChecksDecide = STATES_WHERE_THE_CHECKS_OF_A_FAST_TRACK_DECIDE.includes(pullRequest?.mergeState);
	return waits && itsChecksDecide && fastTrackThatAllowsTheMerge(issue) ? pullRequest : undefined;
}

export function whyAFastTrackCannotMerge(issue: IssueView): QuestionToTheOwner | undefined {
	const pullRequest = fastTrackThatWaitsForItsChecks(issue);
	const fastTrack = fastTrackThatAllowsTheMerge(issue);
	if (!pullRequest || fastTrack?.source !== SOURCE_WHOSE_OWNER_IS_ASKED) {
		return undefined;
	}
	const { by } = fastTrack;
	const { number, head, checksOfTheHead, mergeState } = pullRequest;
	if (checksOfTheHead === "no-check") {
		const reason =
			`no check succeeded on commit ${short(head)}, the head of the pull request #${number}: ` +
			`the label fast that ${by} added requires a successful check run or commit status. ` +
			"Code starts no review while the label counts";
		return { reason, fastTrackHold: "no-check" };
	}
	if (mergeState === STATE_OF_A_HOLD && checksOfTheHead === "passed") {
		const reason =
			`GitHub holds the pull request #${number}: it reports blocked or unstable, not clean, ` +
			`and each check of its head, commit ${short(head)}, passed, so the checks do not explain it ` +
			"(a rule of the branch can ask for a review, or for a check that did not run); " +
			`code does not merge it by the label fast that ${by} added, and no review of it starts while the label counts`;
		return { reason, fastTrackHold: "held" };
	}
	return undefined;
}
