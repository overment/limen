import assert from "node:assert/strict";
import { test } from "node:test";
import { inputsNoRunHandled } from "../loop/start.ts";
import { endsThatAreNotOver } from "./loop-ends-invariants.ts";
import { againstItsView, brokenInvariants, type Finding, type Invariant } from "./loop-invariants.ts";
import { landingAgainstItsView, mergesThatTheRuleForbids, silentPullRequests } from "./loop-landing-invariants.ts";
import type { PullTally } from "./loop-pull-world.ts";
import { pullRequestsBreak } from "./loop-pull-world.ts";
import {
	progressAndFaults,
	progressWithoutFaults,
	quietStep,
	stepWithFaults,
	stepWithoutFaults,
} from "./loop-steps.ts";
import {
	type Decision,
	describe,
	LIMITS,
	newWorld,
	runsOnGitHub,
	viewOf,
	type World,
	type WorldIssue,
} from "./loop-world.ts";

const SEEDS = 200;
const SEEDS_WHERE_PULL_REQUESTS_BREAK_OFTEN = 200;
const CHANCE_THAT_A_PULL_REQUEST_BREAKS_IN_A_STEP = 0.6;
const STEPS_WITH_FAULTS = 300;
const QUIET_STEPS = 400;
const ISSUES = 6;
const SEEDS_WITHOUT_FAULTS = 100;
const STEPS_WITHOUT_FAULTS = 300;
const servedOpenIssues = (world: World) => {
	const served = new Set(world.machines.flatMap((machine) => machine.places));
	return world.issues.filter((issue) => issue.open && served.has(issue.place ?? ""));
};

const isStoppedByTheLabel = (world: World, issue: WorldIssue) => issue.open && world.stops.has(issue.number);

function stopsThatDoNotWaitAsNamed(world: World): string[] {
	const problems: string[] = [];
	for (const issue of servedOpenIssues(world).filter((each) => isStoppedByTheLabel(world, each))) {
		for (const mark of runsOnGitHub(issue).filter((candidate) => candidate.state !== "ended")) {
			problems.push(`#${issue.number} has the label stop and still has ${mark.run} ${mark.state} on ${mark.machine}`);
		}
		if (world.stops.get(issue.number)?.said !== true) {
			problems.push(`#${issue.number} has the label stop and no comment says so`);
		}
	}
	return problems;
}

function notConverged(world: World): string[] {
	const problems: string[] = stopsThatDoNotWaitAsNamed(world);
	for (const issue of servedOpenIssues(world).filter((each) => !isStoppedByTheLabel(world, each))) {
		const waiting = inputsNoRunHandled(viewOf(world, issue));
		if (!issue.needsOwner && waiting.length > 0) {
			const runs = issue.runs.map((mark) => `${mark.run}:${mark.state}:${mark.outcome}:${mark.machine}`).join(" ");
			problems.push(`#${issue.number} waits for a run with ${waiting.length} unseen inputs; runs: ${runs || "none"}`);
		}
	}
	for (const issue of world.issues.filter((candidate) => !candidate.open)) {
		for (const mark of runsOnGitHub(issue).filter((candidate) => candidate.state !== "ended")) {
			problems.push(`closed #${issue.number} still has ${mark.run} ${mark.state} on ${mark.machine}`);
		}
	}
	for (const machine of world.machines) {
		for (const local of machine.localRuns) {
			const issue = world.issues.find((candidate) => candidate.number === local.issue);
			const mark = issue && runsOnGitHub(issue).find((candidate) => candidate.run === local.run);
			if (!issue?.open || mark?.state !== "claimed" || isStoppedByTheLabel(world, issue)) {
				problems.push(`${machine.machine} still holds ${local.run}`);
			}
		}
	}
	return problems;
}

const HANDOFF_OUTCOMES_THAT_HANDLED_NO_INPUT = ["died", "stopped"];

const handledUpTo = (issue: WorldIssue) =>
	Math.max(
		Number.NEGATIVE_INFINITY,
		...issue.runs
			.filter((mark) => mark.state === "ended" && !HANDOFF_OUTCOMES_THAT_HANDLED_NO_INPUT.includes(mark.outcome))
			.map((mark) => mark.sawUpTo),
	);
