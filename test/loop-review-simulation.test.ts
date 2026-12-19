import assert from "node:assert/strict";
import { test } from "node:test";
import type { IssueView, RepositoryRule } from "../loop/world.ts";
import { endsThatAreNotOver } from "./loop-ends-invariants.ts";
import { againstItsView, type Broken, brokenInvariants, endedWithAHandoff } from "./loop-invariants.ts";
import { landingAgainstItsView, mergesThatTheRuleForbids } from "./loop-landing-invariants.ts";
import { aPersonRemovesTheLabelFastSometimes } from "./loop-pull-world.ts";
import {
	builderAndReviewerAtOnce,
	onlyFailedRequiredChecksAreAgainstAReviewerStart,
	reviewerStartsAgainstTheirView,
	reviewLoopsThatDidNotEnd,
	reviewsOffTheirHead,
	stepsOfANewHeadAgainstTheirView,
} from "./loop-review-invariants.ts";
import { reviewPlan, type Verdict, type WorldReview } from "./loop-review-world.ts";
import {
	progressAndFaults,
	progressWithoutFaults,
	quietStep,
	stepWithFaults,
	stepWithoutFaults,
} from "./loop-steps.ts";
import { addInput, chance, type Decision, LIMITS, newWorld, OUTCOMES, pick, type World } from "./loop-world.ts";

const SEEDS = 20;
const SEEDS_WITH_FAULTS = 60;
const STEPS = 200;
const QUIET_STEPS = 300;
const ISSUES = 4;
const LABEL_AND_APPROVED: RepositoryRule = { review: "label", merge: "approved", method: "squash" };
const LABEL_AND_OWNER: RepositoryRule = { review: "label", merge: "owner", method: "squash" };
const NEVER_AND_READY: RepositoryRule = { review: "never", merge: "ready", method: "squash" };
const ALWAYS_AND_APPROVED: RepositoryRule = { review: "always", merge: "approved", method: "squash" };

const checksOfEachStep = (world: World, decisions: readonly Decision[]): Broken[] => [
	...brokenInvariants(world, decisions),
	...decisions.flatMap((decision) => againstItsView(decision, world.limits)),
	...decisions.flatMap(landingAgainstItsView),
	...mergesThatTheRuleForbids(world),
	...decisions.flatMap(reviewerStartsAgainstTheirView),
	...decisions.flatMap(stepsOfANewHeadAgainstTheirView),
	...builderAndReviewerAtOnce(world),
	...reviewsOffTheirHead(world),
];

type StepsOfAWorld = {
	reviewsAfterAnApproval: number;
	buildersForAConflict: number;
	viewsWhereOnlyARedHeadHoldsAReview: number;
	reviewerStartsOnARedHead: number;
	buildersForTheChecksOfARedHead: number;
};

const stepsOfNoWorld = (): StepsOfAWorld => ({
	reviewsAfterAnApproval: 0,
	buildersForAConflict: 0,
	viewsWhereOnlyARedHeadHoldsAReview: 0,
	reviewerStartsOnARedHead: 0,
	buildersForTheChecksOfARedHead: 0,
});

function theReviewerApprovedAnEarlierHead(world: World, issue: number): boolean {
	const pull = world.issues.find((candidate) => candidate.number === issue)?.pull;
	const reviews = Object.entries(pull?.reviewsByTheReviewer ?? {});
	return reviews.some(([head, verdict]) => verdict === "approved" && head !== pull?.head);
}

function countTheStepsOfNewHeads(steps: StepsOfAWorld, world: World, decisions: readonly Decision[]): void {
	for (const action of decisions.flatMap((decision) => decision.actions)) {
		const start = action.kind === "claim-and-start" ? action : undefined;
		const afterAnApproval = start?.review !== undefined && theReviewerApprovedAnEarlierHead(world, start.issue);
		steps.reviewsAfterAnApproval += afterAnApproval ? 1 : 0;
		steps.buildersForAConflict += start?.fix?.blocker === "conflict" ? 1 : 0;
	}
}

