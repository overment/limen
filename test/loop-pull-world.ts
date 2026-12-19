import type {
	Action,
	ChecksOfAFastTrack,
	ChecksVerdict,
	FastTrackOfALabel,
	FastTrackOfAMerge,
	Landing,
	MergeState,
	RepositoryRule,
	ReviewOnHead,
} from "../loop/world.ts";
import {
	addInput,
	chance,
	closeIssue,
	note,
	pick,
	runsOnGitHub,
	type World,
	type WorldIssue,
	type WorldMachine,
} from "./loop-world.ts";

export type WorldPull = {
	number: number;
	head: string;
	approvedOn: string | undefined;
	changesRequested: boolean;
	approvedHeads: string[];
	reviewsByTheReviewer: Record<string, ReviewOnHead>;
	reviewLabel: boolean;
	changesTheRule: boolean;
	changedPaths: string[];
	merged: boolean;
	mergeState: MergeState;
	heads: number;
	checksReported: boolean;
	requiredChecksPassedLaterOn: string | undefined;
	fastTrack: FastTrackOfALabel | undefined;
};
export type PullTally = {
	opened: number;
	merges: number;
	staleRefused: number;
	byAPerson: number;
	landed: number;
	changeTheProjectText: number;
	fastMerges: number;
};

export const RULES: readonly RepositoryRule[] = [
	{ review: "label", merge: "owner", method: "squash" },
	{ review: "label", merge: "approved", method: "squash" },
	{ review: "label", merge: "ready", method: "merge" },
	{ review: "always", merge: "approved", method: "squash" },
	{ review: "never", merge: "ready", method: "rebase" },
	{ review: "always", merge: "ready", method: "squash" },
	{ review: "never", merge: "approved", method: "squash" },
];
const PERSON_WHO_MARKS_FAST = "octo";
const CHANCE_THAT_A_PERSON_REMOVES_THE_LABEL_FAST = 0.03;
export const PROJECT_TEXT_OF_THE_WORLD = ["AGENTS.md", "spec/vision.md"];
const CHANGES_OF_THE_PROJECT_TEXT = [
	["AGENTS.md"],
	["src/a.ts", "spec/vision.md"],
	["spec/principles.md", "spec/vision.md"],
];
const EACH_PULL_THAT_CHANGES_THE_PROJECT_TEXT = 7;
const CHANGE_OF_NO_PROJECT_TEXT = ["src/a.ts", "docs/AGENTS.md"];
const STATES_THAT_ASK_THE_OWNER: readonly MergeState[] = ["conflict", "checks-failed", "behind"];
const CHANCE_THAT_GITHUB_CLOSES_THE_ISSUE_AT_THE_MERGE = 0.9;
const CHANCE_THAT_FAILED_CHECKS_PASS_LATER = 0.5;

export const issueWithPull = (world: World, number: number) =>
	world.issues.find((issue) => issue.number === number && issue.pull !== undefined);

function needsAnApproval(rule: RepositoryRule, pull: WorldPull): boolean {
	const review = rule.review === "always" || (rule.review === "label" && pull.reviewLabel);
	return rule.merge === "approved" || review;
}

export const changesTheProjectTextOfTheWorld = (pull: WorldPull) =>
	pull.changedPaths.some((path) => PROJECT_TEXT_OF_THE_WORLD.includes(path));

export function ruleAllowsButForItsPathsInTheWorld(rule: RepositoryRule, pull: WorldPull): boolean {
	const approved = pull.approvedOn === pull.head && !pull.changesRequested;
	return rule.merge !== "owner" && (approved || !needsAnApproval(rule, pull));
}