const inputsNoHandoffHandled = (issue: WorldIssue) => issue.inputs.filter((input) => input.at > handledUpTo(issue));
const runsOf = (issue: WorldIssue) =>
	issue.runs.map((mark) => `${mark.run}:${mark.state}:${mark.outcome}:${mark.sawUpTo}`).join(" ") || "none";

function lostWork(world: World): string[] {
	const problems: string[] = [];
	for (const issue of servedOpenIssues(world)) {
		const lost = inputsNoHandoffHandled(issue);
		if (lost.length > 0 && !issue.needsOwner && !isStoppedByTheLabel(world, issue)) {
			problems.push(`#${issue.number}: ${lost.length} inputs no finished run handled; runs: ${runsOf(issue)}`);
		}
	}
	return problems;
}

function notHandledWithoutFaults(world: World): string[] {
	const problems: string[] = [];
	for (const issue of servedOpenIssues(world)) {
		const waiting = inputsNoHandoffHandled(issue);
		const blockedByAHandoff = issue.needsOwner && issue.runs.at(-1)?.outcome === "blocked";
		if (waiting.length > 0 && !blockedByAHandoff && !isStoppedByTheLabel(world, issue)) {
			problems.push(`#${issue.number}: ${waiting.length} inputs no handoff handled; runs: ${runsOf(issue)}`);
		}
	}
	return problems;
}

type Fenced = { readonly seed: number; readonly run: string; readonly machine: string };
type Simulation = {
	readonly findings: Finding[];
	readonly handoffsFenced: readonly Fenced[];
	readonly merge: string;
	readonly pulls: PullTally;
	readonly endsOverALimit: number;
	readonly salvages: number;
};

const checksOfEachStep = (world: World, decisions: readonly Decision[]) => [
	...brokenInvariants(world, decisions),
	...decisions.flatMap((decision) => againstItsView(decision, LIMITS)),
	...decisions.flatMap(landingAgainstItsView),
	...mergesThatTheRuleForbids(world),
];

const tallyOfNoWorld = () => ({
	fixSteps: { starts: 0, asksAfterTheRunsOfTheRequest: 0 },
	stopLabels: { added: 0, removed: 0, runsStopped: 0, saidWithNoRun: 0, saidTwice: 0, leftOn: 0 },
	mergeByHandSteps: { asks: 0, fixStartsWhileTheOwnerIsAsked: 0, startsWhileTheOwnerIsAsked: 0 },
	stopsBefore: new Map<string, number>(),
	pausesForAnOutage: { decisions: 0, endsAndPublications: 0 },
});
type Tally = ReturnType<typeof tallyOfNoWorld>;

const AFTER_THE_RUNS_OF_THE_REQUEST = /, and the pull request #\d+ still has /;

function countTheFixSteps({ fixSteps }: Tally, decisions: readonly Decision[]): void {
	for (const action of decisions.flatMap((decision) => decision.actions)) {
		fixSteps.starts += action.kind === "claim-and-start" && action.fix ? 1 : 0;
		const asks = action.kind === "ask-owner" && AFTER_THE_RUNS_OF_THE_REQUEST.test(action.reason);
		fixSteps.asksAfterTheRunsOfTheRequest += asks ? 1 : 0;
	}
}

function countTheStopLabels({ stopLabels }: Tally, world: World): void {
	const { added, removed, runsStopped, saidWithNoRun, saidTwice } = world.stopTally;
	stopLabels.added += added;
	stopLabels.removed += removed;
	stopLabels.runsStopped += runsStopped;
	stopLabels.saidWithNoRun += saidWithNoRun;
	stopLabels.saidTwice += saidTwice;
	stopLabels.leftOn += world.issues.filter((issue) => isStoppedByTheLabel(world, issue)).length;
}

