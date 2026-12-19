import {
	type BigIntStats,
	closeSync,
	fstatSync,
	lstatSync,
	openSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { messageOf } from "../host/error-facts.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { liveWatchOf, WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { drainFileIn, runsToDrain } from "../host/machine.ts";
import { drainIdentity, releasePaths } from "../host/release-path.ts";
import { WATCH_BUILD_FILE } from "../host/watch-build.ts";
import { prepareRelease, releaseGuard, releaseWorkProblem, verifyActiveRelease } from "./release.ts";
import { type NewestVersion, pinProblem } from "./update.ts";
import {
	type Applied,
	type ApplyFacts,
	manualRecovery,
	refusedSwitch,
	type Step,
	startAndWaitForTheWatch,
	stopTheWatch,
	stopWithNoLiveRun,
	type TalkOfTheApply,
} from "./update-apply.ts";
import { beforeSwitch } from "./update-rollback.ts";
import { LABEL_OF_THE_LAUNCH_AGENT, serviceOfTheWatch } from "./update-service.ts";
import { watchState } from "./watch-receipt.ts";

type Release = ReturnType<typeof prepareRelease>;

export type ReleaseMode = "verify" | "handover" | "drain";

function publishDrainReceipt(receipt: string, owned: BigIntStats) {
	const temp = `${receipt}.new`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		try {
			writeFileSync(fd, drainIdentity(owned));
		} finally {
			closeSync(fd);
		}
		renameSync(temp, receipt);
	} finally {
		rmSync(temp, { force: true });
	}
}

function releaseDrain(runs: string, receipt: string) {
	const file = drainFileIn(runs);
	const marker = () => lstatSync(file, { bigint: true, throwIfNoEntry: false });
	let owned: BigIntStats | undefined;
	let watchMayClear = false;
	function check() {
		const current = marker();
		if (watchMayClear && !current) {
			owned = undefined;
		}
		if ((current && drainIdentity(current)) !== (owned && drainIdentity(owned))) {
			throw new Error("The drain changed. Check the operator drain before restarting.");
		}
	}
	return {
		aPersonDrainedBefore: marker() !== undefined,
		check,
		beforeStart: () => {
			check();
			if (owned) {
				publishDrainReceipt(receipt, owned);
			}
			watchMayClear = true;
		},
		launchPending: () => watchMayClear,
		verifiedStart: () => {
			check();
			watchMayClear = false;
		},
		start: () => {
			const fd = openSync(file, "wx");
			try {
				owned = fstatSync(fd, { bigint: true });
				watchMayClear = false;
			} finally {
				closeSync(fd);
			}
		},
		end: () => {
			if (owned && marker()) {
				check();
				rmSync(file);
				owned = undefined;
			}
		},
	};
}

function requireWatch(step: Step, expected: string, expectedPid?: number) {
	const service = servicePid(step);
	const { runs } = step;
	const { pid, watchCommit } = watchState({ path: runs, device: statSync(runs, { bigint: true }).dev });
	if (
		pid === undefined ||
		service !== pid ||
		(expectedPid !== undefined && expectedPid !== pid) ||
		watchCommit !== expected
	) {
		throw new Error("The launch agent, watch lock or startup receipt changed.");
	}
	return pid;
}

function stopped(runs: string) {
	return [WATCH_LOCK_FILE, WATCH_BUILD_FILE].every((name) => !lstatSync(join(runs, name), { throwIfNoEntry: false }));
}

