import { protectedGuide } from "../extension/guide-boundary.ts";
import { OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW, ROLE_THAT_CHANGES_THE_GUIDES } from "../extension/roles.ts";
import { RULE_FILE } from "../github/repository-rule.ts";
import { isAReview } from "./budget.ts";
import { inputsNoRunHandled } from "./start.ts";
import type {
	FastTrack,
	FastTrackOfALabel,
	FastTrackOfARun,
	IssueView,
	Landing,
	MergeState,
	PullRequestView,
	RepositoryRule,
} from "./world.ts";

const INPUT_THAT_ASKS_FOR_CHANGES = "review";
const STATE_OF_A_HOLD: MergeState = "held";

function fastTrackOfTheNewestBuilderRun(issue: IssueView): FastTrackOfARun | undefined {
	const newest = issue.runs.filter((mark) => !isAReview(mark)).at(-1);
	const endedReadyFast = newest?.state === "ended" && newest.outcome === OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW;
	return newest && endedReadyFast ? { source: "run", by: newest.run } : undefined;
}

export const fastTrackOf = (issue: IssueView): FastTrack | undefined =>
	issue.landing?.pullRequest?.fastTrack ?? fastTrackOfTheNewestBuilderRun(issue);

function whyTheLabelDoesNotHold(issue: IssueView, fastTrack: FastTrackOfALabel): string | undefined {
	const anInputCameAfterTheLabel = inputsNoRunHandled(issue).some((input) => input.at > fastTrack.at);
	return anInputCameAfterTheLabel ? "an input came after the label, and no run handled it" : undefined;
}

function whyTheOutcomeOfTheRunDoesNotHold(issue: IssueView, pullRequest: PullRequestView): string | undefined {
	const ofThePullRequest = `the pull request #${pullRequest.number}`;
	if (pullRequest.reviewLabel) {
		return `the label review is on ${ofThePullRequest} or on its issue`;
	}
	if (inputsNoRunHandled(issue).length > 0) {
		return "an input waits, and no run handled it";
	}
	if (pullRequest.checksOfTheHead === "no-check") {
		return `no check succeeded on the head of ${ofThePullRequest}`;
	}
	const heldAfterItsChecksPassed =
		pullRequest.mergeState === STATE_OF_A_HOLD && pullRequest.checksOfTheHead === "passed";
	return heldAfterItsChecksPassed ? `GitHub holds ${ofThePullRequest} after the checks of its head passed` : undefined;
}

function whyAFastTrackDoesNotHold(issue: IssueView): string | undefined {
	const pullRequest = issue.landing?.pullRequest;
	const fastTrack = fastTrackOf(issue);
	if (!pullRequest || !fastTrack) {
		return undefined;
	}
	if (issue.inputs.some((input) => input.kind === INPUT_THAT_ASKS_FOR_CHANGES)) {
		return `a review asked for changes on the pull request #${pullRequest.number}`;
	}
	return fastTrack.source === "label"
		? whyTheLabelDoesNotHold(issue, fastTrack)
		: whyTheOutcomeOfTheRunDoesNotHold(issue, pullRequest);
}

function fastTrackThatHolds(issue: IssueView): FastTrack | undefined {
	return whyAFastTrackDoesNotHold(issue) === undefined ? fastTrackOf(issue) : undefined;
}

export const mustGetAReview = (rule: RepositoryRule, pullRequest: PullRequestView) =>
	rule.review === "always" || (rule.review === "label" && pullRequest.reviewLabel);

export const changesTheProjectText = (landing: Landing, pullRequest: PullRequestView) =>
	pullRequest.changedPaths.some((path) => protectedGuide(landing.projectText, path));

export const isTheWorkOfAMaintainer = ({ role, runs }: IssueView) =>
	[role, ...runs.map((mark) => mark.role)].includes(ROLE_THAT_CHANGES_THE_GUIDES);

export const SCRIPT_THAT_HOLDS_THE_SECRETS_OF_BOTS = ".github/limen-wake.mjs";

export function pathsThatCodeNeverMerges(issue: IssueView, landing: Landing, pullRequest: PullRequestView): string[] {
	if (isTheWorkOfAMaintainer(issue)) {
		return [...pullRequest.changedPaths].sort();
	}
	const ofTheRule = pullRequest.changesTheRule ? [RULE_FILE] : [];
	const changed = pullRequest.changedPaths.filter(
		(path) => path === SCRIPT_THAT_HOLDS_THE_SECRETS_OF_BOTS || protectedGuide(landing.projectText, path),
	);
	return [...new Set([...ofTheRule, ...changed])].sort();
}

const codeNeverMerges = (issue: IssueView, landing: Landing, pullRequest: PullRequestView) =>
	landing.rule.merge === "owner" ||
	isTheWorkOfAMaintainer(issue) ||
	pathsThatCodeNeverMerges(issue, landing, pullRequest).length > 0;

function reviewsAllowTheMerge({ rule }: Landing, pullRequest: PullRequestView): boolean {
	const mergedWithNoReview = rule.merge === "ready" && !mustGetAReview(rule, pullRequest);
	return pullRequest.approvedOnHead || mergedWithNoReview;
}

export function fastTrackThatAllowsTheMerge(issue: IssueView): FastTrack | undefined {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || codeNeverMerges(issue, landing, pullRequest)) {
		return undefined;
	}
	return reviewsAllowTheMerge(landing, pullRequest) ? undefined : fastTrackThatHolds(issue);
}

export function ruleAllowsTheMerge(issue: IssueView): boolean {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || codeNeverMerges(issue, landing, pullRequest)) {
		return false;
	}
	return reviewsAllowTheMerge(landing, pullRequest) || fastTrackThatHolds(issue) !== undefined;
}

export function ruleAllowsTheMergeButForItsPaths(issue: IssueView): boolean {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || landing.rule.merge === "owner") {
		return false;
	}
	if (isTheWorkOfAMaintainer(issue)) {
		return pullRequest.approvedOnHead || !mustGetAReview(landing.rule, pullRequest);
	}
	return reviewsAllowTheMerge(landing, pullRequest) || ruleAllowsTheMerge(issue);
}

export function whyAFastTrackHasNoEffect(issue: IssueView): string | undefined {
	const { landing } = issue;
	const pullRequest = landing?.pullRequest;
	if (!landing || !pullRequest || pullRequest.merged || !fastTrackOf(issue)) {
		return undefined;
	}
	if (reviewsAllowTheMerge(landing, pullRequest)) {
		return undefined;
	}
	if (landing.rule.merge === "owner") {
		return "the rule of the repository has merge: owner";
	}
	if (isTheWorkOfAMaintainer(issue)) {
		return `a maintainer run worked on the pull request #${pullRequest.number}, and only the owner merges it`;
	}
	if (pullRequest.changesTheRule) {
		return `the pull request #${pullRequest.number} changes the rule file`;
	}
	return changesTheProjectText(landing, pullRequest)
		? `the pull request #${pullRequest.number} changes the project text`
		: whyAFastTrackDoesNotHold(issue);
}
