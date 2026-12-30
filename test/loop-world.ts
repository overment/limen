import { type LockData, withTheRunOfTheLock } from "../github/claim.ts";
import { decide } from "../loop/decide.ts";
import type {
	Action,
	Input,
	InputKind,
	IssueView,
	Limits,
	LocalRun,
	MachineView,
	MergeByHand,
	RepositoryRule,
	RunMark,
} from "../loop/world.ts";
import {
	aPersonMergesSometimes,
	isWritten,
	labelAndReleaseTheLock,
	moveTheLock,
	NO_STOP,
	type Seen,
	type WorldEnd,
	type Writes,
	writes,
	writeTheEnd,
	written,
} from "./loop-ends-world.ts";
import {
	closeLandedInTheWorld,
	landingInTheWorld,
	mergeInTheWorld,
	OUTCOMES_THAT_MOVE_THE_HEAD_OF_AN_OPEN_PULL_REQUEST_IN_THE_WORLD,
	openOrPushThePullRequest,
	type PullTally,
	pushNow,
	RULES,
	type WorldPull,
} from "./loop-pull-world.ts";
import { nextVerdict, startAReview, type WorldReview } from "./loop-review-world.ts";

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type WorldIssue = Mutable<Omit<IssueView, "inputs" | "runs" | "landing">> & {
	inputs: Input[];
	runs: Mutable<RunMark>[];
	pull: WorldPull | undefined;
	lock: { readonly attempt: number; readonly sha: number; readonly data: LockData } | undefined;
};
export type WorldMachine = Omit<MachineView, "localRuns" | "pausedForAnOutage"> & {
	localRuns: Mutable<LocalRun>[];
	pausedForAnOutage?: boolean;
};
export type Salvage = { readonly run: string; readonly by: string; readonly lockOf: string };
export type Decision = {
	readonly machine: MachineView;
	readonly view: readonly IssueView[];
	readonly locks: Seen;
	readonly now: number;
	readonly actions: Action[];
};
export type World = {
	now: number;
	lastInputAt: number;
	quiet: boolean;
	readonly limits: Limits;
	rule: RepositoryRule;
	teamsRunAlone: boolean;
	review?: WorldReview;
	ownerAnswers?: boolean;
	readonly inputsGivenAsAnAnswer: Set<string>;
	lastHead: number;
	readonly pulls: PullTally;
	readonly mergedUnapproved: string[];
	readonly mergedTheProjectText: string[];
	readonly issues: WorldIssue[];
	readonly machines: WorldMachine[];
	readonly random: () => number;
	readonly outcomes: readonly string[];
	readonly trace: string[];
	readonly decisions: Decision[];
	readonly endsSeen: Map<string, string>;
	readonly endedMarksChanged: string[];
	readonly handoffsFenced: { readonly run: string; readonly machine: string }[];
	readonly written: Map<string, number>;
	readonly endsOfRuns: Map<string, WorldEnd>;
	lastSha: number;
	stopsBetweenWrites: number;
	readonly stalled: Set<string>;
	readonly randomOfTheStalls: () => number;
	endsOverALimit: number;
	readonly stoppedBefore: Map<string, number>;
	stopsCanHappen: boolean;
	questions: number;
	personsStop: boolean;
	readonly randomOfTheStops: () => number;
	readonly stops: Map<number, WorldStop>;
	readonly stopTally: { added: number; removed: number; runsStopped: number; saidWithNoRun: number; saidTwice: number };
	readonly randomOfTheOutages: () => number;
	readonly salvages: Salvage[];
};
export type WorldStop = { said: boolean; comments: number };

export const LIMITS: Limits = {
	leaseMs: 60_000,
	renewMs: 10_000,
	stallMs: 30_000,
	mostRunMs: 3_600_000,
	retryBackoffMs: [10_000, 30_000, 100_000],
	outageBackoffMs: [300_000, 900_000, 1_800_000],
	mostRunsForOneIssue: 8,
	mostReviewRounds: 2,
};
const PLACES = ["mac", "linux", "nowhere", undefined];
const MACHINES = [
	{ machine: "m1", places: ["mac"] },
	{ machine: "m2", places: ["mac", "linux"] },
	{ machine: "m3", places: ["linux"] },
];
export const OUTCOMES = ["ready", "ready", "ready", "blocked"];
const TRACE_KEPT = 60;
const SEED_OF_THE_STALLS = 7919;
const SEED_OF_THE_STOPS = 104_729;
const SEED_OF_THE_OUTAGES = 1_299_709;

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
	};
}

