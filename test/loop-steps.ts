import { NO_STOP, type Seen } from "./loop-ends-world.ts";
import {
	aPersonMerges,
	githubComputesMergeStates,
	issueWithPull,
	pullRequestsMove,
	pushNow,
} from "./loop-pull-world.ts";
import {
	addInput,
	apply,
	chance,
	closeIssue,
	type Decision,
	decideOn,
	describe,
	LIMITS,
	note,
	pick,
	type World,
	type WorldMachine,
} from "./loop-world.ts";

type Faults = {
	readonly loseOne: boolean;
	readonly applyOneTwice: boolean;
	readonly staleView: boolean;
	readonly pushBeforeTheMerge: boolean;
	readonly stopBetweenWrites: boolean;
};

const NO_FAULTS: Faults = {
	loseOne: false,
	applyOneTwice: false,
	staleView: false,
	pushBeforeTheMerge: false,
	stopBetweenWrites: false,
};
const MOST_WRITES_BEFORE_A_STOP = 4;
const KINDS_OF_INPUT = ["request", "comment", "review"] as const;
const CHANCE_THAT_A_RUN_FINISHES = 0.25;
const CHANCE_OF_AN_INPUT = 0.1;
const CHANCE_THAT_A_RUN_STALLS = 0.1;
const CHANCE_THAT_A_PERSON_CLOSES_AN_ISSUE = 0.01;
const LONGEST_STEP_WITHOUT_FAULTS_MS = LIMITS.renewMs / 2;

const CHANCE_THAT_THE_OWNER_ANSWERS = 0.2;
const CHANCE_THAT_A_PERSON_ADDS_THE_STOP_LABEL = 0.006;
const CHANCE_THAT_A_PERSON_REMOVES_THE_STOP_LABEL = 0.2;

function aPersonStopsAnIssueOrLetsItGo(world: World): void {
	const open = world.issues.filter((candidate) => candidate.open);
	const issue = open[Math.floor(world.randomOfTheStops() * open.length)];
	const chanceOfIt = world.randomOfTheStops();
	if (!world.personsStop || !issue) {
		return;
	}
	if (world.stops.has(issue.number) && chanceOfIt < CHANCE_THAT_A_PERSON_REMOVES_THE_STOP_LABEL) {
		world.stops.delete(issue.number);
		world.stopTally.removed += 1;
		note(world, `a person removed the label stop from #${issue.number}`);
		return;
	}
	if (!world.stops.has(issue.number) && chanceOfIt < CHANCE_THAT_A_PERSON_ADDS_THE_STOP_LABEL) {
		world.stops.set(issue.number, { said: false, comments: 0 });
		world.stopTally.added += 1;
		note(world, `a person added the label stop to #${issue.number}`);
	}
}

function theOwnerAnswers(world: World): void {
	const waiting = pick(
		world,
		world.issues.filter((candidate) => candidate.open && candidate.needsOwner),
	);
	if (waiting && chance(world, CHANCE_THAT_THE_OWNER_ANSWERS)) {
		addInput(world, waiting, "answer");
	}
}

const CHANCE_THAT_THE_OWNER_MERGES_BY_HAND = 0.1;

function theOwnerMergesByHand(world: World): void {
	const asked = world.issues.filter(
		({ open, needsOwner, askedToMergeByHand, pull }) =>
			open && needsOwner && askedToMergeByHand && pull?.merged === false && pull.mergeState === "clean",
	);
	const merged =
		asked.length > 0 && chance(world, CHANCE_THAT_THE_OWNER_MERGES_BY_HAND) ? pick(world, asked) : undefined;
	if (merged) {
		aPersonMerges(world, merged);
	}
}

function aPersonActs(world: World): void {
	aPersonStopsAnIssueOrLetsItGo(world);
	if (world.ownerAnswers) {
		theOwnerAnswers(world);
	}
	theOwnerMergesByHand(world);
	const issue = pick(
		world,
		world.issues.filter((candidate) => candidate.open),
	);
	if (issue && chance(world, CHANCE_OF_AN_INPUT)) {
		addInput(world, issue, pick(world, KINDS_OF_INPUT) ?? "comment");
	}
	const closing = pick(
		world,
		world.issues.filter((candidate) => candidate.open),
	);
	if (closing && chance(world, CHANCE_THAT_A_PERSON_CLOSES_AN_ISSUE)) {
		closeIssue(closing);
		note(world, `a person closed #${closing.number} as not planned`);
	}
}

function aRunFinishes(world: World): void {
	const live = world.machines.flatMap((machine) => machine.localRuns.filter((run) => run.processAlive));
	const finishing = pick(
		world,
		live.filter((run) => !run.hasResult),
	);
	if (finishing && chance(world, CHANCE_THAT_A_RUN_FINISHES)) {
		finishing.hasResult = true;
	}
}

function enginesWrite(world: World): void {
	for (const run of world.machines.flatMap((machine) => machine.localRuns)) {
		if (run.processAlive && !world.stalled.has(run.run)) {
			run.lastOutputAt = world.now;
		}
	}
}

function aRunStalls(world: World, live: readonly { readonly run: string }[]): void {
	const stalling = live[Math.floor(world.randomOfTheStalls() * live.length)];
	if (stalling && world.randomOfTheStalls() < CHANCE_THAT_A_RUN_STALLS) {
		world.stalled.add(stalling.run);
		note(world, `the engine of ${stalling.run} stalls`);
	}
}

const CHANCE_THAT_AN_OUTAGE_PAUSES_A_MACHINE = 0.005;
const CHANCE_THAT_A_PAUSE_ENDS = 0.2;

