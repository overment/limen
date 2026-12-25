import { spawn } from "node:child_process";
import { constants, lstatSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { openWithNoLinkOn } from "./open-no-link.ts";
import { SHELL_IN_THE_SANDBOX, shellQuoted } from "./sandbox-plan.ts";

export type PlaceOfTheJobs = {
	readonly shellFormOf: (command: string, log: string) => string;
	readonly cwd: string;
	readonly environment: Readonly<Record<string, string>>;
	readonly logs: string;
};
type EndOfAJob = { readonly how: string; readonly at: number };
export type Job = {
	readonly number: number;
	readonly command: string;
	readonly log: string;
	readonly startedAt: number;
	readonly ended: Promise<void>;
	end(): EndOfAJob | undefined;
	problem(): string;
	askToEnd(): void;
};
export type Jobs = ReturnType<typeof openJobs>;

const SIGNALS_REACH_OUTSIDE = "The sandbox does not confine signals here, so no job starts.";
const MOST_LETTERS_OF_A_PROBLEM = 1000;
const MOST_BYTES_OF_OUTPUT_SHOWN = 8192;
const EXIT_CODE_BELOW_EACH_SIGNAL = 128;
const OPEN_THAT_NEVER_WAITS = constants.O_RDONLY | constants.O_NONBLOCK;
const openWithNoLink = openWithNoLinkOn(process.platform);

export function supervised(command: string, log: string, engine: number | string): string {
	const endEverythingWhenTheEngineLetsGo =
		"{ trap '' TERM; while read -r _; do :; done <&3; kill -TERM -1; sleep 0.2; kill -KILL -1; } 2>/dev/null &";
	return [
		`if kill -0 ${engine} 2>/dev/null; then echo '${SIGNALS_REACH_OUTSIDE}' >&2; exit 1; fi`,
		`exec 3<&0 </dev/null >${shellQuoted(log)} 2>&1 || exit 1`,
		endEverythingWhenTheEngineLetsGo,
		`${SHELL_IN_THE_SANDBOX} -c ${shellQuoted(command)} 3<&- &`,
		"wait $!",
	].join("\n");
}

function howItEnded(code: number | null, signal: NodeJS.Signals | null, asked: boolean): string {
	const bySignal = signal !== null || (code !== null && code > EXIT_CODE_BELOW_EACH_SIGNAL);
	if (asked && bySignal) {
		return "was stopped";
	}
	return signal === null ? `ended with exit code ${code}` : `was ended by ${signal}`;
}

function startJob(place: PlaceOfTheJobs, number: number, command: string): Job {
	const log = join(place.logs, `job-${number}.log`);
	const child = spawn(SHELL_IN_THE_SANDBOX, ["-c", place.shellFormOf(command, log)], {
		cwd: place.cwd,
		env: place.environment,
		detached: true,
		stdio: ["pipe", "ignore", "pipe"],
	});
	let asked = false;
	let problem = "";
	let end: EndOfAJob | undefined;
	child.stdin.on("error", () => undefined);
	child.stderr.setEncoding("utf8").on("data", (text: string) => {
		problem = `${problem}${text}`.slice(0, MOST_LETTERS_OF_A_PROBLEM);
	});
	const ended = new Promise<void>((resolve) => {
		const endsAs = (how: string) => {
			end ??= { how, at: Date.now() };
			resolve();
		};
		child.once("error", (error) => endsAs(`did not start: ${error.message}`));
		child.once("close", (code, signal) => endsAs(howItEnded(code, signal, asked)));
	});
	return {
		number,
		command,
		log,
		startedAt: Date.now(),
		ended,
		end: () => end,
		problem: () => problem.trim(),
		askToEnd() {
			asked = true;
			child.stdin.end();
		},
	};
}

export function openJobs(place: PlaceOfTheJobs) {
	const all: Job[] = [];
	return {
		all: (): readonly Job[] => all,
		start(command: string): Job {
			const job = startJob(place, all.length + 1, command);
			all.push(job);
			return job;
		},
		askAllToEnd() {
			for (const job of all) {
				job.askToEnd();
			}
		},
	};
}

export const bytesOfTheOutput = (job: Job) => lstatSync(job.log, { throwIfNoEntry: false })?.size ?? 0;

export async function endOfTheOutput(job: Job): Promise<string> {
	if (bytesOfTheOutput(job) === 0) {
		return "";
	}
	const file = await openWithNoLink(job.log, OPEN_THAT_NEVER_WAITS);
	try {
		const { size } = await file.stat();
		const start = Math.max(0, size - MOST_BYTES_OF_OUTPUT_SHOWN);
		const bytes = Buffer.alloc(size - start);
		const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
		const text = stripVTControlCharacters(bytes.toString("utf8", 0, bytesRead));
		return (start === 0 ? text : text.slice(text.indexOf("\n") + 1)).trimEnd();
	} finally {
		await file.close();
	}
}
