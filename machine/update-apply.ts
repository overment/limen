import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { limenPlacesOf } from "../host/limen-home.ts";
import { liveWatchOf } from "../host/lock-file.ts";
import { drainFileIn, drainsIn, type RunToDrain, recoverySteps, runsToDrain, workToRecover } from "../host/machine.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { readConfig } from "./reading.ts";
import { type NewestVersion, pinProblem } from "./update.ts";
import { legacyDotRuns } from "./update-legacy.ts";
import { beforeSwitch, moveTo, restoreCopy, rollbackProblem, type SwitchFacts } from "./update-rollback.ts";
import {
	endOfTheLog,
	type ServiceFacts,
	type ServiceOfTheWatch,
	serviceOfTheWatch,
	whyTheCommandFailed,
} from "./update-service.ts";

export type ApplyFacts = SwitchFacts &
	ServiceFacts & {
		readonly now: () => number;
		readonly sleep: (ms: number, stop?: AbortSignal) => Promise<void>;
	};
export type TalkOfTheApply = { readonly interrupt: AbortSignal; readonly tell: (line: string) => void };
type EndOfTheLog = { readonly file: string; readonly lines: readonly string[] | undefined };
export type Applied =
	| { readonly outcome: "updated"; readonly watch: number; readonly release?: string }
	| { readonly outcome: "interrupted"; readonly drain: "removed" | "stays" }
	| { readonly outcome: "no-service"; readonly problem: string; readonly fix: string }
	| {
			readonly outcome: "failed";
			readonly why: string;
			readonly after: readonly string[];
			readonly log: EndOfTheLog;
	  };

type Drain = { readonly aPersonDrainedBefore: boolean; readonly start: () => void; readonly end: () => void };
export type Step = {
	readonly facts: ApplyFacts;
	readonly service: ServiceOfTheWatch;
	readonly runs: string;
	readonly talk: TalkOfTheApply;
	readonly beforeStop?: (restarted?: number) => void;
	readonly afterStop?: () => Promise<void>;
	readonly beforeStart?: () => void;
	readonly launchObserved?: () => boolean;
	readonly verifyStarted?: (watch: number) => void;
};

const PAUSE_BETWEEN_TWO_LOOKS_AT_THE_RUNS_MS = 5000;
const MOST_MS_TO_FINISH_A_RUN = 300_000;
const PAUSE_BETWEEN_TWO_LOOKS_AT_THE_WATCH_MS = 1000;
const MOST_MS_UNTIL_THE_WATCH_LEAVES_THE_RUNS = 90_000;
const MOST_MS_UNTIL_A_WATCH_HOLDS_THE_RUNS = 60_000;
const A_WATCH_THAT_STAYS_HOLDS_THE_RUNS_FOR_MS = 5000;
const MOST_TRIES_TO_START_THE_SERVICE = 3;
const PAUSE_BEFORE_THE_NEXT_TRY_TO_START_MS = 2000;
const LETTERS_OF_A_SHORT_COMMIT = 7;
const MS_IN_A_SECOND = 1000;

const noInterrupt = () => new AbortController().signal;
const shortOf = (commit: string) => commit.slice(0, LETTERS_OF_A_SHORT_COMMIT);
const shownCommand = ({ binary, argv }: ServiceOfTheWatch["start"]) => [binary, ...argv].join(" ");

export function drainOfTheUpdate(runs: string): Drain {
	const file = drainFileIn(runs);
	const previous = lstatSync(file, { throwIfNoEntry: false });
	const contents = previous?.isFile() ? readFileSync(file) : "";
	const start = () => {
		if (!existsSync(file)) {
			mkdirSync(runs, { recursive: true });
			writeFileSync(file, contents, { flag: "wx", mode: previous?.mode });
		}
	};
	return {
		aPersonDrainedBefore: previous !== undefined,
		start,
		end: () => {
			if (previous === undefined) {
				rmSync(file, { force: true });
			} else {
				start();
			}
		},
	};
}

const nameOfRun = ({ facts }: RunToDrain) => `${facts.run} (${facts.repository})`;

type Refusal = { readonly why: string; readonly work: readonly RunToDrain[]; readonly recovery?: string };
type Drained = { readonly deferred: readonly string[] };

function unlisted(work: readonly RunToDrain[], repositories: readonly string[]) {
	return work.filter(({ facts }) => !repositories.includes(facts.repository));
}

