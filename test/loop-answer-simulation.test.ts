import assert from "node:assert/strict";
import { test } from "node:test";
import { inputsNoRunHandled } from "../loop/start.ts";
import { endsThatAreNotOver } from "./loop-ends-invariants.ts";
import { againstItsView, type Broken, brokenInvariants } from "./loop-invariants.ts";
import { landingAgainstItsView, mergesThatTheRuleForbids } from "./loop-landing-invariants.ts";
import {
	progressAndFaults,
	progressWithoutFaults,
	quietStep,
	stepWithFaults,
	stepWithoutFaults,
} from "./loop-steps.ts";
import {
	addInput,
	type Decision,
	LIMITS,
	newWorld,
	setNeedsOwner,
	viewOf,
	type World,
	type WorldIssue,
} from "./loop-world.ts";

const SEEDS = 30;
const STEPS = 300;
const QUIET_STEPS = 400;
const ISSUES = 6;

const checksOfEachStep = (world: World, decisions: readonly Decision[]): Broken[] => [
	...brokenInvariants(world, decisions),
	...decisions.flatMap((decision) => againstItsView(decision, world.limits)),
	...decisions.flatMap(landingAgainstItsView),
	...mergesThatTheRuleForbids(world),
];

function answersLeftWaiting(world: World): Broken[] {
	const served = new Set(world.machines.flatMap((machine) => machine.places));
	return world.issues.flatMap((issue): Broken[] => {
		const view = viewOf(world, issue);
		const waits = inputsNoRunHandled(view).some((input) => input.kind === "answer");
		const stuck = issue.open && issue.needsOwner && waits && served.has(issue.place ?? "");
		return stuck
			? [["owner-not-answered", `#${issue.number} needs the owner and has an answer that no run handled`]]
			: [];
	});
}

type Tally = { answers: number; answered: number };

function simulate(world: World, faults: boolean, tally: Tally): string[] {
	world.ownerAnswers = true;
	const broken: string[] = [];
	const check = (decisions: readonly Decision[]) => {
		broken.push(...checksOfEachStep(world, decisions).map(([invariant, detail]) => `${invariant}: ${detail}`));
		tally.answered += decisions.flatMap((d) => d.actions).filter((a) => a.kind === "owner-answered").length;
		world.decisions.splice(0);
	};
	for (let step = 0; step < STEPS; step += 1) {
		if (faults) {
			check(stepWithFaults(world, progressAndFaults(world)));
		} else {
			progressWithoutFaults(world);
			check(stepWithoutFaults(world));
		}
	}
	for (let step = 0; step < QUIET_STEPS; step += 1) {
		check(quietStep(world, step));
	}
	tally.answers += world.issues.flatMap((issue) => issue.inputs).filter((input) => input.kind === "answer").length;
	const atTheEnd = [...answersLeftWaiting(world), ...endsThatAreNotOver(world)];
	return [...broken, ...atTheEnd.map(([invariant, detail]) => `${invariant}: ${detail}`)];
}

function runSeeds(make: (seed: number) => World, faults: boolean): { broken: string[]; tally: Tally } {
	const tally = { answers: 0, answered: 0 };
	const broken = Array.from({ length: SEEDS }, (_, index) =>
		simulate(make(index + 1), faults, tally).map((line) => `seed ${index + 1}: ${line}`),
	).flat();
	return { broken, tally };
}

test(`in ${SEEDS} worlds with faults where the owner answers questions, every old check holds, each removal of needs-owner has an answer in its view, and no answer is left waiting after the faults stop`, (t) => {
	const { broken, tally } = runSeeds((seed) => newWorld(seed, 1 + (seed % 3), ISSUES), true);
	t.diagnostic(JSON.stringify(tally));
	assert.deepEqual(broken.slice(0, 3), [], `${broken.length} broken`);
	assert.ok(tally.answers > 0 && tally.answered > 0, JSON.stringify(tally));
});

test(`in ${SEEDS} worlds with no faults where runs end blocked and the owner answers, every check holds and each answer starts a run`, (t) => {
	const { broken, tally } = runSeeds((seed) => newWorld(seed, 1 + (seed % 3), ISSUES), false);
	t.diagnostic(JSON.stringify(tally));
	assert.deepEqual(broken.slice(0, 3), [], `${broken.length} broken`);
	assert.ok(tally.answered > 0);
});

function runsEndThatSawTheNewestInput(world: World, issue: WorldIssue, count: number): void {
	for (let added = 0; added < count; added += 1) {
		const attempt = issue.runs.length + 1;
		issue.runs.push({
			run: `run-${issue.number}-${attempt}`,
			attempt,
			role: "builder",
			machine: "m2",
			state: "ended",
			outcome: "ready",
			sawUpTo: world.lastInputAt,
			lastSeen: world.now,
			endedAt: world.now,
		});
	}
}

function worldOfOneIssueWhereTheOwnerAnswers(): { world: World; issue: WorldIssue } {
	const world = newWorld(1, 1, 1);
	world.ownerAnswers = true;
	const [issue] = world.issues;
	assert.ok(issue);
	return { world, issue };
}

const tooManyRunsIn = (world: World) =>
	brokenInvariants(world, [])
		.filter(([invariant]) => invariant === "too-many-runs")
		.map(([, detail]) => detail);

test("in a world where the owner answers, one run more than the budget for one request is still found", () => {
	const { world, issue } = worldOfOneIssueWhereTheOwnerAnswers();
	runsEndThatSawTheNewestInput(world, issue, LIMITS.mostRunsForOneIssue);
	assert.deepEqual(tooManyRunsIn(world), []);
	runsEndThatSawTheNewestInput(world, issue, 1);
	assert.deepEqual(tooManyRunsIn(world), [`#1 has ${LIMITS.mostRunsForOneIssue + 1} runs for one request`]);
});

test("an answer gives its runs a budget of their own, also after a newer question turned the answer into a comment: the runs of the request and of the answer are counted apart, and one run more than the budget for the answer is found", () => {
	const { world, issue } = worldOfOneIssueWhereTheOwnerAnswers();
	runsEndThatSawTheNewestInput(world, issue, LIMITS.mostRunsForOneIssue);
	setNeedsOwner(issue);
	addInput(world, issue, "answer");
	runsEndThatSawTheNewestInput(world, issue, LIMITS.mostRunsForOneIssue);
	setNeedsOwner(issue);
	assert.deepEqual(
		issue.inputs.map((input) => input.kind),
		["request", "comment"],
	);
	assert.deepEqual(tooManyRunsIn(world), []);
	runsEndThatSawTheNewestInput(world, issue, 1);
	assert.deepEqual(tooManyRunsIn(world), [`#1 has ${LIMITS.mostRunsForOneIssue + 1} runs for one request`]);
});
