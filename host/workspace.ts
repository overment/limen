import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { messageOf } from "./error-facts.ts";
import { type Exec, succeeded } from "./exec.ts";
import { MOST_WAIT_FOR_THE_LOCK_OF_A_LOCAL_COPY_MS, waitForTheLockOfTheLocalCopy } from "./lock-file.ts";
import { type Sharing, sharingOn } from "./shared-objects.ts";

export type LocalCopy = {
	readonly folder: string;
	readonly say: (line: string) => void;
	readonly mostWaitForTheLockMs?: number;
	readonly sharing?: Sharing;
};
type Source = {
	readonly targetBranch?: string | undefined;
	readonly git: Exec;
	readonly cloneUrl: string;
	readonly localCopy: LocalCopy | undefined;
};
type Clone = (optionsOfTheCopy: readonly string[]) => void;
type Step = { readonly name: string; readonly refresh: (source: Source, folder: string) => void };

const EACH_BRANCH = "+refs/heads/*:refs/heads/*";
const GC_ENDS_BEFORE_THE_FETCH_ENDS = ["-c", "gc.autoDetach=false"];
const FOLDER_OF_A_BUILD_THAT_DID_NOT_END = ".new";
export const MOST_MS_OF_A_FULL_CLONE = 180_000;

export const localCopyFolderOf = (root: string, repository: string) => join(root, `${repository.toLowerCase()}.git`);
export const locksFolderOf = (root: string, repository: string) => join(root, `${repository.toLowerCase()}.locks.git`);

const objectsFromTheCopy = (folder: string) => ["--reference", folder];
const objectsFromTheCopyAndNoLinkToIt = (folder: string) => [...objectsFromTheCopy(folder), "--dissociate"];

function howTheCopyGaveItsObjects({ git }: Source, copy: LocalCopy, clone: Clone, to: string): string {
	const sharing = copy.sharing ?? sharingOn(process.platform);
	const wholeCopy = (why: string) => {
		clone(objectsFromTheCopyAndNoLinkToIt(copy.folder));
		return `a whole copy of its objects, because ${why}`;
	};
	const whyNot = sharing.whyNot(copy.folder, to);
	if (whyNot !== undefined) {
		return wholeCopy(whyNot);
	}
	clone(objectsFromTheCopy(copy.folder));
	try {
		sharing.take(git, copy.folder, to);
		return "its objects shared on the disk";
	} catch (error) {
		rmSync(to, { recursive: true, force: true });
		return wholeCopy(messageOf(error));
	}
}

function fetchInto({ git, cloneUrl }: Source, folder: string): void {
	const argv = [...GC_ENDS_BEFORE_THE_FETCH_ENDS, "fetch", "--quiet", "--prune", cloneUrl, EACH_BRANCH];
	succeeded(git({ argv, cwd: folder }), "git fetch");
}

export function buildWhole({ git, cloneUrl }: Source, folder: string, timeoutMs = MOST_MS_OF_A_FULL_CLONE): void {
	const underAnotherName = `${folder}${FOLDER_OF_A_BUILD_THAT_DID_NOT_END}`;
	rmSync(underAnotherName, { recursive: true, force: true });
	const argv = ["clone", "--quiet", "--bare", cloneUrl, underAnotherName];
	succeeded(git({ argv, timeoutMs }), "git clone --bare");
	rmSync(folder, { recursive: true, force: true });
	renameSync(underAnotherName, folder);
}

const FETCH: Step = { name: "git fetch", refresh: fetchInto };
const BUILD: Step = { name: "a build of the copy with git clone --bare", refresh: buildWhole };

function gaveTheProject(source: Source, copy: LocalCopy, clone: Clone, to: string): boolean {
	const steps = existsSync(copy.folder) ? [FETCH, BUILD] : [BUILD];
	for (const step of steps) {
		try {
			step.refresh(source, copy.folder);
			const how = howTheCopyGaveItsObjects(source, copy, clone, to);
			copy.say(`The local copy ${copy.folder} gave the project to ${to} after ${step.name}, with ${how}.`);
			return true;
		} catch (error) {
			const gitKeptTheCloneSoTheCopyGaveItsObjects = existsSync(to) && readdirSync(to).length > 0;
			if (gitKeptTheCloneSoTheCopyGaveItsObjects) {
				throw error;
			}
			copy.say(`The local copy ${copy.folder} did not give the project to ${to}: ${messageOf(error)}`);
		}
	}
	return false;
}

function lockedCopyGaveTheProject(source: Source, copy: LocalCopy, clone: Clone, to: string): boolean {
	const mostWaitMs = copy.mostWaitForTheLockMs ?? MOST_WAIT_FOR_THE_LOCK_OF_A_LOCAL_COPY_MS;
	const lock = waitForTheLockOfTheLocalCopy(copy.folder, mostWaitMs);
	if (typeof lock === "string") {
		copy.say(`The local copy ${copy.folder} did not give the project to ${to}: ${lock}`);
		return false;
	}
	try {
		return gaveTheProject(source, copy, clone, to);
	} finally {
		lock.release();
	}
}

