import { fastHeadWithItsChecks, type HeadWithItsChecks, headWithItsChecks } from "../github/checks.ts";
import { failedChecksOf } from "../github/failed-checks.ts";
import { branchName } from "../github/names.ts";
import type { PolledPullRequest } from "../github/poll.ts";
import {
	type ChangedPaths,
	changedPathsOf,
	conflictsWithTarget,
	isThePullRequestOfTheRun,
	type ListedPullRequest,
	readBranchTip,
} from "../github/pull-requests.ts";
import type { ReviewFacts } from "../github/reviews.ts";
import { backoffOfTheStep } from "../loop/budget.ts";
import {
	fastTrackThatWaitsForItsChecks,
	headIsInItsGrace,
	pullRequestThatAReviewIsDueFor,
	theGateIsClear,
	waitsForALanding,
} from "../loop/landing.ts";
import { ruleAllowsTheMergeButForItsPaths } from "../loop/merge-rule.ts";
import type { ChecksOfAFastTrack, ChecksVerdict, FailedChecks, IssueView, MergeState } from "../loop/world.ts";
import { approvalBeforeBaseMerges } from "./approval.ts";
import { secretsOfTheMachine } from "./engine.ts";
import { messageOf } from "./error-facts.ts";
import { readPullForIssue, reviewFacts } from "./pull-inputs.ts";
import type { Host } from "./tick-state.ts";

type StateOfThisTick = {
	readonly mergeState: MergeState;
	readonly requiredChecks?: ChecksVerdict | undefined;
	readonly checksOfTheHead?: ChecksOfAFastTrack;
	readonly failedChecks?: FailedChecks | undefined;
};

export type PullRequestFacts = {
	readonly number: number;
	readonly head: string;
	readonly branchTip: string | undefined;
	readonly headSeenAt: number;
	readonly labels: readonly string[];
	readonly reviews: ReviewFacts;
	readonly proof?: { base: string; approval: ReturnType<typeof approvalBeforeBaseMerges> } | undefined;
	readonly changedPaths: ChangedPaths | undefined;
	readonly merged: boolean;
	readonly checkFailure?: { readonly count: number; readonly retryAt: number } | undefined;
	readonly requiredChecksPassedOn: string | undefined;
	readonly checksPassedUnderAHoldOn: string | undefined;
	readonly headSeenInATickBefore: boolean;
	readonly failedChecks?: FailedChecks | undefined;
	readonly stateOfAWait?: StateOfAWait | undefined;
};
type StateOfAWait = { readonly state: StateOfThisTick; readonly readAt: number };
type Remembered = {
	readonly listed: PolledPullRequest | undefined;
	readonly facts: PullRequestFacts;
	readonly headContradicted?: boolean;
};
export type RememberedPullRequests = Map<number, Remembered>;
type Listed = {
	readonly listed: readonly PolledPullRequest[];
	readonly seenBeforeReview?: ReadonlyMap<number, number>;
};

function factsOf(
	host: Host,
	listed: PolledPullRequest,
	issue: number,
	before: PullRequestFacts | undefined,
	seenBeforeReview?: number,
): PullRequestFacts {
	return {
		number: listed.number,
		head: listed.head,
		branchTip: listed.branchTip,
		headSeenAt: before?.headSeenAt ?? seenBeforeReview ?? host.now(),
		labels: host.taskOwnerId ? [] : listed.labels,
		reviews: reviewFacts(host, issue, listed.number, listed.head),
		changedPaths: before?.changedPaths,
		merged: false,
		checkFailure: before?.checkFailure,
		requiredChecksPassedOn: before?.requiredChecksPassedOn,
		checksPassedUnderAHoldOn: before?.checksPassedUnderAHoldOn,
		headSeenInATickBefore: before !== undefined,
		failedChecks: before?.failedChecks,
	};
}

function factsOfAPullRequestThatLeftTheList(host: Host, remembered: RememberedPullRequests, issue: number) {
	const known = remembered.get(issue);
	if (!known || known.facts.merged) {
		return known?.facts;
	}
	const unlisted = { ...known, listed: undefined };
	remembered.set(issue, unlisted);
	if (!readPullForIssue(host, issue, known.facts.number).merged) {
		remembered.delete(issue);
		return undefined;
	}
	const facts = { ...known.facts, merged: true };
	remembered.set(issue, { ...unlisted, facts });
	return facts;
}

type FactsOfThisTick = PullRequestFacts & { readonly whyWait?: string };

type Heads = Pick<PolledPullRequest, "number" | "head" | "branch" | "branchTip">;

