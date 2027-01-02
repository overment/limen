import { isDeepStrictEqual } from "node:util";
import { OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW } from "../extension/roles.ts";
import { checksOf, checksOrNoCheckOf } from "../github/checks.ts";
import { NO_LOCK, shaOfLock } from "../github/claim.ts";
import { deleteRunBranch, ghCommandFor, mergePullRequest, runGhCommand, updatePullBranch } from "../github/gh.ts";
import { fastLabelOf } from "../github/label-events.ts";
import { FAST_LABEL, readLabels, sameName } from "../github/names.ts";
import { readPullRequest } from "../github/pull-requests.ts";
import { backoffOfTheStep } from "../loop/budget.ts";
import { durationOf } from "../loop/run-time.ts";
import type { PullRequestView } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import { messageOf } from "./error-facts.ts";
import { firstLineOf } from "./exec.ts";
import { issueStillMatches, readIssueAtMerge } from "./issue-read.ts";
import { readPullForIssue, reviewFacts } from "./pull-inputs.ts";
import { whyTheBranchWaits } from "./pull-request-facts.ts";
import { confirmTarget } from "./target-guard.ts";
import type { ActionOf, Host, TickState } from "./tick-state.ts";

const SOURCE_THAT_IS_READ_AGAIN = "label";
const DECIDES_AGAIN = "so its pull request is not merged with no review; the next tick decides again";

function whyTheFastTrackIsOver(host: Host, action: ActionOf<"merge">, labels: readonly string[]): string | undefined {
	const { fastTrack, issue } = action;
	if (fastTrack?.source !== SOURCE_THAT_IS_READ_AGAIN) {
		return undefined;
	}
	if (!labels.some((label) => sameName(label, FAST_LABEL))) {
		return `the label ${FAST_LABEL} left the issue #${issue} after the decision, ${DECIDES_AGAIN}`;
	}
	const label = fastLabelOf(host.gh, host.repository, issue);
	if (!label.counts) {
		return `the label ${FAST_LABEL} of the issue #${issue} does not count any more: ${label.why}, ${DECIDES_AGAIN}`;
	}
	return sameName(label.by, fastTrack.by)
		? undefined
		: `${label.by} added the label ${FAST_LABEL} to the issue #${issue} again after the decision, ${DECIDES_AGAIN}`;
}

function howItMerged({ fastTrack, issue, method }: ActionOf<"merge">): string {
	if (fastTrack === undefined) {
		return `by ${method}`;
	}
	const asAFastTrack = `by ${method}, as a fast track with no review:`;
	return fastTrack.source === "label"
		? `${asAFastTrack} ${fastTrack.by} added the label ${FAST_LABEL} to the issue #${issue}`
		: `${asAFastTrack} the builder run ${fastTrack.by} ended ${OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW}`;
}

const STATE_THAT_GITHUB_MERGES = "clean";
const short = (sha: string) => sha.slice(0, 7);

function pullRequestAtMerge(host: Host, action: ActionOf<"merge">) {
	const now = readPullRequest(host.gh, host.repository, action.pullRequest);
	if (now.open && now.head !== action.head) {
		host.branchesToConfirm.add(action.pullRequest);
	}
	return now;
}

type MergeResult = { readonly line: string; readonly recomputing?: true };

