import { overALimitOfTheTime } from "../loop/run-time.ts";
import type { Action, IssueView, Limits, RunMark } from "../loop/world.ts";
import { writtenTwice } from "./loop-ends-invariants.ts";
import { type Decision, describe, viewOf, type World } from "./loop-world.ts";

export type Invariant =
	| "two-current-runs"
	| "ended-mark-changed"
	| "too-many-live-runs"
	| "action-on-closed-issue"
	| "action-on-stopped-issue"
	| "stopped-with-no-close-and-no-label"
	| "stop-said-against-its-view"
	| "too-many-runs"
	| "start-that-needs-the-owner"
	| "start-for-a-place-not-served"
	| "died-without-a-dead-process-or-an-over-lease"
	| "start-inside-the-backoff-of-a-death"
	| "start-while-paused-for-an-outage"
	| "salvage-without-the-lock"
	| "start-over-the-budget"
	| "ask-that-needs-the-owner"
	| "ask-within-the-budget"
	| "convergence"
	| "work-lost"
	| "died-without-faults"
	| "owner-asked-without-faults"
	| "input-not-handled-without-faults"
	| "merge-against-its-view"
	| "merge-by-the-rule-of-the-owner"
	| "close-of-an-unmerged-pull-request"
	| "ask-for-a-pull-request-that-only-waits"
	| "fix-run-against-its-view"
	| "ask-to-merge-by-hand-against-its-view"
	| "pull-request-that-only-the-owner-merges-is-silent"
	| "merged-a-head-nobody-approved"
	| "merged-a-change-of-the-project-text"
	| "pull-request-that-cannot-move-is-silent"
	| "pull-request-is-silent-after-a-builder-run-that-died"
	| "reviewer-start-against-its-view"
	| "builder-for-a-conflict-against-its-view"
	| "builder-and-reviewer-at-once"
	| "review-off-its-head"
	| "review-loop-did-not-end"
	| "owner-answered-without-an-answer"
	| "owner-not-answered"
	| "end-that-is-not-over"
	| "written-twice"
	| "start-that-passes-over-a-blocked-end";
export type Finding = {
	readonly invariant: Invariant;
	readonly seed: number;
	readonly step: number;
	readonly detail: string;
};
export type Broken = [Invariant, string];

const ACTIONS_ON_A_CLOSED_ISSUE: readonly Action["kind"][] = ["end-run", "stop-local", "clean-local"];
const ACTIONS_ON_AN_ISSUE_WITH_THE_LABEL_STOP: readonly Action["kind"][] = [
	"end-run",
	"stop-local",
	"clean-local",
	"say-stop",
];
const OUTCOMES_OF_NO_HANDOFF = ["died", "stopped"];
export const endedWithAHandoff = (mark: RunMark) =>
	mark.state === "ended" && !OUTCOMES_OF_NO_HANDOFF.includes(mark.outcome);

const countsAgainstItsRequest = (mark: RunMark) => mark.outcome !== "stopped";

const GIVES_A_NEW_BUDGET = ["request", "answer"];

const requestedAtIn = (issue: IssueView) =>
	issue.inputs.filter((input) => GIVES_A_NEW_BUDGET.includes(input.kind)).map((input) => input.at);

function runsByRequest(issue: IssueView, requestedAt: readonly number[]): Map<number, number> {
	const byRequest = new Map<number, number>();
	for (const mark of issue.runs.filter(countsAgainstItsRequest)) {
		const request = Math.max(Number.NEGATIVE_INFINITY, ...requestedAt.filter((at) => at <= mark.sawUpTo));
		byRequest.set(request, (byRequest.get(request) ?? 0) + 1);
	}
	return byRequest;
}

function mostRunsForOneRequestOrAnswer(world: World, issue: IssueView): number {
	const answeredAt = issue.inputs.filter((input) => world.inputsGivenAsAnAnswer.has(input.id)).map((input) => input.at);
	return Math.max(0, ...runsByRequest(issue, [...requestedAtIn(issue), ...answeredAt]).values());
}

function runsOfTheNewestRequest(issue: IssueView): number {
	const requestedAt = requestedAtIn(issue);
	const newest = Math.max(Number.NEGATIVE_INFINITY, ...requestedAt);
	return runsByRequest(issue, requestedAt).get(newest) ?? 0;
}

