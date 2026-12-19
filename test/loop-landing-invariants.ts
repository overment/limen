import type { Action, FastTrack, IssueView, MergeByHand } from "../loop/world.ts";
import { type Broken, stopsForTheOwnerIn } from "./loop-invariants.ts";
import {
	cannotMove,
	OUTCOME_OF_A_FAST_BUILDER_IN_THE_WORLD,
	OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD,
	ruleAllowsButForItsPathsInTheWorld,
} from "./loop-pull-world.ts";
import { type Decision, describe, viewOf, type World } from "./loop-world.ts";

const STATES_THAT_ASK_THE_OWNER = ["conflict", "checks-failed", "behind"];
const REASON_ABOUT_A_PULL_REQUEST = /, and the pull request #\d+ still has /;
const OUTCOMES_OF_NO_HANDOFF = ["died", "stopped"];
const INPUTS_THAT_ASK_FOR_A_RUN = ["request", "comment", "review", "answer"];

function inputThatAsksForARunWaits(issue: IssueView): boolean {
	const handled = issue.runs.filter(
		(mark) => mark.state === "ended" && !OUTCOMES_OF_NO_HANDOFF.includes(mark.outcome) && mark.role !== "reviewer",
	);
	const seen = Math.max(Number.NEGATIVE_INFINITY, ...handled.map((mark) => mark.sawUpTo));
	return issue.inputs.some((input) => input.at > seen && INPUTS_THAT_ASK_FOR_A_RUN.includes(input.kind));
}

const newestBuilderRun = (issue: IssueView) => issue.runs.filter((mark) => mark.role !== "reviewer").at(-1);

function fastTrackOfARunInTheView(issue: IssueView, anInputWaits: boolean): FastTrack | undefined {
	const pull = issue.landing?.pullRequest;
	const newest = newestBuilderRun(issue);
	const endedReadyFast = newest?.state === "ended" && newest.outcome === OUTCOME_OF_A_FAST_BUILDER_IN_THE_WORLD;
	const noCheckRan = pull?.checksOfTheHead === "no-check";
	const heldAfterItsChecksPassed = pull?.mergeState === "held" && pull.checksOfTheHead === "passed";
	const holds = endedReadyFast && !pull?.reviewLabel && !anInputWaits && !noCheckRan && !heldAfterItsChecksPassed;
	return newest && holds ? { source: "run", by: newest.run } : undefined;
}

export function fastTrackOfTheView(issue: IssueView): FastTrack | undefined {
	const ofALabel = issue.landing?.pullRequest?.fastTrack;
	const handled = issue.runs.filter(
		(mark) => mark.state === "ended" && !OUTCOMES_OF_NO_HANDOFF.includes(mark.outcome) && mark.role !== "reviewer",
	);
	const seen = Math.max(Number.NEGATIVE_INFINITY, ...handled.map((mark) => mark.sawUpTo));
	if (issue.inputs.some((input) => input.kind === "review")) {
		return undefined;
	}
	if (!ofALabel) {
		return fastTrackOfARunInTheView(
			issue,
			issue.inputs.some((input) => input.at > seen),
		);
	}
	const cameAfterTheLabel = issue.inputs.some((input) => input.at > seen && input.at > ofALabel.at);
	return cameAfterTheLabel ? undefined : ofALabel;
}

const newestBuilderRunThatWasNotStopped = (issue: IssueView) =>
	issue.runs.filter((mark) => mark.role !== "reviewer" && mark.outcome !== "stopped").at(-1);

function whyNoStepOfALandingIsDue(issue: IssueView): string | undefined {
	if (!issue.open || stopsForTheOwnerIn(issue)) {
		return "the issue is closed or needs the owner";
	}
	if (issue.runs.some((mark) => mark.state !== "ended")) {
		return "a run is current";
	}
	return inputThatAsksForARunWaits(issue) ? "a request, a review or failed checks wait for a run" : undefined;
}

function whyTheIssueIsNotAtTheGate(issue: IssueView): string | undefined {
	const newest = newestBuilderRunThatWasNotStopped(issue);
	if (newest?.state !== "ended" || !OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD.includes(newest.outcome)) {
		return "its newest run that is no review and was not stopped did not end ready";
	}
	return whyNoStepOfALandingIsDue(issue);
}

function whyTheIssueDoesNotWait(issue: IssueView): string | undefined {
	return newestBuilderRun(issue)?.outcome === "stopped"
		? "its newest builder run ended stopped, and no builder run ended ready after it"
		: whyTheIssueIsNotAtTheGate(issue);
}

function builderRunThatDiedLast(issue: IssueView): IssueView["runs"][number] | undefined {
	const newest = newestBuilderRunThatWasNotStopped(issue);
	const aRunEndedReady = issue.runs.some(
		(mark) => mark.state === "ended" && OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD.includes(mark.outcome),
	);
	const died = newest?.state === "ended" && newest.outcome === "died" && aRunEndedReady;
	return died && whyNoStepOfALandingIsDue(issue) === undefined ? newest : undefined;
}