function workAfterStop({ runs, facts }: Step, { deferred }: Drained) {
	if (facts.rollback) {
		return [];
	}
	const work = runsToDrain(runs);
	if (deferred.length === 0) {
		return work;
	}
	const config = readConfig(facts);
	if (config.kind !== "read" || unlisted(work, config.config.repositories).length > 0) {
		return work;
	}
	return work.filter((run) => run.processAlive || run.hasResult || !deferred.includes(run.folder.root));
}

function legacyRefusal(runs: string): Refusal | undefined {
	const { pending, uncertain } = legacyDotRuns(runs);
	if (pending.length === 0 && uncertain.length === 0) {
		return undefined;
	}
	return {
		why: "The watch skips legacy run folders starting with a dot. They need manual recovery.",
		work: pending,
		recovery: [
			...uncertain.map((folder) => `Cannot verify ${folder}.`),
			"Check the issue lock and end comment. After all run processes stop,",
			"archive each whole folder outside the runs folder without publishing.",
		].join(" "),
	};
}

async function untilNoRunIsLive({ facts, runs, talk }: Step): Promise<Drained | Refusal | "interrupted"> {
	let namedBefore = "";
	const started = facts.now();
	const deadlines = new Map<string, number>();
	while (!talk.interrupt.aborted) {
		const legacy = legacyRefusal(runs);
		if (legacy) {
			return legacy;
		}
		const work = runsToDrain(runs);
		if (work.length === 0) {
			return { deferred: [] };
		}
		const config = readConfig(facts);
		if (config.kind !== "read") {
			return { why: config.reason, work };
		}
		const { repositories, limits } = config.config;
		const missing = unlisted(work, repositories);
		if (missing.length > 0) {
			return { why: `Repository not listed with this spelling in ${config.path}.`, work: missing };
		}
		if (liveWatchOf(runs) === undefined) {
			if (deadlines.size > 0 || work.some((run) => run.processAlive || run.hasResult)) {
				return { why: "No watch holds the runs folder. Start the watch to recover the work.", work };
			}
			return { deferred: work.map(({ folder }) => folder.root) };
		}
		const now = facts.now();
		const mostRunMs = limits?.mostRunMs ?? PROPOSED_LIMITS.mostRunMs;
		const stalled = work.filter(({ folder, processAlive, hasResult }) => {
			const until = (processAlive && !hasResult ? started + mostRunMs : now) + MOST_MS_TO_FINISH_A_RUN;
			const deadline = Math.min(deadlines.get(folder.root) ?? until, until);
			deadlines.set(folder.root, deadline);
			return now >= deadline;
		});
		if (stalled.length > 0) {
			return { why: "The drain timed out. Check watch.log for failed reads or writes.", work: stalled };
		}
		const names = work.map(nameOfRun).join(", ");
		if (names !== namedBefore) {
			talk.tell(`Waiting until each live run ends: ${names}. Ctrl-C ends the wait and changes nothing else.`);
			namedBefore = names;
		}
		await facts.sleep(PAUSE_BETWEEN_TWO_LOOKS_AT_THE_RUNS_MS, talk.interrupt);
	}
	return "interrupted";
}

export async function stopTheWatch(step: Step, restarted?: number): Promise<string | undefined> {
	const { facts, service, runs } = step;
	step.beforeStop?.(restarted);
	const whyNotStopped = whyTheCommandFailed(facts, service.stop);
	const end = facts.now() + MOST_MS_UNTIL_THE_WATCH_LEAVES_THE_RUNS;
	for (;;) {
		const holder = liveWatchOf(runs);
		if (holder === undefined) {
			if (step.afterStop) {
				await step.afterStop();
			}
			return whyNotStopped;
		}
		if (facts.now() >= end) {
			const command = whyNotStopped ?? `${shownCommand(service.stop)} ended with exit code 0`;
			const waited = MOST_MS_UNTIL_THE_WATCH_LEAVES_THE_RUNS / MS_IN_A_SECOND;
			return `The stop of ${service.inWords} did not end the watch: process ${holder} holds ${runs} after ${waited} s. ${command}.`;
		}
		await facts.sleep(PAUSE_BETWEEN_TWO_LOOKS_AT_THE_WATCH_MS, noInterrupt());
	}
}

async function startTheService({ facts, service, beforeStart, launchObserved }: Step): Promise<string | undefined> {
	let whyNotStarted: string | undefined;
	beforeStart?.();
	for (let attempt = 1; attempt <= MOST_TRIES_TO_START_THE_SERVICE; attempt += 1) {
		whyNotStarted = whyTheCommandFailed(facts, service.start);
		if (whyNotStarted === undefined) {
			return undefined;
		}
		await facts.sleep(PAUSE_BEFORE_THE_NEXT_TRY_TO_START_MS, noInterrupt());
		if (launchObserved?.()) {
			return undefined;
		}
	}
	return whyNotStarted;
}