function countTheStepsOfAMergeByHand({ mergeByHandSteps }: Tally, decisions: readonly Decision[]): void {
	for (const { view, actions } of decisions) {
		for (const action of actions) {
			const issue = view.find((candidate) => candidate.number === action.issue);
			const asked = issue?.needsOwner === true && issue.askedToMergeByHand !== undefined;
			const starts = asked && action.kind === "claim-and-start";
			mergeByHandSteps.asks += action.kind === "ask-owner" && action.mergeByHand ? 1 : 0;
			mergeByHandSteps.startsWhileTheOwnerIsAsked += starts ? 1 : 0;
			mergeByHandSteps.fixStartsWhileTheOwnerIsAsked += starts && action.fix ? 1 : 0;
		}
	}
}

function countTheStopsBeforeAWrite({ stopsBefore }: Tally, world: World): void {
	for (const [kind, count] of world.stoppedBefore) {
		stopsBefore.set(kind, (stopsBefore.get(kind) ?? 0) + count);
	}
}

const ENDS_OF_A_LOCAL_RUN = ["end-run", "publish"];

function countThePausesForAnOutage({ pausesForAnOutage }: Tally, decisions: readonly Decision[]): void {
	for (const { machine, actions } of decisions.filter((decision) => decision.machine.pausedForAnOutage)) {
		pausesForAnOutage.decisions += 1;
		const ofItsLocalRuns = actions.filter(
			(action) =>
				ENDS_OF_A_LOCAL_RUN.includes(action.kind) && machine.localRuns.some((run) => run.issue === action.issue),
		);
		pausesForAnOutage.endsAndPublications += ofItsLocalRuns.length;
	}
}

function simulate(seed: number, tally: Tally, chanceThatAPullRequestBreaksInAStep: number): Simulation {
	const world = newWorld(seed, 1 + (seed % 3), ISSUES);
	world.personsStop = true;
	const findings: Finding[] = [];
	const found = (invariant: Invariant, step: number, detail: string) =>
		findings.push({ invariant, seed, step, detail: `${detail}\n${world.trace.join("\n")}` });
	for (let index = 0; index < STEPS_WITH_FAULTS; index += 1) {
		pullRequestsBreak(world, chanceThatAPullRequestBreaksInAStep);
		const decisions = stepWithFaults(world, progressAndFaults(world));
		countTheFixSteps(tally, decisions);
		countTheStepsOfAMergeByHand(tally, decisions);
		countThePausesForAnOutage(tally, decisions);
		for (const [invariant, detail] of checksOfEachStep(world, decisions)) {
			found(invariant, index, detail);
		}
		world.decisions.splice(0);
	}
	for (let index = 0; index < QUIET_STEPS; index += 1) {
		for (const [invariant, detail] of checksOfEachStep(world, quietStep(world, index))) {
			found(invariant, STEPS_WITH_FAULTS + index, detail);
		}
		world.decisions.splice(0);
	}
	for (const problem of notConverged(world)) {
		found("convergence", STEPS_WITH_FAULTS + QUIET_STEPS, problem);
	}
	for (const problem of lostWork(world)) {
		found("work-lost", STEPS_WITH_FAULTS + QUIET_STEPS, problem);
	}
	for (const [invariant, detail] of [...silentPullRequests(world), ...endsThatAreNotOver(world)]) {
		found(invariant, STEPS_WITH_FAULTS + QUIET_STEPS, detail);
	}
	const handoffs = world.handoffsFenced.map((fenced) => ({ seed, ...fenced }));
	countTheStopsBeforeAWrite(tally, world);
	countTheStopLabels(tally, world);
	for (const salvage of world.salvages.filter(({ by, lockOf }) => by !== lockOf)) {
		found("salvage-without-the-lock", STEPS_WITH_FAULTS + QUIET_STEPS, `${salvage.run} by ${salvage.by}`);
	}
	const { endsOverALimit } = world;
	const salvages = world.salvages.length;
	return { findings, handoffsFenced: handoffs, merge: world.rule.merge, pulls: world.pulls, endsOverALimit, salvages };
}

const asksOf = (decisions: readonly Decision[]) =>
	decisions.flatMap((decision) =>
		decision.actions.filter((action) => action.kind === "ask-owner" && action.mergeByHand === undefined),
	);