function changedPathsOfANewPull(world: World, number: number): string[] {
	const ofThisNumber = CHANGES_OF_THE_PROJECT_TEXT[(number / EACH_PULL_THAT_CHANGES_THE_PROJECT_TEXT) % 3];
	const aPersonMayLandIt = !world.teamsRunAlone;
	if (!aPersonMayLandIt || number % EACH_PULL_THAT_CHANGES_THE_PROJECT_TEXT !== 0 || !ofThisNumber) {
		return [...CHANGE_OF_NO_PROJECT_TEXT];
	}
	world.pulls.changeTheProjectText += 1;
	return [...ofThisNumber];
}

export const cannotMove = (pull: WorldPull) => STATES_THAT_ASK_THE_OWNER.includes(pull.mergeState);

function newHead(world: World, pull: { number: number }): string {
	world.lastHead += 1;
	return `h${pull.number}-${world.lastHead}`;
}

export function openOrPushThePullRequest(world: World, issue: WorldIssue): void {
	const open = issue.pull && !issue.pull.merged ? issue.pull : undefined;
	if (open) {
		open.head = newHead(world, open);
		open.mergeState = "unknown";
		open.heads += 1;
		open.checksReported = false;
		return;
	}
	world.pulls.opened += 1;
	const number = 1000 + world.pulls.opened;
	const aPersonCanAct = !world.teamsRunAlone;
	issue.pull = {
		number,
		head: newHead(world, { number }),
		approvedOn: undefined,
		changesRequested: false,
		approvedHeads: [],
		reviewsByTheReviewer: {},
		reviewLabel: world.review ? world.review.label : aPersonCanAct && chance(world, 0.5),
		changesTheRule: aPersonCanAct && chance(world, 0.1),
		changedPaths: changedPathsOfANewPull(world, number),
		merged: false,
		mergeState: "unknown",
		heads: 1,
		checksReported: false,
		requiredChecksPassedLaterOn: undefined,
		fastTrack: world.review?.aPersonMarksEachIssueFast
			? { source: "label", by: PERSON_WHO_MARKS_FAST, at: world.lastInputAt }
			: undefined,
	};
}

export function aPersonMerges(world: World, issue: WorldIssue): void {
	if (issue.pull) {
		issue.pull.merged = true;
	}
	world.pulls.byAPerson += 1;
	closeIssue(issue);
	note(world, `a person merged the pull request of #${issue.number}`);
}

const stateThatGitHubComputes = (world: World): MergeState =>
	world.review?.gitHubHoldsEachPullRequest ? "held" : "clean";

export function githubComputesMergeStates(world: World): void {
	for (const pull of world.issues.flatMap((issue) => (issue.pull ? [issue.pull] : []))) {
		if (pull.mergeState === "unknown") {
			pull.mergeState = stateThatGitHubComputes(world);
		}
		pull.checksReported = true;
	}
}

function approve(pull: WorldPull): void {
	pull.approvedOn = pull.head;
	pull.changesRequested = false;
	pull.approvedHeads.push(pull.head);
}

function theRequiredChecksOfAQuestionPassLater(world: World): void {
	for (const issue of world.issues) {
		const { pull } = issue;
		if (issue.needsOwner && pull && !pull.merged && pull.requiredChecksPassedLaterOn !== pull.head) {
			pull.requiredChecksPassedLaterOn = pull.head;
			note(world, `the required checks of the pull request #${pull.number} passed after the question`);
		}
	}
}

export function pullRequestsMove(world: World, faults: boolean): void {
	if (world.review?.redChecksPassAfterTheQuestion === true) {
		theRequiredChecksOfAQuestionPassLater(world);
	}
	const pull = pick(
		world,
		world.issues.flatMap((issue) => (issue.open && issue.pull && !issue.pull.merged ? [issue.pull] : [])),
	);
	if (!pull) {
		return;
	}
	if (pull.mergeState === "unknown" && chance(world, 0.5)) {
		pull.mergeState = stateThatGitHubComputes(world);
	}
	pull.checksReported = true;
	if (!world.teamsRunAlone && chance(world, 0.15)) {
		approve(pull);
	}
	if (!faults) {
		return;
	}
	if (chance(world, 0.04)) {
		pull.changesRequested = true;
		aRequestForChangesOnAFastPullRequestIsAnInput(world, pull);
	}
	if (chance(world, 0.04)) {
		pushNow(world, pull);
	}
	const broken = pick(world, ["conflict", "checks-failed", "behind", "waits", "held"] as const);
	if (broken && chance(world, 0.04)) {
		pull.mergeState = broken;
	}
	theFailedChecksOfAQuestionPassLater(world);
}