export function brokenInvariants(world: World, decisions: readonly Decision[]): Broken[] {
	const broken: Broken[] = world.endedMarksChanged.splice(0).map((change): Broken => ["ended-mark-changed", change]);
	broken.push(...writtenTwice(world));
	for (const issue of world.issues.map((each) => viewOf(world, each))) {
		const current = issue.runs.filter((mark) => mark.state !== "ended");
		if (current.length > 1) {
			broken.push(["two-current-runs", `#${issue.number}: ${current.map((mark) => mark.run).join(", ")}`]);
		}
		const runsForOneRequest = mostRunsForOneRequestOrAnswer(world, issue);
		if (runsForOneRequest > world.limits.mostRunsForOneIssue) {
			broken.push(["too-many-runs", `#${issue.number} has ${runsForOneRequest} runs for one request`]);
		}
	}
	for (const machine of world.machines) {
		const live = machine.localRuns.filter((run) => run.processAlive).length;
		if (live > machine.mostRunsAtOneTime) {
			broken.push(["too-many-live-runs", `${machine.machine} has ${live} live local runs`]);
		}
	}
	for (const decision of decisions) {
		const closed = new Set(decision.view.filter((issue) => !issue.open).map((issue) => issue.number));
		const wrong = decision.actions.filter(
			(action) => closed.has(action.issue) && !ACTIONS_ON_A_CLOSED_ISSUE.includes(action.kind),
		);
		if (wrong.length > 0) {
			broken.push(["action-on-closed-issue", `${decision.machine.machine}: ${describe(wrong)}`]);
		}
		const stopped = new Set(decision.view.filter((issue) => issue.open && issue.stop).map((issue) => issue.number));
		const onAStop = decision.actions.filter(
			(action) => stopped.has(action.issue) && !ACTIONS_ON_AN_ISSUE_WITH_THE_LABEL_STOP.includes(action.kind),
		);
		if (onAStop.length > 0) {
			broken.push(["action-on-stopped-issue", `${decision.machine.machine}: ${describe(onAStop)}`]);
		}
	}
	return broken;
}

function stopAgainstItsView(decision: Decision, issue: IssueView | undefined, action: Action): Invariant[] {
	const found: Invariant[] = [];
	const endsStopped = action.kind === "end-run" && action.outcome === "stopped";
	if (endsStopped && issue?.open && !issue.stop) {
		found.push("stopped-with-no-close-and-no-label");
	}
	const aRunIsCurrent = issue?.runs.some((mark) => mark.state !== "ended") === true;
	const mayBeSaid =
		issue?.open && issue.stop?.said === false && !aRunIsCurrent && decision.machine.places.includes(issue.place ?? "");
	if (action.kind === "say-stop" && !mayBeSaid) {
		found.push("stop-said-against-its-view");
	}
	return found;
}

function mayEndAsDied(decision: Decision, issue: IssueView | undefined, run: string, limits: Limits): boolean {
	const holdsTheDeadProcess = decision.machine.localRuns.some((local) => local.run === run && !local.processAlive);
	const holdsItOverALimit = decision.machine.localRuns.some(
		(local) => local.run === run && !local.hasResult && overALimitOfTheTime(local, limits, decision.now) !== undefined,
	);
	const mark = issue?.runs.find((candidate) => candidate.run === run);
	const leaseIsOver = mark !== undefined && decision.now - mark.lastSeen > limits.leaseMs;
	return holdsTheDeadProcess || holdsItOverALimit || leaseIsOver;
}

function insideTheBackoffOfADeath(issue: IssueView, limits: Limits, now: number): boolean {
	const requestedAt = issue.inputs.filter((input) => GIVES_A_NEW_BUDGET.includes(input.kind)).map((input) => input.at);
	const newestRequest = Math.max(Number.NEGATIVE_INFINITY, ...requestedAt);
	const runsOfIt = issue.runs.filter((mark) => mark.sawUpTo >= newestRequest);
	const deathsInARow = runsOfIt.length - 1 - runsOfIt.findLastIndex((mark) => mark.outcome !== "died");
	const step = limits.retryBackoffMs[Math.min(deathsInARow, limits.retryBackoffMs.length) - 1] ?? 0;
	const newest = runsOfIt.at(-1);
	const endedAt = newest?.endedAt ?? 0;
	const waitedTheLeaseAlready = newest !== undefined && endedAt - newest.lastSeen > limits.leaseMs;
	return deathsInARow > 0 && !waitedTheLeaseAlready && now - endedAt < step;
}