const hasARedHead = (issue: IssueView) => issue.landing?.pullRequest?.requiredChecks === "failed";

function countTheStepsOnRedHeads(steps: StepsOfAWorld, decisions: readonly Decision[]): void {
	for (const { view, actions } of decisions) {
		for (const issue of view.filter(hasARedHead)) {
			const starts = actions.flatMap((action) =>
				action.kind === "claim-and-start" && action.issue === issue.number ? [action] : [],
			);
			steps.viewsWhereOnlyARedHeadHoldsAReview += onlyFailedRequiredChecksAreAgainstAReviewerStart(issue) ? 1 : 0;
			steps.reviewerStartsOnARedHead += starts.filter((start) => start.review !== undefined).length;
			steps.buildersForTheChecksOfARedHead += starts.filter((start) => start.fix?.blocker === "checks-failed").length;
		}
	}
}

type Scenario = {
	readonly rule: RepositoryRule;
	readonly review: WorldReview;
	readonly faults?: boolean;
	readonly aPersonAsksForMoreAfterAnApproval?: boolean;
	readonly aPersonRemovesTheLabelFast?: boolean;
	readonly outcomes?: string[];
};

const CHANCE_THAT_A_PERSON_ASKS_FOR_MORE = 0.15;
const CHANCE_THAT_THE_BASE_MOVES_INTO_A_CONFLICT = 0.05;

function aPersonAsksForMoreAfterAnApproval(world: World): void {
	const approved = world.issues.filter(
		({ open, pull, needsOwner }) =>
			open && !needsOwner && pull !== undefined && !pull.merged && pull.reviewsByTheReviewer[pull.head] === "approved",
	);
	const issue = pick(world, approved);
	if (issue && chance(world, CHANCE_THAT_A_PERSON_ASKS_FOR_MORE)) {
		addInput(world, issue, "request");
	}
	const open = world.issues.flatMap(({ pull }) => (pull && !pull.merged && pull.mergeState === "clean" ? [pull] : []));
	const behindItsBase = pick(world, open);
	if (behindItsBase && chance(world, CHANCE_THAT_THE_BASE_MOVES_INTO_A_CONFLICT)) {
		behindItsBase.mergeState = "conflict";
	}
}

function run(world: World, scenario: Scenario, steps: StepsOfAWorld): string[] {
	const { faults = false, aPersonAsksForMoreAfterAnApproval: asksForMore = false } = scenario;
	const removesTheLabelFast = scenario.aPersonRemovesTheLabelFast ?? false;
	const broken: string[] = [];
	const check = (decisions: readonly Decision[]) => {
		countTheStepsOfNewHeads(steps, world, decisions);
		countTheStepsOnRedHeads(steps, decisions);
		broken.push(...checksOfEachStep(world, decisions).map(([invariant, detail]) => `${invariant}: ${detail}`));
		world.decisions.splice(0);
	};
	for (let step = 0; step < STEPS; step += 1) {
		if (asksForMore) {
			aPersonAsksForMoreAfterAnApproval(world);
		}
		if (removesTheLabelFast) {
			aPersonRemovesTheLabelFastSometimes(world);
		}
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
	const atTheEnd = [...reviewLoopsThatDidNotEnd(world), ...endsThatAreNotOver(world)];
	broken.push(...atTheEnd.map(([invariant, detail]) => `${invariant}: ${detail}`));
	return broken;
}

function worldOf(seed: number, { rule, review, faults = false, outcomes }: Scenario): World {
	const world = newWorld(seed, 1 + (seed % 3), ISSUES, outcomes ?? (faults ? OUTCOMES : ["ready"]));
	world.teamsRunAlone = !faults;
	world.rule = rule;
	world.review = review;
	for (const issue of world.issues) {
		issue.place = "mac";
	}
	return world;
}

const runsOf = (world: World, role: string) =>
	world.issues.map((issue) =>
		issue.runs
			.filter((mark) => mark.role === role)
			.map((mark) => mark.outcome)
			.join(","),
	);

type ExpectOfAWorld = (world: World, steps: Readonly<StepsOfAWorld>) => void;

function simulate(name: string, scenario: () => Scenario, expect: ExpectOfAWorld, seeds = SEEDS): void {
	const broken: string[] = [];
	for (let seed = 1; seed <= seeds; seed += 1) {
		const ofThisSeed = scenario();
		const world = worldOf(seed, ofThisSeed);
		const steps = stepsOfNoWorld();
		broken.push(...run(world, ofThisSeed, steps).map((line) => `seed ${seed}: ${line}`));
		expect(world, steps);
	}
	assert.deepEqual(broken.slice(0, 3), [], `${name}: ${broken.length} broken`);
}

const closedEach = (world: World) => world.issues.every((issue) => !issue.open);
const plan = (...verdicts: Verdict[]) => reviewPlan(verdicts);

test("a reviewer that approves at once: each issue gets one builder run and one reviewer run, and code merges each pull request", () => {
	simulate(
		"approve",
		() => ({ rule: LABEL_AND_APPROVED, review: plan("approve") }),
		(world) => {
			assert.ok(closedEach(world));
			assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready"));
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill("approve"));
		},
	);
});

