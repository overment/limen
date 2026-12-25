import { OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW } from "../extension/roles.ts";
import { checksOf, checksOrNoCheckOf } from "../github/checks.ts";
import { deleteRunBranch, ghCommandFor, mergePullRequest, runGhCommand } from "../github/gh.ts";
import { fastLabelOf } from "../github/label-events.ts";
import { FAST_LABEL, readLabels, sameName } from "../github/names.ts";
import { readPullRequest } from "../github/pull-requests.ts";
import { backoffOfTheStep } from "../loop/budget.ts";
import { durationOf } from "../loop/run-time.ts";
import { firstLineOf } from "./exec.ts";
import { readIssueAtMerge } from "./issue-read.ts";
import { readPullForIssue } from "./pull-inputs.ts";
import { whyTheBranchWaits } from "./pull-request-facts.ts";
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

function whyNotNow(tick: TickState, action: ActionOf<"merge">): string | undefined {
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
		return `GitHub now reports ${pull} as ${now.mergeState}, so it is not merged; the next tick decides again`;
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

function waitBeforeTheNextTry(host: Host, { pullRequest, head }: ActionOf<"merge">, failed: string): string {
	const before = host.mergeFailures.get(pullRequest);
	const attempts = before?.head === head ? before.attempts + 1 : 1;
	const waitMs = backoffOfTheStep(host.limits.retryBackoffMs, attempts);
	host.mergeFailures.set(pullRequest, { head, attempts, nextTryAt: host.now() + waitMs });
	const tries = attempts === 1 ? "1 try" : `${attempts} tries in a row`;
	return `the merge of #${pullRequest} at ${short(head)} failed, ${tries}: ${failed}; code tries again after ${durationOf(waitMs)}, or when the head changes`;
}

export function merge(tick: TickState, action: ActionOf<"merge">): string {
	const { host } = tick;
	if (host.targetBranch) {
		return `Only a person may merge into the configured target ${host.targetBranch}.`;
	}
	const notNow = whyNotNow(tick, action);
	if (notNow) {
		return notNow;
	}
	const failed = mergePullRequest(host.gh, host.repository, action.pullRequest, action.head, action.method);
	if (failed !== undefined) {
		if (pullRequestAtMerge(host, action).merged) {
			return `another merge of #${action.pullRequest} came first, so nothing more is done`;
		}
		return waitBeforeTheNextTry(host, action, failed);
	}
	host.mergeFailures.delete(action.pullRequest);
	const merged = `merged the pull request #${action.pullRequest} at ${short(action.head)} ${howItMerged(action)}`;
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
