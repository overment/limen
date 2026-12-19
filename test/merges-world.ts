import { execFileSync, spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { IDENTITY } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export type HowTheBaseIsMerged = "as-git-makes-it" | "with-a-conflict-resolved";
type Commits = { readonly approved: string; readonly base: string; readonly merges: string[] };

const BRANCH = "run/7";
const FILE_OF_THE_RUN = "hello.txt";
const FILE_OF_THE_BASE = "base.txt";

export function branchWithMergesOfTheBase(bare: string, merges: readonly HowTheBaseIsMerged[]) {
	const clone = tempFolderOfATest("limen-merges-world-");
	const git = (...argv: string[]) =>
		execFileSync("git", argv, { cwd: clone, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();
	const mergeAndStopBeforeTheCommit = () =>
		spawnSync("git", [...IDENTITY, "merge", "-q", "--no-ff", "--no-commit", "main"], {
			cwd: clone,
			env: withoutLocalGitVariables(),
		});
	const commit = (file: string, text: string, message: string) => {
		writeFileSync(join(clone, file), text);
		git("add", file);
		git(...IDENTITY, "commit", "-q", "-m", message);
		return git("rev-parse", "HEAD");
	};
	rmSync(join(bare, "refs", "heads", "run", "7"), { force: true });
	git("clone", "-q", bare, ".");
	git("switch", "-q", "-c", BRANCH);
	const commits: Commits = { approved: commit(FILE_OF_THE_RUN, "hello\n", "Add hello.txt"), base: "", merges: [] };
	const mergeTheBase = (how: HowTheBaseIsMerged, round: number) => {
		git("switch", "-q", "main");
		const conflicts = how === "with-a-conflict-resolved";
		commit(conflicts ? FILE_OF_THE_RUN : `${round}-${FILE_OF_THE_BASE}`, `base ${round}\n`, `Base moves ${round}`);
		git("switch", "-q", BRANCH);
		if (how === "as-git-makes-it") {
			git(...IDENTITY, "merge", "-q", "--no-ff", "--no-edit", "main");
			return git("rev-parse", "HEAD");
		}
		mergeAndStopBeforeTheCommit();
		return commit(FILE_OF_THE_RUN, `hello, after the merge ${round}\n`, `Merge main by hand ${round}`);
	};
	merges.forEach((how, index) => {
		commits.merges.push(mergeTheBase(how, index + 1));
	});
	git("push", "-q", "origin", "main", BRANCH);
	return { ...commits, base: git("rev-parse", "main"), head: git("rev-parse", "HEAD"), clone, git, commit };
}