function simulateWithoutFaults(seed: number): Finding[] {
	const world = newWorld(seed, 1 + (seed % 3), ISSUES);
	world.personsStop = true;
	const findings: Finding[] = [];
	const found = (invariant: Invariant, step: number, detail: string) =>
		findings.push({ invariant, seed, step, detail: `${detail}\n${world.trace.join("\n")}` });
	const check = (step: number, decisions: readonly Decision[]) => {
		for (const [invariant, detail] of checksOfEachStep(world, decisions)) {
			found(invariant, step, detail);
		}
		for (const ask of asksOf(decisions)) {
			found("owner-asked-without-faults", step, describe([ask]));
		}
		world.decisions.splice(0);
	};
	for (let index = 0; index < STEPS_WITHOUT_FAULTS; index += 1) {
		progressWithoutFaults(world);
		check(index, stepWithoutFaults(world));
	}
	for (let index = 0; index < QUIET_STEPS; index += 1) {
		check(STEPS_WITHOUT_FAULTS + index, quietStep(world, index));
	}
	const end = STEPS_WITHOUT_FAULTS + QUIET_STEPS;
	for (const mark of world.issues.flatMap((issue) => issue.runs).filter((run) => run.outcome === "died")) {
		found("died-without-faults", end, `${mark.run} ended died`);
	}
	for (const problem of notHandledWithoutFaults(world)) {
		found("input-not-handled-without-faults", end, problem);
	}
	for (const problem of notConverged(world)) {
		found("convergence", end, problem);
	}
	return findings;
}

type Batch = { readonly simulations: readonly Simulation[]; readonly tally: Tally };

function batchOfWorlds(seeds: number, chanceThatAPullRequestBreaksInAStep: number): Batch {
	const tally = tallyOfNoWorld();
	const simulations = Array.from({ length: seeds }, (_, seed) =>
		simulate(seed + 1, tally, chanceThatAPullRequestBreaksInAStep),
	);
	return { simulations, tally };
}

const { simulations, tally: tallyOfTheWorldsWithFewBreaks } = batchOfWorlds(SEEDS, 0);
const { fixSteps, stopLabels, mergeByHandSteps, stopsBefore, pausesForAnOutage } = tallyOfTheWorldsWithFewBreaks;
const worldsWherePullRequestsBreakOften = batchOfWorlds(
	SEEDS_WHERE_PULL_REQUESTS_BREAK_OFTEN,
	CHANCE_THAT_A_PULL_REQUEST_BREAKS_IN_A_STEP,
);
const findingsWherePullRequestsBreakOften = worldsWherePullRequestsBreakOften.simulations.flatMap(
	(simulation) => simulation.findings,
);
const findings = simulations.flatMap((simulation) => simulation.findings);
const handoffsFenced = simulations.flatMap((simulation) => simulation.handoffsFenced);
const findingsWithoutFaults = Array.from({ length: SEEDS_WITHOUT_FAULTS }, (_, seed) =>
	simulateWithoutFaults(seed + 1),
).flat();
const countAndFirst = (all: readonly Finding[]) => {
	const first = all[0];
	return first ? `${all.length} times; first at seed ${first.seed}, step ${first.step}: ${first.detail}` : "";
};
const firstOf = (invariant: Invariant, among: readonly Finding[] = findings) =>
	countAndFirst(among.filter((finding) => finding.invariant === invariant));

test(`in ${SEEDS} seeded worlds of ${STEPS_WITH_FAULTS} steps with faults, an issue never has two run marks that are not ended`, () => {
	assert.equal(firstOf("two-current-runs"), "");
});

test("the first end of a run wins: an ended mark never changes its outcome, and the count of handoffs it fenced is shown", (t) => {
	assert.equal(firstOf("ended-mark-changed"), "");
	const cases = handoffsFenced.map((fenced) => `seed ${fenced.seed} ${fenced.run} on ${fenced.machine}`);
	t.diagnostic(
		`handoffs fenced in ${SEEDS} seeds: ${handoffsFenced.length}${cases.length > 0 ? `: ${cases.join("; ")}` : ""}`,
	);
});