export const stopsForTheOwnerIn = (issue: IssueView) => issue.needsOwner;

function anAnswerWaitsIn(issue: IssueView): boolean {
	const handled = issue.runs.filter((mark) => endedWithAHandoff(mark) && mark.role !== "reviewer");
	const seen = Math.max(Number.NEGATIVE_INFINITY, ...handled.map((mark) => mark.sawUpTo));
	return issue.inputs.some((input) => input.kind === "answer" && input.at > seen);
}

const INPUTS_THAT_LIFT_A_BLOCKED_END = ["request", "answer"];

function passesOverABlockedEnd(issue: IssueView): boolean {
	const newest = issue.runs.filter((mark) => mark.state === "ended" && mark.role !== "reviewer").at(-1);
	const lifted = issue.inputs.some(
		(input) => INPUTS_THAT_LIFT_A_BLOCKED_END.includes(input.kind) && input.at > (newest?.sawUpTo ?? 0),
	);
	return newest?.outcome === "blocked" && !lifted;
}

function startAgainstItsView(decision: Decision, issue: IssueView | undefined, limits: Limits): Invariant[] {
	const broken: Invariant[] = issue && passesOverABlockedEnd(issue) ? ["start-that-passes-over-a-blocked-end"] : [];
	if (issue && stopsForTheOwnerIn(issue) && !anAnswerWaitsIn(issue)) {
		broken.push("start-that-needs-the-owner");
	}
	if (!decision.machine.places.includes(issue?.place ?? "")) {
		broken.push("start-for-a-place-not-served");
	}
	if (decision.machine.pausedForAnOutage) {
		broken.push("start-while-paused-for-an-outage");
	}
	if (issue && insideTheBackoffOfADeath(issue, limits, decision.now)) {
		broken.push("start-inside-the-backoff-of-a-death");
	}
	if (issue && runsOfTheNewestRequest(issue) >= limits.mostRunsForOneIssue) {
		broken.push("start-over-the-budget");
	}
	return broken;
}

function askAgainstItsView(issue: IssueView | undefined, atRunLimit: boolean, limits: Limits): Invariant[] {
	const stopped = issue !== undefined && stopsForTheOwnerIn(issue) && !anAnswerWaitsIn(issue);
	const broken: Invariant[] = stopped ? ["ask-that-needs-the-owner"] : [];
	const underTheRequestBudget =
		atRunLimit && issue !== undefined && runsOfTheNewestRequest(issue) < limits.mostRunsForOneIssue;
	return underTheRequestBudget ? [...broken, "ask-within-the-budget"] : broken;
}

export function againstItsView(decision: Decision, limits: Limits): Broken[] {
	const broken: Broken[] = [];
	for (const action of decision.actions) {
		const issue = decision.view.find((candidate) => candidate.number === action.issue);
		const detail = `${decision.machine.machine}: ${describe([action])}`;
		const found: Invariant[] = [];
		if (action.kind === "claim-and-start") {
			found.push(...startAgainstItsView(decision, issue, limits));
		}
		if (action.kind === "ask-owner") {
			found.push(...askAgainstItsView(issue, action.budgetRun !== undefined, limits));
		}
		const answered = action.kind === "owner-answered";
		if (answered && !(issue?.needsOwner && anAnswerWaitsIn(issue))) {
			found.push("owner-answered-without-an-answer");
		}
		found.push(...stopAgainstItsView(decision, issue, action));
		const died = action.kind === "end-run" && action.outcome === "died";
		if (died && !mayEndAsDied(decision, issue, action.run, limits)) {
			found.push("died-without-a-dead-process-or-an-over-lease");
		}
		broken.push(
			...found.map((invariant): Broken => [invariant, `${detail}${"reason" in action ? ` (${action.reason})` : ""}`]),
		);
	}
	return broken;
}
