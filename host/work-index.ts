import { existsSync, lstatSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { OVER_FILE, openRunRecord, RESULT_FILE, WORK_INDEX_FILE } from "../extension/record.ts";
import { watchGeneration } from "../extension/watch-lock.ts";
import type { IssueRead } from "../github/read.ts";
import { advanceWatchGeneration } from "./lock-file.ts";
import type { RunInTheFolder } from "./machine.ts";
import { type NearbyWork, observedWork } from "./nearby-work.ts";
import { runFolderName } from "./run-folder.ts";
import type { Host, TickState } from "./tick-state.ts";

type Local = Pick<RunInTheFolder, "folder" | "facts">;
export type UpdateWorkIndex = (host: Host, work: NearbyWork, read: IssueRead, local: Local) => void;

export function indexScopeAtStart({ host, nearby }: TickState, defaultBranch: string) {
	const poll = nearby?.poll;
	const guarded = host.updateWorkIndex && host.sandbox.name !== "none" && isAbsolute(host.runsRoot);
	if (guarded && poll?.repositoryId && poll.forIndex(host.repository, defaultBranch)) {
		return { repositoryId: poll.repositoryId };
	}
	return {};
}

function ownRecord(record: string) {
	return lstatSync(dirname(record)).isDirectory() && lstatSync(record).isDirectory();
}

function mayReceive(host: Host, work: NearbyWork, read: IssueRead, { folder, facts }: Local) {
	const lock = read.lock?.data;
	const role = facts.review ? "reviewer" : "builder";
	return (
		facts.repository === host.repository &&
		facts.repositoryId !== undefined &&
		facts.repositoryId === work.poll.repositoryId &&
		read.issue.number === facts.issue &&
		read.view.open &&
		!read.view.stop &&
		lock?.machine === host.machine &&
		lock.run === facts.run &&
		lock.role === role &&
		(!facts.review || host.whyNoReviewerRun === undefined) &&
		(facts.sandbox === "sandbox-exec" || facts.sandbox === "bwrap") &&
		basename(folder.root) === runFolderName(host.repository, facts.run) &&
		ownRecord(folder.record) &&
		!existsSync(join(folder.record, OVER_FILE)) &&
		!existsSync(join(folder.record, RESULT_FILE))
	);
}

type Candidate = { readonly host: Host; readonly work: NearbyWork; readonly read: IssueRead; readonly local: Local };

function publish({ host, work, read, local }: Candidate) {
	const { facts, folder } = local;
	if (!read.lock || !mayReceive(host, work, read, local)) {
		return undefined;
	}
	const now = host.now();
	const until = Math.min(read.lock.data.expiresAt, work.observedAt + host.limits.leaseMs);
	if (now >= until) {
		return undefined;
	}
	const watch = watchGeneration(host.runsRoot);
	const text = observedWork(work, host, facts, now);
	if (!text || watch?.pid !== process.pid) {
		return undefined;
	}
	const record = openRunRecord(folder.record);
	const scope = basename(folder.root);
	const entry = { scope, watch: watch.id, from: work.observedAt, until, text };
	record.replaceWhole(WORK_INDEX_FILE, JSON.stringify(entry));
	return record.path(WORK_INDEX_FILE);
}

export function workIndexes(print: (line: string) => void) {
	const published = new Set<string>();
	const refreshed = new Set<string>();
	const pending: Candidate[] = [];
	let allowed: Set<string> | undefined;
	const denied = new Set<string>();
	function deny(repository: string) {
		denied.add(repository.toLowerCase());
	}
	function restrictTo(repositories: readonly string[]) {
		const listed = repositories.map((name) => name.toLowerCase());
		allowed = new Set(listed.filter((name) => !allowed || allowed.has(name)));
	}
	const update: UpdateWorkIndex = (host, work, read, local) => {
		if (local.facts.repositoryId !== undefined) {
			pending.push({ host, work, read, local });
		}
	};
	function beginTick(runsRoot: string) {
		if (refreshed.size) {
			advanceWatchGeneration(runsRoot);
			refreshed.clear();
		}
	}
	function endTick() {
		const checked = pending.filter(({ host, local }) => {
			try {
				return host.sandboxAtStart?.().name === local.facts.sandbox;
			} catch {
				print(`${host.repository}#${local.facts.issue}: could not confirm access to the optional work index.`);
				return false;
			}
		});
		for (const candidate of checked) {
			const { host, local } = candidate;
			if (denied.has(host.repository.toLowerCase()) || !allowed?.has(host.repository.toLowerCase())) {
				continue;
			}
			try {
				const path = publish(candidate);
				if (path) {
					published.add(path);
					refreshed.add(path);
				}
			} catch {
				print(`${host.repository}#${local.facts.issue}: could not write the optional work index.`);
			}
		}
		pending.length = 0;
		allowed = undefined;
		denied.clear();
		retire(false);
	}
	function retire(stopping: boolean) {
		for (const path of published) {
			if (stopping || !refreshed.has(path)) {
				try {
					if (ownRecord(dirname(path))) {
						rmSync(path, { force: true });
					}
					published.delete(path);
				} catch {
					print(`Could not retire the work index at ${path}.`);
				}
			}
		}
	}
	return { update, restrictTo, deny, beginTick, endTick, close: () => retire(true) };
}