function whyNoWatchHoldsTheRuns(runs: string): string {
	const waited = MOST_MS_UNTIL_A_WATCH_HOLDS_THE_RUNS / MS_IN_A_SECOND;
	if (drainsIn(runs)) {
		return `after ${waited} s ${drainFileIn(runs)} is still there, so no watch started on ${runs}`;
	}
	const stays = A_WATCH_THAT_STAYS_HOLDS_THE_RUNS_FOR_MS / MS_IN_A_SECOND;
	return `after ${waited} s no live watch held ${runs} for ${stays} s`;
}

async function untilAWatchHoldsTheRuns({ facts, runs, verifyStarted }: Step): Promise<number | string> {
	const end = facts.now() + MOST_MS_UNTIL_A_WATCH_HOLDS_THE_RUNS;
	let holder: number | undefined;
	let holdsSince = 0;
	for (;;) {
		const now = facts.now();
		const seen = drainsIn(runs) ? undefined : liveWatchOf(runs);
		if (seen !== holder) {
			holder = seen;
			holdsSince = now;
		}
		if (holder !== undefined && now - holdsSince >= A_WATCH_THAT_STAYS_HOLDS_THE_RUNS_FOR_MS) {
			verifyStarted?.(holder);
			return holder;
		}
		if (now >= end) {
			return whyNoWatchHoldsTheRuns(runs);
		}
		await facts.sleep(PAUSE_BETWEEN_TWO_LOOKS_AT_THE_WATCH_MS, noInterrupt());
	}
}

export async function startAndWaitForTheWatch(step: Step): Promise<number | string> {
	const whyNotStarted = await startTheService(step);
	const noWatchCanCome = whyNotStarted !== undefined && liveWatchOf(step.runs) === undefined;
	if (noWatchCanCome) {
		return whyNotStarted;
	}
	return await untilAWatchHoldsTheRuns(step);
}

async function failedAndTheServiceStartsAgain(step: Step, drain: Drain, why: string, copy: string): Promise<Applied> {
	const { facts, service } = step;
	const watch = await startAndWaitForTheWatch(step);
	drain.end();
	const started =
		typeof watch === "number"
			? `${service.inWords} started again: the watch is process ${watch}.`
			: `${service.inWords} did not start the watch again: ${watch}. Start it with: ${shownCommand(service.start)}`;
	const { watchLog } = limenPlacesOf(facts);
	return { outcome: "failed", why, after: [copy, started], log: { file: watchLog, lines: endOfTheLog(watchLog) } };
}

export function refusedSwitch(facts: ApplyFacts, why: string): Applied {
	return {
		outcome: "failed",
		why,
		after: ["The copy did not move."],
		log: { file: limenPlacesOf(facts).watchLog, lines: undefined },
	};
}

async function readyToStop(step: Step, target: string): Promise<Drained | Refusal | "interrupted"> {
	if (step.facts.rollback) {
		const why = rollbackProblem(step.facts, step.facts.rollback, true);
		if (step.talk.interrupt.aborted) {
			return "interrupted";
		}
		return why ? { why, work: [], recovery: "Check the rollback pair and work before retrying." } : { deferred: [] };
	}
	const waited = await untilNoRunIsLive(step);
	if (waited === "interrupted" || "why" in waited) {
		return waited;
	}
	const changed = pinProblem(step.facts, target);
	return changed ? { why: changed, work: [], recovery: "Check the pinned commit before retrying." } : waited;
}