test("a reviewer that asks for changes once, then approves: two builder runs and two reviewer runs on each issue, then a merge", () => {
	simulate(
		"once",
		() => ({ rule: LABEL_AND_APPROVED, review: plan("request-changes", "approve") }),
		(world) => {
			assert.ok(closedEach(world));
			assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready,ready"));
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill("request-changes,approve"));
		},
	);
});

test("a reviewer that asks for changes three times: the owner is asked on each issue, with three builder runs and no fourth", () => {
	simulate(
		"three",
		() => ({ rule: LABEL_AND_APPROVED, review: plan("request-changes") }),
		(world) => {
			assert.ok(world.issues.every((issue) => issue.open && issue.needsOwner));
			assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready,ready,ready"));
			assert.deepEqual(
				runsOf(world, "reviewer"),
				Array(ISSUES).fill("request-changes,request-changes,request-changes"),
			);
		},
	);
});

test("the rule review never with the label review: no reviewer run, and merge ready merges each pull request", () => {
	simulate(
		"never",
		() => ({ rule: NEVER_AND_READY, review: plan("approve") }),
		(world) => {
			assert.ok(closedEach(world));
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
		},
	);
});

test("a reviewer run that dies each time starts again after each backoff until the 8 runs of the request are used up: then the owner is asked, and no reviewer run starts after it", () => {
	const dies = () => ({ rule: LABEL_AND_APPROVED, review: reviewPlan(["approve"], { dies: true }) });
	simulate("dies", dies, (world) => {
		assert.ok(world.issues.every((issue) => issue.open && issue.needsOwner));
		const reviewerRuns = LIMITS.mostRunsForOneIssue - 1;
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(Array(reviewerRuns).fill("died").join()));
	});
});

test("required checks that fail on the first head of each pull request go back to the builder once: the second head passes, and one reviewer run approves it", () => {
	const redOnce = () => ({ rule: LABEL_AND_APPROVED, review: reviewPlan(["approve"], { redHeads: 1 }) });
	simulate("red once", redOnce, (world) => {
		assert.ok(closedEach(world));
		assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready,ready"));
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill("approve"));
	});
});

test("required checks that fail on each head: a builder run for each red head until the 8 runs of the request are used up, then the owner is asked on each issue, and no reviewer run starts", () => {
	const alwaysRed = () => ({ rule: LABEL_AND_APPROVED, review: reviewPlan(["approve"], { redHeads: 99 }) });
	simulate("always red", alwaysRed, (world) => {
		assert.ok(world.issues.every((issue) => issue.open && issue.needsOwner));
		assert.deepEqual(
			runsOf(world, "builder"),
			Array(ISSUES).fill(Array(LIMITS.mostRunsForOneIssue).fill("ready").join()),
		);
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
	});
});

