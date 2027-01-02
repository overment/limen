import { basename, dirname, resolve, sep } from "node:path";
import { LOCAL_RUN_FILE, OVER_FILE } from "../extension/record.ts";
import { branchName, hasRunIdShape, runId } from "../github/names.ts";
import { configOfContent, parseMachineConfig, REPOSITORY_NAME } from "../host/config.ts";
import { codeOf } from "../host/error-facts.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { DRAIN_FILE } from "../host/machine.ts";
import { type Folder, inFolder, inRunsRoot, namesIn, smallText } from "../host/preview-tree.ts";
import { processPresence } from "../host/process.ts";
import {
	emptyStart,
	type LocalRunFacts,
	localRunFrom,
	MOST_LOCAL_BYTES,
	matchesRunFolder,
	RECORD_FOLDER,
	roleOfALocalRun,
} from "../host/run-folder.ts";
import { settingsOf } from "../host/settings.ts";
import { repositoryName } from "../host/tick-state.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import { validPid, watchState } from "./watch-receipt.ts";

export type CapacityFacts = Pick<WatchParts, "home" | "environment" | "hostName" | "platform" | "now">;

const MOST_PATH_BYTES = process.platform === "darwin" ? 1023 : 4095;
const MOST_ROOT_ENTRIES = 2_000;
const MOST_CONFIG_BYTES = 256 * 1024;
const MOST_CONTROL_BYTES = 128;
const MOST_MARKER_BYTES = 25;
const UNKNOWN_COUNTS = { liveBuilders: null, liveReviewers: null, unfinishedWithoutLiveEngine: null };
const UNKNOWN_ROOT = { watchLock: "unknown", drain: "unknown", ...UNKNOWN_COUNTS };

function absolute(path: string) {
	if (Buffer.byteLength(path) > MOST_PATH_BYTES || path.split(sep).includes("..")) {
		throw new Error("Unsafe path");
	}
	return resolve(path);
}

export async function localConfiguration(facts: CapacityFacts) {
	try {
		const { configFile } = limenPlacesOf(facts);
		if (configFile.endsWith(sep) || basename(configFile) === ".") {
			return undefined;
		}
		const file = absolute(configFile);
		const { result, changed } = await inRunsRoot(dirname(file), (parent) =>
			smallText(parent, basename(file), MOST_CONFIG_BYTES),
		);
		if (changed || result.text.includes("\uFFFD")) {
			return undefined;
		}
		const config = configOfContent(file, parseMachineConfig(result.text), facts);
		return typeof config === "string" ? undefined : config;
	} catch {
		return undefined;
	}
}

function optionalText(folder: Folder, name: string, limit: number) {
	try {
		return smallText(folder, name, limit).text;
	} catch (error) {
		if (codeOf(error) === "ENOENT") {
			return undefined;
		}
		throw error;
	}
}

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;

function live(pid: number) {
	const presence = processPresence(pid);
	if (presence !== "live" && presence !== "gone") {
		throw new Error("Unknown PID state");
	}
	return presence === "live";
}

function drainIn(root: Folder) {
	try {
		return optionalText(root, DRAIN_FILE, MOST_CONTROL_BYTES) === undefined ? "absent" : "present";
	} catch {
		return "unknown";
	}
}

function matchesRetiredRun(name: string, facts: LocalRunFacts) {
	const { repository, issue, run, attempt, branch, review } = facts;
	return (
		name === run &&
		!review &&
		branch === branchName(issue) &&
		["manager", "researcher"].some((role) => run === `${repositoryName(repository)}-${issue}-${role}-${attempt}`)
	);
}

function endedIn(record: Folder, started: number, now: number) {
	const over = optionalText(record, OVER_FILE, MOST_MARKER_BYTES);
	if (over === undefined) {
		return false;
	}
	const end = Date.parse(over.trim());
	if (!(started <= end && end <= now && over === `${new Date(end).toISOString()}\n`)) {
		throw new Error("Invalid local end");
	}
	return true;
}