function whyNotNow(tick: TickState, action: ActionOf<"merge">): string | MergeResult | undefined {
	const { host } = tick;
	const pull = `#${action.pullRequest}`;
	const now = pullRequestAtMerge(host, action);
	if (now.merged) {
		return `the pull request ${pull} is merged already, so it is not merged again`;
	}
	if (!now.open) {
		return `the pull request ${pull} is closed, so it is not merged`;
	}
	const issue = readIssueAtMerge(host, action.issue);
	if (!issue.open) {
		return `the issue #${action.issue} is closed, so its pull request ${pull} is not merged`;
	}
	const labels = readLabels(issue.labels);
	if (labels.stop || labels.needsOwner) {
		return `the issue #${action.issue} is on hold, so its pull request ${pull} is not merged`;
	}
	const fastTrackIsOver = whyTheFastTrackIsOver(host, action, issue.labels);
	if (fastTrackIsOver) {
		return fastTrackIsOver;
	}
	if (now.head !== action.head) {
		return `the head of ${pull} moved from ${short(action.head)} to ${short(now.head)} after the decision, so it is not merged; the next tick decides again`;
	}
	if (now.mergeState !== STATE_THAT_GITHUB_MERGES) {
		const line = `GitHub now reports ${pull} as ${now.mergeState}, so it is not merged; the next tick decides again`;
		return now.mergeState === "unknown" ? { line, recomputing: true } : line;
	}
	const carried = tick.read.view.landing?.pullRequest?.carriedApproval;
	if (carried) {
		const reviews = reviewFacts(host, action.issue, action.pullRequest, now.head);
		if (now.defaultBase !== carried.base || !reviews.earlierApprovals.some(({ commit }) => commit === carried.commit)) {
			host.branchesToConfirm.add(action.pullRequest);
			return `cannot confirm the base and earlier approval for ${pull}; the next tick decides again`;
		}
	}
	const readChecks = action.fastTrack ? checksOrNoCheckOf : checksOf;
	const checks = readChecks(host.gh, host.repository, now.head);
	if (checks !== "passed") {
		const why = checks === "no-check" ? "no check succeeded" : `checks ${checks}`;
		const kind = action.fastTrack ? "fast merge" : "merge";
		return `final check of ${pull} at ${short(now.head)}: ${why}; the ${kind} stops and the next tick decides again`;
	}
	return whyTheBranchWaits(host, action.issue, action.pullRequest, action.head);
}

export function waitsAfterAFailedMerge(host: Host, pullRequest: number, head: string): boolean {
	const failure = host.mergeFailures.get(pullRequest);
	if (failure === undefined) {
		return false;
	}
	if (failure.head !== head) {
		host.mergeFailures.delete(pullRequest);
		return false;
	}
	return host.now() < failure.nextTryAt;
}

function waitBeforeTheNextTry(
	host: Host,
	{ kind, pullRequest, head }: ActionOf<"merge" | "update-branch">,
	failed?: string,
): string {
	const before = host.mergeFailures.get(pullRequest);
	const attempts = before?.head === head ? before.attempts + 1 : 1;
	const waitMs = backoffOfTheStep(host.limits.retryBackoffMs, attempts);
	host.mergeFailures.set(pullRequest, { head, attempts, nextTryAt: host.now() + waitMs });
	const tries = attempts === 1 ? "1 try" : `${attempts} tries in a row`;
	const what = kind === "merge" ? "merge" : "branch update";
	const which = `${what} of #${pullRequest} at ${short(head)}`;
	const report = failed === undefined ? `requested ${which}, ${tries}` : `the ${which} failed, ${tries}: ${failed}`;
	return `${report}; code tries again after ${durationOf(waitMs)}, or when the head changes`;
}

export function updateBranch({ host, read }: TickState, action: ActionOf<"update-branch">): string {
	const { issue, pullRequest, head } = action;
	const update = `branch update of #${pullRequest} at ${short(head)}`;
	try {
		host.branchesToConfirm.add(pullRequest);
		confirmTarget(host, issue, { pullRequest, commit: head });
		const run = { issue, writer: host.markAuthor, confirmRoute: true } as const;
		const now = readPullRequest(host.gh, host.repository, pullRequest, host.targetBranch, run);
		if (!now.open || now.merged || now.head !== head || now.mergeState !== "behind" || !FULL_COMMIT.test(head)) {
			return `no ${update}: the pull request changed; the next tick decides again`;
		}
		const wait = whyTheBranchWaits(host, issue, pullRequest, head);
		if (wait) {
			return wait;
		}
		if (shaOfLock(host.locks, issue) !== NO_LOCK || !issueStillMatches(host, read)) {
			return `no ${update}: the issue changed or a run took the lock`;
		}
		host.branchesToConfirm.add(pullRequest);
		updatePullBranch(host.gh, host.repository, pullRequest, head);
		return waitBeforeTheNextTry(host, action);
	} catch (error) {
		return waitBeforeTheNextTry(host, action, messageOf(error));
	}
}

export type VerifiedLanding = {
	readonly branch: string;
	readonly base: string;
	readonly tree: string;
	readonly confirm: () => void;
	readonly mergedAt: (commit: string) => void;
};

function approvalStillMatches(expected: PullRequestView, reviews: ReturnType<typeof reviewFacts>) {
	const carried = expected.carriedApproval;
	return carried
		? reviews.earlierApprovals.some(({ commit }) => commit === carried.commit)
		: reviews.approvedOnHead === expected.approvedOnHead;
}

