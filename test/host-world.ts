import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { type RunFolder, runFolderName, runFolderOf } from "../host/run-folder.ts";
import { type FakeGitHub, fakeGitHub } from "./fake-gh.ts";
import { copyOfRemoteWithFirstCommit } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export const REPOSITORY = "octo/alpha";
export const FAKE_ENGINE = join(import.meta.dirname, "fake-engine.ts");

export const folderIn = (root: string, run: string, repository = REPOSITORY) =>
	runFolderOf(root, runFolderName(repository, run));

type HostWorld = {
	readonly folderOf: (run: string) => RunFolder;
	readonly base: string;
	readonly bare: string;
	readonly runsRoot: string;
	readonly github: FakeGitHub;
	readonly gitIn: (folder: string, ...argv: string[]) => string;
};

export function hostWorld(): HostWorld {
	const base = tempFolderOfATest("limen-host-");
	const bare = join(base, "remote.git");
	const gitIn = (folder: string, ...argv: string[]) =>
		execFileSync("git", argv, { cwd: folder, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();
	copyOfRemoteWithFirstCommit(bare);
	const runsRoot = join(base, "runs");
	const folderOf = (run: string) => folderIn(runsRoot, run);
	return { base, bare, runsRoot, folderOf, github: fakeGitHub(REPOSITORY, bare), gitIn };
}
