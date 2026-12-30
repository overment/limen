import { waitsAfterADeath } from "./budget.ts";
import { landingActions, withTheGraceOfANewHead } from "./landing.ts";
import { isTheWorkOfAMaintainer } from "./merge-rule.ts";
import { startOrReview } from "./review.ts";
import { anAnswerWaits, claimsWithinRoom, type StartDecision, type WantsAStart } from "./start.ts";
import { forIssueThatMayHaveNoRun, forLocalRun, forRunWithNoLocalRunHere, sayTheStopOnce } from "./stop.ts";
import { type Action, currentRunOf, type IssueView, type Limits, type MachineView } from "./world.ts";

const actionOfTheDecision = (decision: StartDecision): Action[] =>
	decision.kind === "ask-owner" || decision.kind === "update-branch" ? [decision] : [];

const inItsTurn = (issue: IssueView, start: WantsAStart): WantsAStart =>
	isTheWorkOfAMaintainer(issue) ? { ...start, afterOtherWork: true } : start;

export function decide(issues: readonly IssueView[], machine: MachineView, limits: Limits, now: number): Action[] {
	const actions: Action[] = [];
	const wantStarts: WantsAStart[] = [];
	for (const read of issues) {
		const issue = withTheGraceOfANewHead(read, now);
		const local = machine.localRuns.filter((run) => run.issue === issue.number);
		const anIssueThatWaitsOnADrainingMachine = machine.drains === true && local.length === 0;
		if (anIssueThatWaitsOnADrainingMachine) {
			continue;
		}
		if (!issue.open) {
			actions.push(...forIssueThatMayHaveNoRun(issue, local, machine, limits, now));
			continue;
		}
		if (issue.stop) {
			actions.push(...forIssueThatMayHaveNoRun(issue, local, machine, limits, now), ...sayTheStopOnce(issue, machine));
			continue;
		}
		if (local.length > 0) {
			actions.push(...local.flatMap((run) => forLocalRun(issue, run, { limits, now, machine: machine.machine })));
			continue;
		}
		const nothingStartsOrLands = currentRunOf(issue) !== undefined || issue.missesACountedComment;
		if (nothingStartsOrLands) {
			actions.push(...forRunWithNoLocalRunHere(issue, limits, now));
			continue;
		}
		const answered: Action[] = anAnswerWaits(issue) ? [{ kind: "owner-answered", issue: issue.number }] : [];
		actions.push(...landingActions(issue), ...answered);
		const decision = startOrReview(issue, machine, limits, now);
		actions.push(...actionOfTheDecision(decision));
		if (decision.kind === "wants-a-start" && !waitsAfterADeath(issue, limits, now)) {
			wantStarts.push(inItsTurn(issue, decision));
		}
	}
	const alive = machine.localRuns.filter((run) => run.processAlive).length;
	const room = machine.pausedForAnOutage || machine.drains ? 0 : Math.max(0, machine.mostRunsAtOneTime - alive);
	return [...actions, ...claimsWithinRoom(wantStarts, room)];
}
