import { ROLES, type Role } from "../extension/roles.ts";
import { type Answer, type Exec, succeeded } from "../host/exec.ts";
import { everyLineOfAFailedPush } from "../host/push.ts";
import type { GitIdentity } from "../host/workspace.ts";
import type { RunMark } from "../loop/world.ts";
import { numberOfJsonKeys, oneObjectOrItsFault } from "./api-json.ts";
import { branchName, parseRunId } from "./names.ts";

export type LockData = {
	readonly machine: string;
	readonly run: string;
	readonly role: Role;
	readonly expiresAt: number;
	readonly sawUpTo: number;
	readonly build?: string;
};

export const LOCKS = "refs/limen/lock/";
const AN_ISSUE_NUMBER = /^[1-9]\d*$/;

export const lockReference = (issue: number) => `${LOCKS}${issue}`;

function issueOfLock(reference: string): number | undefined {
	const name = reference.startsWith(LOCKS) ? reference.slice(LOCKS.length) : "";
	return AN_ISSUE_NUMBER.test(name) ? Number(name) : undefined;
}

export const lockMessage = ({ machine, run, role, expiresAt, sawUpTo, build }: LockData) =>
	JSON.stringify({ machine, run, role, expiresAt, sawUpTo, ...(build === undefined ? {} : { build }) });

const CLAIM_FIELDS = new Set(["machine", "run", "role", "expiresAt", "sawUpTo", "build"]);

function lockDataOrItsFault(message: string, reference: string): LockData | string {
	const fields = oneObjectOrItsFault(message);
	if (typeof fields === "string") {
		return `The data of the lock ${reference} ${fields}.`;
	}
	const keys = Object.keys(fields);
	if (
		keys.some((key) => !CLAIM_FIELDS.has(key)) ||
		numberOfJsonKeys(message) !== keys.length ||
		("build" in fields && typeof fields.build !== "string")
	) {
		return `The data of the lock ${reference} has unsupported or repeated fields.`;
	}
	const { machine, run, expiresAt, sawUpTo, build } = fields;
	const role = ROLES.find((candidate) => candidate === fields.role);
	const names = typeof machine === "string" && machine !== "" && typeof run === "string" && run !== "";
	const expires = typeof expiresAt === "number" && Number.isFinite(expiresAt);
	const saw = typeof sawUpTo === "number" && Number.isFinite(sawUpTo);
	if (!names || !role || !expires || !saw) {
		return `The data of the lock ${reference} holds no machine, run, role and times expiresAt and sawUpTo.`;
	}
	return { machine, run, role, expiresAt, sawUpTo, ...(typeof build === "string" ? { build } : {}) };
}

export type Lock = { readonly issue: number; readonly sha: string; readonly data: LockData };
export type LockOfARun = Lock & { readonly attempt: number };
export type BadLock = { readonly issue: number; readonly sha: string; readonly reason: string };

export function lockOrItsFault(issue: number, sha: string, message: string): LockOfARun | BadLock {
	const reference = lockReference(issue);
	const data = lockDataOrItsFault(message, reference);
	if (typeof data === "string") {
		return { issue, sha, reason: data };
	}
	const named = parseRunId(data.run);
	if (named?.issue !== issue) {
		return { issue, sha, reason: `The lock ${reference} names "${data.run}", which is no run of that issue.` };
	}
	return { issue, sha, data, attempt: named.attempt };
}

export const isABadLock = (lock: LockOfARun | BadLock): lock is BadLock => "reason" in lock;

type LockPlaceParts = {
	readonly git: Exec;
	readonly remote: string;
	readonly folder: string;
	readonly identity: GitIdentity;
};
export type LockPlace = LockPlaceParts & { readonly emptyTree: string };

const NO_HOOK_OF_THE_MACHINE = ["-c", "core.hooksPath=/dev/null"];
const NO_ENTRY_OF_A_TREE = "";

export function gitOfLocks(place: LockPlaceParts, argv: readonly string[], stdin?: string): Answer {
	const { name, email } = place.identity;
	return place.git({
		argv: [...NO_HOOK_OF_THE_MACHINE, ...argv],
		cwd: place.folder,
		actor: "builder",
		...(stdin === undefined ? {} : { stdin }),
		environment: {
			GIT_AUTHOR_NAME: name,
			GIT_AUTHOR_EMAIL: email,
			GIT_COMMITTER_NAME: name,
			GIT_COMMITTER_EMAIL: email,
		},
	});
}

export function openLocks(parts: LockPlaceParts): LockPlace {
	const made = parts.git({ argv: ["init", "--quiet", "--bare", parts.folder] });
	succeeded(made, "git init of the folder of the locks");
	const emptyTree = succeeded(gitOfLocks(parts, ["mktree"], NO_ENTRY_OF_A_TREE), "git mktree").trim();
	return { ...parts, emptyTree };
}

type LocksOfARemote = { readonly locks: readonly LockOfARun[]; readonly bad: readonly BadLock[] };

const EACH_LOCK_AS_THE_REMOTE_HOLDS_IT = `+${LOCKS}*:${LOCKS}*`;
const BETWEEN_FIELDS = "\0";
const FIELDS_OF_A_LOCK = ["%(refname)", "%(objectname)", "%(contents)", ""].join("%00");
const FIELDS_IN_ONE_LOCK = 3;