function whyTheMergeIsWrong(issue: IssueView | undefined, action: Extract<Action, { kind: "merge" }>): string[] {
	const pull = issue?.landing?.pullRequest;
	const rule = issue?.landing?.rule;
	if (!issue || !pull || !rule) {
		return ["the view has no pull request or no rule"];
	}
	const review = rule.review === "always" || (rule.review === "label" && pull.reviewLabel);
	const fastTrack = fastTrackOfTheView(issue);
	const asAFastTrack = fastTrack !== undefined && pull.checksOfTheHead === "passed";
	const reviewsAllowIt = pull.approvedOnHead || (rule.merge === "ready" && !review);
	const named = action.fastTrack && `${action.fastTrack.source} ${action.fastTrack.by}`;
	const ofTheView = reviewsAllowIt || !fastTrack ? undefined : `${fastTrack.source} ${fastTrack.by}`;
	const namesItsFastTrack = named === ofTheView;
	const checks: [boolean, string][] = [
		[whyTheIssueDoesNotWait(issue) !== undefined, whyTheIssueDoesNotWait(issue) ?? ""],
		[!namesItsFastTrack, `the merge names the fast track of ${named}, and the view ${ofTheView}`],
		[pull.merged || pull.number !== action.pullRequest, "another or a merged pull request"],
		[rule.merge === "owner", "the rule is merge: owner"],
		[pull.changesTheRule, "it changes the rule file"],
		[pull.changedPaths.some((path) => issue.landing?.projectText.includes(path)), "it changes the project text"],
		[
			(rule.merge === "approved" || review) && !pull.approvedOnHead && !asAFastTrack,
			"it has no approval on its head, and no fast track whose checks passed",
		],
		[pull.mergeState !== "clean", `GitHub reports it ${pull.mergeState}`],
		[
			(pull.requiredChecks ?? pull.checksOfTheHead) !== "passed",
			`the checks of its head are ${pull.requiredChecks ?? pull.checksOfTheHead}`,
		],
		[action.head !== pull.head, `the head ${action.head} is not the head of the view, ${pull.head}`],
		[action.method !== rule.method, `the method ${action.method} is not the method of the rule`],
	];
	return checks.filter(([wrong]) => wrong).map(([, why]) => why);
}

const STATES_OF_A_HEAD_THAT_SETTLED = ["clean", "waits", "held"];

function whyTheFixRunIsWrong(issue: IssueView | undefined, action: Action): string[] {
	const fix = action.kind === "claim-and-start" ? action.fix : undefined;
	const pull = issue?.landing?.pullRequest;
	if (!fix) {
		return [];
	}
	if (!issue || !pull) {
		return ["the view has no pull request"];
	}
	const died = builderRunThatDiedLast(issue);
	const checks = pull.requiredChecks ?? pull.checksOfTheHead;
	const settled = STATES_OF_A_HEAD_THAT_SETTLED.includes(pull.mergeState ?? "") && checks !== "failed";
	const blockerOfTheView: Record<typeof fix.blocker, boolean> = {
		conflict: pull.mergeState === "conflict",
		"checks-failed": pull.mergeState === "checks-failed" || checks === "failed",
		behind: pull.mergeState === "behind" && checks !== "failed" && checks !== "pending",
		"run-died": died !== undefined && settled && checks !== "pending",
	};
	const atTheGate = died !== undefined || whyTheIssueIsNotAtTheGate(issue) === undefined;
	const wrong: [boolean, string][] = [
		[pull.merged || pull.number !== fix.pullRequest, "another or a merged pull request"],
		[!atTheGate, whyTheIssueIsNotAtTheGate(issue) ?? ""],
		[
			!blockerOfTheView[fix.blocker],
			`the run is for ${fix.blocker}, and the view holds ${pull.mergeState} with checks ${checks}`,
		],
	];
	return wrong.filter(([isWrong]) => isWrong).map(([, why]) => why);
}

const RULE_FILE_OF_THE_WORLD = ".github/limen.json";

function pathsOnlyTheOwnerMerges(issue: IssueView): string[] {
	const pull = issue.landing?.pullRequest;
	const ofTheRule = pull?.changesTheRule ? [RULE_FILE_OF_THE_WORLD] : [];
	const ofTheText = (pull?.changedPaths ?? []).filter((path) => issue.landing?.projectText.includes(path));
	return [...ofTheRule, ...ofTheText].sort();
}