test("a machine never has more live local runs than it may hold, counting its fenced runs too", () => {
	assert.equal(firstOf("too-many-live-runs"), "");
});

test("no action other than end-run, stop-local or clean-local is decided for an issue that is closed in the view", () => {
	assert.equal(firstOf("action-on-closed-issue"), "");
});

test("a person adds and removes the label stop in each world: for an issue with the label in the view, no action other than end-run, stop-local, clean-local or say-stop is decided; a run of an open issue ends stopped only under the label; say-stop is decided only while no comment of the stop exists, no run is current and the machine serves the place", (t) => {
	for (const among of [findings, findingsWherePullRequestsBreakOften, findingsWithoutFaults]) {
		assert.equal(firstOf("action-on-stopped-issue", among), "");
		assert.equal(firstOf("stopped-with-no-close-and-no-label", among), "");
		assert.equal(firstOf("stop-said-against-its-view", among), "");
	}
	const { added, removed, runsStopped, saidWithNoRun, saidTwice, leftOn } = stopLabels;
	assert.ok(runsStopped > 0 && saidWithNoRun > 0 && removed > 0 && leftOn > 0, JSON.stringify(stopLabels));
	t.diagnostic(
		`the label stop in the worlds with faults: added ${added} times, removed ${removed} times, on at the end of ${leftOn} issues; ${runsStopped} runs ended stopped with their comment, ${saidWithNoRun} comments for a stop with no run, and ${saidTwice} stops got a second comment (two machines that decide from one view, known gap 83)`,
	);
});

test("an issue never has more runs for one request than the budget", () => {
	assert.equal(firstOf("too-many-runs"), "");
});

test("after the faults stop, every served open issue needs the owner, or has no unseen input that starts a run, or waits stopped by the label: then it has no current run and one comment says so; no closed issue has a run mark that is not ended; and no machine holds a run that is over", () => {
	assert.equal(firstOf("convergence"), "");
});

test("after the faults stop, no work is lost: each input that starts a run was handled by a run that ended with a handoff, or the issue needs the owner", () => {
	assert.equal(firstOf("work-lost"), "");
});

test("no machine claims a start for an issue that needs the owner in the view that it decided from", () => {
	assert.equal(firstOf("start-that-needs-the-owner"), "");
});

test("no machine claims a start for an issue whose newest request has the most runs of one request in the view that it decided from", () => {
	assert.equal(firstOf("start-over-the-budget"), "");
});

test("no machine asks the owner about an issue that needs the owner in the view that it decided from, unless an answer waits there", () => {
	assert.equal(firstOf("ask-that-needs-the-owner"), "");
});

test("no machine asks the owner for the runs of the newest request while that request has fewer runs than the budget in the view that it decided from", () => {
	assert.equal(firstOf("ask-within-the-budget"), "");
});

test("no machine removes needs-owner unless the issue needs the owner and an answer waits in the view that it decided from", () => {
	assert.equal(firstOf("owner-answered-without-an-answer"), "");
});

test("no machine claims a start for an issue whose place it does not serve", () => {
	assert.equal(firstOf("start-for-a-place-not-served"), "");
});

test("no machine claims a start inside the backoff of a death: the step of retryBackoffMs for 1, 2 or more deaths in a row of the newest request in its view, counted from the newest death, unless that run ended after its lock expired", () => {
	assert.equal(firstOf("start-inside-the-backoff-of-a-death"), "");
});

test("no machine that is paused for an outage claims a start; the worlds with faults hold such pauses, a paused machine still ends and publishes its local runs, and the worlds still converge after the pauses", (t) => {
	const { decisions, endsAndPublications } = pausesForAnOutage;
	t.diagnostic(`decisions of a paused machine: ${decisions}, with ${endsAndPublications} ends and publications`);
	assert.equal(firstOf("start-while-paused-for-an-outage"), "");
	assert.ok(decisions > 0 && endsAndPublications > 0);
	assert.equal(firstOf("convergence"), "");
});