export function readLocks(place: LockPlace): LocksOfARemote {
	const fetch = ["fetch", "--quiet", "--prune", "--no-tags", place.remote, EACH_LOCK_AS_THE_REMOTE_HOLDS_IT];
	succeeded(gitOfLocks(place, fetch), "git fetch of the locks");
	const list = ["for-each-ref", `--format=${FIELDS_OF_A_LOCK}`, LOCKS];
	const fields = succeeded(gitOfLocks(place, list), "git for-each-ref of the locks").split(BETWEEN_FIELDS);
	const locks: LockOfARun[] = [];
	const bad: BadLock[] = [];
	for (let first = 0; first + FIELDS_IN_ONE_LOCK <= fields.length; first += FIELDS_IN_ONE_LOCK) {
		const [name = "", sha = "", message = ""] = fields.slice(first, first + FIELDS_IN_ONE_LOCK);
		const issue = issueOfLock(name.trim());
		if (issue === undefined) {
			continue;
		}
		const lock = lockOrItsFault(issue, sha, message);
		if (isABadLock(lock)) {
			bad.push(lock);
		} else {
			locks.push(lock);
		}
	}
	return { locks, bad };
}

export type LockWrite =
	| { readonly lock: "written"; readonly sha: string }
	| { readonly lock: "refused"; readonly held: string };

export const NO_LOCK = "";
const EXIT_OF_GIT_FOR_A_REFUSED_PUSH = 1;
const A_COMMIT = /^[0-9a-f]{40}$/;

export function remoteReferences(place: LockPlace, ...references: string[]) {
	const listed = succeeded(
		gitOfLocks(place, ["ls-remote", place.remote, ...references]),
		`git ls-remote of ${references.join(" and ")}`,
	);
	const pairs = listed.split("\n").map((line) => line.split("\t"));
	return (reference: string) => pairs.find(([, name]) => name === reference)?.[0] ?? NO_LOCK;
}

export const shaOfLock = (place: LockPlace, issue: number) => shaOfReference(place, lockReference(issue));

export function lockAndBranch(place: LockPlace, issue: number) {
	const lock = lockReference(issue);
	const branch = `refs/heads/${branchName(issue)}`;
	const sha = remoteReferences(place, lock, branch);
	return { lock: sha(lock), head: sha(branch) };
}

export const shaOfReference = (place: LockPlace, reference: string) => remoteReferences(place, reference)(reference);

export function writeWithALease(place: LockPlace, reference: string, expected: string, next: string): LockWrite {
	const lease = `--force-with-lease=${reference}:${expected}`;
	const answer = gitOfLocks(place, ["push", "--quiet", lease, place.remote, `${next}:${reference}`]);
	if (answer.status === 0) {
		return { lock: "written", sha: next };
	}
	const held = answer.status === EXIT_OF_GIT_FOR_A_REFUSED_PUSH ? shaOfReference(place, reference) : expected;
	if (held !== expected) {
		return { lock: "refused", held };
	}
	const said = everyLineOfAFailedPush(answer);
	throw new Error(`The push of ${reference} failed (exit ${answer.status}) and no other write explains it: ${said}`);
}

export function messageOfLease(place: LockPlace, reference: string, sha: string): string {
	const fetch = ["fetch", "--quiet", "--no-tags", place.remote, `+${reference}:${reference}`];
	succeeded(gitOfLocks(place, fetch), `git fetch of ${reference}`);
	const message = gitOfLocks(place, ["log", "-1", "--format=%B", theCommitThatTheLockHolds(sha)]);
	return succeeded(message, `the read of ${reference}`);
}

export function commitThatHolds(place: LockPlace, message: string): string {
	const made = gitOfLocks(place, ["commit-tree", place.emptyTree], message);
	return succeeded(made, "git commit-tree of a lock").trim();
}

function theCommitThatTheLockHolds(sha: string): string {
	if (!A_COMMIT.test(sha)) {
		throw new Error(`A lock moves and goes only from the commit that it holds, and "${sha}" names no commit.`);
	}
	return sha;
}

export const createLock = (place: LockPlace, issue: number, data: LockData) =>
	writeWithALease(place, lockReference(issue), NO_LOCK, commitThatHolds(place, lockMessage(data)));

export const moveLock = (place: LockPlace, issue: number, expected: string, data: LockData) =>
	writeWithALease(
		place,
		lockReference(issue),
		theCommitThatTheLockHolds(expected),
		commitThatHolds(place, lockMessage(data)),
	);

export const deleteLock = (place: LockPlace, issue: number, expected: string) =>
	writeWithALease(place, lockReference(issue), theCommitThatTheLockHolds(expected), NO_LOCK);

export function withTheRunOfTheLock(
	ended: readonly RunMark[],
	lock: LockData,
	attempt: number,
	leaseMs: number,
): readonly RunMark[] {
	const { run, role, machine, sawUpTo, expiresAt, build } = lock;
	const current: RunMark = {
		run,
		role,
		machine,
		state: "claimed",
		outcome: "",
		sawUpTo,
		lastSeen: expiresAt - leaseMs,
		endedAt: null,
		...(build === undefined ? {} : { build }),
		attempt,
	};
	const others = ended.filter((mark) => mark.attempt !== attempt);
	return [...others, current].sort((a, b) => a.attempt - b.attempt);
}
