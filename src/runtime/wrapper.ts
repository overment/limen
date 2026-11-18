import { spawn } from "node:child_process";
import { appendFile, readFile, rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promptStartNotice } from "../integrations/coordinator-wake.ts";
import { jobMembership } from "../job/group-cabinet.ts";
import {
	appendLimenLog,
	atomicWrite,
	finalizeClean,
	finalizeJob,
	isFailedStopReason,
	requestedTerminal,
	textFile,
	writeHandshake,
} from "../job/record.ts";
import { enqueueSteer } from "../job/steer-inbox.ts";
import {
	containEscapedDescendants,
	discoverEscapedDescendants,
	type JobProcess,
	processInfo,
	signalProcessGroup,
} from "./contain.ts";
import { runDevinJob } from "./devin.ts";
import { argvFor, engineBinary, jobProfile } from "./engine.ts";
import { setUpJob, worktreeMissing } from "./job-setup.ts";
import { observeToolStall, ownedToolDescendants, type ToolStallWatch, toolStallMs } from "./stalled-tool.ts";
import { enterStartQueue, waitForStart } from "./start-queue.ts";
import { createStreamParser, type StreamEvent } from "./stream.ts";
import { readWorkerExtensions } from "./worker-extensions.ts";

const STOP_GRACE_MS = 5_000;
// Coordinators and the picture watch the job folder; a streamed delta must not rewrite the same word many times a second.
const ACTIVITY_REFRESH_MS = 1_000;
const HOOK = fileURLToPath(new URL("../../hook", import.meta.url));
// A job is one short turn. These bounds stop a silent runaway from burning a session; they are not a review gate.
const DEFAULT_TIMEOUT_MS = 90 * 60_000;
const MAX_TOOL_CALLS = 900;
const toolCallCap = (): number => Number(process.env.LIMEN_MAX_TOOL_CALLS) || MAX_TOOL_CALLS;
// A tool is sampled 3 s after it starts; while nothing new happens the pause doubles, up to a sixth of the stall window
// and at most 30 s. Each sample starts `ps` and two process-identity helpers.
const STALL_SAMPLE_MS = 3_000;
const STALL_SAMPLE_MAX_MS = 30_000;
export async function launchWrapper(environment: Readonly<Record<string, string>>): Promise<number> {
	return launchDetached({ ...environment, LIMEN_INTERNAL_RUN: "1" });
}
export async function launchHostedSupervisor(environment: Readonly<Record<string, string>>): Promise<number> {
	return launchDetached({ LIMEN_HOSTED_RECOVER: "", ...environment, LIMEN_INTERNAL_HOSTED: "1" });
}
async function launchDetached(environment: Readonly<Record<string, string>>): Promise<number> {
	const executable = fileURLToPath(new URL("../../bin/limen", import.meta.url));
	const child = spawn(process.execPath, [executable], {
		detached: true,
		stdio: "ignore",
		env: { ...process.env, ...environment },
	});
	await new Promise<void>((resolve, reject) => {
		child.once("spawn", resolve);
		child.once("error", reject);
	});
	if (!child.pid) {
		throw new Error("could not start the detached job wrapper");
	}
	child.unref();
	return child.pid;
}
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: split pending: internal job runner
// biome-ignore lint/complexity/noExcessiveLinesPerFunction: same split as the line above
export async function runInternalJob(): Promise<void> {
	const jobDir = requiredEnvironment("LIMEN_JOB_DIR");
	const worktree = requiredEnvironment("LIMEN_WORKTREE");
	const taskFile = requiredEnvironment("LIMEN_TASK_FILE");
	const preambleFile = requiredEnvironment("LIMEN_PREAMBLE");
	const jobId = requiredEnvironment("LIMEN_JOB_ID");
	const label = process.env.LIMEN_LABEL || jobId;
	const membership = await jobMembership(jobDir);
	if (
		membership &&
		(membership.run.stopped || Date.now() >= (membership.member?.deadline ?? membership.run.deadline))
	) {
		await finalizeJob(jobDir, "failed", "group deadline or stop before engine launch");
		return;
	}
	const preamble = await readFile(preambleFile, "utf8");
	let confirmedToolStall = false;
	let stopRequested = false;
	let shutdownDeadline: number | undefined;
	let exhausted: string | undefined;
	let graceTimer: NodeJS.Timeout | undefined;
	let tools = 0;
	let pending = Promise.resolve();
	let restartStallWatch = () => {};
	const stop = new AbortController();
	process.on("SIGTERM", () => {
		stopRequested = true;
		stop.abort();
		if (!confirmedToolStall) {
			shutdownDeadline ??= Date.now() + STOP_GRACE_MS - 500;
		}
	});
	const profile = await jobProfile(jobDir);
	// A group member runs on its group's deadline and a Devin job runs in the cloud; both start at once.
	const gate = !(membership || profile.id === "devin") && (await enterStartQueue(jobDir));
	// Spawn waits for this handshake, not for the queue or setup, so it returns before prune and --prepare run.
	// One handshake per run: a second one races the first one's `born` write and can crash the wrapper.
	const early = Boolean(process.env.LIMEN_SETUP_KEEP || gate);
	if (early) {
		await writeHandshake(jobDir);
	}
	if (gate && !(await waitForStart(jobDir, stop.signal))) {
		const requested = await textFile(`${jobDir}/stop-requested`);
		const reason = requested || "stopped while queued";
		await finalizeJob(jobDir, requestedTerminal(reason), reason, shutdownDeadline);
		return;
	}
	const notice = await textFile(`${jobDir}/start-notice`);
	if (notice) {
		void promptStartNotice(jobDir, notice).catch(() => {});
	}
	if (process.env.LIMEN_SETUP_KEEP) {
		await setUpJob(jobDir, worktree);
		if (stopRequested || (await textFile(`${jobDir}/stop-requested`))) {
			await finalizeJob(jobDir, "stopped", "stopped during setup", shutdownDeadline);
			return;
		}
	}
	const missing = worktreeMissing(worktree);
	if (missing) {
		await finalizeJob(jobDir, "failed", missing, shutdownDeadline);
		return;
	}
	// The timeout and a group deadline count from engine start, so time in the start queue never counts against them.
	const configuredTimeout = process.env.LIMEN_TIMEOUT_MS ? Number(process.env.LIMEN_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
	const timeoutMs = membership
		? Math.max(1, Math.min(configuredTimeout, (membership.member?.deadline ?? membership.run.deadline) - Date.now()))
		: configuredTimeout;
	if (profile.id === "devin") {
		await runDevinJob({
			jobDir,
			worktree,
			taskFile,
			preamble,
			jobId,
			label,
			platform: process.env.LIMEN_PROVIDER ?? "",
			mode: process.env.LIMEN_MODEL ?? "",
			timeoutMs,
			stop: stop.signal,
		});
		return;
	}
	let exhaustionTermination = Promise.resolve();
	const exhaust = (reason: string, captured?: readonly JobProcess[]) => {
		if (exhausted || stopRequested) {
			return;
		}
		confirmedToolStall = Boolean(captured);
		exhausted = reason;
		exhaustionTermination = (async () => {
			// Capture before TERM while ancestry still proves ownership. A confirmed tool stall
			// includes in-group descendants, not only children that escaped the wrapper group.
			const descendants = captured ?? (await discoverEscapedDescendants(jobDir, process.pid, "during exhaustion"));
			await appendLimenLog(jobDir, `${reason}; sending TERM`).catch(() => {});
			if (!captured) {
				shutdownDeadline = Date.now() + STOP_GRACE_MS - 500;
			}
			signalProcessGroup(process.pid, "SIGTERM");
			if (captured) {
				await containEscapedDescendants(jobDir, descendants, "after stalled tool");
			} else {
				graceTimer = setTimeout(() => signalProcessGroup(process.pid, "SIGKILL"), STOP_GRACE_MS);
				graceTimer.unref();
				void containEscapedDescendants(jobDir, descendants, "after exhaustion").catch(() => {});
			}
			await finalizeJob(jobDir, "failed", reason, shutdownDeadline);
		})();
	};
	const args = argvFor(profile, {
		jsonMode: true,
		jobDir,
		label,
		preamble,
		extensions: [
			`${HOOK}/finish.ts`,
			`${HOOK}/steering.ts`,
			`${HOOK}/communication.ts`,
			...((await jobMembership(jobDir)) ? [`${HOOK}/group-peer.ts`] : []),
			...(await readWorkerExtensions(jobDir, profile.id)),
		],
		...(process.env.LIMEN_PROVIDER ? { provider: process.env.LIMEN_PROVIDER } : {}),
		...(process.env.LIMEN_MODEL ? { model: process.env.LIMEN_MODEL } : {}),
		...(process.env.LIMEN_THINKING ? { thinking: process.env.LIMEN_THINKING } : {}),
		...(process.env.LIMEN_CONTINUE === "1"
			? { continueValue: (await readFile(taskFile, "utf8")).trim() }
			: { taskFile }),
	});
	const childEnvironment: NodeJS.ProcessEnv = {
		...process.env,
		LIMEN_JOB: "1",
		LIMEN_JOB_ID: jobId,
		LIMEN_JOB_LABEL: label,
	};
	// A detached job started from a hosted pane's shell must not read itself as hosted.
	const privateEnvironment =
		"LIMEN_INTERNAL_RUN LIMEN_JOB_DIR LIMEN_WORKTREE LIMEN_TASK_FILE LIMEN_PREAMBLE LIMEN_TIMEOUT_MS LIMEN_MODEL LIMEN_PROVIDER LIMEN_THINKING LIMEN_LABEL LIMEN_SETUP_KEEP LIMEN_SETUP_PREPARE LIMEN_HOSTED PI_SESSION_ID PI_SESSION_FILE PI_PROVIDER PI_MODEL PI_REASONING_LEVEL";
	for (const name of privateEnvironment.split(" ")) {
		delete childEnvironment[name];
	}
	// A detached job must not inherit the coordinator's Herdr pane.
	for (const name of Object.keys(childEnvironment)) {
		if (name.startsWith("HERDR_")) {
			delete childEnvironment[name];
		}
	}
	const parser = createStreamParser();
	const seen = { activity: "", activityAt: 0, assistant: "", stop: "", tool: "", progress: 0 };
	const failLog = (error: unknown) =>
		appendLimenLog(jobDir, `log write failed: ${error instanceof Error ? error.message : String(error)}`).catch(
			() => {},
		);
	const apply = (events: readonly StreamEvent[]) => {
		pending = pending
			.then(() =>
				recordEvents(
					jobDir,
					events,
					() => {
						tools += 1;
						restartStallWatch();
						if (tools >= toolCallCap()) {
							exhaust(`tool-call cap reached after ${tools} calls`);
						}
						return tools;
					},
					seen,
				),
			)
			.catch(failLog);
	};
	const child = spawn(engineBinary(profile), args, {
		cwd: worktree,
		stdio: ["ignore", "pipe", "pipe"],
		env: childEnvironment,
	});
	// A pipe can cut a multi-byte UTF-8 letter between two chunks; the stream's decoder keeps the cut bytes for the next one.
	child.stdout?.setEncoding("utf8");
	child.stdout?.on("data", (chunk: string) => apply(parser.push(chunk)));
	child.stderr?.on("data", (chunk: Buffer | string) => {
		seen.progress += 1;
		pending = pending.then(() => appendFile(`${jobDir}/log`, chunk.toString())).catch(failLog);
	});
	const outcome = new Promise<{
		code: number | null;
		signal: NodeJS.Signals | null;
		error?: Error;
	}>((resolve) => {
		child.once("error", (error) => resolve({ code: null, signal: null, error }));
		child.once("close", (code, signal) => resolve({ code, signal }));
	});
	if (!early) {
		await writeHandshake(jobDir);
	}
	await atomicWrite(`${jobDir}/state`, "running\n");
	await appendLimenLog(jobDir, "worker started");
	const enginePid = child.pid;
	const stallWatch: ToolStallWatch = { tool: "", born: "", started: 0 };
	let observing = false;
	// The advisory file shows the current observation; the log gets each distinct observation once per run, since a
	// flaky process query alternates its reasons every few seconds and coordinators tail this log.
	let advised = "";
	const logged = new Set<string>();
	const warnUncertain = async (detail: string) => {
		const line = `tool stall observation uncertain: ${detail}`;
		if (line !== advised) {
			advised = line;
			await atomicWrite(`${jobDir}/advisory`, `${line}\n`);
		}
		if (!logged.has(line)) {
			logged.add(line);
			await appendLimenLog(jobDir, line);
		}
	};
	const clearUncertain = async () => {
		if (!advised) {
			return;
		}
		advised = "";
		await rm(`${jobDir}/advisory`, { force: true });
	};
	const observeStall = async (pid: number) => {
		const identity = await processInfo(pid);
		if (identity.kind !== "present" || identity.process.ppid !== process.pid || identity.process.pgid !== process.pid) {
			stallWatch.previous = undefined;
			stallWatch.started = Date.now();
			await warnUncertain("detached engine ownership unavailable");
			return;
		}
		const result = await observeToolStall(stallWatch, identity.process, `${tools}:${seen.tool}:${seen.progress}`);
		if (result === "uncertain") {
			await warnUncertain("CPU or process identity unavailable");
			return;
		}
		if (result !== "stalled") {
			await clearUncertain();
			return;
		}
		const [owner, engine] = await Promise.all([processInfo(process.pid), processInfo(pid)]);
		if (
			owner.kind !== "present" ||
			owner.process.pgid !== process.pid ||
			engine.kind !== "present" ||
			engine.process.born !== stallWatch.born ||
			engine.process.ppid !== process.pid ||
			engine.process.pgid !== process.pid
		) {
			await warnUncertain("process group ownership changed");
			return;
		}
		const descendants = await ownedToolDescendants(process.pid, owner.process.born);
		if (!descendants?.some((member) => member.pid === pid) || descendants.length < 2) {
			await warnUncertain("child ownership changed before termination");
			return;
		}
		if (
			seen.activity !== "tool" ||
			(await observeToolStall(stallWatch, engine.process, `${tools}:${seen.tool}:${seen.progress}`)) !== "stalled"
		) {
			return;
		}
		await clearUncertain();
		exhaust(
			`stalled tool ${seen.tool}: ${stallWatch.previous?.children.length ? "CPU-idle child" : "child exited"} for ${Math.round(toolStallMs() / 1000)}s`,
			descendants,
		);
	};
	const checkStall = () => {
		if (observing || exhausted || stopRequested || !enginePid) {
			return;
		}
		if (seen.activity !== "tool") {
			void clearUncertain();
			return;
		}
		observing = true;
		void observeStall(enginePid)
			.catch(failLog)
			.finally(() => {
				observing = false;
			});
	};
	// Cumulative CPU time makes a sparse sample as exact as a dense one. The notice can come up to two pauses late: a CPU
	// change seen one pause late also moves the window's start. Tool calls less than 3 s apart postpone the first sample.
	const longestPause = Math.max(STALL_SAMPLE_MS, Math.min(STALL_SAMPLE_MAX_MS, Math.floor(toolStallMs() / 6)));
	let stallPause = STALL_SAMPLE_MS;
	let stallKey = "";
	let stallTimer: NodeJS.Timeout | undefined;
	const scheduleStall = () => {
		stallTimer = setTimeout(() => {
			const key = `${tools}:${seen.tool}:${seen.progress}:${seen.activity}`;
			stallPause = key === stallKey ? Math.min(stallPause * 2, longestPause) : STALL_SAMPLE_MS;
			stallKey = key;
			checkStall();
			scheduleStall();
		}, stallPause);
	};
	restartStallWatch = () => {
		clearTimeout(stallTimer);
		stallPause = STALL_SAMPLE_MS;
		scheduleStall();
	};
	scheduleStall();
	const timeout = setTimeout(() => exhaust(`timeout after ${timeoutMs}ms`), timeoutMs);
	// A model cannot see the clock; one steer at 80% lets it leave a commit or a verdict before the timeout.
	const steerAt = Math.round(timeoutMs * 0.8);
	const deadlineSteer = setTimeout(() => {
		if (exhausted || stopRequested) {
			return;
		}
		const minutes = Math.max(1, Math.round((timeoutMs - steerAt) / 60_000));
		const text = `${minutes} min left before the timeout: commit your work or write your verdict now; mark checks you did not run as unverified.`;
		void enqueueSteer(jobDir, text).catch(failLog);
	}, steerAt);
	const result = await outcome;
	clearTimeout(timeout);
	clearTimeout(deadlineSteer);
	clearTimeout(stallTimer);
	restartStallWatch = () => {};
	if (graceTimer) {
		clearTimeout(graceTimer);
	}
	apply(parser.flush());
	await pending;
	// Only `finish` writes the receipt: a reply that fails after it, such as "Prompt is too long", leaves the job done,
	// and the done wake shows no stop reason (F973). The log keeps it.
	const finished = Boolean(await textFile(`${jobDir}/session-ended`));
	if (seen.stop && !finished) {
		await atomicWrite(`${jobDir}/stop-reason`, `${seen.stop}\n`).catch(() => {});
	}
	if (seen.stop) {
		await appendLimenLog(jobDir, `assistant ${seen.stop}`).catch(() => {});
	}
	if (exhausted) {
		await exhaustionTermination;
	} else if (stopRequested || result.signal === "SIGTERM" || result.signal === "SIGKILL") {
		await finalizeJob(jobDir, "stopped", "process group interrupted", shutdownDeadline);
	} else if (result.error) {
		await finalizeJob(jobDir, "failed", result.error.message);
	} else if (result.code === 0) {
		// A `finish` handoff already in `result` outranks the words the model wrote after it.
		if (seen.assistant && !(await textFile(`${jobDir}/result`))) {
			await atomicWrite(`${jobDir}/result`, `${seen.assistant}\n`).catch(() => {});
		}
		if (isFailedStopReason(seen.stop) && !finished) {
			await finalizeJob(jobDir, "failed", seen.stop);
		} else {
			await finalizeClean(jobDir, "turn", `${profile.id} exited 0`);
		}
	} else {
		await finalizeJob(jobDir, "failed", `worker exited with code ${result.code ?? "unknown"}`);
	}
}
export async function failInternalJob(error: unknown): Promise<void> {
	const jobDir = process.env.LIMEN_JOB_DIR;
	if (!jobDir) {
		return;
	}
	await finalizeJob(jobDir, "failed", error instanceof Error ? error.message : String(error));
}
async function recordEvents(
	jobDir: string,
	events: readonly StreamEvent[],
	nextCount: () => number,
	seen: { activity: string; activityAt: number; assistant: string; stop: string; tool: string; progress: number },
): Promise<void> {
	for (const event of events) {
		if (event.kind === "tool") {
			seen.activity = "tool";
			seen.tool = event.detail ? `${event.name} ${event.detail}` : event.name;
			await atomicWrite(`${jobDir}/last-tool`, `${event.name}\n`);
			await atomicWrite(`${jobDir}/activity`, "tool\n");
			seen.activityAt = Date.now();
			await atomicWrite(`${jobDir}/tool-calls`, `${nextCount()}\n`);
			await appendFile(`${jobDir}/log`, event.detail ? `${event.name} ${event.detail}\n` : `${event.name}\n`);
		} else if (event.kind === "activity") {
			// Every streamed delta reports activity; an unchanged one refreshes the file at most once a second.
			if (seen.activity !== event.name || Date.now() - seen.activityAt >= ACTIVITY_REFRESH_MS) {
				await atomicWrite(`${jobDir}/activity`, `${event.name}\n`);
				seen.activityAt = Date.now();
			}
			if (seen.activity !== event.name) {
				seen.activity = event.name;
				await appendFile(`${jobDir}/log`, `${event.name}\n`);
			}
		} else if (event.kind === "assistant") {
			seen.assistant = event.text;
			seen.stop = event.stopReason ?? "";
			if (event.text) {
				await appendFile(`${jobDir}/log`, `${event.text}\n`);
			}
		} else {
			seen.progress += 1;
			await appendFile(`${jobDir}/log`, `${event.line}\n`);
		}
	}
}
function requiredEnvironment(name: string): string {
	const value = process.env[name];
	if (!value) {
		throw new Error(`internal job wrapper is missing ${name}`);
	}
	return value;
}
