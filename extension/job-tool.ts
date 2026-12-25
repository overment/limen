import { setTimeout as pause } from "node:timers/promises";
import { bytesOfTheOutput, endOfTheOutput, type Job, type Jobs } from "./jobs.ts";
import type { Tool, ToolResult } from "./pi-api.ts";

type Wait = { readonly seconds: number; readonly signal: unknown; readonly update: unknown };

const MOST_SECONDS_OF_ONE_WAIT = 300;
const SECONDS_TO_SEE_A_JOB_THAT_FAILS_AT_ONCE = 1;
const SECONDS_FOR_A_STOPPED_JOB_TO_END = 5;
const LOOK_FOR_NEW_OUTPUT_EVERY_MS = 10_000;
const SECOND_MS = 1000;
const MOST_LETTERS_OF_A_COMMAND = 200;
const DESCRIPTION = [
	"Run long work, such as a test suite or a server, in the background and keep working.",
	"`start` runs a command in the checkout, in the same sandbox as the shell.",
	"`check` says if a job still runs and shows the end of its output; with `wait_seconds` it returns as soon as the job ends.",
	"`stop` ends a job and every process that it started: stop one whose result you no longer need, because it slows the whole machine.",
	"When its command ends, a job ends with everything that it started. Each job ends with the run.",
].join(" ");

const reply = (text: string): ToolResult => ({ content: [{ type: "text", text }], details: {} });

function headlineOf(job: Job): string {
	const end = job.end();
	const seconds = Math.round(((end?.at ?? Date.now()) - job.startedAt) / SECOND_MS);
	const state = end ? `${end.how} after ${seconds} s` : `still runs after ${seconds} s`;
	return `Job ${job.number} ${state}: ${job.command.slice(0, MOST_LETTERS_OF_A_COMMAND)}`;
}

async function outputOf(job: Job): Promise<string> {
	try {
		const output = await endOfTheOutput(job);
		return output ? `The end of its output:\n${output}` : "It wrote no output.";
	} catch (error) {
		return `Its output cannot be read: ${error instanceof Error ? error.message : String(error)}`;
	}
}

async function reportOf(job: Job): Promise<ToolResult> {
	const problem = job.problem();
	const said = problem ? [`The start of the job said: ${problem}`] : [];
	return reply(
		[headlineOf(job), `All of its output, for the shell: ${job.log}`, ...said, await outputOf(job)].join("\n"),
	);
}

function tellThatTheJobWrote(job: Job, update: unknown): void {
	if (typeof update === "function") {
		Reflect.apply(update, undefined, [reply(`Job ${job.number} wrote output.`)]);
	}
}

async function waitForTheEnd(job: Job, { seconds, signal, update }: Wait, lookEveryMs: number): Promise<void> {
	const caller = signal instanceof AbortSignal ? signal : undefined;
	const until = Date.now() + seconds * SECOND_MS;
	let seen = bytesOfTheOutput(job);
	while (!job.end() && !caller?.aborted && Date.now() < until) {
		const time = Math.min(lookEveryMs, until - Date.now());
		const aTimeThatHoldsNoProcess = pause(time, undefined, { ref: false, ...(caller ? { signal: caller } : {}) });
		await Promise.race([job.ended, aTimeThatHoldsNoProcess.catch(() => undefined)]);
		const now = bytesOfTheOutput(job);
		if (now !== seen) {
			tellThatTheJobWrote(job, update);
		}
		seen = now;
	}
}

function namedJob(jobs: Jobs, number: unknown): Job | undefined {
	return jobs.all().find((job) => job.number === number);
}

function listOf(jobs: Jobs): string {
	return jobs.all().map(headlineOf).join("\n") || "This run has started no job.";
}

function parametersOfAJob(mostSeconds: number): object {
	return {
		type: "object",
		properties: {
			action: { type: "string", enum: ["start", "check", "stop"] },
			command: { type: "string", description: "start: the shell command" },
			job: { type: "integer", description: "check and stop: the number of the job. A check with none lists each job" },
			wait_seconds: {
				type: "number",
				minimum: 0,
				maximum: mostSeconds,
				description: `start and check: wait this long for the job to end, ${mostSeconds} at most`,
			},
		},
		required: ["action"],
		additionalProperties: false,
	};
}

export function jobTool(
	jobs: Jobs,
	mostSecondsOfACall = MOST_SECONDS_OF_ONE_WAIT,
	lookEveryMs = LOOK_FOR_NEW_OUTPUT_EVERY_MS,
): Tool {
	const mostSeconds = Math.min(mostSecondsOfACall, MOST_SECONDS_OF_ONE_WAIT);
	const secondsIn = (named: unknown, otherwise: number) =>
		typeof named === "number" && named >= 0 ? Math.min(named, mostSeconds) : otherwise;
	return {
		name: "job",
		label: "Job",
		description: DESCRIPTION,
		parameters: parametersOfAJob(mostSeconds),
		async execute(_id, { action, command, job: number, wait_seconds: named }, signal, update) {
			if (action === "start") {
				if (typeof command !== "string" || !command.trim()) {
					return reply("No job started: `start` needs a `command`.");
				}
				const started = jobs.start(command);
				const seconds = secondsIn(named, SECONDS_TO_SEE_A_JOB_THAT_FAILS_AT_ONCE);
				await waitForTheEnd(started, { seconds, signal, update }, lookEveryMs);
				return reportOf(started);
			}
			const job = namedJob(jobs, number);
			if (!job) {
				return reply(number === undefined && action === "check" ? listOf(jobs) : `No such job.\n${listOf(jobs)}`);
			}
			const seconds = action === "stop" ? SECONDS_FOR_A_STOPPED_JOB_TO_END : secondsIn(named, 0);
			if (action === "stop") {
				job.askToEnd();
			}
			await waitForTheEnd(job, { seconds, signal, update }, lookEveryMs);
			return reportOf(job);
		},
	};
}