test("the machine that ends its own dead run pushes its commits only under the lock that it moved for the end, and the worlds hold such ends", (t) => {
	const salvages = simulations.reduce((sum, simulation) => sum + simulation.salvages, 0);
	t.diagnostic(`ends of a dead local run with a push of its commits in ${SEEDS} seeds: ${salvages}`);
	assert.equal(firstOf("salvage-without-the-lock"), "");
	assert.ok(salvages > 0);
});

test("no machine ends a run as died unless it holds the dead process of the run, it holds the live run with no result over stallMs or mostRunMs, or the lease of the run is over in its view", () => {
	assert.equal(firstOf("died-without-a-dead-process-or-an-over-lease"), "");
});

test("the worlds with faults hold runs whose engine stalls, and the machine of such a run ends it died over stallMs", (t) => {
	const ends = simulations.reduce((sum, simulation) => sum + simulation.endsOverALimit, 0);
	t.diagnostic(`runs ended over a limit of their time in ${SEEDS} seeds: ${ends}`);
	assert.ok(ends > 0);
});

test(`in ${SEEDS_WITHOUT_FAULTS} seeded worlds with no faults, no run ever ends died`, () => {
	assert.equal(firstOf("died-without-faults", findingsWithoutFaults), "");
});

test("in the worlds with no faults, the owner is asked only to merge by hand a pull request that code never merges", () => {
	assert.equal(firstOf("owner-asked-without-faults", findingsWithoutFaults), "");
});

test("in the worlds with no faults, after the quiet steps every input of a served open issue that starts a run was handled by a run that ended with a handoff, or the issue is blocked by a blocked handoff", () => {
	assert.equal(firstOf("input-not-handled-without-faults", findingsWithoutFaults), "");
});

const pullsWhenTheRuleIs = (merge: string) => {
	const ofRule = simulations.filter((simulation) => simulation.merge === merge).map((simulation) => simulation.pulls);
	const sum = (pick: (tally: PullTally) => number) => ofRule.reduce((total, tally) => total + pick(tally), 0);
	return {
		worlds: ofRule.length,
		merges: sum((tally) => tally.merges),
		opened: sum((tally) => tally.opened),
		changeTheProjectText: sum((tally) => tally.changeTheProjectText),
	};
};

test("the worlds reach each case of merge by code: pull requests, merges by each rule that allows them, a head that moved under a merge, and a close of an issue that the merge left open", (t) => {
	const all = simulations.map((simulation) => simulation.pulls);
	const total = (pick: (tally: PullTally) => number) => all.reduce((sum, tally) => sum + pick(tally), 0);
	t.diagnostic(JSON.stringify({ approved: pullsWhenTheRuleIs("approved"), ready: pullsWhenTheRuleIs("ready") }));
	assert.ok(pullsWhenTheRuleIs("approved").merges > 0 && pullsWhenTheRuleIs("ready").merges > 0);
	assert.ok(total((tally) => tally.staleRefused) > 0, "a merge whose head moved after the decision");
	assert.ok(total((tally) => tally.landed) > 0, "an issue that stayed open after its merge");
});

test("no merge is decided that the view does not allow: the issue waits with its newest run ended ready, the rule allows it, an approval is on the head when one is needed, GitHub reports it clean, and the action names the head and the method of the view", () => {
	assert.equal(firstOf("merge-against-its-view"), "");
	assert.equal(firstOf("merge-against-its-view", findingsWithoutFaults), "");
	assert.equal(firstOf("close-of-an-unmerged-pull-request"), "");
});

test("with merge: owner code never merges, and the worlds with that rule open pull requests", () => {
	assert.equal(firstOf("merge-by-the-rule-of-the-owner"), "");
	const owner = pullsWhenTheRuleIs("owner");
	assert.ok(owner.worlds > 0 && owner.opened > 0);
	assert.equal(owner.merges, 0);
});

test("under merge: ready no change of the project text is merged by code, and the worlds with that rule open such pull requests", () => {
	assert.equal(firstOf("merged-a-change-of-the-project-text"), "");
	assert.equal(firstOf("merged-a-change-of-the-project-text", findingsWithoutFaults), "");
	assert.ok(pullsWhenTheRuleIs("ready").changeTheProjectText > 0);
});

