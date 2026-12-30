import { overALimitOfTheTime } from "./run-time.ts";
import { servesThePlace } from "./start.ts";
import {
	type Action,
	currentRunHeldHere,
	currentRunOf,
	type IssueView,
	type Limits,
	type LocalRun,
	type MachineView,
	OUTCOME_OF_A_DEAD_RUN,
	OUTCOME_OF_A_STOPPED_RUN,
} from "./world.ts";

type Clock = { readonly limits: Limits; readonly now: number; readonly machine: string };

const stopOrClean = (local: LocalRun): Action => ({
	kind: local.processAlive ? "stop-local" : "clean-local",
	issue: local.issue,
	run: local.run,
});

export function forLocalRun(issue: IssueView, local: LocalRun, clock: Clock): Action[] {
	const current = currentRunHeldHere(issue, local, clock.machine);
	if (!current) {
		return [stopOrClean(local)];
	}
	const onRun = { issue: issue.number, run: local.run };
	const renewNow = clock.now - current.lastSeen >= clock.limits.renewMs;
	const renew: Action[] = renewNow ? [{ kind: "renew", ...onRun }] : [];
	if (local.hasResult) {
		return issue.missesACountedComment ? renew : [{ kind: "publish", ...onRun }];
	}
	if (!local.processAlive) {
		return [{ kind: "end-run", ...onRun, outcome: OUTCOME_OF_A_DEAD_RUN }];
	}
	const overLimit = overALimitOfTheTime(local, clock.limits, clock.now);
	if (overLimit) {
		return [{ kind: "end-run", ...onRun, outcome: OUTCOME_OF_A_DEAD_RUN, overLimit }];
	}
	const push: Action[] = local.branchMoved ? [{ kind: "push", ...onRun }] : [];
	return [...renew, ...push];
}

export function forRunWithNoLocalRunHere(issue: IssueView, limits: Limits, now: number): Action[] {
	const current = currentRunOf(issue);
	if (current && now - current.lastSeen > limits.leaseMs) {
		return [{ kind: "end-run", issue: issue.number, run: current.run, outcome: OUTCOME_OF_A_DEAD_RUN }];
	}
	return [];
}

function endAsStoppedAndStopTheProcess(local: LocalRun): Action[] {
	const onRun = { issue: local.issue, run: local.run };
	const end: Action = { kind: "end-run", ...onRun, outcome: OUTCOME_OF_A_STOPPED_RUN };
	return local.processAlive ? [end, { kind: "stop-local", ...onRun }] : [end];
}

export function forIssueThatMayHaveNoRun(
	issue: IssueView,
	local: readonly LocalRun[],
	machine: MachineView,
	limits: Limits,
	now: number,
): Action[] {
	if (local.length === 0) {
		return forRunWithNoLocalRunHere(issue, limits, now);
	}
	return local.flatMap((run) =>
		currentRunHeldHere(issue, run, machine.machine) ? endAsStoppedAndStopTheProcess(run) : [stopOrClean(run)],
	);
}

export function sayTheStopOnce(issue: IssueView, machine: MachineView): Action[] {
	const notSaid = issue.stop?.said === false && !issue.missesACountedComment;
	const toSay = notSaid && currentRunOf(issue) === undefined && servesThePlace(issue, machine);
	return toSay ? [{ kind: "say-stop", issue: issue.number }] : [];
}
