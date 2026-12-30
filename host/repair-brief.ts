import type { FixOfAPullRequest } from "../loop/world.ts";

type Blocker = FixOfAPullRequest["blocker"];

export function briefOf(blocker: Blocker, branch: string, base: string): string[] {
	const end =
		"finish with the outcome ready. Change nothing else. When nothing is left to fix, finish with the outcome ready and no new commit.";
	if (blocker !== "conflict") {
		return [
			`- The brief: make the pull request mergeable. Merge ${base} into ${branch} when it has a conflict or is behind, fix each check that failed, run the checks of the repository, and ${end}`,
		];
	}
	return [
		`- The brief: make the pull request mergeable. Merge ${base} into ${branch}, look at which files clash, keep what both sides say or do, fix each failed check of this pull request, run the checks that fit the clash, and ${end}`,
		"- Only documents clashed, and you can keep what both sides say, and no failed check of this pull request is named above: run the quick checks of the project, such as links, formatting, boundaries and generated files, and finish. No suite, no regressions. This also holds for a guide that agents read, and for code that Git joined by itself: with no clash in a document this pull request would land without another run. For this run it replaces what the project text asks after a merge.",
		"- Code, data, configuration, a test or a prompt that a program sends clashed, two documents contradict each other and one must give way, a failed check of this pull request is named above, or you cannot tell which case this is: run the full checks of the repository.",
		"- In your summary name the files that clashed, the checks that ran and the ones that you left out.",
	];
}