export const pick = <T>(world: World, items: readonly T[]): T | undefined =>
	items[Math.floor(world.random() * items.length)];
export const chance = (world: World, probability: number) => world.random() < probability;

export function note(world: World, line: string): void {
	world.trace.push(`t=${world.now} ${line}`);
	if (world.trace.length > TRACE_KEPT) {
		world.trace.shift();
	}
}

export function addInput(world: World, issue: WorldIssue, kind: InputKind, byTheReviewer = false): void {
	world.lastInputAt += 1;
	const input = { id: `${issue.number}-${world.lastInputAt}`, kind, at: world.lastInputAt };
	issue.inputs.push(byTheReviewer ? { ...input, byTheReviewer } : input);
	if (kind === "request") {
		issue.needsOwner = false;
	}
	if (kind === "answer") {
		world.inputsGivenAsAnAnswer.add(input.id);
	}
	note(world, `input ${kind} on #${issue.number} at ${world.lastInputAt}`);
}

function emptyWorld(seed: number, machineCount: number, outcomes: readonly string[]): World {
	const random = seededRandom(seed);
	const world: World = {
		limits: LIMITS,
		rule: RULES[seed % RULES.length] ?? { review: "label", merge: "approved", method: "squash" },
		teamsRunAlone: false,
		inputsGivenAsAnAnswer: new Set(),
		lastHead: 0,
		pulls: {
			opened: 0,
			merges: 0,
			staleRefused: 0,
			byAPerson: 0,
			landed: 0,
			changeTheProjectText: 0,
			fastMerges: 0,
		},
		mergedUnapproved: [],
		mergedTheProjectText: [],
		outcomes,
		now: 1_000_000,
		lastInputAt: 0,
		quiet: false,
		issues: [],
		machines: MACHINES.slice(0, machineCount).map((machine) => ({ ...machine, mostRunsAtOneTime: 2, localRuns: [] })),
		random,
		trace: [],
		decisions: [],
		endsSeen: new Map(),
		endedMarksChanged: [],
		handoffsFenced: [],
		written: new Map(),
		endsOfRuns: new Map(),
		lastSha: 0,
		stopsBetweenWrites: 0,
		stalled: new Set(),
		randomOfTheStalls: seededRandom(seed + SEED_OF_THE_STALLS),
		endsOverALimit: 0,
		stoppedBefore: new Map(),
		stopsCanHappen: true,
		questions: 0,
		personsStop: false,
		randomOfTheStops: seededRandom(seed + SEED_OF_THE_STOPS),
		stops: new Map(),
		stopTally: { added: 0, removed: 0, runsStopped: 0, saidWithNoRun: 0, saidTwice: 0 },
		randomOfTheOutages: seededRandom(seed + SEED_OF_THE_OUTAGES),
		salvages: [],
	};
	if (machineCount === 1) {
		world.machines.splice(0, 1, { machine: "m2", places: ["mac", "linux"], mostRunsAtOneTime: 2, localRuns: [] });
	}
	return world;
}

export function newWorld(seed: number, machineCount: number, issueCount: number, outcomes = OUTCOMES): World {
	const world = emptyWorld(seed, machineCount, outcomes);
	for (let number = 1; number <= issueCount; number += 1) {
		const issue: WorldIssue = {
			number,
			open: true,
			place: pick(world, PLACES),
			role: "builder",
			needsOwner: false,
			inputs: [],
			runs: [],
			pull: undefined,
			lock: undefined,
		};
		world.issues.push(issue);
		addInput(world, issue, "request");
	}
	return world;
}

const issueOf = (world: World, number: number) => world.issues.find((candidate) => candidate.number === number);

export function runsOnGitHub(issue: WorldIssue): readonly RunMark[] {
	const { lock, runs } = issue;
	return lock ? withTheRunOfTheLock(runs, lock.data, lock.attempt, LIMITS.leaseMs) : runs;
}

