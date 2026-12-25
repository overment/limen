import type { Exec } from "./exec.ts";

type Tree = ReadonlyMap<string, string>;
type Subject = { readonly commit: string; readonly subject: string };
export type LandedFiles = {
	readonly asOnTheBranch: number;
	readonly withoutTheChange: readonly string[];
	readonly withOtherText: readonly string[];
	readonly undoneSince: readonly string[];
	readonly pathsNotListed: number;
};
export type FileOfAReport = {
	readonly path: string;
	readonly onTheBranch: "changed" | "not-changed" | "unknown";
	readonly inTheMerge:
		| "as-on-the-branch"
		| "without-the-change"
		| "other-text"
		| "no-change-to-merge"
		| "nothing-merged"
		| "unknown";
	readonly now:
		| "as-the-report-saw-it"
		| "as-before-the-branch"
		| "changed-since"
		| "removed"
		| "added-since"
		| "absent"
		| "unknown";
	readonly laterCommits: readonly Subject[] | "unknown";
};
export type CommitsOfAReport = {
	readonly base?: string;
	readonly head?: string;
	readonly merged?: string;
	readonly current: string;
};
export type MergedCommit = Subject & { readonly files: number; readonly guides: readonly string[] };

const ONLY_WHAT_THE_CLONE_HOLDS = { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" };
const COMMITS_SHOWN = 5;
const MOST_PATHS_LISTED = 20;
const START_OF_A_COMMIT = "\x01";
const BETWEEN_COMMIT_AND_SUBJECT = "\t";
const LETTER_OF_A_PATH = /[\w./%-]/;
const FULL_STOP_AFTER_A_PATH = /^\.(?!\w)/;

export const isAGuide = (path: string) => path.endsWith(".md");
const differsFromAPlainWord = (path: string) => path.includes("/") || path.includes(".");

function treeOf(listing: string | undefined): Tree | undefined {
	return listing === undefined
		? undefined
		: new Map(
				listing
					.split("\0")
					.filter(Boolean)
					.map((entry): [string, string] => {
						const tab = entry.indexOf("\t");
						return [entry.slice(tab + 1), entry.slice(0, tab)];
					}),
			);
}

function subjectOf(line: string): Subject {
	const tab = line.indexOf(BETWEEN_COMMIT_AND_SUBJECT);
	return { commit: line.slice(0, tab), subject: line.slice(tab + 1) };
}

export function readerOfAClone(git: Exec, folder: string) {
	const answers = new Map<string, string | undefined>();
	const trees = new Map<string, Tree | undefined>();
	const read = (...argv: string[]): string | undefined => {
		const call = argv.join("\0");
		if (!answers.has(call)) {
			const answer = git({
				argv: ["--literal-pathspecs", ...argv],
				cwd: folder,
				environment: ONLY_WHAT_THE_CLONE_HOLDS,
			});
			answers.set(call, answer.status === 0 ? answer.stdout : undefined);
		}
		return answers.get(call);
	};
	const tree = (commit: string | undefined): Tree | undefined => {
		if (commit === undefined) {
			return undefined;
		}
		if (!trees.has(commit)) {
			trees.set(commit, treeOf(read("ls-tree", "-r", "-z", "--full-tree", commit)));
		}
		return trees.get(commit);
	};
	const forkOf = (one: string, other: string) => read("merge-base", one, other)?.trim();
	const isOnTheDefaultBranch = (commit: string, current: string) => forkOf(commit, current) === commit;
	const newestCommits = (range: string, path: string): readonly Subject[] | "unknown" => {
		const log = read("log", `--max-count=${COMMITS_SHOWN}`, "--format=%H%x09%s", range, "--", path);
		return log === undefined ? "unknown" : log.split("\n").filter(Boolean).map(subjectOf);
	};
	const mergedSince = (from: string, current: string, most: number): MergedCommit[] | undefined => {
		const what = ["--first-parent", "-m", "--name-only", `--max-count=${most}`, "--format=%x01%H%x09%s"];
		const log = read("-c", "core.quotePath=false", "log", ...what, `${from}..${current}`);
		return log
			?.split(START_OF_A_COMMIT)
			.slice(1)
			.map((entry) => {
				const [line = "", ...paths] = entry.split("\n").filter(Boolean);
				return { ...subjectOf(line), files: paths.length, guides: paths.filter(isAGuide) };
			});
	};
	return { tree, forkOf, isOnTheDefaultBranch, newestCommits, mergedSince };
}
type Clone = ReturnType<typeof readerOfAClone>;

function isNamedAt(text: string, index: number, end: number, linkToAFile: RegExp): boolean {
	const before = text.slice(0, index);
	const after = text.slice(end);
	const starts = before === "" || !LETTER_OF_A_PATH.test(before.slice(-1)) || linkToAFile.test(before);
	const ends = after === "" || !LETTER_OF_A_PATH.test(after[0] ?? "") || FULL_STOP_AFTER_A_PATH.test(after);
	return starts && ends;
}

export function filesNamedIn(text: string, paths: Iterable<string>, repository: string): string[] {
	const literal = repository.replaceAll(/[.]/g, "\\.");
	const linkToAFile = new RegExp(`github\\.com/${literal}/(?:blob|tree)/[^/\\s]+/$`, "i");
	const isNamed = (written: string) => {
		for (let index = text.indexOf(written); index >= 0; index = text.indexOf(written, index + 1)) {
			if (isNamedAt(text, index, index + written.length, linkToAFile)) {
				return true;
			}
		}
		return false;
	};
	const candidates = [...new Set(paths)].filter(differsFromAPlainWord);
	return candidates.filter((path) => isNamed(path) || isNamed(encodeURI(path))).sort();
}

type Trees = Readonly<Record<"fork" | "head" | "merged" | "base" | "current", Tree | undefined>>;

function treesOf(clone: Clone, { base, head, merged, current }: CommitsOfAReport): Trees {
	const before = merged === undefined ? current : `${merged}^1`;
	return {
		fork: clone.tree(head === undefined ? undefined : clone.forkOf(head, before)),
		head: clone.tree(head),
		merged: clone.tree(merged),
		base: clone.tree(base),
		current: clone.tree(current),
	};
}

function inTheMerge(path: string, { fork, head, merged }: Trees, hasMerged: boolean): FileOfAReport["inTheMerge"] {
	if (!hasMerged) {
		return "nothing-merged";
	}
	if (!fork || !head || !merged) {
		return "unknown";
	}
	if (fork.get(path) === head.get(path)) {
		return "no-change-to-merge";
	}
	if (merged.get(path) === head.get(path)) {
		return "as-on-the-branch";
	}
	return merged.get(path) === fork.get(path) ? "without-the-change" : "other-text";
}

function nowOf(path: string, { fork, head, base, current }: Trees): FileOfAReport["now"] {
	const seen = head ?? base;
	if (!seen || !current) {
		return "unknown";
	}
	const [then, now] = [seen.get(path), current.get(path)];
	if (now === then) {
		return now === undefined ? "absent" : "as-the-report-saw-it";
	}
	if (fork && now === fork.get(path)) {
		return "as-before-the-branch";
	}
	if (now === undefined) {
		return "removed";
	}
	return then === undefined ? "added-since" : "changed-since";
}

function onTheBranch(path: string, { fork, head }: Trees): FileOfAReport["onTheBranch"] {
	if (!fork || !head) {
		return "unknown";
	}
	return fork.get(path) === head.get(path) ? "not-changed" : "changed";
}

function landedFilesOf(trees: Trees): LandedFiles | undefined {
	const { fork, head, merged, current } = trees;
	if (!fork || !head || !merged || !current) {
		return undefined;
	}
	const changed = [...new Set([...fork.keys(), ...head.keys()])].filter((path) => fork.get(path) !== head.get(path));
	const inState = (state: FileOfAReport["inTheMerge"]) =>
		changed.filter((path) => inTheMerge(path, trees, true) === state).sort();
	const landed = inState("as-on-the-branch");
	const dropped = inState("without-the-change");
	const other = inState("other-text");
	const undone = landed.filter((path) => current.get(path) === fork.get(path));
	const listed = (paths: readonly string[]) => paths.slice(0, MOST_PATHS_LISTED);
	return {
		asOnTheBranch: landed.length,
		withoutTheChange: listed(dropped),
		withOtherText: listed(other),
		undoneSince: listed(undone),
		pathsNotListed: [dropped, other, undone].reduce((sum, paths) => sum + paths.length - listed(paths).length, 0),
	};
}

export function filesOfAReport(clone: Clone, commits: CommitsOfAReport, text: string, repository: string) {
	const trees = treesOf(clone, commits);
	const known = [trees.current, trees.head, trees.base].flatMap((tree) => [...(tree?.keys() ?? [])]);
	const from = trees.base ? commits.base : commits.head && clone.forkOf(commits.head, commits.current);
	const files = filesNamedIn(text, known, repository).map(
		(path): FileOfAReport => ({
			path,
			onTheBranch: onTheBranch(path, trees),
			inTheMerge: inTheMerge(path, trees, commits.merged !== undefined),
			now: nowOf(path, trees),
			laterCommits: from ? clone.newestCommits(`${from}..${commits.current}`, path) : "unknown",
		}),
	);
	const landed = landedFilesOf(trees);
	return { files, ...(landed ? { landed } : {}) };
}
