import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import { codeOf, messageOf } from "./error-facts.ts";
import { type Answer, execOf, firstLineOf, isATimeOut } from "./exec.ts";

const STATE_OF_AN_ENDED_PROCESS_THAT_ITS_PARENT_DID_NOT_COLLECT = "Z";
const SIGNAL_THAT_ONLY_ASKS_IF_A_PROCESS_TAKES_SIGNALS = 0;

export function processPresence(pid: number) {
	try {
		process.kill(pid, SIGNAL_THAT_ONLY_ASKS_IF_A_PROCESS_TAKES_SIGNALS);
		return "live";
	} catch (error) {
		const code = codeOf(error);
		if (code === "ESRCH") {
			return "gone";
		}
		return code === "EPERM" ? "denied" : "unknown";
	}
}

export function processAlive(pid: number): boolean {
	const presence = processPresence(pid);
	return presence === "live" || presence === "denied";
}

const MOST_MS_TO_READ_PROCESS_START = 2000;
const PID_AND_START = /^(\d+) +([A-Z][a-z]{2}) ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}:\d{2}:\d{2}) (\d{4})$/;

export function processStartedAt(pid: number): number | undefined {
	if (process.platform !== "darwin" && process.platform !== "linux") {
		return undefined;
	}
	try {
		const answer = execOf("/bin/ps")({
			argv: ["-p", String(pid), "-o", "pid=", "-o", "lstart="],
			environment: { LC_ALL: "C", TZ: "UTC" },
			timeoutMs: MOST_MS_TO_READ_PROCESS_START,
		});
		const [, listed, weekday, month, day, time, year] = PID_AND_START.exec(answer.stdout.trim()) ?? [];
		if (answer.status !== 0 || answer.stderr || listed !== String(pid) || !day) {
			return undefined;
		}
		const utc = `${weekday}, ${day.padStart(2, "0")} ${month} ${year} ${time} GMT`;
		const date = new Date(utc);
		return date.toUTCString() === utc && date.getTime() <= Date.now() ? date.getTime() : undefined;
	} catch {
		return undefined;
	}
}

function signalUnlessGone(target: number, signal: NodeJS.Signals | 0): unknown {
	try {
		process.kill(target, signal);
		return undefined;
	} catch (error) {
		return codeOf(error) === "ESRCH" ? undefined : error;
	}
}

export function stopProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
	const refusedForTheGroup = signalUnlessGone(-pid, signal);
	if (refusedForTheGroup === undefined) {
		return;
	}
	const groupOfAnEndedProcessThatNodeDidNotCollectYet =
		codeOf(refusedForTheGroup) === "EPERM" && signalUnlessGone(pid, signal) === undefined;
	if (!groupOfAnEndedProcessThatNodeDidNotCollectYet) {
		throw refusedForTheGroup;
	}
}

function stateInTheProcessFolderOfLinux(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.charAt(0);
	} catch {
		return undefined;
	}
}

export function endedAndItsParentDidNotCollectIt(pid: number): boolean {
	const state = stateInTheProcessFolderOfLinux(pid);
	if (state !== undefined) {
		return state === STATE_OF_AN_ENDED_PROCESS_THAT_ITS_PARENT_DID_NOT_COLLECT;
	}
	const refusedForTheGroup = signalUnlessGone(-pid, SIGNAL_THAT_ONLY_ASKS_IF_A_PROCESS_TAKES_SIGNALS);
	return processAlive(pid) && codeOf(refusedForTheGroup) === "EPERM";
}

export type ProcessOfTheUser = { readonly pid: number; readonly name: string; readonly folder: string };
type ListOfProcesses =
	| { readonly processes: readonly ProcessOfTheUser[]; readonly whyNot?: undefined }
	| { readonly whyNot: string; readonly processes?: undefined };

const MOST_MS_TO_LIST_THE_PROCESSES = 10_000;
const LSOF = "/usr/sbin/lsof";
const FIELDS_OF_LSOF = ["-a", "-d", "cwd", "-w", "+c", "0", "-F0pcn"] as const;
const FOLDER_OF_THE_PROCESSES = "/proc";
const NAME_OF_A_PROCESS_FOLDER = /^\d+$/;
const LEADING_LINE_BREAKS = /^\n+/;

export function processesInTheOutputOfLsof(output: string): ProcessOfTheUser[] {
	const found: ProcessOfTheUser[] = [];
	let pid: number | undefined;
	let name = "";
	for (const field of output.split("\0").map((each) => each.replace(LEADING_LINE_BREAKS, ""))) {
		const [key, value] = [field.slice(0, 1), field.slice(1)];
		if (key === "p") {
			pid = Number(value);
			name = "";
		} else if (key === "c") {
			name = value;
		} else if (key === "n" && pid !== undefined && Number.isInteger(pid)) {
			found.push({ pid, name, folder: value });
		}
	}
	return found;
}