function slot(record: Folder, name: string, now: number, commits: string[]) {
	const text = optionalText(record, LOCAL_RUN_FILE, MOST_LOCAL_BYTES);
	if (text === undefined && hasRunIdShape(name)) {
		return "interrupted";
	}
	if (text === undefined) {
		throw Error("Unknown entry");
	}
	const facts = localRunFrom(text, LOCAL_RUN_FILE);
	const { repository, issue, attempt, review, started, pid } = facts;
	const role = roleOfALocalRun(facts);
	const matchesCurrentRun = facts.run === runId({ repository: repositoryName(repository), issue, role, attempt });
	if (
		text.includes("\uFFFD") ||
		!REPOSITORY_NAME.test(repository) ||
		!matchesRunFolder(name, facts) ||
		(!matchesCurrentRun && !matchesRetiredRun(name, facts)) ||
		!validPid(pid) ||
		![issue, attempt].every(positive) ||
		(review && !positive(review.pullRequest)) ||
		!Number.isSafeInteger(started) ||
		started < 0 ||
		started > now
	) {
		throw new Error("Invalid run record");
	}
	const ended = endedIn(record, started, now);
	if (!matchesCurrentRun && (!ended || live(pid))) {
		throw new Error("Uncertain end of a retired run");
	}
	if (ended) {
		return "over";
	}
	if (!live(pid)) {
		return "unfinished";
	}
	commits.push(facts.releaseCommit ?? "unknown");
	return role;
}

function countsIn(root: Folder, now: number) {
	const counts = { liveBuilders: 0, liveReviewers: 0, unfinishedWithoutLiveEngine: 0 };
	const commits: string[] = [];
	let liveMaintainers = 0;
	let remaining = MOST_ROOT_ENTRIES;
	let interrupted = 0;
	try {
		for (const name of namesIn(root)) {
			if (--remaining < 0) {
				return { ...counts, truncated: true };
			}
			if (name.startsWith(".") && !hasRunIdShape(name)) {
				continue;
			}
			const state = inFolder(root, name, (run) =>
				inFolder(run, RECORD_FOLDER, (record) => slot(record, name, now, commits)),
			);
			if (state === "builder") {
				counts.liveBuilders++;
			} else if (state === "reviewer") {
				counts.liveReviewers++;
			} else if (state === "maintainer") {
				liveMaintainers++;
			} else if (state === "unfinished") {
				counts.unfinishedWithoutLiveEngine++;
			} else if (state === "interrupted" && !emptyStart(root, name)) {
				interrupted++;
			}
		}
		const live = { ...counts, ...(liveMaintainers ? { liveMaintainers } : {}) };
		return interrupted ? { ...live, interrupted } : { ...live, liveRunCommits: commits.sort() };
	} catch {
		return UNKNOWN_COUNTS;
	}
}

async function inspectRuns(path: string, now: number) {
	try {
		const { result, changed } = await inRunsRoot(absolute(path), (root) => {
			const { watchLock, watchCommit } = watchState(root);
			return { watchLock, watchCommit, drain: drainIn(root), ...countsIn(root, now) };
		});
		return changed ? undefined : result;
	} catch {
		return undefined;
	}
}

type Counts = { readonly [K in keyof typeof UNKNOWN_COUNTS]: number | null } & { readonly liveMaintainers?: number };

function liveRunsIn({ liveBuilders, liveReviewers, liveMaintainers = 0 }: Counts): number | null {
	return liveBuilders === null || liveReviewers === null ? null : liveBuilders + liveReviewers + liveMaintainers;
}

export async function capacityReport(facts: CapacityFacts) {
	const { home, environment } = facts;
	const now = facts.now();
	const config = await localConfiguration(facts);
	const configuredCeiling = config
		? settingsOf(config, { machine: undefined, places: undefined }, facts).machine.mostRunsAtOneTime
		: null;
	const runs = config
		? limenPlacesOf({ home, environment, runsFolder: config.runsFolder }).runs
		: environment.LIMEN_RUNS_DIR;
	const inventory = runs ? await inspectRuns(runs, now) : undefined;
	const diagnostics: string[] = [];
	if (!config) {
		diagnostics.push("Configuration unavailable or invalid.");
	}
	if (!inventory) {
		diagnostics.push("Runs folder unavailable or changing.");
	} else {
		if (inventory.watchLock === "unknown") {
			diagnostics.push("Watch lock unreadable or invalid.");
		}
		if (inventory.drain === "unknown") {
			diagnostics.push("Drain marker unreadable or invalid.");
		}
		if (inventory.liveBuilders === null) {
			diagnostics.push("Run inventory incomplete.");
		} else if ("interrupted" in inventory || "truncated" in inventory) {
			diagnostics.push("Run inventory incomplete. Counts are lower bounds; missing records or scan limit reached.");
		}
	}
	const live = liveRunsIn(inventory ?? UNKNOWN_COUNTS);
	const physicalHeadroom =
		diagnostics.length || configuredCeiling === null || live === null ? null : Math.max(0, configuredCeiling - live);
	return {
		observedAt: new Date(now).toISOString(),
		configuredCeiling,
		...(inventory ?? UNKNOWN_ROOT),
		physicalHeadroom,
		eligibility: "not-checked",
		diagnostics,
	};
}
