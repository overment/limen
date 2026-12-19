import { realpathSync } from "node:fs";
import type { Exec } from "./exec.ts";

export const BUILD_THAT_GIT_DOES_NOT_NAME = "unknown";

const sameFolder = (a: string, b: string) => realpathSync(a) === realpathSync(b);

export function commitOfTheCopy(git: Exec, folder: string): string | undefined {
	const answer = git({ argv: ["rev-parse", "--show-toplevel", "--short", "HEAD"], cwd: folder });
	const [top, commit] = answer.stdout.trim().split("\n");
	const isTheCheckoutOfLimen = answer.status === 0 && top !== undefined && sameFolder(top, folder);
	return isTheCheckoutOfLimen ? commit : undefined;
}

export function buildOfTheCopy(git: Exec, folder: string): string {
	try {
		return commitOfTheCopy(git, folder) ?? BUILD_THAT_GIT_DOES_NOT_NAME;
	} catch {
		return BUILD_THAT_GIT_DOES_NOT_NAME;
	}
}

export const FULL_COMMIT = /^(?!0{40}$)[a-f0-9]{40}$/;

export function cleanCommitOfTheCopy(git: Exec, folder: string): string | undefined {
	try {
		const head = git({ argv: ["rev-parse", "--show-toplevel", "--verify", "HEAD^{commit}"], cwd: folder });
		const [top, commit, extra] = head.stdout.trimEnd().split("\n");
		if (head.status !== 0 || head.stderr || !top || !sameFolder(top, folder) || extra !== undefined) {
			return undefined;
		}
		if (!commit || !FULL_COMMIT.test(commit)) {
			return undefined;
		}
		const status = git({
			argv: ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"],
			cwd: folder,
		});
		return status.status === 0 && !status.stdout && !status.stderr ? commit : undefined;
	} catch {
		return undefined;
	}
}