test("required checks that fail on each head and pass after the owner was asked: needs-owner parks the issue, so code does not remove the label and no reviewer run starts", () => {
	const redThenGreen = () => ({
		rule: LABEL_AND_APPROVED,
		review: reviewPlan(["approve"], { redHeads: 99, redChecksPassAfterTheQuestion: true }),
	});
	simulate("red, then green after the question", redThenGreen, (world) => {
		assert.ok(
			world.issues.every((issue) => issue.open && issue.needsOwner),
			world.trace.join("\n"),
		);
		assert.deepEqual(
			runsOf(world, "builder"),
			Array(ISSUES).fill(Array(LIMITS.mostRunsForOneIssue).fill("ready").join()),
		);
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
	});
});

test("a fast world: under review always and merge approved a person marks each issue fast, and each pull request merges after its checks passed, with one builder run and no reviewer run", () => {
	const fast = () => ({
		rule: ALWAYS_AND_APPROVED,
		review: reviewPlan(["approve"], { aPersonMarksEachIssueFast: true }),
	});
	simulate("fast", fast, (world) => {
		assert.ok(closedEach(world), world.trace.join("\n"));
		assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready"));
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
		assert.equal(world.pulls.fastMerges, ISSUES);
	});
});

test("a fast world where no check runs on a head: no pull request merges and no reviewer run starts, and the owner is asked on each issue", () => {
	const noCheck = () => ({
		rule: ALWAYS_AND_APPROVED,
		review: reviewPlan(["approve"], { aPersonMarksEachIssueFast: true, noCheckRunsOnAHead: true }),
	});
	simulate("fast with no check", noCheck, (world) => {
		assert.ok(world.issues.every((issue) => issue.open && issue.needsOwner));
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
		assert.equal(world.pulls.merges, 0);
	});
});

test("a fast world where GitHub holds each pull request after its checks passed, as under a branch rule that asks for a review: no pull request merges and no reviewer run starts, and the owner is asked on each issue", () => {
	const held = () => ({
		rule: ALWAYS_AND_APPROVED,
		review: reviewPlan(["approve"], { aPersonMarksEachIssueFast: true, gitHubHoldsEachPullRequest: true }),
	});
	simulate("fast under a hold", held, (world) => {
		assert.ok(
			world.issues.every((issue) => issue.open && issue.needsOwner),
			world.trace.join("\n"),
		);
		assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready"));
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
		assert.equal(world.pulls.merges, 0);
	});
});

test("a fast world with faults, people who ask for changes and people who remove the label: each check holds, no reviewer run starts while a label counts, a pull request with no label or with a request for changes gets its review, and each issue ends merged, with needs-owner or in a named wait", () => {
	const ended = { fastMerges: 0, reviewerRuns: 0 };
	simulate(
		"fast with faults",
		() => ({
			rule: ALWAYS_AND_APPROVED,
			review: reviewPlan(["approve", "request-changes", "approve"], { aPersonMarksEachIssueFast: true }),
			faults: true,
			aPersonRemovesTheLabelFast: true,
		}),
		(world) => {
			ended.fastMerges += world.pulls.fastMerges;
			ended.reviewerRuns += world.issues
				.flatMap((issue) => issue.runs)
				.filter((mark) => mark.role === "reviewer").length;
		},
		SEEDS_WITH_FAULTS,
	);
	assert.ok(ended.fastMerges > 0, "pull requests merged as a fast track");
	assert.ok(ended.reviewerRuns > 0, "reviewer runs started after a label left or a person asked for changes");
});

const eachRunEndsReadyFast = () => ["ready-fast"];
const NO_LABEL_REVIEW = { label: false } as const;

test("a world in which each builder run ends ready-fast: under review always and merge approved each pull request merges after its checks passed, with one builder run, no reviewer run and no label", () => {
	simulate(
		"ready-fast",
		() => ({
			rule: ALWAYS_AND_APPROVED,
			review: reviewPlan(["approve"], NO_LABEL_REVIEW),
			outcomes: eachRunEndsReadyFast(),
		}),
		(world) => {
			assert.ok(closedEach(world), world.trace.join("\n"));
			assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready-fast"));
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
			assert.equal(world.pulls.fastMerges, ISSUES);
		},
	);
});

