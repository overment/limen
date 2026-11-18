import { existsSync } from "node:fs";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { deliverJobStall } from "../integrations/finish-webhook.ts";
import {
	type HerdrPlace,
	type HostedAgentStatus,
	hostedAgentStatus,
	hostedLaunchParent,
	hostedTerminalReason,
	locateHostedAgent,
	reportHostedStall,
	restoreHostedPane,
	startHostedPi,
	stopHostedAgent,
} from "../integrations/herdr.ts";
import { jobMembership, ownsLiveChildren } from "../job/group-cabinet.ts";
import { syncLifecycle } from "../job/group-events.ts";
import { formatDuration } from "../job/job.ts";
import {
	appendLimenLog,
	atomicWrite,
	type CleanEnd,
	finalizeClean,
	finalizeJob,
	isFailedStopReason,
	recordCommits,
	requestedTerminal,
	textFile,
	writeHandshake,
} from "../job/record.ts";
import { noteKind } from "../job/view.ts";
import { type WorktreeCache, worktreeCache, worktreeState } from "../project/git.ts";
import { argvFor, type EngineId, type EngineProfile, jobProfile } from "./engine.ts";
import {
	hostedBindingInPane,
	hostedBindingSupported,
	hostedEngineOwned,
	hostedIdentityObservation,
	prepareHostedLaunch,
	readHostedBinding,
} from "./hosted-binding.ts";
import { noteHostedUncertainty } from "./hosted-uncertainty.ts";
import { setUpJob, worktreeMissing } from "./job-setup.ts";
import { jobFolderWaker, QUIET_MAX_MS, QUIET_MIN_MS, type Waker } from "./quiet-poll.ts";
import { engineGone, prepareRecoveredOwner } from "./recovery.ts";
import { observeToolStall, type ToolStallWatch } from "./stalled-tool.ts";
import { assistantStopReason, assistantText } from "./stream.ts";
import { readWorkerExtensions } from "./worker-extensions.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HOSTED_UNKNOWN_SAMPLES = 5;
const DEFAULT_HOSTED_START_MS = 5_000;
export const DEFAULT_HOSTED_IDLE_MS = 60_000;
export const DEFAULT_HOSTED_SILENT_MS = 10 * 60_000;
export const DEFAULT_STALL_RERING_MS = 15 * 60_000;
// The pane label of a published stall is sent again when its text changes, and at least this often.
const STALL_REPORT_REFRESH_MS = 60_000;
export type HostedIdleWatch = {
	leftWorkingAt: number | undefined;
	armed: boolean;
	lastRingAt?: number;
	/** The stall duration last shown, in which pane, and when. */
	shown?: { readonly duration: string; readonly pane: string; readonly at: number };
	/** The clean or dirty answer for the job's worktree; a cache that runs Git only after a change. */
	tree?: WorktreeCache;
	/** The job log's mtime when this supervisor published a silent model call; a later write means output again. */
	silentLogAt?: number;
};
function hostedIdleMs(): number {
	const raw = Number(process.env.LIMEN_HOSTED_IDLE_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOSTED_IDLE_MS;
}
function hostedSilentMs(): number {
	const raw = Number(process.env.LIMEN_HOSTED_SILENT_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOSTED_SILENT_MS;
}
function stallReringMs(): number {
	const raw = Number(process.env.LIMEN_STALL_RERING_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_STALL_RERING_MS;
}
function hostedStartMs(): number {
	const raw = Number(process.env.LIMEN_HOSTED_START_MS);
	return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_HOSTED_START_MS;
}
/** What the watch loop carries between samples of one hosted agent. */
type HostedWatch = {
	target: string;
	missingStreak: number;
	unknownStreak: number;
	unknownAliveNoted: boolean;
	readonly idle: HostedIdleWatch;
	readonly toolWatch: ToolStallWatch;
};
export async function runHostedSupervisor(): Promise<void> {
	const jobDir = requiredEnvironment("LIMEN_JOB_DIR");
	let interrupted = false;
	process.on("SIGTERM", () => {
		interrupted = true;
	});
	const recovering = process.env.LIMEN_HOSTED_RECOVER === "1";
	if (!(await claimHostedJob(jobDir, recovering))) {
		return;
	}
	const target = await hostedTarget(jobDir, recovering);
	if (target === undefined) {
		return;
	}
	const requestedBeforeWatch = await textFile(`${jobDir}/stop-requested`);
	if (requestedBeforeWatch) {
		stopHostedAgent(target);
	}
	const watch: HostedWatch = {
		target,
		missingStreak: 0,
		unknownStreak: 0,
		unknownAliveNoted: false,
		idle: { leftWorkingAt: undefined, armed: true, tree: worktreeCache() },
		toolWatch: { tool: "", born: "", started: 0 },
	};
	const engine = (await jobProfile(jobDir)).id;
	// An engine or platform that never binds has no ownership to lose; a standing note there would hide real blocked or errored jobs.
	const bindable = hostedBindingSupported(engine);
	if ((await textFile(`${jobDir}/advisory`)).startsWith("tool stall observation uncertain")) {
		const since = await stat(`${jobDir}/advisory`).then(
			(value) => value.mtimeMs,
			() => Date.now(),
		);
		await noteHostedUncertainty(jobDir, bindable, undefined, since);
		await clearHostedAdvisory(jobDir);
	}
	await watchHostedAgent(jobDir, watch, engine, bindable, () => interrupted);
}
/** Takes the job as its owner: a recovered owner first, then the handshake. False when the job is not ours to watch. */
async function claimHostedJob(jobDir: string, recovering: boolean): Promise<boolean> {
	const release = recovering ? await prepareRecoveredOwner(jobDir) : undefined;
	if (recovering && !release) {
		return false;
	}
	if ((await textFile(`${jobDir}/state`)) !== "running") {
		await release?.();
		return false;
	}
	await rm(`${jobDir}/born`, { force: true });
	await writeHandshake(jobDir);
	await release?.();
	await appendLimenLog(
		jobDir,
		"hosted supervisor started (no outer timeout or tool-call cap; quiet-tool observation never signals processes)",
	);
	return true;
}
/** The Herdr agent to watch: started here, or handed over by the spawner. Undefined when the start already finalized the job. */
async function hostedTarget(jobDir: string, recovering: boolean): Promise<string | undefined> {
	const target = process.env.LIMEN_HOSTED_TARGET?.trim() ?? "";
	if (recovering || process.env.LIMEN_HOSTED_START !== "1") {
		return target || requiredEnvironment("LIMEN_HOSTED_TARGET");
	}
	try {
		const worktree = requiredEnvironment("LIMEN_WORKTREE");
		await setUpJob(jobDir, worktree);
		const missing = worktreeMissing(worktree);
		if (missing) {
			throw new Error(missing);
		}
		return await startHostedAgent(jobDir);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		await finalizeJob(jobDir, "failed", `hosted start failed: ${message}`);
		return undefined;
	}
}
/**
 * Samples the agent until the job ends, then finalizes it. A sample that matches the one before doubles the pause,
 * from QUIET_MIN_MS to QUIET_MAX_MS; a change in the job folder, a new status or a missing agent starts it over. A
 * finish, a stop or a turn writes a job file and is seen at once; only a crash without a record waits for the pause.
 */
async function watchHostedAgent(
	jobDir: string,
	watch: HostedWatch,
	engine: EngineId,
	bindable: boolean,
	interrupted: () => boolean,
): Promise<void> {
	const waker = jobFolderWaker(jobDir);
	process.on("SIGTERM", waker.wake);
	try {
		await sampleHostedAgent(jobDir, watch, engine, bindable, interrupted, waker);
	} finally {
		process.off("SIGTERM", waker.wake);
		waker.close();
		watch.idle.tree?.close();
	}
}
async function sampleHostedAgent(
	jobDir: string,
	watch: HostedWatch,
	engine: EngineId,
	bindable: boolean,
	interrupted: () => boolean,
	waker: Waker,
): Promise<void> {
	let pause = QUIET_MIN_MS;
	let changed = true;
	let previous: HostedAgentStatus | undefined;
	while (!interrupted()) {
		if ((await textFile(`${jobDir}/state`)) !== "running") {
			return;
		}
		const deadline = await stopForGroup(jobDir, watch.target);
		if (deadline === "stopped") {
			return;
		}
		// A group deadline writes no job file; no pause runs past it.
		const until = (milliseconds: number) => Math.max(0, Math.min(milliseconds, deadline - Date.now()));
		const status = hostedAgentStatus(watch.target);
		const sessionEnded = Boolean(await textFile(`${jobDir}/session-ended`));
		countHostedStatus(watch, status);
		// A moved pane or degraded Herdr must neither stall finalize forever nor kill a live worker.
		if (
			(watch.missingStreak > 0 || watch.unknownStreak >= HOSTED_UNKNOWN_SAMPLES) &&
			!sessionEnded &&
			!(await followHostedAgent(jobDir, watch, status, engine))
		) {
			changed = await waker.wait(until(QUIET_MIN_MS));
			continue;
		}
		const exited = await sessionEndReason(jobDir, watch, status, sessionEnded);
		const activity = await textFile(`${jobDir}/activity`);
		if (Date.now() - (watch.toolWatch.lastSampleAt ?? 0) >= 3_000) {
			await sampleToolStall(jobDir, watch, engine, bindable, activity);
		}
		if (await endHostedJob(jobDir, exited, status, watch.idle)) {
			return;
		}
		await noteHostedSilence(jobDir, activity, watch.idle);
		const settled =
			!changed && status === previous && watch.missingStreak + watch.unknownStreak === 0 && waker.watching();
		previous = status;
		pause = settled ? Math.min(pause * 2, QUIET_MAX_MS) : QUIET_MIN_MS;
		// A missing agent is confirmed over quick samples, so a crash is recorded within QUIET_MAX_MS and about 1 s.
		changed = await waker.wait(until(watch.missingStreak > 0 ? QUIET_MIN_MS / 4 : pause));
	}
	const halt = (await textFile(`${jobDir}/stop-requested`)) || "hosted supervisor interrupted";
	await finalizeJob(jobDir, requestedTerminal(halt), halt);
}
/**
 * Stops the agent and fails the job when its group was stopped or passed its deadline: then "stopped". Otherwise the
 * deadline of the member or its run, or Infinity outside a group.
 */
async function stopForGroup(jobDir: string, target: string): Promise<number | "stopped"> {
	const membership = await jobMembership(jobDir);
	if (
		membership &&
		(membership.run.stopped || Date.now() >= (membership.member?.deadline ?? membership.run.deadline))
	) {
		stopHostedAgent(target);
		await atomicWrite(`${jobDir}/stop-requested`, "group deadline or stop\n");
		await writeHostedResult(jobDir);
		await finalizeJob(jobDir, "failed", "group deadline or stop");
		return "stopped";
	}
	if (!membership) {
		return Number.POSITIVE_INFINITY;
	}
	await syncLifecycle(membership.run, "skip");
	return membership.member?.deadline ?? membership.run.deadline;
}
function countHostedStatus(watch: HostedWatch, status: HostedAgentStatus): void {
	// Herdr idle/done = unseen background tab, not job completion.
	if (status === "missing") {
		watch.missingStreak += 1;
		return;
	}
	if (status === "unknown") {
		watch.unknownStreak += 1;
		return;
	}
	watch.missingStreak = 0;
	watch.unknownStreak = 0;
	watch.unknownAliveNoted = false;
}
/** Finds the agent again after Herdr lost or could not classify it. False when a new pane's ownership is uncertain. */
async function followHostedAgent(
	jobDir: string,
	watch: HostedWatch,
	status: HostedAgentStatus,
	engine: EngineId,
): Promise<boolean> {
	const located = locateHostedAgent(watch.target, engine, process.env.LIMEN_AGENT_NAME?.trim() ?? "");
	if (!located) {
		if (watch.unknownStreak >= HOSTED_UNKNOWN_SAMPLES) {
			// The probe confirms gone despite unclassifiable status; let the missing window decide.
			watch.missingStreak += 1;
			watch.unknownStreak = 0;
		}
		return true;
	}
	if (located !== watch.target) {
		const binding = readHostedBinding(jobDir);
		if (!binding || (await hostedBindingInPane(located, binding.pid, engine, jobDir)) !== "owned") {
			await noteHostedUncertainty(jobDir, true, undefined);
			return false;
		}
		await atomicWrite(`${jobDir}/herdr/agent`, `${located}\n`);
		await atomicWrite(`${jobDir}/herdr/pane`, `${located}\n`);
		await appendLimenLog(jobDir, `hosted agent relocated ${watch.target} -> ${located}`);
		watch.target = located;
	} else if (status === "unknown" && !watch.unknownAliveNoted) {
		watch.unknownAliveNoted = true;
		await appendLimenLog(
			jobDir,
			`herdr cannot classify the hosted agent (${HOSTED_UNKNOWN_SAMPLES} samples); the recorded pane still runs ${engine}`,
		);
	}
	watch.missingStreak = 0;
	watch.unknownStreak = 0;
	return true;
}
/** Why the session is over: it said so, its engine exited, or the agent stayed missing and its bound process is gone. */
async function sessionEndReason(
	jobDir: string,
	watch: HostedWatch,
	status: HostedAgentStatus,
	sessionEnded: boolean,
): Promise<string | undefined> {
	const bound = watch.missingStreak >= 3 ? readHostedBinding(jobDir) : undefined;
	const boundAlive = bound && (await hostedIdentityObservation(bound)) !== "mismatch";
	if (sessionEnded) {
		return hostedTerminalReason(status, true);
	}
	// A pane that Herdr restored after its restart may run the session again; that is not this job's engine.
	if (await engineGone(jobDir)) {
		return "hosted engine exited";
	}
	return watch.missingStreak >= 3 && !boundAlive ? hostedTerminalReason(status, false) : undefined;
}
/** Checks at most every 3 s whether the engine still owns the pane and whether a running tool went quiet. */
async function sampleToolStall(
	jobDir: string,
	watch: HostedWatch,
	engine: EngineId,
	bindable: boolean,
	activity: string,
): Promise<void> {
	const { toolWatch } = watch;
	toolWatch.lastSampleAt = Date.now();
	const binding = readHostedBinding(jobDir);
	const owned = Boolean(binding && (await hostedEngineOwned(watch.target, binding.pid, engine, jobDir)));
	let child: boolean | undefined;
	if (owned && binding && activity === "tool") {
		const tool = `${await textFile(`${jobDir}/tool-calls`)}:${await textFile(`${jobDir}/tool-detail`)}`;
		child = (await observeToolStall(toolWatch, binding, tool)) === "uncertain";
	} else {
		toolWatch.tool = "";
		toolWatch.previous = undefined;
	}
	// Think/tool transitions do not prove that an unavailable child observation recovered.
	await noteHostedUncertainty(jobDir, bindable && !owned, child);
}
/** Ends the job when its engine exited, or else when Limen closes its idle session. True when it ended. */
async function endHostedJob(
	jobDir: string,
	exited: string | undefined,
	status: HostedAgentStatus,
	idle: HostedIdleWatch,
): Promise<boolean> {
	const closed = exited ? undefined : await noteHostedIdle(jobDir, status, idle);
	if (exited) {
		await finishHostedJob(jobDir, "exited", exited);
	} else if (closed) {
		await finishHostedJob(jobDir, "turn", closed);
	}
	return Boolean(exited || closed);
}
/** Finalizes the job: a requested stop wins, then a failed stop reason, then a clean end (`finalizeClean`). */
export async function finishHostedJob(jobDir: string, how: CleanEnd, reason: string): Promise<void> {
	const requested = await textFile(`${jobDir}/stop-requested`);
	await writeHostedResult(jobDir);
	// `stop-reason` keeps the last failed turn, and only `finish` writes the receipt, so the session went on after that
	// turn: a turn that failed on the model limit, a steer, more work and `finish` is done, and its wake shows no stale
	// stop reason (F973).
	if (await textFile(`${jobDir}/session-ended`)) {
		await rm(`${jobDir}/stop-reason`, { force: true });
	}
	const stopReason = requested ? "" : await textFile(`${jobDir}/stop-reason`);
	const failedReason = isFailedStopReason(stopReason) ? stopReason : "";
	if (requested || failedReason) {
		await finalizeJob(jobDir, requested ? requestedTerminal(requested) : "failed", requested || failedReason);
		return;
	}
	await finalizeClean(jobDir, how, reason);
}

async function startHostedAgent(jobDir: string): Promise<string | undefined> {
	const requestedBeforeStart = await textFile(`${jobDir}/stop-requested`);
	if (requestedBeforeStart) {
		await finalizeJob(jobDir, requestedTerminal(requestedBeforeStart), requestedBeforeStart);
		return;
	}
	const [workspace, tab, pane, coordinatorTab] = await Promise.all(
		["workspace", "tab", "pane"]
			.map((name) => textFile(`${jobDir}/herdr/${name}`))
			.concat(textFile(`${jobDir}/origin-tab`)),
	);
	if (!workspace || !tab || !pane) {
		await finalizeJob(jobDir, "failed", "hosted start failed: hosted place is incomplete");
		return;
	}
	const place: HerdrPlace = { workspace, tab, pane, mode: "hosted" };
	const launch = await hostedEngineLaunch(jobDir);
	if (!launch) {
		return;
	}
	const { profile, args } = launch;
	try {
		await prepareHostedLaunch(jobDir, pane, profile.id, hostedLaunchParent(pane));
		const target = startHostedPi({
			place,
			name: requiredEnvironment("LIMEN_AGENT_NAME"),
			kind: profile.herdrKind,
			args,
			timeoutMs: hostedStartMs(),
			...(coordinatorTab ? { coordinatorTab } : {}),
			stopped: () => existsSync(`${jobDir}/stop-requested`),
			log: (line) => void appendLimenLog(jobDir, line).catch(() => {}),
		});
		await writeFile(`${jobDir}/herdr/agent`, `${target}\n`);
		return target;
	} catch (error) {
		return await settleFailedStart(jobDir, error, pane, profile.id);
	}
}
/** The engine profile and argv for the hosted pane. Undefined when the group stopped first; the job is then failed. */
async function hostedEngineLaunch(jobDir: string): Promise<{ profile: EngineProfile; args: string[] } | undefined> {
	const taskFile = requiredEnvironment("LIMEN_TASK_FILE");
	const continueFile = process.env.LIMEN_CONTINUE_FILE?.trim();
	const profile = await jobProfile(jobDir);
	const membership = await jobMembership(jobDir);
	if (
		membership &&
		(membership.run.stopped || Date.now() >= (membership.member?.deadline ?? membership.run.deadline))
	) {
		await finalizeJob(jobDir, "failed", "group deadline or stop before hosted engine launch");
		return;
	}
	const args = argvFor(profile, {
		jsonMode: false,
		jobDir,
		label: requiredEnvironment("LIMEN_LABEL"),
		preamble: requiredEnvironment("LIMEN_PREAMBLE"),
		extensions: [
			...[
				"hosted",
				"finish",
				"steering",
				"communication",
				...((await jobMembership(jobDir)) ? ["group-peer"] : []),
			].map((name) => `${PACKAGE_ROOT}/hook/${name}.ts`),
			...(await readWorkerExtensions(jobDir, profile.id)),
		],
		...(process.env.LIMEN_PROVIDER ? { provider: process.env.LIMEN_PROVIDER } : {}),
		...(process.env.LIMEN_MODEL ? { model: process.env.LIMEN_MODEL } : {}),
		...(process.env.LIMEN_THINKING ? { thinking: process.env.LIMEN_THINKING } : {}),
		...(continueFile ? { continueValue: `@${continueFile}` } : { taskFile }),
	});
	return { profile, args };
}
/** After a failed start: a requested stop still stops an agent that came up; anything else fails the job. */
async function settleFailedStart(
	jobDir: string,
	error: unknown,
	pane: string,
	engine: EngineId,
): Promise<string | undefined> {
	const requested = await textFile(`${jobDir}/stop-requested`);
	if (!requested) {
		const message = error instanceof Error ? error.message : String(error);
		await finalizeJob(jobDir, "failed", `hosted start failed: ${message}`);
		return;
	}
	const stoppedBeforeAgent =
		typeof error === "object" && error !== null && "code" in error && error.code === "hosted_start_stopped";
	const live = stoppedBeforeAgent ? undefined : locateHostedAgent(pane, engine);
	if (live) {
		await writeFile(`${jobDir}/herdr/agent`, `${live}\n`);
		stopHostedAgent(live);
		return live;
	}
	await finalizeJob(jobDir, requestedTerminal(requested), requested);
}
/** Publish a stall while the hosted session stays open. Re-arm only after the agent works again. */
export async function noteHostedIdle(
	jobDir: string,
	status: HostedAgentStatus,
	watch: HostedIdleWatch,
	now = Date.now(),
	thresholdMs = hostedIdleMs(),
) {
	if (status === "working") {
		watch.leftWorkingAt = undefined;
		delete watch.lastRingAt;
		delete watch.shown;
		if (!watch.armed) {
			watch.armed = true;
			await clearHostedAdvisory(jobDir);
		}
		return;
	}
	if (status !== "idle" && status !== "done" && status !== "blocked") {
		return;
	}
	// Herdr idle/done is not a stall while the agent is still in a turn (think/tool).
	if (status !== "blocked" && (await textFile(`${jobDir}/activity`)) !== "wait") {
		watch.leftWorkingAt = undefined;
		return;
	}
	if (watch.leftWorkingAt === undefined) {
		watch.leftWorkingAt = now;
	}
	const stalled = status === "blocked" || now - watch.leftWorkingAt >= thresholdMs;
	if (!stalled) {
		return;
	}
	const { text, stop } = await lastHostedAssistant(jobDir);
	const errored = stop === "error" || stop.startsWith("error: ");
	const tree = await textFile(`${jobDir}/worktree`);
	if (await ownsLiveChildren(jobDir)) {
		return;
	}
	if (!errored && status !== "blocked" && text && tree && treeState(watch, tree) === "clean") {
		return "closed a clean idle session";
	}
	// Nobody types into a group member: when its turn ends, its round ends, clean or not. A failed turn fails the job.
	if (status !== "blocked" && (text || errored) && (await textFile(`${jobDir}/group`))) {
		return errored ? "closed a group session whose last turn failed" : "closed an idle group session that is not clean";
	}
	const tools = Number(await textFile(`${jobDir}/tool-calls`));
	const count = Number.isSafeInteger(tools) && tools > 0 ? tools : 0;
	if (!errored && status !== "blocked" && count < 1) {
		return;
	}
	const elapsed = now - watch.leftWorkingAt;
	const duration =
		elapsed < 60_000 ? `${Math.max(1, Math.round(elapsed / 1000))}s` : `${Math.round(elapsed / 60_000)}m`;
	if (watch.armed) {
		await publishHostedStall(jobDir, watch, stallLine(errored, stop, status, count, duration));
	}
	await ringHostedStall(jobDir, watch, now, duration);
}
/**
 * One advisory per silence: the model call of a hosted job (activity `think`) wrote nothing to the job log for the
 * silent limit. `limen jobs` shows the same silence. The advisory goes when the log moves again or the call ends.
 */
async function noteHostedSilence(jobDir: string, activity: string, watch: HostedIdleWatch): Promise<void> {
	const advisory = await textFile(`${jobDir}/advisory`);
	const logAt = await stat(`${jobDir}/log`).then(
		(value) => value.mtimeMs,
		() => Date.now(),
	);
	if (advisory.startsWith("silent")) {
		// A recovered supervisor takes a standing silence as it finds it.
		watch.silentLogAt ??= logAt;
		if (activity !== "think" || logAt !== watch.silentLogAt) {
			delete watch.silentLogAt;
			await clearHostedAdvisory(jobDir);
		}
		return;
	}
	if (advisory || activity !== "think" || Date.now() - logAt < hostedSilentMs()) {
		return;
	}
	const line = `silent ${formatDuration(Date.now() - logAt)}: the model call gave no output, session still open`;
	await atomicWrite(`${jobDir}/advisory`, `${line}\n`);
	await appendLimenLog(jobDir, `advisory: ${line}`);
	watch.silentLogAt = (await stat(`${jobDir}/log`)).mtimeMs;
}
function treeState(watch: HostedIdleWatch, tree: string): "clean" | "dirty" | "none" {
	return watch.tree ? watch.tree.read(tree) : worktreeState(tree);
}
function stallLine(errored: boolean, stop: string, status: HostedAgentStatus, count: number, duration: string): string {
	if (errored) {
		return `errored: last turn failed with ${stop}, session still open`;
	}
	return status === "blocked"
		? `blocked after ${count} tool calls, session still open`
		: `idle ${duration} after ${count} tool calls, session still open`;
}
/** Writes the result, commits and standing advisory once per stall; a new kind of stall also goes to the finish webhook. */
async function publishHostedStall(jobDir: string, watch: HostedIdleWatch, line: string): Promise<void> {
	await writeHostedResult(jobDir);
	await recordCommits(jobDir).catch(() => {});
	// A recovered supervisor re-arms on a stall it already reported; the same kind of standing note is not a new event.
	const before = await textFile(`${jobDir}/advisory`);
	await atomicWrite(`${jobDir}/advisory`, `${line}\n`);
	watch.armed = false;
	await appendLimenLog(jobDir, `advisory: ${line}`).catch(() => {});
	if (!before || noteKind(before) !== noteKind(line)) {
		void deliverJobStall(jobDir, line).catch(() => {});
	}
}
/** Shows the stall in the pane; rings the coordinator again only after the re-ring interval and before a wake landed. */
async function ringHostedStall(jobDir: string, watch: HostedIdleWatch, now: number, duration: string): Promise<void> {
	const pane = await textFile(`${jobDir}/herdr/pane`);
	if (!pane) {
		return;
	}
	const delivered = (await readdir(`${jobDir}/notify/delivered`).catch(() => [] as string[])).some((name) =>
		name.startsWith("_advisory."),
	);
	const ring = !delivered && (watch.lastRingAt === undefined || now - watch.lastRingAt >= stallReringMs());
	// Herdr keeps the label; send it again only when its text changes, to ring, or after the refresh interval.
	const shown = watch.shown;
	if (!ring && shown?.duration === duration && shown.pane === pane && now - shown.at < STALL_REPORT_REFRESH_MS) {
		return;
	}
	watch.shown = { duration, pane, at: now };
	reportHostedStall({
		pane,
		label: (await textFile(`${jobDir}/label`)) || jobDir.split("/").at(-1) || "hosted worker",
		duration,
		notify: ring,
	});
	if (ring) {
		watch.lastRingAt = now;
	}
}
async function clearHostedAdvisory(jobDir: string): Promise<void> {
	await rm(`${jobDir}/advisory`, { force: true });
	for (const dir of [
		`${jobDir}/notify/claims`,
		`${jobDir}/notify/delivered`,
		`${jobDir}/notify/herdr`,
		`${jobDir}/notify/unconfirmed`,
	]) {
		for (const name of await readdir(dir).catch(() => [] as string[])) {
			if (name === "_advisory" || name.startsWith("_advisory.")) {
				await rm(`${dir}/${name}`, { recursive: true, force: true });
			}
		}
	}
	const pane = await textFile(`${jobDir}/herdr/pane`);
	if (pane) {
		restoreHostedPane(pane, process.env.LIMEN_ROLE?.trim() || "worker");
	}
}
async function lastHostedAssistant(jobDir: string): Promise<{ text: string; stop: string }> {
	let text = "",
		stop = "";
	try {
		const newest = (await readdir(`${jobDir}/session`))
			.filter((name) => name.endsWith(".jsonl"))
			.sort()
			.at(-1);
		if (!newest) {
			return { text, stop };
		}
		for (const line of (await readFile(`${jobDir}/session/${newest}`, "utf8")).split("\n")) {
			if (!line.trim()) {
				continue;
			}
			try {
				const entry: unknown = JSON.parse(line);
				if (typeof entry !== "object" || entry === null || (entry as Record<string, unknown>).type !== "message") {
					continue;
				}
				const message = (entry as Record<string, unknown>).message;
				if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "assistant") {
					continue;
				}
				const next = assistantText(message);
				if (next) {
					text = next;
				}
				stop = assistantStopReason(message);
			} catch {}
		}
	} catch {}
	return { text, stop };
}
export async function writeHostedResult(jobDir: string): Promise<void> {
	try {
		const { text: last, stop } = await lastHostedAssistant(jobDir);
		if (!(await textFile(`${jobDir}/result`)) && last) {
			await atomicWrite(`${jobDir}/result`, `${last}\n`);
		}
		if (stop) {
			await atomicWrite(`${jobDir}/stop-reason`, `${stop}\n`);
		}
	} catch {
		// Result capture is advisory; the job record and branch remain the source of truth.
	}
}
function requiredEnvironment(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`internal job wrapper is missing ${name}`);
	}
	return value;
}
