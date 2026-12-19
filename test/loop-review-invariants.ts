import { changesTheProjectText, mustGetAReview } from "../loop/merge-rule.ts";
import type { IssueView } from "../loop/world.ts";
import { type Broken, stopsForTheOwnerIn } from "./loop-invariants.ts";
import { fastTrackOfTheView } from "./loop-landing-invariants.ts";
import { changesTheProjectTextOfTheWorld, OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD } from "./loop-pull-world.ts";
import { type Decision, describe, type World } from "./loop-world.ts";

const isAReview = (role: string) => role === "reviewer";

const STATES_WITH_NO_REVIEW = ["conflict", "unknown"];

function whyTheReviewerStartIsWrong(issue: IssueView | undefined): string[] {
	const pull = issue?.landing?.pullRequest;
	const landing = issue?.landing;
	if (!issue || !landing || !pull) {
		return ["the view has no pull request"];
	}
	const newestBuild = issue.runs.filter((mark) => !isAReview(mark.role)).at(-1);
	const codeNeverMerges = landing.rule.merge === "owner" || pull.changesTheRule || changesTheProjectText(landing, pull);
	const checks: [boolean, string][] = [
		[!codeNeverMerges && fastTrackOfTheView(issue) !== undefined, "a fast track holds, so no review of it starts"],
		[STATES_WITH_NO_REVIEW.includes(pull.mergeState ?? ""), `GitHub reports it ${pull.mergeState}`],
		[pull.merged, "the pull request is merged"],
		[pull.reviewOnHead !== undefined, `the reviewer already reviewed the head ${pull.head}`],
		[!mustGetAReview(landing.rule, pull), "the rule wants no review of it"],
		[!landing.reviewerRuns, "no reviewer App works"],
		[pull.requiredChecks !== "passed", `the required checks of the head ${pull.head} did not pass`],
		[
			newestBuild?.state !== "ended" || !OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD.includes(newestBuild.outcome),
			"the newest build did not end ready",
		],
		[issue.runs.some((mark) => mark.state !== "ended"), "a run of the issue is current"],
		[stopsForTheOwnerIn(issue), "the issue needs the owner"],
	];
	return checks.filter(([wrong]) => wrong).map(([, why]) => why);
}

export function onlyFailedRequiredChecksAreAgainstAReviewerStart(issue: IssueView): boolean {
	const failed = issue.landing?.pullRequest?.requiredChecks === "failed";
	return failed && whyTheReviewerStartIsWrong(issue).length === 1;
}

export function reviewerStartsAgainstTheirView(decision: Decision): Broken[] {
	return decision.actions.flatMap((action): Broken[] => {
		if (action.kind !== "claim-and-start" || !action.review) {
			return [];
		}
		const issue = decision.view.find((candidate) => candidate.number === action.issue);
		const detail = `${decision.machine.machine}: ${describe([action])}`;
		return whyTheReviewerStartIsWrong(issue).map(
			(why): Broken => ["reviewer-start-against-its-view", `${detail}: ${why}`],
		);
	});
}

export function stepsOfANewHeadAgainstTheirView(decision: Decision): Broken[] {
	return decision.actions.flatMap((action): Broken[] => {
		const pull = decision.view.find((candidate) => candidate.number === action.issue)?.landing?.pullRequest;
		const detail = `${decision.machine.machine}: ${describe([action])}`;
		const forAConflict = action.kind === "claim-and-start" && action.fix?.blocker === "conflict";
		const hasOne = pull?.mergeState === "conflict" && !pull.merged;
		return forAConflict && !hasOne ? [["builder-for-a-conflict-against-its-view", detail]] : [];
	});
}

export function builderAndReviewerAtOnce(world: World): Broken[] {
	return world.issues.flatMap((issue): Broken[] => {
		const roles = new Set(issue.runs.filter((mark) => mark.state !== "ended").map((mark) => mark.role));
		return roles.size > 1 ? [["builder-and-reviewer-at-once", `#${issue.number}`]] : [];
	});
}

export const reviewsOffTheirHead = (world: World): Broken[] =>
	(world.review?.reviewsOffTheirHead.splice(0) ?? []).map((what): Broken => ["review-off-its-head", what]);

export function reviewLoopsThatDidNotEnd(world: World): Broken[] {
	const served = new Set(world.machines.flatMap((machine) => machine.places));
	return world.issues.flatMap((issue): Broken[] => {
		const { pull } = issue;
		if (!issue.open || !pull || pull.merged || issue.needsOwner || !served.has(issue.place ?? "")) {
			return [];
		}
		const reviewed = world.rule.review === "always" || (world.rule.review === "label" && pull.reviewLabel);
		const approved = pull.approvedOn === pull.head && !pull.changesRequested;
		const codeNeverMergesItsChange = pull.changesTheRule || changesTheProjectTextOfTheWorld(pull);
		const approvedAndOnlyTheOwnerMerges = approved && codeNeverMergesItsChange;
		const namedWait = world.rule.merge === "owner" || !(world.review?.reviewerRuns ?? false);
		const approvedAndGitHubHoldsIt = approved && pull.mergeState === "held";
		if (!reviewed || namedWait || approvedAndOnlyTheOwnerMerges || approvedAndGitHubHoldsIt) {
			return [];
		}
		const runs = issue.runs.map((mark) => `${mark.run}:${mark.role}:${mark.outcome}`).join(" ");
		return [["review-loop-did-not-end", `#${issue.number} #${pull.number} at ${pull.head}: ${runs}`]];
	});
}