test("a ready-fast world where each pull request has the label review: the label forces the review, so each pull request gets its reviewer run and merges on its approval, not by the outcome", () => {
	simulate(
		"ready-fast with the label review",
		() => ({ rule: ALWAYS_AND_APPROVED, review: reviewPlan(["approve"]), outcomes: eachRunEndsReadyFast() }),
		(world) => {
			assert.ok(closedEach(world), world.trace.join("\n"));
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill("approve"));
			assert.equal(world.pulls.fastMerges, 0);
		},
	);
});

test("a ready-fast world where no check runs on a head: no pull request merges by the outcome and the owner is not asked; each pull request gets its reviewer run by the rule and merges on its approval", () => {
	const noCheck = () => ({
		rule: ALWAYS_AND_APPROVED,
		review: reviewPlan(["approve"], { ...NO_LABEL_REVIEW, noCheckRunsOnAHead: true }),
		outcomes: eachRunEndsReadyFast(),
	});
	simulate("ready-fast with no check", noCheck, (world) => {
		assert.ok(closedEach(world), world.trace.join("\n"));
		assert.ok(world.issues.every((issue) => !issue.needsOwner));
		assert.deepEqual(runsOf(world, "builder"), Array(ISSUES).fill("ready-fast"));
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill("approve"));
		assert.equal(world.pulls.fastMerges, 0);
		assert.equal(world.pulls.merges, ISSUES);
	});
});

test("a ready-fast world where GitHub holds each pull request after its checks passed: nothing merges and the owner is not asked; each pull request gets its reviewer run by the rule, and then waits under the hold with its approval", () => {
	const held = () => ({
		rule: ALWAYS_AND_APPROVED,
		review: reviewPlan(["approve"], { ...NO_LABEL_REVIEW, gitHubHoldsEachPullRequest: true }),
		outcomes: eachRunEndsReadyFast(),
	});
	simulate("ready-fast under a hold", held, (world) => {
		assert.ok(
			world.issues.every((issue) => issue.open && !issue.needsOwner),
			world.trace.join("\n"),
		);
		assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill("approve"));
		assert.equal(world.pulls.merges, 0);
	});
});

test("a ready-fast world with faults, where builder runs end ready-fast, ready or blocked and people ask for changes: each check holds, no reviewer run starts while a ready-fast track holds, no head merges that has neither an approval nor a fast track whose checks passed, and each issue ends merged, with needs-owner or in a named wait", () => {
	const ended = { fastMerges: 0, reviewerRuns: 0 };
	simulate(
		"ready-fast with faults",
		() => ({
			rule: ALWAYS_AND_APPROVED,
			review: reviewPlan(["approve", "request-changes", "approve"], NO_LABEL_REVIEW),
			faults: true,
			outcomes: ["ready-fast", "ready-fast", "ready", "blocked"],
		}),
		(world) => {
			ended.fastMerges += world.pulls.fastMerges;
			ended.reviewerRuns += world.issues
				.flatMap((issue) => issue.runs)
				.filter((mark) => mark.role === "reviewer").length;
		},
		SEEDS_WITH_FAULTS,
	);
	assert.ok(ended.fastMerges > 0, "pull requests merged as a ready-fast track");
	assert.ok(ended.reviewerRuns > 0, "reviewer runs started after a run ended ready or a person asked for changes");
});

const OUTCOME_OF_A_TASK_THAT_GOES_ON = "continue";
const outcomesOfTheBuilderRunsOf = (world: World) =>
	world.issues.map((issue) => issue.runs.filter((mark) => mark.role === "builder").map((mark) => mark.outcome));

function tasksThatWaitAfterAContinue(world: World): string[] {
	return world.issues.flatMap((issue) => {
		const withAHandoff = issue.runs.filter((mark) => mark.role === "builder" && endedWithAHandoff(mark));
		const goesOn = withAHandoff.at(-1)?.outcome === OUTCOME_OF_A_TASK_THAT_GOES_ON;
		const waitsForARun = issue.open && !issue.needsOwner && issue.lock === undefined;
		return goesOn && waitsForARun ? [`#${issue.number}: ${issue.runs.map((mark) => mark.outcome).join(",")}`] : [];
	});
}