test("no head that nobody approved is merged when the rule needs an approval, also when a commit arrives between the decision and the merge", () => {
	assert.equal(firstOf("merged-a-head-nobody-approved"), "");
});

test("a pull request that code may merge and that has a conflict, checks that failed, or a base it is behind starts a fix run or asks the owner, and one that only waits asks nobody", () => {
	assert.equal(firstOf("pull-request-that-cannot-move-is-silent"), "");
	assert.equal(firstOf("pull-request-is-silent-after-a-builder-run-that-died"), "");
	assert.equal(firstOf("ask-for-a-pull-request-that-only-waits"), "");
});

test("a pull request that only its paths hold asks the owner to merge by hand, for the view that it was decided from and once for the same paths; while the owner is asked, needs-owner parks the issue and no fix run starts; and after the quiet steps no such pull request waits with no question", (t) => {
	t.diagnostic(JSON.stringify(mergeByHandSteps));
	for (const among of [findings, findingsWithoutFaults, findingsWherePullRequestsBreakOften]) {
		assert.equal(firstOf("ask-to-merge-by-hand-against-its-view", among), "");
		assert.equal(firstOf("pull-request-that-only-the-owner-merges-is-silent", among), "");
	}
	assert.ok(mergeByHandSteps.asks > 0);
	assert.equal(mergeByHandSteps.fixStartsWhileTheOwnerIsAsked, 0);
	assert.equal(mergeByHandSteps.startsWhileTheOwnerIsAsked, 0);
	const whereBreaksAreOften = worldsWherePullRequestsBreakOften.tally.mergeByHandSteps;
	t.diagnostic(`where pull requests break often: ${JSON.stringify(whereBreaksAreOften)}`);
	assert.equal(whereBreaksAreOften.fixStartsWhileTheOwnerIsAsked, 0);
	assert.equal(whereBreaksAreOften.startsWhileTheOwnerIsAsked, 0);
});

test("each fix run starts for the blocker of its view: a conflict, a branch behind its base, checks that failed, or a builder run that died; when the runs of the newest request are used up the owner is asked, and code never removes needs-owner for checks that pass later", (t) => {
	const whereBreaksAreOften = worldsWherePullRequestsBreakOften.tally.fixSteps;
	t.diagnostic(JSON.stringify({ fewBreaks: fixSteps, manyBreaks: whereBreaksAreOften }));
	assert.equal(firstOf("fix-run-against-its-view"), "");
	assert.equal(countAndFirst(findingsWherePullRequestsBreakOften), "");
	assert.ok(fixSteps.starts > 0);
	assert.ok(whereBreaksAreOften.asksAfterTheRunsOfTheRequest > 0);
});

test("in the worlds with no faults, every check of the worlds with faults holds too", () => {
	const others = findingsWithoutFaults.filter((finding) => !finding.invariant.endsWith("-without-faults"));
	assert.equal(countAndFirst(others), "");
});

const WRITES_OF_ACTIONS_THAT_WRITE_MORE_THAN_ONCE = [
	"claim",
	"start",
	"mark",
	"labels",
	"lock",
	"pr",
	"pr-comment",
	"merge",
	"delete",
	"needs-owner",
	"question",
];

test("a machine stops between two writes of each action that writes more than once: the claim and the start, the end of a run, a publication, the merge and the ask of the owner; after the faults stop and the lease passes, every end is over (its ended mark, its review, and no lock that outlived it) and nothing was written twice", (t) => {
	t.diagnostic(`stops before each write: ${JSON.stringify(Object.fromEntries(stopsBefore))}`);
	t.diagnostic(`publications that a moved lock refused: ${handoffsFenced.length}`);
	assert.deepEqual(
		WRITES_OF_ACTIONS_THAT_WRITE_MORE_THAN_ONCE.filter((kind) => !stopsBefore.has(kind)),
		[],
		"each write is the one before which a machine stopped, in some world",
	);
	assert.equal(firstOf("end-that-is-not-over"), "");
	assert.equal(firstOf("written-twice"), "");
	assert.equal(firstOf("start-that-passes-over-a-blocked-end"), "");
});