export async function stopWithNoLiveRun(step: Step, target: string, drain: Drain): Promise<Drain | Applied> {
	const { runs, talk, service } = step;
	let restarted: number | undefined;
	for (;;) {
		drain.start();
		talk.tell(`This machine drains: ${drainFileIn(runs)} is there, so the watch starts no new run.`);
		const waited = await readyToStop(step, target);
		if (waited === "interrupted") {
			drain.end();
			return { outcome: "interrupted", drain: drain.aPersonDrainedBefore ? "stays" : "removed" };
		}
		if ("why" in waited) {
			drain.end();
			const { watchLog } = limenPlacesOf(step.facts);
			const state = drain.aPersonDrainedBefore ? "The existing drain stays." : "The update removed its drain.";
			const recovery = waited.recovery ?? recoverySteps(runs);
			const after = [...waited.work.map(workToRecover), recovery, `The copy did not move. ${state}`];
			return { outcome: "failed", why: waited.why, after, log: { file: watchLog, lines: endOfTheLog(watchLog) } };
		}
		talk.tell(`No run is live. Stopping ${service.inWords}.`);
		const whyNotStopped = await stopTheWatch(step, restarted);
		if (whyNotStopped !== undefined) {
			return await failedAndTheServiceStartsAgain(step, drain, whyNotStopped, "The copy did not move.");
		}
		const legacy = legacyRefusal(runs);
		if (legacy) {
			const why = [legacy.why, ...legacy.work.map(workToRecover), legacy.recovery].join(" ");
			return await failedAndTheServiceStartsAgain(step, drain, why, "The copy did not move.");
		}
		const pending = workAfterStop(step, waited);
		if (pending.length === 0) {
			return drain;
		}
		const names = pending.map(nameOfRun).join(", ");
		talk.tell(`Work remains after the stop: ${names}. The service starts again, and so does the wait.`);
		const watch = await startAndWaitForTheWatch(step);
		if (typeof watch !== "number") {
			drain.end();
			const why = `${service.inWords} did not start the watch again for ${names}: ${watch}.`;
			const { watchLog } = limenPlacesOf(step.facts);
			const after = ["The copy did not move.", `Start the watch with: ${shownCommand(service.start)}`];
			return { outcome: "failed", why, after, log: { file: watchLog, lines: endOfTheLog(watchLog) } };
		}
		restarted = watch;
	}
}

export function manualRecovery(step: Step, why: string, problem: string): Applied {
	const { watchLog } = limenPlacesOf(step.facts);
	const after = [
		`Automatic recovery stopped: ${problem}`,
		"Check the service, drain and checkout manually before restarting.",
	];
	return { outcome: "failed", why, after, log: { file: watchLog, lines: endOfTheLog(watchLog) } };
}

async function switchAndStart(step: Step, drain: Drain, newest: NewestVersion): Promise<Applied> {
	const { facts, talk, service } = step;
	const { old, whyNot } = beforeSwitch(facts, newest);
	if (old === undefined || whyNot !== undefined) {
		const why = `The watch stopped, and the copy cannot move: ${whyNot}`;
		return await failedAndTheServiceStartsAgain(step, drain, why, "The copy did not move.");
	}
	talk.tell(`The watch stopped. Moving the copy from commit ${shortOf(old)} to commit ${newest.short}.`);
	const whyNotMoved = moveTo(facts, newest.commit);
	if (whyNotMoved !== undefined) {
		const why = `The copy did not move to commit ${newest.short}: ${whyNotMoved}.`;
		return await failedAndTheServiceStartsAgain(step, drain, why, "Check the checkout with git status.");
	}
	talk.tell(`The copy is at commit ${newest.short}. Starting ${service.inWords}.`);
	const watch = await startAndWaitForTheWatch(step);
	if (typeof watch === "number") {
		return { outcome: "updated", watch };
	}
	talk.tell(`The watch of the new version is not healthy. Going back to commit ${shortOf(old)}.`);
	const whyNotStopped = await stopTheWatch(step);
	const why = `The watch of the new version (commit ${newest.short}) is not healthy: ${watch}.`;
	const problem = whyNotStopped ?? restoreCopy(facts, newest.commit, old);
	if (problem) {
		return manualRecovery(step, why, problem);
	}
	return await failedAndTheServiceStartsAgain(step, drain, why, `The copy is at the old commit ${shortOf(old)} again.`);
}

export async function applyUpdate(facts: ApplyFacts, newest: NewestVersion, talk: TalkOfTheApply): Promise<Applied> {
	const service = serviceOfTheWatch(facts);
	if ("problem" in service) {
		return { outcome: "no-service", ...service };
	}
	const step: Step = { facts, service, runs: limenPlacesOf(facts).runs, talk };
	const changed = facts.rollback ? rollbackProblem(facts, facts.rollback, false) : pinProblem(facts, newest.commit);
	if (changed) {
		return refusedSwitch(facts, changed);
	}
	const requested = drainOfTheUpdate(step.runs);
	if (facts.rollback && requested.aPersonDrainedBefore) {
		return refusedSwitch(facts, "An existing .drain prevents rollback.");
	}
	const drain = await stopWithNoLiveRun(step, newest.commit, requested);
	if ("outcome" in drain) {
		return drain;
	}
	return await switchAndStart(step, drain, newest);
}
