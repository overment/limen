import { moveLock } from "../github/claim.ts";
import { endThatIsWritten, theLockMovedSinceThisTickReadIt } from "./end-of-a-run.ts";
import { messageOf } from "./error-facts.ts";
import type { LocalRunHere } from "./machine.ts";
import { offerTheNewestBase } from "./newest-base.ts";
import { sawUpToWithTheNotes } from "./notes.ts";
import { endedAndItsParentDidNotCollectIt, endWhatTheRunLeft, processAlive, stopProcessTree } from "./process.ts";
import { pushAndRemember } from "./push.ts";
import { isOver, markOver } from "./run-folder.ts";
import { type ActionOf, localRunOf, type TickState } from "./tick-state.ts";

const MOST_WAIT_FOR_AN_ENGINE_TO_END_AFTER_SIGTERM_MS = 2000;
const LOOK_AGAIN_FOR_THE_ENGINE_AFTER_MS = 25;

function engineThatIsEnded(local: LocalRunHere): string {
	if (!local.processAlive) {
		return "";
	}
	try {
		stopProcessTree(local.facts.pid, "SIGKILL");
		return `ended the engine process ${local.facts.pid}`;
	} catch (error) {
		return `the engine process ${local.facts.pid} is not ended: ${messageOf(error)}`;
	}
}

function pauseThisThread(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)), 0, 0, ms);
}

const engineStillRuns = (pid: number) => processAlive(pid) && !endedAndItsParentDidNotCollectIt(pid);

function waitWhileTheEngineRuns(pid: number, mostWaitMs: number): void {
	for (const end = Date.now() + mostWaitMs; engineStillRuns(pid) && Date.now() < end; ) {
		pauseThisThread(LOOK_AGAIN_FOR_THE_ENGINE_AFTER_MS);
	}
}

function engineThatIsAskedToEndAndThenEnded(pid: number, mostWaitMs: number): string {
	if (!processAlive(pid)) {
		return "";
	}
	try {
		stopProcessTree(pid, "SIGTERM");
		waitWhileTheEngineRuns(pid, mostWaitMs);
		const endedOnSigterm = !engineStillRuns(pid);
		if (processAlive(pid)) {
			stopProcessTree(pid, "SIGKILL");
		}
		return endedOnSigterm
			? `the engine process ${pid} ended on SIGTERM`
			: `sent SIGKILL to the engine process ${pid}: it still ran ${mostWaitMs} ms after SIGTERM`;
	} catch (error) {
		return `the engine process ${pid} is not ended: ${messageOf(error)}`;
	}
}

function commitsThatArePushed({ host }: TickState, local: LocalRunHere): string {
	try {
		const head = pushAndRemember(host, local);
		return head ? `pushed ${head.slice(0, 7)}, the new commits of its branch` : "";
	} catch (error) {
		return `the push of its new commits failed: ${messageOf(error)}`;
	}
}

const said = (parts: readonly string[]) =>
	parts
		.filter(Boolean)
		.map((part) => `; ${part}`)
		.join("");

export function endTheProcessesAndPushTheCommits(tick: TickState, local: LocalRunHere): string {
	const engine = engineThatIsEnded(local);
	const left = endWhatTheRunLeft(local.folder.root, local.facts.run);
	return said([engine, left, commitsThatArePushed(tick, local)]);
}

function finishLocal(local: LocalRunHere, now: number, tick?: TickState) {
	const left = endWhatTheRunLeft(local.folder.root, local.facts.run);
	markOver(local.folder.record, now);
	const written = tick && endThatIsWritten(tick, local.facts.run);
	if (tick && local.hasResult && written && !left && tick.read.lock?.data.run !== local.facts.run) {
		tick.host.finish?.(local, written.mark, now);
	}
	return { left, written };
}

function fenceTheRunThatLostItsLock(tick: TickState, local: LocalRunHere): string {
	const engine = engineThatIsEnded(local);
	const { left } = finishLocal(local, tick.host.now());
	const over = `the local run is over with no push and no write to GitHub, and its folder stays in ${local.folder.root}`;
	return said([engine, left, over]);
}

export function endTheLocalRunWithNoPush(
	local: LocalRunHere,
	now: number,
	mostWaitMs = MOST_WAIT_FOR_AN_ENGINE_TO_END_AFTER_SIGTERM_MS,
): string {
	const engine = engineThatIsAskedToEndAndThenEnded(local.facts.pid, mostWaitMs);
	const { left } = finishLocal(local, now);
	const over = `the local run is over with no push, and its folder stays in ${local.folder.root}`;
	return said([engine, over, left]);
}

export function stopLocal(tick: TickState, action: ActionOf<"stop-local">): string {
	const local = localRunOf(tick, action.run);
	if (!local) {
		return `stop-local ${action.run}: no local run here`;
	}
	if (isOver(local.folder.record)) {
		return `stop-local ${action.run}: an action before this one ended the local run in this tick`;
	}
	return `stopped ${action.run}${endTheLocalRunWithNoPush(local, tick.host.now())}`;
}

export function cleanLocal(tick: TickState, action: ActionOf<"clean-local">): string {
	const local = localRunOf(tick, action.run);
	if (!local) {
		return `clean-local ${action.run}: no local run here`;
	}
	const { left, written } = finishLocal(local, tick.host.now(), tick);
	const over = `cleaned ${action.run}: the local run is over, record in ${local.folder.record}`;
	const recover =
		local.hasResult && !written
			? "no matching lock here or end mark on the issue; preserve the handoff and checkout for the owner before retention expires"
			: "";
	return over + said([recover, left]);
}

export function renew(tick: TickState, action: ActionOf<"renew">): string {
	const { host, read } = tick;
	const local = localRunOf(tick, action.run);
	if (!local) {
		return `renew ${action.run}: no local run here`;
	}
	const lock = read.lock;
	if (lock?.data.run !== action.run) {
		return `renew ${action.run}: the lock of #${read.view.number} does not hold it, so nothing is written`;
	}
	const sawUpTo = read.listIsShort ? lock.data.sawUpTo : sawUpToWithTheNotes(read, local, lock.data.sawUpTo);
	const data = { ...lock.data, sawUpTo, expiresAt: host.now() + host.limits.leaseMs };
	const moved = moveLock(host.locks, lock.issue, lock.sha, data);
	if (moved.lock === "refused") {
		const moveIsRefused = theLockMovedSinceThisTickReadIt(lock.issue, moved.held);
		return `renew ${action.run}: ${moveIsRefused}${fenceTheRunThatLostItsLock(tick, local)}`;
	}
	const pushed = host.pushOnEvents ? undefined : pushAndRemember(host, local);
	const base = offerTheNewestBase(host, tick.newestBase, local);
	return `renewed ${action.run}${pushed ? ` and pushed ${pushed.slice(0, 7)}` : ""}${said([base])}`;
}