function whyTheHeadsDiffer({ number, head, branch, branchTip }: Heads): string {
	const why = branchTip
		? `points to ${branchTip}; waiting for the heads to match`
		: "is unavailable; check the branch and read access";
	return `pull request #${number} reports ${head}, but ${branch} ${why}`;
}

export function whyTheBranchWaits(host: Host, issue: number, pullRequest: number, head: string): string | undefined {
	const branch = branchName(issue);
	host.branchesToConfirm.add(pullRequest);
	let branchTip: string;
	try {
		branchTip = readBranchTip(host.gh, host.repository, branch);
	} catch (error) {
		return `cannot confirm ${branch} for #${pullRequest} at ${head}: ${messageOf(error)}`;
	}
	if (branchTip !== head) {
		return whyTheHeadsDiffer({ number: pullRequest, head, branch, branchTip });
	}
	host.branchesToConfirm.delete(pullRequest);
	return undefined;
}

export function pullRequestMatch(
	listed: readonly PolledPullRequest[],
	issue: number,
	writer: string,
	targetBranch?: string,
) {
	const matches = (row: ListedPullRequest) => isThePullRequestOfTheRun(row, { issue, writer });
	const conflicts = (row: ListedPullRequest) => targetBranch !== undefined && conflictsWithTarget(row, issue);
	let pull: PolledPullRequest | undefined;
	for (const each of listed) {
		if (conflicts(each) || each.conflictingRows?.some(conflicts)) {
			return { problem: `pull request #${each.number} on ${branchName(issue)} does not target ${targetBranch}` };
		}
		if (each.conflictingRows?.some(matches)) {
			return { problem: `conflicting identities for pull request #${each.number} on ${branchName(issue)}` };
		}
		if (!matches(each)) {
			continue;
		}
		if (pull) {
			return { problem: `pull requests #${pull.number} and #${each.number} both match ${pull.branch}` };
		}
		pull = each;
	}
	return { pull };
}

export function samePolledHead(
	expected: Pick<PolledPullRequest, "number" | "head" | "branchTip">,
	pull: PolledPullRequest | undefined,
): boolean {
	return pull?.number === expected.number && pull.head === expected.head && pull.branchTip === expected.branchTip;
}

export function factsNow(
	host: Host,
	context: Listed,
	remembered: RememberedPullRequests,
	issue: number,
): FactsOfThisTick | undefined {
	const { pull: listed, problem } = pullRequestMatch(context.listed, issue, host.markAuthor, host.targetBranch);
	if (problem) {
		throw new Error(problem);
	}
	if (!listed) {
		return factsOfAPullRequestThatLeftTheList(host, remembered, issue);
	}
	const confirm = host.branchesToConfirm.has(listed.number) && listed.head === listed.branchTip;
	const whyWait = confirm ? whyTheBranchWaits(host, issue, listed.number, listed.head) : undefined;
	const before = remembered.get(issue)?.listed;
	if (!samePolledHead(listed, before) || (confirm && !whyWait)) {
		remembered.delete(issue);
	}
	const known = remembered.get(issue);
	const sameChange = !host.taskOwnerId && known?.listed?.change === listed.change;
	const now = sameChange
		? { ...known.facts, headSeenInATickBefore: true }
		: factsOf(host, listed, issue, known?.facts, context.seenBeforeReview?.get(issue));
	remembered.set(issue, { ...known, listed, facts: now });
	if (listed.head !== listed.branchTip) {
		return { ...now, whyWait: whyTheHeadsDiffer(listed) };
	}
	return whyWait ? { ...now, whyWait } : now;
}

const STATES_THAT_THE_CHECKS_EXPLAIN = ["blocked", "unstable"];
const MERGE_STATE_OF_GITHUB: Readonly<Record<string, MergeState>> = {
	clean: "clean",
	dirty: "conflict",
	behind: "behind",
	unknown: "unknown",
};

function mergeStateOf(state: string, facts: PullRequestFacts): MergeState {
	if (!STATES_THAT_THE_CHECKS_EXPLAIN.includes(state)) {
		return MERGE_STATE_OF_GITHUB[state] ?? "waits";
	}
	const theChecksDoNotExplainIt = facts.requiredChecksPassedOn === facts.head;
	return theChecksDoNotExplainIt ? "held" : "waits";
}

const CHECKS_OF_A_HEAD_SEEN_IN_THIS_TICK = "pending";
const CHECKS_THAT_CODE_COULD_NOT_READ = undefined;

