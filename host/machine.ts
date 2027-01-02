import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { notesGotIn } from "../extension/notes.ts";
import { ENGINE_OUTPUT_FILE, LOCAL_RUN_FILE, OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { readHandoff } from "../github/handoff.ts";
import { branchName, parseRunId, runId } from "../github/names.ts";
import { opensAPullRequest } from "../github/publication.ts";
import type { MachineView } from "../loop/world.ts";
import { COMMAND_NAME } from "./command-name.ts";
import { REPOSITORY_NAME } from "./config.ts";
import { messageOf } from "./error-facts.ts";
import { processAlive, processPresence, processStartedAt } from "./process.ts";
import { mayClearDrain, type ReleaseHome } from "./release-path.ts";
import {
	emptyStart,
	isOver,
	type LocalRunFacts,
	localRunText,
	MOST_LOCAL_BYTES,
	matchesRunFolder,
	type RunFolder,
	readLocalRun,
	roleOfALocalRun,
	runFolderOf,
	runFolderScope,
} from "./run-folder.ts";

export type RunInTheFolder = {
	readonly name: string;
	readonly folder: RunFolder;
	readonly facts: LocalRunFacts;
};
type NotARun = { readonly name: string; readonly why: string };
export type RunsFolder = { readonly runs: readonly RunInTheFolder[]; readonly others: readonly NotARun[] };
type Print = (line: string) => void;

const SAY_NOTHING: Print = () => undefined;

function oneEntry(runsRoot: string, name: string): RunInTheFolder | NotARun | "empty" | undefined {
	if (name.startsWith(".")) {
		return parseRunId(name) && emptyStart(runsRoot, name) ? "empty" : undefined;
	}
	const entry = lstatSync(join(runsRoot, name));
	if (entry.isSymbolicLink()) {
		return { name, why: "it is a link, and Limen never follows one" };
	}
	if (!entry.isDirectory()) {
		return { name, why: "it is a file" };
	}
	const folder = runFolderOf(runsRoot, name);
	try {
		const record = lstatSync(folder.record, { throwIfNoEntry: false });
		const path = join(folder.record, LOCAL_RUN_FILE);
		if (record && !record.isDirectory()) {
			return { name, why: "its record is not a directory" };
		}
		const info = lstatSync(path, { throwIfNoEntry: false });
		if (info && (!info.isFile() || info.nlink !== 1 || info.size > MOST_LOCAL_BYTES)) {
			return { name, why: `its record/${LOCAL_RUN_FILE} is not a small private file` };
		}
		const facts = readLocalRun(folder.record);
		if (!facts) {
			if (record && !info && emptyStart(runsRoot, name)) {
				return "empty";
			}
			return { name, why: `it has no record/${LOCAL_RUN_FILE}` };
		}
		if (runFolderScope(name, facts) === "mismatch") {
			return { name, why: `its folder name does not match the repository and run in record/${LOCAL_RUN_FILE}` };
		}
		return { name, folder, facts };
	} catch (error) {
		return { name, why: `its record/${LOCAL_RUN_FILE} cannot be read: ${messageOf(error)}` };
	}
}

export function readRunsFolder(runsRoot: string, sayNotARun = SAY_NOTHING): RunsFolder {
	const runs: RunInTheFolder[] = [];
	const others: NotARun[] = [];
	const names = existsSync(runsRoot) ? readdirSync(runsRoot) : [];
	for (const name of names.sort()) {
		const entry = oneEntry(runsRoot, name);
		if (!entry) {
			continue;
		}
		if (entry === "empty") {
			sayNotARun(`Skipping ${name}: it holds only record/ and work/, both empty. Leaving it in place.`);
		} else if ("facts" in entry) {
			runs.push(entry);
		} else {
			others.push(entry);
			sayNotARun(
				`The runs folder holds ${name}, which is not a run that this machine can read, so the loop leaves it alone: ${entry.why}.`,
			);
		}
	}
	return { runs, others };
}

export function sayEachNotARunOnce(print: Print): Print {
	const said = new Set<string>();
	return (line) => {
		if (!said.has(line)) {
			said.add(line);
			print(line);
		}
	};
}

export type LocalRunHere = Omit<RunInTheFolder, "name"> & {
	readonly processAlive: boolean;
	readonly hasResult: boolean;
	readonly lastOutputAt: number;
	readonly notesGot: number;
};
export type ThisMachine = Omit<MachineView, "localRuns">;

const PLACE_OF_A_PLATFORM: Readonly<Record<string, string>> = { darwin: "mac", linux: "linux" };

export const shortHostName = (hostName: string) => hostName.split(".")[0] || hostName;

export function placesOf(machine: string, platform: string): string[] {
	const place = PLACE_OF_A_PLATFORM[platform];
	return place ? [machine, place] : [machine];
}

const lastOutputOf = (recordDir: string, started: number) =>
	statSync(join(recordDir, ENGINE_OUTPUT_FILE), { throwIfNoEntry: false })?.mtimeMs ?? started;

export function localRunsHere(runsRoot: string, sayNotARun = SAY_NOTHING): LocalRunHere[] {
	return activeRunsIn(readRunsFolder(runsRoot, sayNotARun));
}

export function activeRunsIn({ runs }: RunsFolder): LocalRunHere[] {
	return runs
		.filter(({ folder }) => existsSync(folder.record) && !isOver(folder.record))
		.map(({ name, ...local }) => {
			const { folder, facts } = local;
			const hasResult = existsSync(join(folder.record, RESULT_FILE));
			const lastOutputAt = lastOutputOf(folder.record, facts.started);
			const notesGot = notesGotIn(folder.record);
			return { ...local, processAlive: processAlive(facts.pid), hasResult, lastOutputAt, notesGot };
		});
}

export function machineViewFor(
	repository: string,
	runsHere: readonly LocalRunHere[],
	machine: ThisMachine,
	branchMoved: (local: LocalRunHere) => boolean,
): MachineView {
	const ofRepository = runsHere.filter((local) => local.facts.repository === repository);
	const liveRunsOfOtherRepositories = runsHere.filter(
		(local) => local.facts.repository !== repository && local.processAlive,
	).length;
	return {
		machine: machine.machine,
		places: machine.places,
		...(machine.engines ? { engines: machine.engines } : {}),
		mostRunsAtOneTime: Math.max(0, machine.mostRunsAtOneTime - liveRunsOfOtherRepositories),
		localRuns: ofRepository.map((local) => ({
			issue: local.facts.issue,
			run: local.facts.run,
			processAlive: local.processAlive,
			hasResult: local.hasResult,
			branchMoved: branchMoved(local),
			startedAt: local.facts.started,
			lastOutputAt: local.lastOutputAt,
		})),
	};
}

export const DRAIN_FILE = ".drain";

type StateOfTheDrain = "none" | "drains" | "drained";

export const drainFileIn = (runsRoot: string) => join(runsRoot, DRAIN_FILE);

export const drainsIn = (runsRoot: string) => existsSync(drainFileIn(runsRoot));

export type RunToDrain = Pick<LocalRunHere, "folder" | "facts" | "processAlive" | "hasResult">;

const PROCESS_START_MARGIN_MS = 10_000;
const MOST_MARKER_BYTES = 25;
const MOST_HANDOFF_BYTES = 1024 * 1024;

function closedRecordFile(record: string, name: string, limit: number) {
	const path = join(record, name);
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1 || info.size === 0 || info.size > limit) {
		return undefined;
	}
	const unchanged = () => {
		const after = lstatSync(path);
		return (
			info.dev === after.dev &&
			info.ino === after.ino &&
			info.ctimeMs === after.ctimeMs &&
			info.mtimeMs === after.mtimeMs
		);
	};
	return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, unchanged };
}

