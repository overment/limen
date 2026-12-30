import { readFileSync } from "node:fs";
import { join } from "node:path";
import { RESULT_FILE } from "../extension/record.ts";
import { outcomeOf, whatTheOutcomeDoes } from "../extension/roles.ts";
import { asksTheOwner } from "../github/answers.ts";
import { deleteLock, type Lock, moveLock, NO_LOCK, shaOfLock } from "../github/claim.ts";
import { publicationFailedComment } from "../github/documents.ts";
import { changeLabels, closeAsCompleted } from "../github/gh.ts";
import { type Handoff, readHandoff } from "../github/handoff.ts";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import type { Origin } from "../github/origin.ts";
import { type EndedMark, endedMarkLine } from "../github/run-mark.ts";
import { OUTCOME_OF_A_DEAD_RUN, type RunMark } from "../loop/world.ts";
import { partsThatAskTheOwner } from "./act-owner.ts";
import { secretsOfTheMachine } from "./engine.ts";
import { messageOf } from "./error-facts.ts";
import { keepFriction } from "./friction.ts";
import type { LocalRunHere } from "./machine.ts";
import { sawUpToWithTheNotes } from "./notes.ts";
import { engineInTheOrigin, type Host, localRunOf, runInTheView, type TickState } from "./tick-state.ts";

type Step = { readonly handoff: Handoff } | { readonly problem: string };

function handoffOf(host: Host, { folder, facts }: Pick<LocalRunHere, "folder" | "facts">): Step {
	try {
		const resultJson = readFileSync(join(folder.record, RESULT_FILE), "utf8");
		return { handoff: readHandoff(resultJson, secretsOfTheMachine(host.engine.environment), facts.issue) };
	} catch (error) {
		return { problem: `the handoff in result.json cannot be read: ${messageOf(error)}` };
	}
}

function originOfRun(tick: TickState, local: LocalRunHere, run: string): Origin {
	const role = runInTheView(tick, run)?.role ?? tick.read.view.role;
	const { sandbox, model, engineProfile } = local.facts;
	return { run, machine: tick.host.machine, sandbox, role, model: engineInTheOrigin(model, engineProfile) };
}

export function commentOfFailedPublication(
	tick: TickState,
	reason: string,
	origin: Origin,
	mark: EndedMark,
	code?: EndOfARun["code"] & { readonly baseCommit: string },
): string {
	const { host, read } = tick;
	const recovery = code && {
		branch: code.branch,
		base: code.base,
		baseCommit: code.baseCommit,
		commit: code.head,
		repository: host.repository,
		writer: host.markAuthor,
	};
	const question = { issue: read.issue, reason, origin, recovery };
	const parts = [...partsThatAskTheOwner(host, read), endedMarkLine(mark)];
	return publicationFailedComment(host.templates, question, parts);
}

export type Pushed = { readonly head: string } | { readonly problem: string };
export type EndedRun = RunMark & EndedMark;
export type EndOfARun = {
	readonly mark: EndedRun;
	readonly origin: Origin;
	readonly code: { readonly branch: string; readonly base: string; readonly head: string };
	readonly review?: { readonly pullRequest: number; readonly commit: string };
	readonly handoff?: Handoff;
	readonly problem?: string;
};
type WrittenEnd = {
	readonly mark: RunMark;
	readonly asks: boolean;
	readonly pullRequest?: number;
	readonly candidate?: string;
};

export function lineOf(mark: EndedRun): EndedMark {
	const { attempt, ...line } = mark;
	return line;
}

export const endedAs = (mark: RunMark, outcome: string, now: number): EndedRun => ({
	...mark,
	state: "ended",
	outcome,
	endedAt: now,
});

export function theLockMovedSinceThisTickReadIt(issue: number, held: string): string {
	const holds = held === NO_LOCK ? "no lock is there" : `it holds ${held.slice(0, 7)}`;
	return `the lock of #${issue} moved since this tick read it (${holds}), so nothing is written`;
}

export function lockMovedForTheEnd(tick: TickState, run: string): Lock | string {
	const { host, read } = tick;
	const lock = read.lock;
	if (lock?.data.run !== run) {
		return `the lock of #${read.view.number} does not hold it, so nothing is written`;
	}
	const sawUpTo = sawUpToWithTheNotes(read, localRunOf(tick, run), lock.data.sawUpTo);
	const data = { ...lock.data, machine: host.machine, sawUpTo, expiresAt: host.now() + host.limits.leaseMs };
	const moved = moveLock(host.locks, lock.issue, lock.sha, data);
	if (moved.lock === "refused") {
		return theLockMovedSinceThisTickReadIt(lock.issue, moved.held);
	}
	return { issue: lock.issue, sha: moved.sha, data };
}