const locksOf = (world: World): Seen =>
	new Map(world.issues.flatMap((issue): [number, number][] => (issue.lock ? [[issue.number, issue.lock.sha]] : [])));

export function viewOf(world: World, issue: WorldIssue): IssueView {
	const { pull, lock, ...fields } = issue;
	const inputs = [...issue.inputs].sort((a, b) => a.at - b.at);
	const landing = landingInTheWorld(world, issue);
	const stopped = world.stops.get(issue.number);
	const stop = stopped && issue.open ? { stop: { said: stopped.said } } : {};
	return { ...fields, runs: runsOnGitHub(issue), inputs, ...(landing ? { landing } : {}), ...stop };
}

function observe(world: World, machine: WorldMachine): { issues: IssueView[]; machine: MachineView } {
	return {
		issues: structuredClone(world.issues.map((issue) => viewOf(world, issue))),
		machine: structuredClone(machine),
	};
}

export function closeIssue(issue: WorldIssue): void {
	issue.open = false;
}

function endTheOlderQuestion(issue: WorldIssue): void {
	delete issue.askedToMergeByHand;
	issue.inputs = issue.inputs.map((input) => (input.kind === "answer" ? { ...input, kind: "comment" } : input));
}

export function setNeedsOwner(issue: WorldIssue): void {
	endTheOlderQuestion(issue);
	issue.needsOwner = true;
}

export function decideOn(world: World, machine: WorldMachine): Decision {
	const view = observe(world, machine);
	const decision = {
		machine: view.machine,
		view: view.issues,
		locks: locksOf(world),
		now: world.now,
		actions: decide(view.issues, view.machine, world.limits, world.now),
	};
	world.decisions.push(decision);
	return decision;
}

const markOnGitHub = (issue: WorldIssue, run: string) => runsOnGitHub(issue).find((mark) => mark.run === run);

const ended = (world: World, mark: RunMark, outcome: string): RunMark => ({
	...mark,
	state: "ended",
	outcome,
	endedAt: world.now,
});

function claimAndStart(
	world: World,
	machine: WorldMachine,
	action: Extract<Action, { kind: "claim-and-start" }>,
	budget: Writes,
): void {
	const { issue: issueNumber, attempt } = action;
	const issue = world.issues.find((candidate) => candidate.number === issueNumber);
	const run = `run-${issueNumber}-${attempt}`;
	if (!issue) {
		return;
	}
	if (issue.lock) {
		note(world, `${machine.machine} lost the claim ${issueNumber}/${attempt}: ${issue.lock.data.run} holds the lock`);
		return;
	}
	const role = action.review ? "reviewer" : "builder";
	const expiresAt = world.now + world.limits.leaseMs;
	if (!writes(world, budget, `claim:${run}`)) {
		return;
	}
	world.lastSha += 1;
	const data: LockData = { machine: machine.machine, run, role, expiresAt, sawUpTo: world.lastInputAt };
	issue.lock = { attempt, sha: world.lastSha, data };
	note(world, `${machine.machine} claimed ${run}`);
	if (!writes(world, budget, `start:${run}`)) {
		return;
	}
	const processAlive = action.review ? startAReview(world, issue, run) : true;
	const started = { startedAt: world.now, lastOutputAt: world.now };
	machine.localRuns.push({ issue: issueNumber, run, processAlive, hasResult: false, branchMoved: false, ...started });
}

function endOfThePublication(world: World, issue: WorldIssue, mark: RunMark): WorldEnd {
	const known = world.endsOfRuns.get(mark.run);
	if (known) {
		return known;
	}
	const verdict = mark.role === "reviewer" ? nextVerdict(world, issue) : undefined;
	const outcome = verdict ?? pick(world, world.outcomes) ?? "ready";
	const end: WorldEnd = { mark: ended(world, mark, outcome), ...(verdict ? { verdict } : {}) };
	world.endsOfRuns.set(mark.run, end);
	return end;
}