function matchingHandoff(folder: RunFolder, facts: LocalRunFacts) {
	const { repository, issue, attempt, started } = facts;
	const role = roleOfALocalRun(facts);
	const handoff = readHandoff(readFileSync(join(folder.record, RESULT_FILE), "utf8"));
	return (
		[issue, attempt, started].every((n) => Number.isSafeInteger(n) && n > 0) &&
		REPOSITORY_NAME.test(repository) &&
		matchesRunFolder(basename(folder.root), facts) &&
		facts.run === runId({ repository: repository.split("/")[1] ?? "", issue, role, attempt }) &&
		facts.branch === branchName(issue) &&
		!facts.pushing &&
		handoff.role === role &&
		(!opensAPullRequest(handoff) || facts.branchOnRemote)
	);
}

function recycledRunPid(folder: RunFolder, facts: LocalRunFacts): boolean {
	try {
		const { record } = folder;
		if (!lstatSync(folder.root).isDirectory() || !lstatSync(record).isDirectory()) {
			return false;
		}
		const marker = closedRecordFile(record, OVER_FILE, MOST_MARKER_BYTES);
		const local = closedRecordFile(record, LOCAL_RUN_FILE, MOST_LOCAL_BYTES);
		const result = closedRecordFile(record, RESULT_FILE, MOST_HANDOFF_BYTES);
		if (!marker || !local || !result) {
			return false;
		}
		const text = readFileSync(join(record, OVER_FILE), "utf8");
		const end = Date.parse(text.trim());
		const ordered = [local, result].every(
			(file) => facts.started <= file.mtimeMs && file.mtimeMs <= marker.mtimeMs && file.ctimeMs <= marker.ctimeMs,
		);
		const timely = facts.started <= end && Math.abs(end - marker.mtimeMs) <= PROCESS_START_MARGIN_MS;
		if (!ordered || !timely || text !== `${new Date(end).toISOString()}\n`) {
			return false;
		}
		const last = Math.max(end, marker.mtimeMs, marker.ctimeMs);
		if (last + PROCESS_START_MARGIN_MS >= Date.now()) {
			return false;
		}
		const birth = processStartedAt(facts.pid);
		if (birth === undefined || birth <= last + PROCESS_START_MARGIN_MS) {
			return false;
		}
		const unchanged = () => marker.unchanged() && local.unchanged() && result.unchanged();
		if (!unchanged()) {
			return false;
		}
		const current = readLocalRun(record);
		return (
			current !== undefined &&
			localRunText(current) === localRunText(facts) &&
			matchingHandoff(folder, facts) &&
			unchanged()
		);
	} catch {
		return false;
	}
}

