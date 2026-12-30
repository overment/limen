import { existsSync } from "node:fs";
import type { ReviewFacts } from "../github/reviews.ts";
import { FULL_COMMIT } from "./build.ts";
import { messageOf } from "./error-facts.ts";
import { succeeded } from "./exec.ts";
import { waitForTheLockOfTheLocalCopy } from "./lock-file.ts";
import type { Host } from "./tick-state.ts";
import { buildWhole } from "./workspace.ts";

type Source = Pick<Host, "localCopy" | "git" | "cloneUrl">;
type Git = (argv: readonly string[], stdin?: string) => string;
type Earlier = ReviewFacts["earlierApprovals"];
const MOST_MS_FOR_PROOF = 15_000;
const MOST_WAIT_FOR_COPY_MS = 500;

function objectsOf(source: Source, cwd: string, head: string, base: string): Git {
	const end = performance.now() + MOST_MS_FOR_PROOF;
	const remaining = () => {
		const ms = Math.ceil(end - performance.now());
		if (ms <= 0) {
			throw new Error("time for the approval check ran out");
		}
		return ms;
	};
	const environment = {
		GIT_DIR: cwd,
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_ATTR_NOSYSTEM: "1",
		GIT_NO_LAZY_FETCH: "1",
	};
	const local = (argv: readonly string[], stdin = "") =>
		source.git({ cwd, argv, stdin, environment, timeoutMs: remaining() });
	if (!existsSync(cwd)) {
		buildWhole(source, cwd, remaining());
	} else if (local(["rev-list", "--no-walk", head, base]).status !== 0) {
		const argv = [
			"fetch",
			"--quiet",
			"--no-tags",
			"--no-auto-maintenance",
			"--no-write-fetch-head",
			source.cloneUrl,
			head,
			base,
		];
		const fetched = source.git({ cwd, argv, environment: { GIT_DIR: cwd }, timeoutMs: remaining() });
		succeeded(fetched, "git fetch of the head and base");
	}
	return (argv, stdin) => succeeded(local(argv, stdin), `git ${argv[0]}`);
}

function onFirstParentLine(git: Git, base: string, parent: string): boolean {
	if (base === parent) {
		return true;
	}
	const newer = git(["rev-list", "--first-parent", "--parents", base, `^${parent}`]);
	return newer.trim().split("\n").at(-1)?.split(" ")[1] === parent;
}

function patchOf(git: Git, from: string, to: string) {
	const patch = git([
		"diff-tree",
		"-r",
		"--binary",
		"--no-renames",
		"--no-textconv",
		"--no-ext-diff",
		"--ignore-submodules=none",
		from,
		to,
	]);
	if (patch.includes("\uFFFD")) {
		throw new Error("cannot compare a non-UTF-8 patch");
	}
	return git(["patch-id", "--verbatim"], patch).trim();
}

function cleanParent(git: Git, head: string, base: string) {
	const [tree, first, second, extra] = git(["log", "-1", "--format=%T %P", head]).trim().split(" ");
	if (!first || !second || extra || !FULL_COMMIT.test(first) || !FULL_COMMIT.test(second)) {
		return undefined;
	}
	if (git(["merge-base", "--all", head, base]).trim() !== second || !onFirstParentLine(git, base, second)) {
		return undefined;
	}
	const fork = git(["merge-base", "--all", first, second]).trim();
	if (!FULL_COMMIT.test(fork) || fork === second || fork === first) {
		return undefined;
	}
	const patch = patchOf(git, fork, first);
	if (
		!patch ||
		patch !== patchOf(git, second, head) ||
		git(["merge-tree", "--write-tree", first, second]).trim() !== tree
	) {
		return undefined;
	}
	return { head: first, base: second };
}

export function approvalBeforeBaseMerges(source: Source, head: string, base: string, approvals: Earlier) {
	const copy = source.localCopy;
	if (
		!copy ||
		!FULL_COMMIT.test(head) ||
		!FULL_COMMIT.test(base) ||
		!approvals.some(({ commit }) => FULL_COMMIT.test(commit))
	) {
		return undefined;
	}
	const lock = waitForTheLockOfTheLocalCopy(copy.folder, MOST_WAIT_FOR_COPY_MS);
	if (typeof lock === "string") {
		copy.say(`Cannot confirm approval of ${head}: ${lock}`);
		return undefined;
	}
	try {
		const git = objectsOf(source, copy.folder, head, base);
		let next = cleanParent(git, head, base);
		while (next) {
			const { head: commit } = next;
			const matching = approvals.filter((approval) => approval.commit === commit);
			if (matching.length) {
				return { base, commit, byReviewer: matching.some((approval) => approval.byReviewer) };
			}
			next = cleanParent(git, commit, next.base);
		}
	} catch (error) {
		copy.say(`Cannot confirm approval of ${head}: ${messageOf(error)}`);
	} finally {
		lock.release();
	}
	return undefined;
}