function publish(world: World, machine: WorldMachine, action: OnRun, seen: Seen, budget: Writes): void {
	const { run } = action;
	const local = machine.localRuns.find((candidate) => candidate.run === run);
	const issue = issueOf(world, action.issue);
	const mark = issue && markOnGitHub(issue, run);
	if (!local || !issue || !mark) {
		return;
	}
	if (!moveTheLock(world, machine, issue, run, seen)) {
		world.handoffsFenced.push({ run, machine: machine.machine });
		return;
	}
	const end = endOfThePublication(world, issue, mark);
	const outcome = end.mark.outcome;
	pushBeforeTheEnd(world, issue, run, outcome);
	const wasWritten = issue.runs.some((each) => each.run === run);
	if (!writeTheEnd(world, issue, end, budget) || !labelAndReleaseTheLock(world, issue, run, budget)) {
		return;
	}
	machine.localRuns.splice(machine.localRuns.indexOf(local), 1);
	note(world, `${machine.machine} published ${run} as ${outcome}`);
	if (!wasWritten) {
		afterThePublication(world, issue, outcome);
	}
}

function pushBeforeTheEnd(world: World, issue: WorldIssue, run: string, outcome: string): void {
	const pushes = OUTCOMES_THAT_MOVE_THE_HEAD_OF_AN_OPEN_PULL_REQUEST_IN_THE_WORLD.includes(outcome);
	if (pushes && issue.pull && !issue.pull.merged && !isWritten(world, `push:${run}`)) {
		written(world, `push:${run}`);
		openOrPushThePullRequest(world, issue);
	}
}

function afterThePublication(world: World, issue: WorldIssue, outcome: string): void {
	aPersonMergesSometimes(world, issue, outcome);
	if (world.quiet || world.teamsRunAlone) {
		return;
	}
	if (chance(world, 0.2) && issue.open) {
		addInput(world, issue, "review");
	}
}

function watchEndedMarks(world: World): void {
	for (const mark of world.issues.flatMap((issue) => issue.runs)) {
		const seen = world.endsSeen.get(mark.run);
		const now = `${mark.state} ${mark.outcome}`;
		if (seen !== undefined && seen !== now) {
			world.endedMarksChanged.push(`${mark.run}: ${seen}, then ${now}`);
		}
		if (seen !== undefined || mark.state === "ended") {
			world.endsSeen.set(mark.run, now);
		}
	}
}

type OnRun = { readonly issue: number; readonly run: string };

export function apply(
	world: World,
	machine: WorldMachine,
	action: Action,
	budget: Writes = NO_STOP(),
	seen: Seen = locksOf(world),
): void {
	applyOne(world, machine, action, seen, budget);
	watchEndedMarks(world);
}

type EndRun = Extract<Action, { kind: "end-run" }>;

function endRun(world: World, machine: WorldMachine, action: EndRun, seen: Seen, budget: Writes): void {
	const issue = issueOf(world, action.issue);
	const mark = issue && markOnGitHub(issue, action.run);
	if (!issue || !mark || !moveTheLock(world, machine, issue, action.run, seen)) {
		return;
	}
	const wasWritten = issue.runs.some((each) => each.run === action.run);
	const holdsTheRun = machine.localRuns.some((local) => local.run === action.run);
	if (action.outcome === "died" && holdsTheRun && !wasWritten) {
		world.salvages.push({ run: action.run, by: machine.machine, lockOf: issue.lock?.data.machine ?? "no lock" });
	}
	if (!writeTheEnd(world, issue, { mark: ended(world, mark, action.outcome) }, budget)) {
		return;
	}
	if (!wasWritten) {
		const over = action.overLimit ? " over a limit" : "";
		note(world, `${machine.machine} ended ${action.run} as ${action.outcome}${over}`);
		world.endsOverALimit += action.overLimit ? 1 : 0;
		sayTheStopWithTheEnd(world, issue, action);
	}
	labelAndReleaseTheLock(world, issue, action.run, budget);
}

function sayTheStop(world: World, issue: WorldIssue, withTheEndOfARun: boolean): void {
	const stop = world.stops.get(issue.number);
	if (!stop) {
		return;
	}
	stop.comments += 1;
	stop.said = true;
	world.stopTally.runsStopped += withTheEndOfARun ? 1 : 0;
	world.stopTally.saidWithNoRun += withTheEndOfARun ? 0 : 1;
	world.stopTally.saidTwice += stop.comments === 2 ? 1 : 0;
	note(world, `the stop of #${issue.number} got its comment ${stop.comments}`);
}