function servicePid(step: Step) {
	const label = `gui/${step.facts.uid}/${LABEL_OF_THE_LAUNCH_AGENT}`;
	const result = step.facts.program("launchctl")({ argv: ["print", label], timeoutMs: 5000 });
	if (result.status !== 0) {
		throw new Error("Cannot verify the launch agent.");
	}
	const lines = result.stdout.split("\n").map((line) => line.trim());
	const pids = lines.filter((line) => line.startsWith("pid ="));
	if (pids.length) {
		const pid = /^pid = ([1-9]\d*)$/.exec(pids[0] ?? "")?.[1];
		if (pids.length !== 1 || !pid) {
			throw new Error("Cannot verify the launch agent PID.");
		}
		return Number(pid);
	}
	const exits = lines.filter((line) => /^(last exit code|last terminating signal) =/.test(line));
	if (!lines.includes("state = not running") || exits.length !== 1 || exits[0] !== "last exit code = 0") {
		throw new Error("Cannot verify a clean launch agent exit. Inspect the service before restarting.");
	}
	return undefined;
}

async function waitForExit(step: Step) {
	const until = step.facts.now() + 10000;
	while (servicePid(step) !== undefined) {
		if (step.facts.now() >= until) {
			return false;
		}
		await step.facts.sleep(250);
	}
	return stopped(step.runs);
}

type Switch = Step & {
	readonly cold: boolean;
	readonly drain: ReturnType<typeof releaseDrain>;
};

async function recover(step: Switch, release: Release, why: string, moved: boolean): Promise<Applied> {
	step.drain.check();
	if (moved && liveWatchOf(step.runs) !== undefined) {
		if (step.cold && (runsToDrain(step.runs).length || releaseWorkProblem(step.facts))) {
			return manualRecovery(step, why, "New work may need the replacement release.");
		}
		const failure = await stopTheWatch(step);
		if (failure) {
			return manualRecovery(step, why, failure);
		}
	} else if (!(await waitForExit(step))) {
		return manualRecovery(step, why, "Watch shutdown was not clean.");
	}
	if (moved && step.cold && (runsToDrain(step.runs).length || releaseWorkProblem(step.facts))) {
		return manualRecovery(step, why, "Check record compatibility before restoring the previous release.");
	}
	step.drain.check();
	if (moved) {
		release.restore();
	}
	const watch = await startAndWaitForTheWatch(step);
	if (typeof watch !== "number") {
		return manualRecovery(step, why, "Previous watch could not be verified.");
	}
	return refusedSwitch(step.facts, `${why} Previous watch restored on ${release.old}.`);
}

async function switchRelease(step: Switch, release: Release, target: NewestVersion): Promise<Applied> {
	const { runs, facts, talk } = step;
	let moved = false;
	let replacement: number | undefined;
	try {
		const checked = beforeSwitch(facts, target);
		const problem = checked.whyNot ?? releaseWorkProblem(facts);
		step.drain.check();
		if (!stopped(runs) || problem || checked.old !== release.old) {
			throw new Error(problem ?? "Source, drain or watch changed after stop.");
		}
		release.switchTo();
		moved = true;
		const verifyStarted = (pid: number) => {
			replacement = pid;
			requireWatch(step, target.commit, pid);
			step.drain.verifiedStart();
		};
		const watch = await startAndWaitForTheWatch({ ...step, verifyStarted });
		if (typeof watch !== "number") {
			throw new Error("Replacement watch did not confirm the requested build.");
		}
		talk.tell(`Release switch ${release.old} -> ${target.commit}; verified watch PID ${watch}.`);
		release.finish(talk.tell);
		return { outcome: "updated", watch, release: target.commit };
	} catch (error) {
		const beforeStop = () => {
			requireWatch(step, target.commit, replacement);
			step.drain.check();
		};
		return await recover({ ...step, beforeStop }, release, messageOf(error), moved);
	}
}

function guardedSwitch(initial: Step, drain: Switch["drain"], cold: boolean, old: string, pid: number): Switch {
	const verifyStarted = (watch: number) => {
		requireWatch(initial, old, watch);
		drain.verifiedStart();
	};
	const launchObserved = () => {
		const observed = !stopped(initial.runs) || servicePid(initial) !== undefined;
		drain.check();
		return observed;
	};
	return {
		...initial,
		drain,
		cold,
		verifyStarted,
		beforeStop: (restarted) => verifyStarted(restarted ?? pid),
		afterStop: async () => {
			if (!(await waitForExit(initial))) {
				throw new Error("Watch shutdown was not clean.");
			}
			drain.check();
		},
		beforeStart: () => {
			if (launchObserved()) {
				throw new Error("Watch shutdown was not clean.");
			}
			drain.beforeStart();
		},
		launchObserved,
	};
}