function whyTheAskToMergeByHandIsWrong(issue: IssueView | undefined, asked: MergeByHand): string[] {
	const pull = issue?.landing?.pullRequest;
	const rule = issue?.landing?.rule;
	if (!issue || !pull || !rule) {
		return ["the view has no pull request or no rule"];
	}
	const review = rule.review === "always" || (rule.review === "label" && pull.reviewLabel);
	const paths = pathsOnlyTheOwnerMerges(issue);
	const before = issue.askedToMergeByHand;
	const askedBefore = before?.pullRequest === pull.number && before.paths.join() === paths.join();
	const answered = issue.inputs.some((input) => input.kind === "answer");
	const checks: [boolean, string][] = [
		[whyTheIssueDoesNotWait(issue) !== undefined, whyTheIssueDoesNotWait(issue) ?? ""],
		[pull.merged || pull.number !== asked.pullRequest, "another or a merged pull request"],
		[rule.merge === "owner", "the rule is merge: owner"],
		[paths.length === 0, "it changes no path that only the owner merges"],
		[
			asked.paths.join() !== paths.join(),
			`the question names ${asked.paths.join()}, and the view holds ${paths.join()}`,
		],
		[(rule.merge === "approved" || review) && !pull.approvedOnHead, "it has no approval on its head"],
		[pull.mergeState !== "clean", `GitHub reports it ${pull.mergeState}`],
		[
			review && issue.landing?.reviewerRuns === true && pull.reviewOnHead === undefined,
			"a review of its head is still due",
		],
		[askedBefore && !answered, "the newest question asked for the same paths, and nobody answered it"],
	];
	return checks.filter(([wrong]) => wrong).map(([, why]) => why);
}

export function landingAgainstItsView(decision: Decision): Broken[] {
	const broken: Broken[] = [];
	for (const action of decision.actions) {
		const issue = decision.view.find((candidate) => candidate.number === action.issue);
		const detail = `${decision.machine.machine}: ${describe([action])}`;
		const pull = issue?.landing?.pullRequest;
		if (action.kind === "merge") {
			broken.push(
				...whyTheMergeIsWrong(issue, action).map((why): Broken => ["merge-against-its-view", `${detail}: ${why}`]),
			);
		}
		if (action.kind === "merge" && issue?.landing?.rule.merge === "owner") {
			broken.push(["merge-by-the-rule-of-the-owner", detail]);
		}
		broken.push(
			...whyTheFixRunIsWrong(issue, action).map((why): Broken => ["fix-run-against-its-view", `${detail}: ${why}`]),
		);
		if (action.kind === "ask-owner" && action.mergeByHand) {
			broken.push(
				...whyTheAskToMergeByHandIsWrong(issue, action.mergeByHand).map(
					(why): Broken => ["ask-to-merge-by-hand-against-its-view", `${detail}: ${why}`],
				),
			);
		}
		if (action.kind === "close-landed" && !pull?.merged) {
			broken.push(["close-of-an-unmerged-pull-request", detail]);
		}
		const askAboutAPullRequest = action.kind === "ask-owner" && REASON_ABOUT_A_PULL_REQUEST.test(action.reason);
		const afterADeadRun = issue !== undefined && builderRunThatDiedLast(issue) !== undefined;
		const aCheckFailed = (pull?.requiredChecks ?? pull?.checksOfTheHead) === "failed";
		const blocked = afterADeadRun || aCheckFailed || STATES_THAT_ASK_THE_OWNER.includes(pull?.mergeState ?? "");
		if (askAboutAPullRequest && !blocked) {
			broken.push(["ask-for-a-pull-request-that-only-waits", `${detail}: ${pull?.mergeState}`]);
		}
	}
	return broken;
}

export const mergesThatTheRuleForbids = (world: World): Broken[] => [
	...world.mergedUnapproved.splice(0).map((merge): Broken => ["merged-a-head-nobody-approved", merge]),
	...world.mergedTheProjectText.splice(0).map((merge): Broken => ["merged-a-change-of-the-project-text", merge]),
];

export function silentPullRequests(world: World): Broken[] {
	return world.issues.flatMap((issue): Broken[] => {
		const { pull } = issue;
		const view = viewOf(world, issue);
		if (view.stop) {
			return [];
		}
		if (pull && !pull.merged && builderRunThatDiedLast(view)) {
			return [["pull-request-is-silent-after-a-builder-run-that-died", `#${issue.number}: #${pull.number}`]];
		}
		const waits = whyTheIssueDoesNotWait(view) === undefined;
		if (!pull || pull.merged || !waits || !ruleAllowsButForItsPathsInTheWorld(world.rule, pull)) {
			return [];
		}
		if (cannotMove(pull)) {
			return [["pull-request-that-cannot-move-is-silent", `#${issue.number}: #${pull.number} is ${pull.mergeState}`]];
		}
		const paths = pathsOnlyTheOwnerMerges(view);
		const asked = view.askedToMergeByHand?.paths.join() === paths.join();
		return paths.length > 0 && pull.mergeState === "clean" && !asked
			? [["pull-request-that-only-the-owner-merges-is-silent", `#${issue.number}: #${pull.number}`]]
			: [];
	});
}
