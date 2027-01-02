import { createHash } from "node:crypto";
import { isAGuide } from "../extension/guide-boundary.ts";
import type { KnowledgeProposal } from "../extension/knowledge-proposal.ts";
import { isFreeText } from "../extension/knowledge-proposal.ts";
import { isProjectSkill } from "../extension/skills.ts";
import type { GuideTask } from "../github/guide-tasks.ts";
import { entriesAtCommit, projectFilesOf, projectTextCannotBeBuilt } from "../github/project-text.ts";
import type { Exec } from "./exec.ts";
import {
	type FileOfAReport,
	filesOfAReport,
	type LandedFiles,
	type MergedCommit,
	readerOfAClone,
} from "./lesson-files.ts";
import type { ChosenReport, LeftOut, LessonSelection } from "./lesson-selection.ts";

export type ReportInThePacket = {
	readonly run: string;
	readonly role: ChosenReport["role"];
	readonly issue: number;
	readonly comment: number;
	readonly change: ChosenReport["change"] & { readonly files?: LandedFiles };
	readonly names: readonly FileOfAReport[];
	readonly gaps: readonly string[];
	readonly untrusted: {
		readonly lesson?: KnowledgeProposal;
		readonly review?: NonNullable<ChosenReport["review"]>;
	};
};
export type GuideInThePacket = {
	readonly path: string;
	readonly onlyTheOwnerMerges: boolean;
	readonly bytes: number;
	readonly latestCommits: FileOfAReport["laterCommits"];
	readonly text?: string;
	readonly textIsLeftOut?: string;
};
export type LessonPacket = {
	readonly key: string;
	readonly repository: string;
	readonly current: string;
	readonly reports: readonly ReportInThePacket[];
	readonly together: readonly { readonly by: string; readonly runs: readonly string[] }[];
	readonly guides: readonly GuideInThePacket[];
	readonly merges: { readonly from: string; readonly commits: readonly MergedCommit[]; readonly more: boolean } | null;
	readonly openTasks: readonly GuideTask[];
};
export type LessonPass =
	| { readonly kind: "look"; readonly packet: LessonPacket; readonly left: LeftOut }
	| { readonly kind: "reuse-existing" | "incomplete" | "no-work"; readonly left: LeftOut };
type Place = { readonly git: Exec; readonly folder: string; readonly current: string };
type Clone = ReturnType<typeof readerOfAClone>;

const MOST_BYTES_OF_A_TOPIC_GUIDE = 32 * 1024;
const MOST_BYTES_OF_ALL_TOPIC_GUIDES = 128 * 1024;
const MOST_MERGES_SHOWN = 40;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

export function readerOfGuides({ git, folder, current }: Place): (path: string) => string | undefined {
	const entryOf = entriesAtCommit(git, folder, current);
	return (path) => {
		const entry = entryOf(path);
		return isAGuide(path) && entry.kind === "file" ? strictUtf8.decode(entry.bytes) : undefined;
	};
}

const wordsOf = ({ lesson, review }: ChosenReport) => {
	const said = isFreeText(lesson) ? [lesson.freeText] : Object.values(lesson ?? {});
	return [...said, review?.text ?? ""].join("\n");
};

function whyTheMergeIsNoEvidenceYet(clone: Clone, { change }: ChosenReport, current: string): string | undefined {
	if (change.state !== "merged") {
		return undefined;
	}
	const { commit, pullRequest } = change;
	if (!clone.tree(commit)) {
		return `the clone does not hold ${commit}, the merge of #${pullRequest}`;
	}
	return clone.isOnTheDefaultBranch(commit, current)
		? undefined
		: `${commit}, the merge of #${pullRequest}, is not on the default branch at ${current}`;
}

function reportFor(clone: Clone, report: ChosenReport, { repository, current }: LessonPacketScope): ReportInThePacket {
	const { run, role, issue, comment, base, head, change, lesson, review } = report;
	const commits = {
		...(base ? { base } : {}),
		...(head ? { head } : {}),
		...(change.state === "merged" ? { merged: change.commit } : {}),
		current,
	};
	const { files, landed } = filesOfAReport(clone, commits, wordsOf(report), repository);
	const missing = [base, head].filter((commit) => commit !== undefined && !clone.tree(commit));
	return {
		run,
		role,
		issue,
		comment,
		change: { ...change, ...(landed ? { files: landed } : {}) },
		names: files,
		gaps: missing.map((commit) => `The clone does not hold ${commit}. A fact that needs it says "unknown".`),
		untrusted: { ...(lesson ? { lesson } : {}), ...(review ? { review } : {}) },
	};
}
type LessonPacketScope = Pick<LessonPacket, "repository" | "current">;