export function confirmBatchMember(
	{ host, read }: TickState,
	action: ActionOf<"merge">,
	verified: Pick<VerifiedLanding, "branch" | "base" | "confirm"> & { readonly tree?: string },
	resolution = false,
) {
	const { issue, head, pullRequest } = action;
	const expected = read.view.landing?.pullRequest;
	if (!expected || !issueStillMatches(host, read)) {
		throw Error(`Issue #${issue} changed after the decision`);
	}
	const reviews = reviewFacts(host, issue, pullRequest, head);
	if (
		!approvalStillMatches(expected, reviews) ||
		reviews.reviewOnHead !== expected.reviewOnHead ||
		!isDeepStrictEqual(
			[...reviews.inputs].sort((a, b) => a.at - b.at),
			read.view.inputs.filter((input) => input.kind === "review"),
		)
	) {
		throw Error(`Reviews changed on #${pullRequest}`);
	}
	const landing = {
		branch: verified.branch,
		base: verified.base,
		reviewLabel: expected.reviewLabel,
		resolution,
		rebase: action.method === "rebase",
		...(verified.tree && { tree: verified.tree }),
	};
	host.branchesToConfirm.add(pullRequest);
	const now = readPullRequest(host.gh, host.repository, pullRequest, undefined, {
		issue,
		writer: host.markAuthor,
		confirmRoute: true,
		landing,
	});
	if (now.head !== head || !now.open || now.merged || (!resolution && now.mergeState !== STATE_THAT_GITHUB_MERGES)) {
		throw Error(`Cannot confirm the verified head of #${pullRequest}`);
	}
	host.branchesToConfirm.delete(pullRequest);
	verified.confirm();
}

export function merge(tick: TickState, action: ActionOf<"merge">, verified: VerifiedLanding): MergeResult {
	const { host } = tick;
	if (host.targetBranch || host.taskOwnerId || tick.read.view.landing?.rule.merge === "owner") {
		return { line: `Only a person may merge #${action.pullRequest}.` };
	}
	const notNow = whyNotNow(tick, action);
	if (notNow) {
		return typeof notNow === "string" ? { line: notNow } : notNow;
	}
	confirmBatchMember(tick, action, verified);
	return { line: mergeConfirmed(host, action, verified) };
}

function mergeConfirmed(host: Host, action: ActionOf<"merge">, verified: VerifiedLanding): string {
	const failed = mergePullRequest(
		host.gh,
		host.repository,
		action.pullRequest,
		action.head,
		action.method,
		verified.mergedAt,
	);
	if (failed !== undefined) {
		if (pullRequestAtMerge(host, action).merged) {
			return `another merge of #${action.pullRequest} came first, so nothing more is done`;
		}
		return waitBeforeTheNextTry(host, action, failed);
	}
	host.mergeFailures.delete(action.pullRequest);
	const merged = `merged the pull request #${action.pullRequest} at ${short(action.head)} ${howItMerged(action)}`;
	const wait = whyTheBranchWaits(host, action.issue, action.pullRequest, action.head);
	if (wait) {
		return `${merged}; its branch stays: ${wait}`;
	}
	try {
		verified.confirm();
	} catch (error) {
		return `${merged}; its branch stays: ${messageOf(error)}`;
	}
	const notDeleted = deleteRunBranch(host.gh, host.repository, action.issue);
	return notDeleted === undefined ? `${merged}, and deleted its branch` : `${merged}; its branch stays: ${notDeleted}`;
}

export function closeLanded(tick: TickState, action: ActionOf<"close-landed">): string {
	const { host } = tick;
	if (host.targetBranch && !readPullForIssue(host, action.issue, action.pullRequest).merged) {
		return `Cannot confirm that #${action.pullRequest} landed on ${host.targetBranch}.`;
	}
	const command = ghCommandFor({ kind: "close-as-completed", actor: "builder", issue: action.issue }, host.repository);
	const answer = runGhCommand(host.gh, command);
	if (answer.status !== 0) {
		return `the close of #${action.issue} failed: ${firstLineOf(answer.stderr || answer.stdout)}`;
	}
	return `closed #${action.issue} as completed: its pull request #${action.pullRequest} is merged, and the issue was still open`;
}