export function cloneOf(source: Source, options: readonly string[], folder: string): void {
	const clone: Clone = (optionsOfTheCopy) => {
		const argv = ["clone", "--quiet", ...options, ...optionsOfTheCopy, source.cloneUrl, folder];
		succeeded(source.git({ argv, timeoutMs: MOST_MS_OF_A_FULL_CLONE }), "git clone");
	};
	const copy = source.localCopy;
	if (copy === undefined) {
		clone([]);
		return;
	}
	if (!lockedCopyGaveTheProject(source, copy, clone, folder)) {
		copy.say(`Git clones the whole project from ${source.cloneUrl} to ${folder}, with no local copy.`);
		clone([]);
	}
}

export type Workspace = {
	readonly branch: string;
	readonly defaultBranch: string;
	readonly base: string;
	readonly head: string;
	readonly branchExisted: boolean;
};
export type GitIdentity = { readonly name: string; readonly email: string };

export const REMOTE = "origin";
const REMOTE_BRANCHES = `refs/remotes/${REMOTE}/`;
const REMOTE_DEFAULT = `${REMOTE_BRANCHES}HEAD`;
const FIELDS_OF_A_REMOTE_BRANCH = "%(refname)%00%(objectname)%00%(symref)";
const NO_SIGNING_IN_THE_CLONE = ["--config", "commit.gpgsign=false", "--config", "tag.gpgsign=false"];
const NO_CLEANUP_THAT_ENDS_THE_SHARING = ["--config", "gc.auto=0", "--config", "maintenance.auto=false"];

type RemoteBranch = { readonly name: string; readonly commit: string; readonly pointsTo: string };

export const cloneUrlOf = (repository: string) => `https://github.com/${repository}.git`;

function gitIn(git: Exec, code: string) {
	return (what: string, ...argv: string[]) => succeeded(git({ argv, cwd: code }), what).trim();
}

function remoteBranchesOf(git: Exec, code: string): RemoteBranch[] {
	const listed = gitIn(git, code)(
		"the remote branches",
		"for-each-ref",
		`--format=${FIELDS_OF_A_REMOTE_BRANCH}`,
		REMOTE_BRANCHES,
	);
	return listed
		.split("\n")
		.filter(Boolean)
		.map((line) => {
			const [name = "", commit = "", pointsTo = ""] = line.split("\0");
			return { name, commit, pointsTo };
		});
}

function branchHeads(remote: readonly RemoteBranch[]) {
	return new Map(
		remote.filter((ref) => !ref.pointsTo).map((ref) => [ref.name.slice(REMOTE_BRANCHES.length), ref.commit]),
	);
}

export const remoteHeadsOf = (git: Exec, code: string) => branchHeads(remoteBranchesOf(git, code));

const identityOfTheClone = (identity: GitIdentity | undefined) =>
	identity ? ["--config", `user.name=${identity.name}`, "--config", `user.email=${identity.email}`] : [];

export type WorkspaceWithRefs = Workspace & { readonly remoteHeads: ReadonlyMap<string, string> };

export function prepareWorkspace(
	source: Source,
	code: string,
	branch: string,
	identity?: GitIdentity,
): WorkspaceWithRefs {
	const { git } = source;
	const settings = [...NO_SIGNING_IN_THE_CLONE, ...NO_CLEANUP_THAT_ENDS_THE_SHARING, ...identityOfTheClone(identity)];
	cloneOf(source, ["--no-checkout", ...settings], code);
	const remote = remoteBranchesOf(git, code);
	const defaultName = remote.find((each) => each.name === REMOTE_DEFAULT)?.pointsTo ?? "";
	if (!defaultName.startsWith(REMOTE_BRANCHES) || !remote.some((each) => each.name === defaultName && each.commit)) {
		throw new Error(`The clone has no default branch: ${REMOTE_DEFAULT} names no branch of ${REMOTE}.`);
	}
	const defaultBranch = source.targetBranch ?? defaultName.slice(REMOTE_BRANCHES.length);
	const selected = `${REMOTE_BRANCHES}${defaultBranch}`;
	const base = remote.find((each) => each.name === selected && !each.pointsTo)?.commit;
	if (!base || (source.targetBranch && selected === defaultName)) {
		throw new Error(`The clone has no separate development branch ${defaultBranch}.`);
	}
	const existing = remote.find((each) => each.name === `${REMOTE_BRANCHES}${branch}`);
	const startPoint = source.targetBranch
		? (existing?.commit ?? base)
		: `${REMOTE}/${existing ? branch : defaultBranch}`;
	gitIn(git, code)("git switch", "switch", "--quiet", "--no-track", "-c", branch, startPoint);
	const remoteHeads = branchHeads(remote);
	return {
		branch,
		defaultBranch,
		base,
		head: existing?.commit ?? base,
		branchExisted: existing !== undefined,
		remoteHeads,
	};
}
