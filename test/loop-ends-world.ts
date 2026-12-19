import type { RunMark } from "../loop/world.ts";
import {
	aPersonMerges,
	OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD,
	openOrPushThePullRequest,
} from "./loop-pull-world.ts";
import { applyTheReview, type Verdict } from "./loop-review-world.ts";
import { chance, note, setNeedsOwner, type World, type WorldIssue, type WorldMachine } from "./loop-world.ts";

export type WorldEnd = { readonly mark: RunMark; readonly verdict?: Verdict };
export type Seen = ReadonlyMap<number, number>;
export type Writes = { left: number };
export const NO_STOP = (): Writes => ({ left: Number.POSITIVE_INFINITY });
type Document = { readonly key: string; readonly write: () => void };

export const OUTCOMES_OF_THE_LOOP = ["died", "stopped"];
const OUTCOME_THAT_ASKS_THE_OWNER = "blocked";

export function writes(world: World, budget: Writes, what: string): boolean {
	if (budget.left <= 0) {
		world.stopsBetweenWrites += 1;
		const kind = what.split(/[: ]/)[0] ?? what;
		world.stoppedBefore.set(kind, (world.stoppedBefore.get(kind) ?? 0) + 1);
		note(world, `the machine stopped before: ${what}`);
		return false;
	}
	budget.left -= 1;
	return true;
}

export function written(world: World, key: string): void {
	world.written.set(key, (world.written.get(key) ?? 0) + 1);
}
export const isWritten = (world: World, key: string) => (world.written.get(key) ?? 0) > 0;

function documentsOf(world: World, issue: WorldIssue, end: WorldEnd): Document[] {
	const run = end.mark.run;
	if (end.verdict) {
		const verdict = end.verdict;
		const review = { key: `review:${run}`, write: () => applyTheReview(world, issue, run, verdict) };
		return isWritten(world, review.key) ? [] : [review];
	}
	const opensAPullRequest = OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD.includes(end.mark.outcome);
	const pullIsOpen = issue.pull !== undefined && !issue.pull.merged;
	const pull =
		opensAPullRequest && !pullIsOpen
			? [{ key: `pr:${issue.number}:${run}`, write: () => openOrPushThePullRequest(world, issue) }]
			: [];
	const comment = { key: `pr-comment:${run}`, write: () => undefined };
	const onThePull = opensAPullRequest && !isWritten(world, comment.key) ? [comment] : [];
	return [...pull, ...onThePull];
}

function setTheEndedMark(world: World, issue: WorldIssue, mark: RunMark): void {
	written(world, `mark:${mark.run}`);
	if (!issue.runs.some((each) => each.attempt === mark.attempt)) {
		issue.runs.push({ ...mark });
		issue.runs.sort((a, b) => a.attempt - b.attempt);
	}
}

export function moveTheLock(world: World, machine: WorldMachine, issue: WorldIssue, run: string, seen: Seen): boolean {
	const lock = issue.lock;
	if (lock?.data.run !== run || lock.sha !== seen.get(issue.number)) {
		note(world, `${machine.machine} wrote nothing for ${run}: the lock of #${issue.number} moved since its read`);
		return false;
	}
	world.lastSha += 1;
	const expiresAt = world.now + world.limits.leaseMs;
	issue.lock = { ...lock, sha: world.lastSha, data: { ...lock.data, machine: machine.machine, expiresAt } };
	return true;
}

export function writeTheEnd(world: World, issue: WorldIssue, end: WorldEnd, budget: Writes): boolean {
	const run = end.mark.run;
	if (issue.runs.some((each) => each.run === run)) {
		return true;
	}
	const documents = OUTCOMES_OF_THE_LOOP.includes(end.mark.outcome) ? [] : documentsOf(world, issue, end);
	for (const document of documents) {
		if (!writes(world, budget, document.key)) {
			return false;
		}
		document.write();
		written(world, document.key);
	}
	if (!writes(world, budget, `mark:${run}`)) {
		return false;
	}
	setTheEndedMark(world, issue, end.mark);
	return true;
}

export function labelAndReleaseTheLock(world: World, issue: WorldIssue, run: string, budget: Writes): boolean {
	const outcome = issue.runs.find((each) => each.run === run)?.outcome;
	if (!writes(world, budget, `labels:${run}`)) {
		return false;
	}
	const asksAnew = !issue.needsOwner || issue.askedToMergeByHand !== undefined;
	if (outcome === OUTCOME_THAT_ASKS_THE_OWNER && asksAnew) {
		setNeedsOwner(issue);
	}
	if (!writes(world, budget, `lock:${run}`)) {
		return false;
	}
	if (issue.lock?.data.run === run) {
		issue.lock = undefined;
	}
	return true;
}

export function aPersonMergesSometimes(world: World, issue: WorldIssue, outcome: string): void {
	if (OUTCOMES_THAT_OPEN_A_PULL_REQUEST_IN_THE_WORLD.includes(outcome) && !world.teamsRunAlone && chance(world, 0.4)) {
		aPersonMerges(world, issue);
	}
}