function sharedBy(reports: readonly ReportInThePacket[]): LessonPacket["together"] {
	const groups = new Map<string, string[]>();
	for (const { run, issue, names } of reports) {
		for (const by of [`task #${issue}`, ...names.map(({ path }) => `file ${path}`)]) {
			groups.set(by, [...(groups.get(by) ?? []), run]);
		}
	}
	return [...groups].filter(([, runs]) => runs.length > 1).map(([by, runs]) => ({ by, runs }));
}

function guidesFor(clone: Clone, place: Place, scope: LessonPacketScope, reports: readonly ReportInThePacket[]) {
	const project = projectFilesOf(entriesAtCommit(place.git, place.folder, place.current));
	if ("fault" in project) {
		throw new Error(projectTextCannotBeBuilt(scope.repository, scope.current, project.fault));
	}
	const latestCommits = (path: string) => clone.newestCommits(place.current, path);
	const foundation = project.files.map(
		({ path, bytes, text }): GuideInThePacket => ({
			path,
			onlyTheOwnerMerges: true,
			bytes,
			latestCommits: latestCommits(path),
			text,
		}),
	);
	const namedTimes = new Map<string, number>();
	for (const { path } of reports.flatMap(({ names }) => names).filter(({ path }) => isAGuide(path))) {
		namedTimes.set(path, (namedTimes.get(path) ?? 0) + 1);
	}
	const textAt = readerOfGuides(place);
	let room = MOST_BYTES_OF_ALL_TOPIC_GUIDES;
	const topics = [...namedTimes]
		.filter(([path]) => !foundation.some((guide) => guide.path === path))
		.sort(([, a], [, b]) => b - a)
		.flatMap(([path]): GuideInThePacket[] => {
			const text = textAt(path);
			if (text === undefined) {
				return [];
			}
			const bytes = Buffer.byteLength(text);
			const fits = bytes <= Math.min(MOST_BYTES_OF_A_TOPIC_GUIDE, room);
			room -= fits ? bytes : 0;
			const shown = fits ? { text } : { textIsLeftOut: `Read it with git show ${place.current}:${path}` };
			return [{ path, onlyTheOwnerMerges: isProjectSkill(path), bytes, latestCommits: latestCommits(path), ...shown }];
		});
	return [...foundation, ...topics];
}

function mergesFor(clone: Clone, { readBefore, chosen }: LessonSelection, current: string): LessonPacket["merges"] {
	const newest = readBefore
		.filter((commit) => clone.isOnTheDefaultBranch(commit, current))
		.reduce<string | undefined>(
			(latest, commit) => (latest && clone.isOnTheDefaultBranch(commit, latest) ? latest : commit),
			undefined,
		);
	const from = newest ?? chosen.find(({ base }) => base && clone.isOnTheDefaultBranch(base, current))?.base;
	const commits = from && clone.mergedSince(from, current, MOST_MERGES_SHOWN + 1);
	return from && commits
		? { from, commits: commits.slice(0, MOST_MERGES_SHOWN), more: commits.length > MOST_MERGES_SHOWN }
		: null;
}

export function lessonPass(selection: LessonSelection, place: Place): LessonPass {
	const { repository, openTasks } = selection;
	const { current } = place;
	const clone = readerOfAClone(place.git, place.folder);
	if (!clone.tree(current)) {
		throw new Error(`the clone in ${place.folder} does not hold ${current}, the default branch of ${repository}`);
	}
	const read = selection.chosen.map((report) => ({
		report,
		why: whyTheMergeIsNoEvidenceYet(clone, report, current),
	}));
	const waiting = read.flatMap(({ report: { run, issue }, why }) => (why ? [{ run, issue, why }] : []));
	const left = { ...selection.left, waiting: [...selection.left.waiting, ...waiting] };
	const scope = { repository, current };
	const reports = read.filter(({ why }) => !why).map(({ report }) => reportFor(clone, report, scope));
	if (reports.length === 0) {
		const kind = left.inOpenTasks.length > 0 ? "reuse-existing" : "no-work";
		return { kind: left.waiting.length > 0 ? "incomplete" : kind, left };
	}
	const runs = reports.map(({ run }) => run).sort();
	const packet = {
		key: createHash("sha256")
			.update(JSON.stringify([repository, current, runs]))
			.digest("hex"),
		...scope,
		reports,
		together: sharedBy(reports),
		guides: guidesFor(clone, place, scope, reports),
		merges: mergesFor(clone, selection, current),
		openTasks,
	};
	return { kind: "look", packet, left };
}