async function handover(
	initial: Step,
	target: NewestVersion,
	mode: ReleaseMode,
	drain: Switch["drain"],
): Promise<Applied> {
	const { facts, talk } = initial;
	if (drain.aPersonDrainedBefore) {
		return refusedSwitch(facts, "An operator drain prevents handover.");
	}
	if (mode === "verify") {
		verifyActiveRelease(facts, target.commit);
		const problem = pinProblem(facts, target.commit);
		if (problem) {
			return refusedSwitch(facts, problem);
		}
		const watch = requireWatch(initial, target.commit);
		drain.check();
		return { outcome: "updated", watch, release: target.commit };
	}
	const release = prepareRelease(facts, target.commit, facts.rollback?.repository);
	const problem = pinProblem(facts, target.commit) ?? releaseWorkProblem(facts);
	if (problem) {
		return refusedSwitch(facts, problem);
	}
	const pid = requireWatch(initial, release.old);
	drain.check();
	if (talk.interrupt.aborted) {
		return { outcome: "interrupted", drain: "removed" };
	}
	const step = guardedSwitch(initial, drain, mode === "drain", release.old, pid);
	try {
		if (step.cold) {
			const result = await stopWithNoLiveRun(step, target.commit, drain);
			if ("outcome" in result) {
				return result;
			}
		} else {
			talk.tell("Handing over at the tick boundary. Detached runs keep their starting release.");
			const failure = await stopTheWatch(step);
			if (failure) {
				return manualRecovery(step, failure, "Do not force a restart. Verify the watch lock and startup receipt.");
			}
		}
		return await switchRelease(step, release, target);
	} finally {
		drain.end();
	}
}

function handoverFailure(facts: ApplyFacts, why: string): Applied {
	return {
		outcome: "failed",
		why,
		after: ["Inspect current, the drain, the watch and the release lock before retrying."],
		log: { file: limenPlacesOf(facts).watchLog, lines: undefined },
	};
}

export async function applyRelease(
	facts: ApplyFacts,
	target: NewestVersion,
	talk: TalkOfTheApply,
	mode: ReleaseMode,
): Promise<Applied> {
	const normal = serviceOfTheWatch(facts);
	if ("problem" in normal) {
		return { outcome: "no-service", ...normal };
	}
	const label = `gui/${facts.uid}/${LABEL_OF_THE_LAUNCH_AGENT}`;
	const service = {
		...normal,
		stop: { binary: "launchctl", argv: ["kill", "SIGTERM", label] },
		start: { binary: "launchctl", argv: ["kickstart", label] },
	};
	let unlock: (() => void) | undefined;
	let drain: Switch["drain"] | undefined;
	let result: Applied;
	try {
		unlock = releaseGuard(facts);
		const { runs } = limenPlacesOf(facts);
		drain = releaseDrain(runs, releasePaths(facts).drainReceipt);
		result = await handover({ facts, runs, service, talk }, target, mode, drain);
	} catch (error) {
		result = handoverFailure(facts, `Release handover failed: ${messageOf(error)}`);
	}
	if (drain?.launchPending()) {
		talk.tell("Watch startup unconfirmed. Keep the release guard until the launch is reconciled.");
		return result;
	}
	try {
		unlock?.();
	} catch (error) {
		const reason = result.outcome === "failed" ? `${result.why} ` : "";
		return handoverFailure(facts, `${reason}Inspect the release guard: ${messageOf(error)}`);
	}
	return result;
}