function anOutagePausesAMachineOrEnds(world: World): void {
	for (const machine of world.machines) {
		const paused = machine.pausedForAnOutage === true;
		const chanceOfAChange = paused ? CHANCE_THAT_A_PAUSE_ENDS : CHANCE_THAT_AN_OUTAGE_PAUSES_A_MACHINE;
		if (world.randomOfTheOutages() < chanceOfAChange) {
			machine.pausedForAnOutage = !paused;
			note(world, `${machine.machine} ${paused ? "starts runs again" : "is paused for an outage"}`);
		}
	}
}

export function progressAndFaults(world: World): Faults {
	aRunFinishes(world);
	anOutagePausesAMachineOrEnds(world);
	const live = world.machines.flatMap((machine) => machine.localRuns.filter((run) => run.processAlive));
	aRunStalls(world, live);
	const dying = pick(world, live);
	if (dying && chance(world, 0.05)) {
		dying.processAlive = false;
		note(world, `process of ${dying.run} died`);
	}
	const crashing = pick(world, world.machines);
	if (crashing && chance(world, 0.015)) {
		machineLosesItsLocalRuns(world, crashing);
	}
	aPersonActs(world);
	pullRequestsMove(world, true);
	world.now += chance(world, 0.03)
		? LIMITS.leaseMs + 1
		: 1 + Math.floor(world.random() * LONGEST_STEP_WITHOUT_FAULTS_MS);
	enginesWrite(world);
	return {
		loseOne: chance(world, 0.05),
		applyOneTwice: chance(world, 0.05),
		staleView: chance(world, 0.1),
		pushBeforeTheMerge: chance(world, 0.3),
		stopBetweenWrites: world.stopsCanHappen && chance(world, 0.15),
	};
}

export function progressWithoutFaults(world: World): void {
	aRunFinishes(world);
	if (!world.teamsRunAlone) {
		aPersonActs(world);
	}
	pullRequestsMove(world, false);
	world.now += 1 + Math.floor(world.random() * LONGEST_STEP_WITHOUT_FAULTS_MS);
	enginesWrite(world);
}

function machinesThatAct(world: World, staleView: boolean): WorldMachine[] {
	const first = pick(world, world.machines);
	const second = pick(
		world,
		world.machines.filter((machine) => machine !== first),
	);
	if (!first) {
		return [];
	}
	return staleView && second ? [first, second] : [first];
}

function machineLosesItsLocalRuns(world: World, machine: WorldMachine): void {
	machine.localRuns.splice(0);
	note(world, `${machine.machine} lost all local runs`);
}

type ActionOfADecision = Decision["actions"][number];

function stopBetweenTwoWrites(world: World, machine: WorldMachine, action: ActionOfADecision, seen: Seen): void {
	const stopsBefore = world.stopsBetweenWrites;
	apply(world, machine, action, { left: Math.floor(world.random() * MOST_WRITES_BEFORE_A_STOP) }, seen);
	if (world.stopsBetweenWrites > stopsBefore && chance(world, 0.5)) {
		machineLosesItsLocalRuns(world, machine);
	}
}

function applyWithFaults(world: World, machine: WorldMachine, decision: Decision, faults: Faults): void {
	const actions = [...decision.actions];
	const lost = faults.loseOne ? pick(world, actions) : undefined;
	const twice = faults.applyOneTwice ? pick(world, actions) : undefined;
	const stopped = faults.stopBetweenWrites ? pick(world, actions) : undefined;
	if (actions.length > 0) {
		note(world, `${machine.machine} decided ${describe(actions)}`);
	}
	for (const action of actions) {
		if (action === lost) {
			note(world, `lost ${describe([action])}`);
			continue;
		}
		if (action === stopped) {
			stopBetweenTwoWrites(world, machine, action, decision.locks);
			return;
		}
		apply(world, machine, action, NO_STOP(), decision.locks);
		if (action === twice) {
			apply(world, machine, action, NO_STOP(), decision.locks);
		}
	}
}

function pushUnderAMerge(world: World, decisions: readonly Decision[]): void {
	const merge = decisions.flatMap((decision) => decision.actions).find((action) => action.kind === "merge");
	const pull = merge ? issueWithPull(world, merge.issue)?.pull : undefined;
	if (pull) {
		pushNow(world, pull);
	}
}

export function stepWithFaults(world: World, faults: Faults): Decision[] {
	const acting = machinesThatAct(world, faults.staleView);
	const decisions = acting.map((machine) => decideOn(world, machine));
	if (faults.pushBeforeTheMerge) {
		pushUnderAMerge(world, decisions);
	}
	acting.forEach((machine, index) => {
		const decision = decisions[index];
		if (decision) {
			applyWithFaults(world, machine, decision, faults);
		}
	});
	return decisions;
}

export function stepWithoutFaults(world: World): Decision[] {
	return world.machines.map((machine) => {
		const decision = decideOn(world, machine);
		applyWithFaults(world, machine, decision, NO_FAULTS);
		return decision;
	});
}

export function quietStep(world: World, index: number): Decision[] {
	world.quiet = true;
	githubComputesMergeStates(world);
	for (const machine of world.machines) {
		machine.pausedForAnOutage = false;
		for (const run of machine.localRuns.filter((candidate) => candidate.processAlive)) {
			run.hasResult = true;
		}
	}
	world.now += LIMITS.renewMs / 4;
	enginesWrite(world);
	const machine = world.machines[index % world.machines.length];
	if (!machine) {
		return [];
	}
	const decision = decideOn(world, machine);
	applyWithFaults(world, machine, decision, NO_FAULTS);
	return [decision];
}