function withLsof(uid: number): ListOfProcesses {
	let answer: Answer;
	try {
		answer = execOf(LSOF)({
			argv: [...FIELDS_OF_LSOF, "-u", String(uid)],
			timeoutMs: MOST_MS_TO_LIST_THE_PROCESSES,
		});
	} catch (error) {
		if (!isATimeOut(error)) {
			throw error;
		}
		return { whyNot: `${LSOF} took more than ${MOST_MS_TO_LIST_THE_PROCESSES / 1000} s` };
	}
	if (answer.status !== 0) {
		return { whyNot: `${LSOF} failed (exit ${answer.status}): ${firstLineOf(answer.stderr)}` };
	}
	return { processes: processesInTheOutputOfLsof(answer.stdout) };
}

function oneProcessInProc(name: string, uid: number): ProcessOfTheUser | undefined {
	const folder = `${FOLDER_OF_THE_PROCESSES}/${name}`;
	try {
		if (statSync(folder).uid !== uid) {
			return undefined;
		}
		const command = readFileSync(`${folder}/comm`, "utf8").trim();
		return { pid: Number(name), name: command, folder: readlinkSync(`${folder}/cwd`) };
	} catch {
		return undefined;
	}
}

function withProc(uid: number, now: () => number): ListOfProcesses {
	const startedAt = now();
	let names: string[];
	try {
		names = readdirSync(FOLDER_OF_THE_PROCESSES).filter((name) => NAME_OF_A_PROCESS_FOLDER.test(name));
	} catch (error) {
		return { whyNot: `${FOLDER_OF_THE_PROCESSES} cannot be read: ${messageOf(error)}` };
	}
	const processes: ProcessOfTheUser[] = [];
	for (const name of names) {
		if (now() - startedAt > MOST_MS_TO_LIST_THE_PROCESSES) {
			return { whyNot: `${FOLDER_OF_THE_PROCESSES} took more than ${MOST_MS_TO_LIST_THE_PROCESSES / 1000} s` };
		}
		const found = oneProcessInProc(name, uid);
		if (found) {
			processes.push(found);
		}
	}
	return { processes };
}

export function processesOfTheUser(platform: string = process.platform, now = Date.now): ListOfProcesses {
	const uid = process.getuid?.();
	if (uid === undefined) {
		return { whyNot: `this platform (${platform}) has no user id` };
	}
	if (platform === "darwin") {
		return withLsof(uid);
	}
	if (platform === "linux") {
		return withProc(uid, now);
	}
	return { whyNot: `this platform (${platform}) has no list of processes in Limen` };
}

export type PartsToEndProcesses = {
	readonly list: () => ListOfProcesses;
	readonly kill: (pid: number) => boolean;
};

const MOST_NAMES_IN_THE_LINE = 3;
const FIRST_PROCESS_OF_THE_SYSTEM = 1;

function killNow(pid: number): boolean {
	try {
		process.kill(pid, "SIGKILL");
		return true;
	} catch {
		return false;
	}
}

const REAL_PARTS: PartsToEndProcesses = { list: () => processesOfTheUser(), kill: killNow };

const isInTheFolder = (folder: string, root: string) => folder === root || folder.startsWith(`${root}${sep}`);

const mayBeSignaled = ({ pid }: ProcessOfTheUser) =>
	Number.isInteger(pid) && pid > FIRST_PROCESS_OF_THE_SYSTEM && pid !== process.pid;

function lineOfTheEnded(run: string, ended: readonly ProcessOfTheUser[]): string {
	if (ended.length === 0) {
		return "";
	}
	const names = [...new Set(ended.map(({ name }) => name || "no name"))].slice(0, MOST_NAMES_IN_THE_LINE);
	const processes = ended.length === 1 ? "1 process" : `${ended.length} processes`;
	return `ended ${processes} that ${run} left: ${names.join(", ")}`;
}

export function endWhatTheRunLeft(runRoot: string, run: string, parts: PartsToEndProcesses = REAL_PARTS): string {
	const notEnded = (why: string) => `the processes that ${run} left are not ended: ${why}`;
	let root: string;
	try {
		root = realpathSync(runRoot);
	} catch (error) {
		return notEnded(`its folder has no real path: ${messageOf(error)}`);
	}
	const list = parts.list();
	if (list.processes === undefined) {
		return notEnded(list.whyNot);
	}
	const left = list.processes.filter((each) => mayBeSignaled(each) && isInTheFolder(each.folder, root));
	const ended = left.filter(({ pid }) => parts.kill(pid));
	if (left.length && !ended.length) {
		return notEnded("could not stop a remaining process");
	}
	return lineOfTheEnded(run, ended);
}
