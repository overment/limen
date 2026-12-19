import {
	isABadLock,
	type LockData,
	type LockPlace,
	lockMessage,
	lockOrItsFault,
	lockReference,
} from "../github/claim.ts";
import { execOf, succeeded } from "../host/exec.ts";

const git = execOf("git");
const ANOTHER_MACHINE = {
	GIT_AUTHOR_NAME: "another machine",
	GIT_AUTHOR_EMAIL: "other@limen.invalid",
	GIT_COMMITTER_NAME: "another machine",
	GIT_COMMITTER_EMAIL: "other@limen.invalid",
};

function inTheRemote(bare: string, argv: readonly string[], stdin?: string): string {
	const call = { argv, cwd: bare, environment: ANOTHER_MACHINE, ...(stdin === undefined ? {} : { stdin }) };
	return succeeded(git(call), `git ${argv[0]}`).trim();
}

export function lockIn(bare: string, issue: number): LockData | undefined {
	const message = inTheRemote(bare, ["for-each-ref", "--format=%(contents)", lockReference(issue)]);
	if (message === "") {
		return undefined;
	}
	const lock = lockOrItsFault(issue, "", message);
	if (isABadLock(lock)) {
		throw new Error(lock.reason);
	}
	return lock.data;
}

export function aLockWithTheMessage(bare: string, issue: number, message: string): string {
	const emptyTree = inTheRemote(bare, ["mktree"], "");
	const sha = inTheRemote(bare, ["commit-tree", emptyTree], message);
	inTheRemote(bare, ["update-ref", lockReference(issue), sha]);
	return sha;
}

export const anotherMachineLocks = (bare: string, issue: number, data: LockData): string =>
	aLockWithTheMessage(bare, issue, lockMessage(data));

export const anOperatorDeletesTheLock = (bare: string, issue: number) =>
	inTheRemote(bare, ["update-ref", "-d", lockReference(issue)]);

export const shaOfTheLockIn = (bare: string, issue: number) =>
	inTheRemote(bare, ["for-each-ref", "--format=%(objectname)", lockReference(issue)]);

export const lockOfAnotherMachine = (run: string, expiresAt: number, sawUpTo = 0): LockData => ({
	machine: "other",
	run,
	role: "builder",
	expiresAt,
	sawUpTo,
});

export const A_HOST_THAT_TOUCHES_NO_LOCK: LockPlace = {
	git: () => ({ status: 1, stdout: "", stderr: "this test holds no lock\n" }),
	remote: "/no-remote",
	folder: "/no-locks",
	identity: { name: "nobody", email: "nobody@limen.invalid" },
	emptyTree: "",
};