function aRequestForChangesOnAFastPullRequestIsAnInput(world: World, pull: WorldPull): void {
	const issue = world.issues.find((candidate) => candidate.pull === pull);
	if (issue && (pull.fastTrack || builderRunThatEndedReadyFastLast(issue))) {
		addInput(world, issue, "review");
	}
}

export function aPersonRemovesTheLabelFastSometimes(world: World): void {
	const marked = world.issues.flatMap(({ open, pull }) => (open && pull?.fastTrack && !pull.merged ? [pull] : []));
	const pull = pick(world, marked);
	if (pull && chance(world, CHANCE_THAT_A_PERSON_REMOVES_THE_LABEL_FAST)) {
		pull.fastTrack = undefined;
		note(world, `a person removed the label fast from the issue of the pull request #${pull.number}`);
	}
}

function checksOfAFastHeadInTheWorld(world: World, pull: WorldPull): ChecksOfAFastTrack {
	if (!pull.checksReported) {
		return "pending";
	}
	return world.review?.noCheckRunsOnAHead ? "no-check" : "passed";
}

export const OUTCOME_OF_A_FAST_BUILDER_IN_THE_WORLD = "ready-fast";
export const OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD = ["ready", OUTCOME_OF_A_FAST_BUILDER_IN_THE_WORLD];
export const OUTCOME_THAT_GOES_ON_IN_THE_WORLD = "continue";
export const OUTCOMES_THAT_MOVE_THE_HEAD_OF_AN_OPEN_PULL_REQUEST_IN_THE_WORLD = [
	...OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD,
	OUTCOME_THAT_GOES_ON_IN_THE_WORLD,
];

function builderRunThatEndedReadyFastLast(issue: WorldIssue): string | undefined {
	const newest = runsOnGitHub(issue)
		.filter((mark) => mark.role !== "reviewer")
		.at(-1);
	const endedReadyFast = newest?.state === "ended" && newest.outcome === OUTCOME_OF_A_FAST_BUILDER_IN_THE_WORLD;
	return endedReadyFast ? newest.run : undefined;
}

function mergedAsAFastTrackInTheWorld(world: World, issue: WorldIssue, fastTrack?: FastTrackOfAMerge): boolean {
	const { pull } = issue;
	if (!pull || !fastTrack || pull.changesRequested) {
		return false;
	}
	const theLabelCounts = fastTrack.source === "label" && pull.fastTrack?.by === fastTrack.by;
	const itsRunEndedReadyFast = fastTrack.source === "run" && builderRunThatEndedReadyFastLast(issue) === fastTrack.by;
	const theOutcomeCounts = itsRunEndedReadyFast && !pull.reviewLabel && pull.fastTrack === undefined;
	return (theLabelCounts || theOutcomeCounts) && checksOfAFastHeadInTheWorld(world, pull) === "passed";
}

export function pullRequestsBreak(world: World, chanceOfEach: number): void {
	for (const { open, pull } of world.issues) {
		const broken = pick(world, STATES_THAT_ASK_THE_OWNER);
		if (open && pull && !pull.merged && pull.mergeState === "clean" && broken && chance(world, chanceOfEach)) {
			pull.mergeState = broken;
		}
	}
}

function theFailedChecksOfAQuestionPassLater(world: World): void {
	for (const issue of world.issues) {
		const asked = issue.needsOwner;
		if (asked && issue.pull?.mergeState === "checks-failed" && chance(world, CHANCE_THAT_FAILED_CHECKS_PASS_LATER)) {
			issue.pull.mergeState = "clean";
			note(world, `the checks of the pull request #${issue.pull.number} passed after the question`);
		}
	}
}

