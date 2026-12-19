import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";

export const IDENTITY = ["-c", "user.name=Limen Test", "-c", "user.email=limen-test@example.com"];

const SHARED_BY_THE_TEST_FILES_OF_ONE_RUN = join(tmpdir(), `limen-templates-of-run-${process.ppid}`);

const gitIn = (folder: string, ...argv: string[]) =>
	execFileSync("git", argv, { cwd: folder, env: withoutLocalGitVariables(), encoding: "utf8" }).trim();

function emptyRepositoryMadeByRealGit(empty: string): void {
	mkdirSync(empty);
	gitIn(empty, "init", "-q");
}

function remoteMadeByRealGit(remote: string): void {
	const folderOfTheSeed = mkdtempSync(join(tmpdir(), "limen-template-"));
	const seed = join(folderOfTheSeed, "seed");
	try {
		execFileSync("git", ["init", "-q", "--bare", "--initial-branch=main", remote], { env: withoutLocalGitVariables() });
		mkdirSync(seed);
		gitIn(seed, "init", "-q", "--initial-branch=main");
		writeFileSync(join(seed, "README.md"), "# alpha\n");
		gitIn(seed, "add", "README.md");
		gitIn(seed, ...IDENTITY, "commit", "-q", "-m", "First commit");
		gitIn(seed, "push", "-q", remote, "main");
	} finally {
		rmSync(folderOfTheSeed, { recursive: true, force: true });
	}
}

function moveUnlessAnotherTestFileWasFirst(own: string, shared: string): void {
	try {
		renameSync(own, shared);
	} catch (error) {
		if (!existsSync(shared)) {
			throw error;
		}
	}
}

function madeOncePerRun(name: string, makeWithRealGit: (folder: string) => void): string {
	const shared = join(SHARED_BY_THE_TEST_FILES_OF_ONE_RUN, name);
	if (existsSync(shared)) {
		return shared;
	}
	const folderOfTheOwnCopy = mkdtempSync(join(tmpdir(), "limen-template-"));
	const own = join(folderOfTheOwnCopy, name);
	try {
		makeWithRealGit(own);
		mkdirSync(SHARED_BY_THE_TEST_FILES_OF_ONE_RUN, { recursive: true });
		moveUnlessAnotherTestFileWasFirst(own, shared);
	} finally {
		rmSync(folderOfTheOwnCopy, { recursive: true, force: true });
	}
	return shared;
}

export function copyOfEmptyRepository(folder: string): void {
	cpSync(madeOncePerRun("empty", emptyRepositoryMadeByRealGit), folder, { recursive: true });
}

export function copyOfRemoteWithFirstCommit(bare: string): void {
	cpSync(madeOncePerRun("remote.git", remoteMadeByRealGit), bare, { recursive: true });
}