export function endThatIsWritten(tick: TickState, run: string): WrittenEnd | undefined {
	const written = tick.read.marks.find(({ mark }) => mark.run === run);
	const comment = written && tick.read.comments.find((each) => each.id === written.commentId);
	return written && { mark: written.mark, asks: comment !== undefined && asksTheOwner(comment.body) };
}

export function requireLiveLock(
	host: Host,
	lock: Lock,
	code?: EndOfARun["code"],
	held = shaOfLock(host.locks, lock.issue),
) {
	if (held !== lock.sha || host.now() >= lock.data.expiresAt) {
		const check = code ? `${code.branch} at ${code.head} against ${code.base}` : `the end of ${lock.data.run}`;
		throw new Error(
			`lost the lock of #${lock.issue}; check ${check} under the current lock before resuming publication`,
		);
	}
}

function nothingIsLeftToDo({ read: { view } }: TickState, mark: RunMark): boolean {
	const opensAPullRequest = (run: RunMark) => whatTheOutcomeDoes(run.role, run.outcome).publishesAPullRequest === true;
	const anInputWaits = view.inputs.some((input) => input.at > mark.sawUpTo);
	return (
		whatTheOutcomeDoes(mark.role, mark.outcome).closesTheTask === true &&
		!mark.publicationFailed &&
		!anInputWaits &&
		!view.runs.some(opensAPullRequest)
	);
}

export function labelAndReleaseTheLock(
	tick: TickState,
	lock: Lock,
	{ mark, asks, pullRequest, candidate }: WrittenEnd,
): void {
	const { host } = tick;
	if (asks) {
		requireLiveLock(host, lock);
		changeLabels(host.gh, host.repository, lock.issue, { add: [NEEDS_OWNER_LABEL], remove: [] });
	} else if (nothingIsLeftToDo(tick, mark)) {
		requireLiveLock(host, lock);
		closeAsCompleted(host.gh, host.repository, lock.issue);
	}
	const released = deleteLock(host.locks, lock.issue, lock.sha);
	if (released.lock === "written") {
		const local = host.records?.find(
			({ facts }) =>
				facts.repository === host.repository &&
				facts.issue === lock.issue &&
				facts.run === mark.run &&
				facts.attempt === mark.attempt,
		);
		if (local) {
			keepFriction(host, local, mark);
		}
		const step = local ? handoffOf(host, local) : undefined;
		const summary = step && "handoff" in step ? step.handoff.summary : undefined;
		host.trace?.send(
			{
				repository: host.repository,
				issue: lock.issue,
				measurement: {
					publisher: host.machine,
					workerOutcome: mark.outcome,
					ownerHold: asks,
					base: local?.facts.base,
					branch: local?.facts.branch,
					sandbox: local?.facts.sandbox,
					engineProfile: local?.facts.engineProfile,
					start: local?.facts.startFacts,
					reviewedHead: local?.facts.review?.commit,
					pullRequest: local?.facts.review?.pullRequest ?? pullRequest,
					candidate,
				},
				issueTitle: tick.read.issue.title,
				run: mark.run,
				...(mark.build ? { build: mark.build } : {}),
				attempt: mark.attempt,
				machine: mark.machine,
				role: mark.role,
				started: local?.facts.started,
				endedAt: mark.endedAt,
				model: local?.facts.model,
				outcome: mark.publicationFailed ? "publication-failed" : mark.outcome,
				...(summary ? { summary } : {}),
			},
			local?.folder.record,
		);
	}
}

export function endOfThePublication(tick: TickState, local: LocalRunHere, mark: RunMark, pushed: Pushed): EndOfARun {
	const { facts } = local;
	const step = handoffOf(tick.host, local);
	const handoff = "handoff" in step ? step.handoff : undefined;
	const problemOfTheHandoff = "problem" in step ? step.problem : undefined;
	const problem = "problem" in pushed ? pushed.problem : problemOfTheHandoff;
	const head = "head" in pushed ? pushed.head : facts.pushed;
	const outcome = handoff ? outcomeOf(handoff.role, handoff) : OUTCOME_OF_A_DEAD_RUN;
	const repair = facts.checksRepair ? { checksRepair: facts.checksRepair } : {};
	return {
		mark: { ...endedAs(mark, outcome, tick.host.now()), ...repair },
		origin: originOfRun(tick, local, facts.run),
		code: { branch: facts.branch, base: facts.defaultBranch, head },
		...(facts.review ? { review: { pullRequest: facts.review.pullRequest, commit: facts.review.commit } } : {}),
		...(handoff ? { handoff } : {}),
		...(problem ? { problem } : {}),
	};
}