function failedChecksNow(
	host: Host,
	remembered: RememberedPullRequests,
	issue: number,
	{ verdict, checks }: HeadWithItsChecks<ChecksOfAFastTrack>,
): Pick<StateOfThisTick, "failedChecks"> {
	const known = remembered.get(issue);
	if (verdict !== "failed" || !known) {
		return {};
	}
	const secrets = secretsOfTheMachine(host.engine.environment);
	const readBefore = known.facts.failedChecks?.checks ?? [];
	const failedChecks = failedChecksOf({ gh: host.gh, repository: host.repository, secrets, readBefore }, checks);
	remembered.set(issue, { ...known, facts: { ...known.facts, failedChecks } });
	return { failedChecks };
}

type RequiredChecks = Pick<StateOfThisTick, "requiredChecks" | "failedChecks">;

function requiredChecksNow(host: Host, remembered: RememberedPullRequests, issue: number): RequiredChecks {
	const known = remembered.get(issue);
	if (!known) {
		return {};
	}
	const { facts } = known;
	if (facts.requiredChecksPassedOn === facts.head) {
		return { requiredChecks: "passed" };
	}
	if (facts.checkFailure && host.now() < facts.checkFailure.retryAt) {
		return { requiredChecks: CHECKS_THAT_CODE_COULD_NOT_READ };
	}
	if (!facts.headSeenInATickBefore) {
		return { requiredChecks: CHECKS_OF_A_HEAD_SEEN_IN_THIS_TICK };
	}
	let read: HeadWithItsChecks<ChecksVerdict>;
	try {
		read = headWithItsChecks(host.gh, host.repository, facts.head);
	} catch (error) {
		const count = (facts.checkFailure?.count ?? 0) + 1;
		const retryAt = host.now() + backoffOfTheStep(host.limits.retryBackoffMs, count);
		remembered.set(issue, { ...known, facts: { ...facts, checkFailure: { count, retryAt } } });
		throw error;
	}
	const passed = read.verdict === "passed" ? facts.head : undefined;
	const next = { ...facts, checkFailure: undefined, requiredChecksPassedOn: passed };
	remembered.set(issue, { ...known, facts: next });
	return { requiredChecks: read.verdict, ...failedChecksNow(host, remembered, issue, read) };
}

const CHECKS_THAT_PASSED_UNDER_A_HOLD_FIRST_IN_THIS_TICK = "pending";
const STATE_OF_A_HOLD: MergeState = "held";

function checksOfAFastTrack(
	host: Host,
	remembered: RememberedPullRequests,
	issue: number,
	mergeState: MergeState,
): StateOfThisTick {
	const known = remembered.get(issue);
	if (!known?.facts.headSeenInATickBefore) {
		return { mergeState, checksOfTheHead: CHECKS_OF_A_HEAD_SEEN_IN_THIS_TICK };
	}
	const { facts } = known;
	const read = fastHeadWithItsChecks(host.gh, host.repository, facts.head);
	const checks = read.verdict;
	const passedUnderAHold = mergeState === STATE_OF_A_HOLD && checks === "passed";
	const passedUnderAHoldInTheTickBefore = facts.checksPassedUnderAHoldOn === facts.head;
	if (passedUnderAHold !== passedUnderAHoldInTheTickBefore) {
		const checksPassedUnderAHoldOn = passedUnderAHold ? facts.head : undefined;
		remembered.set(issue, { ...known, facts: { ...facts, checksPassedUnderAHoldOn } });
	}
	const firstInThisTick = passedUnderAHold && !passedUnderAHoldInTheTickBefore;
	if (firstInThisTick) {
		return { mergeState, checksOfTheHead: CHECKS_THAT_PASSED_UNDER_A_HOLD_FIRST_IN_THIS_TICK };
	}
	const checksFailedUnderAHold = mergeState === STATE_OF_A_HOLD && checks === "failed";
	const state: StateOfThisTick = checksFailedUnderAHold
		? { mergeState: "checks-failed" }
		: { mergeState, checksOfTheHead: checks };
	return { ...state, ...failedChecksNow(host, remembered, issue, read) };
}

const STATE_OF_A_HEAD_IN_ITS_GRACE: StateOfThisTick = { mergeState: "unknown" };
const STATES_WITH_NO_READ_OF_THE_REQUIRED_CHECKS: readonly MergeState[] = ["unknown", "conflict"];

function withTheState(view: IssueView, state: StateOfThisTick): IssueView {
	const { landing } = view;
	const pullRequest = landing?.pullRequest;
	return landing && pullRequest
		? { ...view, landing: { ...landing, pullRequest: { ...pullRequest, ...state } } }
		: view;
}