export function runPidGoneOrRecycled(
	folder: RunFolder,
	facts: LocalRunFacts,
	presence: ReturnType<typeof processPresence>,
): boolean {
	const canCheckBirth = presence === "live" || presence === "denied";
	return presence === "gone" || (canCheckBirth && recycledRunPid(folder, facts));
}

export function runsToDrain(runsRoot: string, runs = readRunsFolder(runsRoot).runs): RunToDrain[] {
	const pending: RunToDrain[] = [];
	for (const { folder, facts } of runs) {
		const presence = facts.pid > 0 ? processPresence(facts.pid) : "unknown";
		if (isOver(folder.record) && runPidGoneOrRecycled(folder, facts, presence)) {
			continue;
		}
		const hasResult = existsSync(join(folder.record, RESULT_FILE));
		pending.push({ folder, facts, processAlive: presence !== "gone", hasResult });
	}
	return pending;
}

export function workToRecover({ facts, folder, processAlive, hasResult }: RunToDrain): string {
	const engine = processAlive ? `engine live (PID ${facts.pid})` : "engine ended";
	const result = hasResult ? "present" : "absent";
	return `${facts.repository}#${facts.issue}: ${facts.run}, ${engine}, ${RESULT_FILE} ${result}. Keep ${folder.root}.`;
}

export function recoverySteps(runsRoot: string): string {
	return [
		"Check App access, the issue lock and the end comment. Publication is unconfirmed.",
		`If authorised, create ${drainFileIn(runsRoot)} while the watch runs,`,
		"then re-add any missing repository exactly as shown to recover without new claims.",
		"Otherwise keep it unlisted. After all run processes stop, the owner can archive the whole folder",
		"outside the runs folder without publishing.",
	].join(" ");
}

export function sayerOfUnservedRuns(runsRoot: string, print: Print) {
	let said = new Set<string>();
	return (pending: readonly RunToDrain[], listed: readonly string[], ready: readonly string[]) => {
		const now = new Set<string>();
		for (const local of pending) {
			const { repository } = local.facts;
			if (ready.includes(repository)) {
				continue;
			}
			const why = listed.includes(repository) ? "no working writer" : "repository not listed with this spelling";
			const line = `${workToRecover(local)} The watch cannot renew or finish it: ${why}.`;
			now.add(line);
			if (!said.has(line)) {
				print(`${line} ${recoverySteps(runsRoot)}`);
			}
		}
		said = now;
	};
}

export function endTheDrainAtTheStart(runsRoot: string, machine: string, print: Print, home?: ReleaseHome): void {
	if (!drainsIn(runsRoot) || (home && !mayClearDrain(home, drainFileIn(runsRoot)))) {
		return;
	}
	rmSync(drainFileIn(runsRoot), { force: true });
	print(`${machine} ends its drain, because ${COMMAND_NAME} watch starts again: it removed ${drainFileIn(runsRoot)}.`);
}

export function sayerOfTheDrain(runsRoot: string, machine: string, print: Print): () => void {
	let said: StateOfTheDrain = "none";
	return () => {
		if (!drainsIn(runsRoot)) {
			if (said !== "none") {
				print(`${machine} ends its drain: ${drainFileIn(runsRoot)} is gone, so it starts runs again.`);
			}
			said = "none";
			return;
		}
		const runsNotOver = runsToDrain(runsRoot).length;
		if (said === "none") {
			print(
				`${machine} drains: it starts no new run, takes over no lock and writes to no issue that waits; ${runsNotOver} live run(s) go on. Delete ${drainFileIn(runsRoot)} to end the drain.`,
			);
			said = "drains";
		}
		if (said === "drains" && runsNotOver === 0) {
			print(`${machine} drains and has no live run: an update can start.`);
			said = "drained";
		}
	};
}