const builderRunsThatEndedContinue = (outcomes: readonly string[]) =>
	outcomes.filter((outcome) => outcome === OUTCOME_OF_A_TASK_THAT_GOES_ON).length;

test("a world in which each builder run ends continue: under review never and merge ready each request stops at mostRunsForOneIssue runs, the loop asks the owner once for each issue, and code opens and merges nothing", () => {
	simulate(
		"each run ends continue",
		() => ({
			rule: NEVER_AND_READY,
			review: reviewPlan(["approve"], NO_LABEL_REVIEW),
			outcomes: [OUTCOME_OF_A_TASK_THAT_GOES_ON],
		}),
		(world) => {
			const rowOfTheLimit = Array(LIMITS.mostRunsForOneIssue).fill(OUTCOME_OF_A_TASK_THAT_GOES_ON);
			assert.deepEqual(outcomesOfTheBuilderRunsOf(world), Array(ISSUES).fill(rowOfTheLimit), world.trace.join("\n"));
			assert.ok(world.issues.every((issue) => issue.open && issue.needsOwner && issue.lock === undefined));
			assert.equal(world.questions, ISSUES);
			assert.equal(world.pulls.merges, 0);
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
		},
	);
});

test("a world in which three builder runs in four end continue: under review never and merge ready the next builder run starts with no input; an issue whose run ends ready within mostRunsForOneIssue runs is merged and closed, and an issue whose runs all end continue stops at the limit with needs-owner", () => {
	const ended = { merged: 0, askedTheOwner: 0 };
	simulate(
		"continue",
		() => ({
			rule: NEVER_AND_READY,
			review: reviewPlan(["approve"], NO_LABEL_REVIEW),
			outcomes: [
				OUTCOME_OF_A_TASK_THAT_GOES_ON,
				OUTCOME_OF_A_TASK_THAT_GOES_ON,
				OUTCOME_OF_A_TASK_THAT_GOES_ON,
				"ready",
			],
		}),
		(world) => {
			for (const issue of world.issues) {
				const outcomes = issue.runs.filter((mark) => mark.role === "builder").map((mark) => mark.outcome);
				const said = `#${issue.number}: ${outcomes.join()}\n${world.trace.join("\n")}`;
				assert.ok(outcomes.length <= LIMITS.mostRunsForOneIssue, said);
				assert.equal(builderRunsThatEndedContinue(outcomes.slice(0, -1)), outcomes.length - 1, said);
				const stoppedAtTheLimit = builderRunsThatEndedContinue(outcomes) === LIMITS.mostRunsForOneIssue;
				assert.deepEqual([issue.open, issue.needsOwner], [stoppedAtTheLimit, stoppedAtTheLimit], said);
				assert.equal(outcomes.at(-1), stoppedAtTheLimit ? OUTCOME_OF_A_TASK_THAT_GOES_ON : "ready", said);
				ended.merged += stoppedAtTheLimit ? 0 : 1;
				ended.askedTheOwner += stoppedAtTheLimit ? 1 : 0;
			}
			assert.equal(world.pulls.merges, world.issues.filter((issue) => !issue.open).length);
			assert.deepEqual(runsOf(world, "reviewer"), Array(ISSUES).fill(""));
		},
	);
	assert.ok(ended.merged > 0 && ended.askedTheOwner > 0, JSON.stringify(ended));
});