export function pushNow(world: World, pull: WorldPull): void {
	pull.head = newHead(world, pull);
	pull.mergeState = "unknown";
	pull.heads += 1;
	pull.checksReported = false;
	note(world, `a commit reached the pull request #${pull.number}: head ${pull.head}`);
}

export function mergeInTheWorld(world: World, machine: WorldMachine, action: Extract<Action, { kind: "merge" }>) {
	const issue = issueWithPull(world, action.issue);
	const pull = issue?.pull;
	if (!issue || !pull || pull.number !== action.pullRequest || pull.merged) {
		return;
	}
	if (!issue.open) {
		note(world, `${machine.machine} did not merge #${pull.number}: its issue #${issue.number} is closed`);
		return;
	}
	if (pull.head !== action.head) {
		world.pulls.staleRefused += 1;
		note(world, `${machine.machine} did not merge #${pull.number}: its head moved to ${pull.head}`);
		return;
	}
	if (pull.mergeState !== "clean") {
		return;
	}
	if (changesTheProjectTextOfTheWorld(pull)) {
		world.mergedTheProjectText.push(`#${pull.number} of issue #${issue.number} at ${action.head}`);
	}
	const asAFastTrack = mergedAsAFastTrackInTheWorld(world, issue, action.fastTrack);
	if (needsAnApproval(world.rule, pull) && !pull.approvedHeads.includes(action.head) && !asAFastTrack) {
		world.mergedUnapproved.push(`#${pull.number} of issue #${issue.number} at ${action.head}`);
	}
	world.pulls.fastMerges += asAFastTrack ? 1 : 0;
	pull.merged = true;
	world.pulls.merges += 1;
	note(world, `${machine.machine} merged #${pull.number} of issue #${issue.number} at ${action.head}`);
	if (issue.open && chance(world, CHANCE_THAT_GITHUB_CLOSES_THE_ISSUE_AT_THE_MERGE)) {
		closeIssue(issue);
	}
}

export function closeLandedInTheWorld(world: World, action: Extract<Action, { kind: "close-landed" }>) {
	const issue = issueWithPull(world, action.issue);
	if (issue?.open && issue.pull?.merged) {
		world.pulls.landed += 1;
		closeIssue(issue);
	}
}

function requiredChecksInTheWorld(world: World, pull: WorldPull): ChecksVerdict {
	if (!pull.checksReported) {
		return "pending";
	}
	const passedLater = pull.requiredChecksPassedLaterOn === pull.head;
	return pull.heads <= (world.review?.redHeads ?? 0) && !passedLater ? "failed" : "passed";
}

export function landingInTheWorld(world: World, issue: WorldIssue): Landing | undefined {
	const { pull } = issue;
	if (!pull) {
		return undefined;
	}
	const pullRequest = {
		number: pull.number,
		head: pull.head,
		reviewLabel: pull.reviewLabel,
		approvedOnHead: pull.approvedOn === pull.head && !pull.changesRequested,
		reviewOnHead: pull.reviewsByTheReviewer[pull.head],
		changesTheRule: pull.changesTheRule,
		changedPaths: pull.changedPaths,
		merged: pull.merged,
		mergeState: pull.mergeState,
		requiredChecks: requiredChecksInTheWorld(world, pull),
		...(pull.fastTrack ? { fastTrack: pull.fastTrack } : {}),
		...(pull.fastTrack || builderRunThatEndedReadyFastLast(issue)
			? { checksOfTheHead: checksOfAFastHeadInTheWorld(world, pull) }
			: {}),
	};
	const reviewerRuns = world.review?.reviewerRuns ?? false;
	return { rule: world.rule, projectText: PROJECT_TEXT_OF_THE_WORLD, pullRequest, reviewerRuns };
}