function stateNow(
	host: Host,
	remembered: RememberedPullRequests,
	view: IssueView,
	mergeState: MergeState,
): StateOfThisTick {
	const issue = view.number;
	if (headIsInItsGrace(view.landing, host.now())) {
		return STATE_OF_A_HEAD_IN_ITS_GRACE;
	}
	const fast = fastTrackThatWaitsForItsChecks(withTheState(view, { mergeState }));
	if (fast) {
		return checksOfAFastTrack(host, remembered, issue, mergeState);
	}
	if (STATES_WITH_NO_READ_OF_THE_REQUIRED_CHECKS.includes(mergeState)) {
		return { mergeState };
	}
	return { mergeState, ...requiredChecksNow(host, remembered, issue) };
}

const MINUTE_MS = 60_000;
const STATE_OF_A_WAIT_FOR_A_PERSON_IS_READ_AGAIN_AFTER_MS = 4 * MINUTE_MS;

const waitsForAnApprovalOrAMergeByAPerson = (view: IssueView) =>
	waitsForALanding(view) &&
	!ruleAllowsTheMergeButForItsPaths(view) &&
	pullRequestThatAReviewIsDueFor(view) === undefined;

function nothingBlocksIt(view: IssueView, state: StateOfThisTick): boolean {
	const pullRequest = view.landing?.pullRequest;
	return pullRequest !== undefined && theGateIsClear({ ...pullRequest, ...state });
}

const waitsInTheState = (view: IssueView, state: StateOfThisTick) =>
	waitsForAnApprovalOrAMergeByAPerson(withTheState(view, state));

type GateRead =
	| { readonly view: IssueView }
	| { readonly whyWait: string }
	| { readonly facts: PullRequestFacts; readonly mergeState: MergeState };

export function readForTheGate(host: Host, remembered: RememberedPullRequests, view: IssueView): GateRead {
	const known = remembered.get(view.number);
	if (!known?.listed || headIsInItsGrace(view.landing, host.now())) {
		return { view: withTheState(view, STATE_OF_A_HEAD_IN_ITS_GRACE) };
	}
	const before = known.headContradicted ? undefined : known.facts.stateOfAWait;
	const maxAge = STATE_OF_A_WAIT_FOR_A_PERSON_IS_READ_AGAIN_AFTER_MS;
	if (before && host.now() - before.readAt < maxAge && waitsInTheState(view, before.state)) {
		return { view: withTheState(view, before.state) };
	}
	const { listed } = known;
	const now = readPullForIssue(host, view.number, listed.number);
	if (!now.open || now.merged || now.head !== listed.head) {
		remembered.set(view.number, { ...known, headContradicted: true });
		const reported = now.open && !now.merged ? now.head : "closed";
		const pull = `REST reports ${reported} for pull request #${listed.number}`;
		const poll = `the poll reports ${listed.head} on ${listed.branch}`;
		return { whyWait: `${pull}, but ${poll}; waiting for the heads to match` };
	}
	if (listed.isDraft || now.mergeState === "draft") {
		return { view: withTheState(view, { mergeState: "waits" }) };
	}
	const current = known.headContradicted ? factsOf(host, listed, view.number, undefined) : known.facts;
	const changedPaths = current.changedPaths ?? changedPathsOf(host.gh, host.repository, listed.number, now.base);
	const base = now.defaultBase;
	let proof = current.proof?.base === base ? current.proof : undefined;
	if (base && !proof && !current.reviews.approvedOnHead && current.reviews.earlierApprovals.length) {
		const approval = approvalBeforeBaseMerges(host, current.head, base, current.reviews.earlierApprovals);
		proof = { base, approval };
	}
	const facts = { ...current, changedPaths, proof };
	remembered.set(view.number, { listed, facts });
	return { facts, mergeState: mergeStateOf(now.mergeState, facts) };
}

export function viewWithChecks(
	host: Host,
	remembered: RememberedPullRequests,
	view: IssueView,
	mergeState: MergeState,
): IssueView {
	const state = stateNow(host, remembered, view, mergeState);
	const known = remembered.get(view.number);
	if (known) {
		const waits = waitsInTheState(view, state);
		const stateOfAWait = waits && nothingBlocksIt(view, state) ? { state, readAt: host.now() } : undefined;
		remembered.set(view.number, { ...known, facts: { ...known.facts, stateOfAWait } });
	}
	return withTheState(view, state);
}