function sayTheStopOfAnIssueWithNoRun(world: World, number: number, budget: Writes): void {
	const issue = issueOf(world, number);
	if (issue && writes(world, budget, `stop comment on #${number}`)) {
		sayTheStop(world, issue, false);
	}
}

function sayTheStopWithTheEnd(world: World, issue: WorldIssue, action: EndRun): void {
	if (action.outcome === "stopped" && issue.open) {
		sayTheStop(world, issue, true);
	}
}

function askOwner(world: World, machine: WorldMachine, action: Extract<Action, { kind: "ask-owner" }>, budget: Writes) {
	const issue = issueOf(world, action.issue);
	if (issue && action.mergeByHand) {
		askToMergeByHand(world, issue, action.mergeByHand, budget);
		note(world, `${machine.machine} asked the owner on #${action.issue}: ${action.reason}`);
		return;
	}
	if (!issue || !writes(world, budget, `needs-owner on #${action.issue}`)) {
		return;
	}
	setNeedsOwner(issue);
	note(world, `${machine.machine} asked the owner on #${action.issue}: ${action.reason}`);
	if (writes(world, budget, `question on #${action.issue}`)) {
		world.questions += 1;
	}
}

function askToMergeByHand(world: World, issue: WorldIssue, asked: MergeByHand, budget: Writes): void {
	if (!writes(world, budget, `question on #${issue.number}`)) {
		return;
	}
	world.questions += 1;
	endTheOlderQuestion(issue);
	issue.askedToMergeByHand = asked;
	if (writes(world, budget, `needs-owner on #${issue.number}`)) {
		issue.needsOwner = true;
	}
}

function removeNeedsOwner(world: World, machine: WorldMachine, number: number, why: string): void {
	const issue = issueOf(world, number);
	if (issue) {
		issue.needsOwner = false;
	}
	note(world, `${machine.machine} removed needs-owner from #${number}: ${why}`);
}

function renewTheLease(world: World, machine: WorldMachine, action: OnRun, seen: Seen): void {
	const issue = issueOf(world, action.issue);
	if (issue?.lock?.data.machine === machine.machine) {
		moveTheLock(world, machine, issue, action.run, seen);
	}
}

function pushTheBranch(machine: WorldMachine, run: string): void {
	const local = machine.localRuns.find((candidate) => candidate.run === run);
	if (local) {
		local.branchMoved = false;
	}
}

function applyOne(world: World, machine: WorldMachine, action: Action, seen: Seen, budget: Writes): void {
	switch (action.kind) {
		case "claim-and-start":
			claimAndStart(world, machine, action, budget);
			return;
		case "publish":
			publish(world, machine, action, seen, budget);
			return;
		case "end-run":
			endRun(world, machine, action, seen, budget);
			return;
		case "renew":
			renewTheLease(world, machine, action, seen);
			return;
		case "push":
			pushTheBranch(machine, action.run);
			return;
		case "stop-local":
		case "clean-local": {
			const kept = machine.localRuns.filter((local) => local.run !== action.run);
			machine.localRuns.splice(0, machine.localRuns.length, ...kept);
			note(world, `${machine.machine} ${action.kind} ${action.run}`);
			return;
		}
		case "ask-owner":
			askOwner(world, machine, action, budget);
			return;
		case "update-branch": {
			const issue = world.issues.find((each) => each.number === action.issue);
			const pull = issue?.pull;
			if (
				issue?.open &&
				pull &&
				!pull.merged &&
				pull.mergeState === "behind" &&
				pull.head === action.head &&
				writes(world, budget, `update of #${action.pullRequest}`)
			) {
				pushNow(world, pull);
			}
			return;
		}
		case "merge":
			if (writes(world, budget, `merge of #${action.pullRequest}`)) {
				mergeInTheWorld(world, machine, action);
				writes(world, budget, `delete of run/${action.issue}`);
			}
			return;
		case "close-landed":
			closeLandedInTheWorld(world, action);
			return;
		case "owner-answered":
			removeNeedsOwner(world, machine, action.issue, "the owner answered");
			return;
		case "say-stop":
			sayTheStopOfAnIssueWithNoRun(world, action.issue, budget);
			return;
	}
}

export const describe = (actions: readonly Action[]) =>
	actions.map((action) => `${action.kind}#${action.issue}${"run" in action ? `:${action.run}` : ""}`).join(" ");