test("a continue world with faults, where builder runs end continue, ready or blocked, runs die and people ask for changes: each check holds, a continue, a death and a run over its time each count against the request, and after the quiet steps no open issue waits after a continue with no run: a later builder run ended with another handoff, or the issue has needs-owner", () => {
	const ended = { continues: 0, asked: 0, merges: 0 };
	simulate(
		"continue with faults",
		() => ({
			rule: ALWAYS_AND_APPROVED,
			review: reviewPlan(["approve", "request-changes", "approve"]),
			faults: true,
			outcomes: [OUTCOME_OF_A_TASK_THAT_GOES_ON, OUTCOME_OF_A_TASK_THAT_GOES_ON, "ready", "blocked"],
		}),
		(world) => {
			assert.deepEqual(tasksThatWaitAfterAContinue(world), [], world.trace.join("\n"));
			const outcomes = outcomesOfTheBuilderRunsOf(world).flat();
			ended.continues += outcomes.filter((outcome) => outcome === OUTCOME_OF_A_TASK_THAT_GOES_ON).length;
			ended.asked += world.issues.filter((issue) => issue.needsOwner).length;
			ended.merges += world.pulls.merges;
		},
		SEEDS_WITH_FAULTS,
	);
	assert.ok(ended.continues > 0 && ended.asked > 0 && ended.merges > 0, JSON.stringify(ended));
});

test("pull requests that wait for the owner, where a person asks for more after an approval: each new head after an approval of the reviewer gets a reviewer run, as each head with no review does, a conflict starts a builder run, and each of these steps matches its view", () => {
	const stepsOfNewHeads = { reviewsAfterAnApproval: 0, buildersForAConflict: 0 };
	simulate(
		"more after an approval",
		() => ({
			rule: LABEL_AND_OWNER,
			review: plan("approve", "approve", "request-changes", "approve"),
			aPersonAsksForMoreAfterAnApproval: true,
		}),
		(_world, steps) => {
			stepsOfNewHeads.reviewsAfterAnApproval += steps.reviewsAfterAnApproval;
			stepsOfNewHeads.buildersForAConflict += steps.buildersForAConflict;
		},
	);
	assert.ok(stepsOfNewHeads.reviewsAfterAnApproval > 0, "a reviewer run started for a new head after an approval");
	assert.ok(stepsOfNewHeads.buildersForAConflict > 0, "a builder started for a conflict");
});

test("with faults, people and mixed verdicts, each check holds: no builder and reviewer of one issue at one time, no reviewer start against its view, no review off the head it started on, no merge of a head that nobody approved, and each review loop ends in a merge, an ask of the owner or a named wait", () => {
	const stopsBefore = new Map<string, number>();
	simulate(
		"faults",
		() => ({
			rule: LABEL_AND_APPROVED,
			review: plan("request-changes", "approve", "request-changes", "approve"),
			faults: true,
		}),
		(world) => {
			for (const [kind, count] of world.stoppedBefore) {
				stopsBefore.set(kind, (stopsBefore.get(kind) ?? 0) + count);
			}
		},
		SEEDS_WITH_FAULTS,
	);
	assert.ok(
		stopsBefore.has("review"),
		`a machine stopped before a review: ${JSON.stringify(Object.fromEntries(stopsBefore))}`,
	);
});

test("with faults, people and required checks that fail on the first head of each pull request, each check holds: no reviewer run starts on a head whose required checks did not pass, and the worlds hold views where only those checks are against a reviewer start: there a builder run starts for the checks, and no reviewer run", (t) => {
	const redOnce = () => reviewPlan(["request-changes", "approve"], { redHeads: 1 });
	const scenario = () => ({ rule: LABEL_AND_APPROVED, review: redOnce(), faults: true });
	const onRedHeads = { viewsWhereOnlyARedHeadHoldsAReview: 0, reviewerStarts: 0, buildersForTheChecks: 0 };
	simulate("faults and red heads", scenario, (_world, steps) => {
		onRedHeads.viewsWhereOnlyARedHeadHoldsAReview += steps.viewsWhereOnlyARedHeadHoldsAReview;
		onRedHeads.reviewerStarts += steps.reviewerStartsOnARedHead;
		onRedHeads.buildersForTheChecks += steps.buildersForTheChecksOfARedHead;
	});
	t.diagnostic(JSON.stringify(onRedHeads));
	assert.ok(onRedHeads.viewsWhereOnlyARedHeadHoldsAReview > 0, "a red head alone was against a reviewer start");
	assert.equal(onRedHeads.reviewerStarts, 0);
	assert.ok(onRedHeads.buildersForTheChecks > 0, "a builder started for the failed checks of a red head");
});
