import { createHash } from "node:crypto";
import {
	type BigIntStats,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	renameSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { LOCAL_RUN_FILE, PUBLICATION_RECEIPT, RESULT_FILE } from "../extension/record.ts";
import { branchName, runId } from "../github/names.ts";
import { REPOSITORY_NAME } from "./config.ts";
import type { EndOfARun } from "./end-of-a-run.ts";
import type { LocalRunHere } from "./machine.ts";
import { localRunText, matchesRunFolder, RECORD_FOLDER, type RunFolder, WORK_FOLDER } from "./run-folder.ts";
import { repositoryName, type TickState } from "./tick-state.ts";

export const MOST_LOCAL_BYTES = 64 * 1024;
const EXACT = { bigint: true } as const;
const FULL_COMMIT = /^(?!0{40}$)[a-f0-9]{40}$/;
const identity = (info: BigIntStats) => `${info.dev}:${info.ino}:${info.birthtimeNs}`;
const version = (info: BigIntStats) => `${identity(info)}:${info.ctimeNs}:${info.size}`;

export type PublicationSource = { readonly inputs: string; readonly localVersion: string };

export function publicationSource({ root, record }: Pick<RunFolder, "root" | "record">): PublicationSource | undefined {
	try {
		const run = statSync(root, EXACT);
		const evidence = lstatSync(join(root, RECORD_FOLDER), EXACT);
		const work = lstatSync(join(root, WORK_FOLDER), EXACT);
		if (![evidence, work].every((info) => info.isDirectory() && info.dev === run.dev)) {
			return undefined;
		}
		const local = lstatSync(join(record, LOCAL_RUN_FILE), EXACT);
		if (local.size > MOST_LOCAL_BYTES) {
			return undefined;
		}
		const result = lstatSync(join(record, RESULT_FILE), EXACT);
		if (![local, result].every((info) => info.isFile() && info.nlink === 1n && info.dev === run.dev)) {
			return undefined;
		}
		const inputs = [identity(run), identity(evidence), identity(work), version(result)].join("/");
		return { inputs, localVersion: version(local) };
	} catch {
		return undefined;
	}
}

export function recheckPublicationSource(folder: RunFolder, before: PublicationSource, localUpdated = false) {
	const after = publicationSource(folder);
	if (after?.inputs !== before.inputs || (!localUpdated && after.localVersion !== before.localVersion)) {
		return undefined;
	}
	return after;
}

function receipt(info: BigIntStats, source: PublicationSource, local: string, endedAt: number, completedAt: number) {
	const completion = `v3 ${endedAt} ${completedAt}`;
	const input = JSON.stringify([completion, identity(info), source, local]);
	return `${completion} ${createHash("sha256").update(input).digest("hex")}\n`;
}

export function confirmsPublication(
	file: { readonly text: string; readonly info: BigIntStats },
	source: PublicationSource,
	local: string,
	started: number,
	over: number,
): boolean {
	const [, end, completion] = file.text.split(" ");
	const endedAt = Number(end);
	const completedAt = Number(completion);
	return (
		(file.info.mode & 0o077n) === 0n &&
		Number.isSafeInteger(endedAt) &&
		Number.isSafeInteger(completedAt) &&
		started <= endedAt &&
		endedAt <= completedAt &&
		completedAt <= over &&
		file.text === receipt(file.info, source, local, endedAt, completedAt)
	);
}

function sameBuilder({ host, read }: TickState, { folder, facts }: LocalRunHere, { mark }: EndOfARun) {
	const { repository, issue, attempt, run } = facts;
	return (
		repository === host.repository &&
		REPOSITORY_NAME.test(repository) &&
		issue === read.issue.number &&
		issue === read.lock?.issue &&
		!read.marks.some((written) => written.mark.attempt === attempt) &&
		attempt === mark.attempt &&
		[issue, attempt, facts.started].every((n) => Number.isSafeInteger(n) && n > 0) &&
		mark.machine === host.machine &&
		mark.role === "builder" &&
		!mark.publicationFailed &&
		run === mark.run &&
		matchesRunFolder(basename(folder.root), facts) &&
		run === runId({ repository: repositoryName(repository), issue, role: "builder", attempt }) &&
		facts.branch === branchName(issue) &&
		!facts.review &&
		(facts.sandbox === "sandbox-exec" || facts.sandbox === "bwrap")
	);
}

export function recordPublication(
	tick: TickState,
	local: LocalRunHere,
	end: EndOfARun,
	source: PublicationSource,
	completedAt: number,
): void {
	try {
		const { folder, facts } = local;
		const head = end.code.head;
		if (!sameBuilder(tick, local, end) || !FULL_COMMIT.test(head) || facts.pushing !== undefined) {
			return;
		}
		if (!facts.branchOnRemote && head === facts.pushed) {
			return;
		}
		if (!lstatSync(folder.root).isDirectory() || !recheckPublicationSource(folder, source)) {
			return;
		}
		const path = join(folder.record, PUBLICATION_RECEIPT);
		if (lstatSync(path, { throwIfNoEntry: false })) {
			return;
		}
		const expected = localRunText({ ...facts, pushed: head, branchOnRemote: true });
		const temporary = join(folder.record, `.${PUBLICATION_RECEIPT}.tmp`);
		const fd = openSync(temporary, "wx", 0o600);
		try {
			writeFileSync(fd, receipt(fstatSync(fd, EXACT), source, expected, end.mark.endedAt, completedAt));
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
		renameSync(temporary, path);
		const directory = openSync(folder.record, "r");
		try {
			fsyncSync(directory);
		} finally {
			closeSync(directory);
		}
	} catch {
		return;
	}
}
