import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createLock, deleteLock, lockReference, moveLock, NO_LOCK, readLocks, shaOfLock } from "../github/claim.ts";
import { type Exec, execOf } from "../host/exec.ts";
import { withTheTokenAsGitCredential } from "../host/github-token.ts";
import { type LockWorld, lockOf, lockWorld } from "./lock-world.ts";

const ISSUE = 5;
const LOCK = lockReference(ISSUE);
const SOON = 1_800_000_000_000;
const LATER = SOON + 60_000;
const A_COMMIT_THAT_THE_LOCK_NEVER_HELD = "1".repeat(40);
const EXIT_OF_GIT_THAT_DIED = 128;

function written(write: ReturnType<typeof createLock>): string {
	assert.equal(write.lock, "written");
	return write.lock === "written" ? write.sha : NO_LOCK;
}

const isACommandOfGit = (word: string) => ["fetch", "for-each-ref", "ls-remote", "push", "commit-tree"].includes(word);
const pushesIn = (world: LockWorld) => world.calls.filter((call) => call.argv.includes("push"));

test("a create writes the lock of an issue that has none, and one read gives its sha and its data", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	const sha = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	assert.match(sha, /^[0-9a-f]{40}$/);
	assert.equal(world.referencesOfTheRemote(), `${sha} ${LOCK}`);
	assert.deepEqual(readLocks(studio).locks, [{ issue: ISSUE, sha, data: lockOf("studio", SOON), attempt: 1 }]);
	assert.equal(
		world.inTheRemote(["log", "-1", "--format=%T %P|%an|%B", sha]).split("\n")[0],
		`${studio.emptyTree} |studio|{"machine":"studio","run":"alpha-5-builder-1","role":"builder","expiresAt":${SOON},"sawUpTo":0}`,
	);
});

test("a create is refused when a lock exists: the refusal holds the sha on the remote, and the lock stays", (t) => {
	const world = lockWorld(t);
	const first = written(createLock(world.placeOf("studio"), ISSUE, lockOf("studio", SOON)));
	const second = createLock(world.placeOf("laptop"), ISSUE, lockOf("laptop", SOON));
	assert.deepEqual(second, { lock: "refused", held: first });
	assert.equal(world.referencesOfTheRemote(), `${first} ${LOCK}`);
});

test("a create of the commit that the lock already holds is written again: only the same machine with the same data in the same second makes it", (t) => {
	const world = lockWorld(t);
	const inOneSecond = { GIT_AUTHOR_DATE: "1800000000 +0000", GIT_COMMITTER_DATE: "1800000000 +0000" };
	const withOneClock: Exec = (call) => execOf("git")({ ...call, environment: { ...call.environment, ...inOneSecond } });
	const studio = world.placeOf("studio", withOneClock);
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	assert.deepEqual(createLock(studio, ISSUE, lockOf("studio", SOON)), { lock: "written", sha: first });
	const laptop = world.placeOf("laptop", withOneClock);
	assert.deepEqual(createLock(laptop, ISSUE, lockOf("laptop", SOON)), { lock: "refused", held: first });
	assert.deepEqual(createLock(studio, ISSUE, lockOf("studio", LATER)), { lock: "refused", held: first });
	assert.equal(world.referencesOfTheRemote(), `${first} ${LOCK}`);
});

test("the holder renews its lock from the sha that it holds, and a renewal from an older sha is refused", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	const renewed = written(moveLock(studio, ISSUE, first, lockOf("studio", LATER)));
	assert.notEqual(renewed, first);
	assert.deepEqual(readLocks(studio).locks, [
		{ issue: ISSUE, sha: renewed, data: lockOf("studio", LATER), attempt: 1 },
	]);
	const stale = moveLock(studio, ISSUE, first, lockOf("studio", LATER + 1));
	assert.deepEqual(stale, { lock: "refused", held: renewed });
	assert.equal(world.referencesOfTheRemote(), `${renewed} ${LOCK}`);
});

test("another machine takes the lock over from its last sha, and the renewal of the machine that lost it is refused", (t) => {
	const world = lockWorld(t);
	const [studio, laptop] = [world.placeOf("studio"), world.placeOf("laptop")];
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	const [seen] = readLocks(laptop).locks;
	const taken = written(moveLock(laptop, ISSUE, seen?.sha ?? NO_LOCK, lockOf("laptop", LATER)));
	assert.deepEqual(moveLock(studio, ISSUE, first, lockOf("studio", LATER)), { lock: "refused", held: taken });
	assert.deepEqual(readLocks(studio).locks, [{ issue: ISSUE, sha: taken, data: lockOf("laptop", LATER), attempt: 1 }]);
});

test("a delete is refused from another sha than the remote holds, and the holder deletes its lock", (t) => {
	const world = lockWorld(t);
	const [studio, laptop] = [world.placeOf("studio"), world.placeOf("laptop")];
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	const taken = written(moveLock(laptop, ISSUE, first, lockOf("laptop", LATER)));
	assert.deepEqual(deleteLock(studio, ISSUE, first), { lock: "refused", held: taken });
	assert.equal(world.referencesOfTheRemote(), `${taken} ${LOCK}`);
	assert.deepEqual(deleteLock(laptop, ISSUE, taken), { lock: "written", sha: NO_LOCK });
	assert.equal(world.referencesOfTheRemote(), "");
	assert.deepEqual(deleteLock(laptop, ISSUE, taken), { lock: "refused", held: NO_LOCK });
	assert.deepEqual(moveLock(laptop, ISSUE, taken, lockOf("laptop", LATER + 1)), { lock: "refused", held: NO_LOCK });
	assert.deepEqual(readLocks(studio), { locks: [], bad: [] });
});

test("a renewal, a takeover and a delete that name no commit throw and push nothing", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	const pushesBefore = pushesIn(world).length;
	for (const noCommit of [NO_LOCK, "main", first.slice(0, 7)]) {
		assert.throws(() => moveLock(studio, ISSUE, noCommit, lockOf("laptop", LATER)), /names no commit/);
		assert.throws(() => deleteLock(studio, ISSUE, noCommit), /names no commit/);
	}
	assert.equal(pushesIn(world).length, pushesBefore);
	assert.equal(world.referencesOfTheRemote(), `${first} ${LOCK}`);
});

test("the check of one lock gives the sha on the remote, or no lock", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	assert.equal(shaOfLock(studio, ISSUE), NO_LOCK);
	const other = written(createLock(studio, 6, lockOf("studio", SOON, 6)));
	assert.equal(shaOfLock(studio, ISSUE), NO_LOCK);
	const sha = written(createLock(studio, ISSUE, lockOf("studio", LATER)));
	assert.equal(shaOfLock(studio, ISSUE), sha);
	assert.equal(shaOfLock(studio, 6), other);
});

test("a branch with the name of the lock is no lock, and git holds a create against it: the create throws", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	const other = written(createLock(studio, 6, lockOf("studio", SOON, 6)));
	world.inTheRemote(["update-ref", `refs/heads/${LOCK}`, other]);
	assert.equal(shaOfLock(studio, ISSUE), NO_LOCK);
	assert.deepEqual(readLocks(studio).locks, [{ issue: 6, sha: other, data: lockOf("studio", SOON, 6), attempt: 1 }]);
	assert.throws(() => createLock(studio, ISSUE, lockOf("studio", LATER)), /no other write explains it/);
	assert.equal(shaOfLock(studio, ISSUE), NO_LOCK);
});

test("one read gives each lock of the repository as the remote holds it now, and no reference that is no lock of an issue", (t) => {
	const world = lockWorld(t);
	const [studio, laptop] = [world.placeOf("studio"), world.placeOf("laptop")];
	assert.deepEqual(readLocks(laptop), { locks: [], bad: [] });
	const five = written(createLock(studio, 5, lockOf("studio", SOON, 5)));
	const twelve = written(createLock(studio, 12, lockOf("studio", LATER, 12)));
	world.inTheRemote(["update-ref", "refs/limen/lock/probe-1765400000000", five]);
	world.inTheRemote(["update-ref", "refs/limen/runs/5/claim-1", five]);
	world.inTheRemote(["update-ref", "refs/heads/main", five]);
	const callsBefore = world.calls.length;
	assert.deepEqual(readLocks(laptop).locks, [
		{ issue: 12, sha: twelve, data: lockOf("studio", LATER, 12), attempt: 1 },
		{ issue: 5, sha: five, data: lockOf("studio", SOON, 5), attempt: 1 },
	]);
	const commandsOfOneRead = world.calls.slice(callsBefore).map((call) => call.argv.find(isACommandOfGit));
	assert.deepEqual(commandsOfOneRead, ["fetch", "for-each-ref"]);
	const moved = written(moveLock(studio, 5, five, lockOf("studio", LATER, 5)));
	written(deleteLock(studio, 12, twelve));
	assert.deepEqual(readLocks(laptop).locks, [{ issue: 5, sha: moved, data: lockOf("studio", LATER, 5), attempt: 1 }]);
});

test("a lock whose data does not parse, or that names no run of its issue, is a bad lock of that issue only, with a reason that names its reference: the read gives each other lock", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	const tree = world.inTheRemote(["mktree"], "");
	const badData = [
		["not JSON", /^The data of the lock refs\/limen\/lock\/7 is not JSON\.$/],
		['["studio"]', /refs\/limen\/lock\/7 does not hold one JSON object/],
		['{"machine":"studio","run":"alpha-7-builder-1","role":"builder"}', /refs\/limen\/lock\/7 holds no machine/],
		[
			'{"machine":"","run":"alpha-7-builder-1","role":"builder","expiresAt":1}',
			/refs\/limen\/lock\/7 holds no machine/,
		],
		['{"machine":"studio","run":"alpha-7-builder-1","role":"manager","expiresAt":1}', /refs\/limen\/lock\/7 holds no/],
		['{"machine":"studio","run":"alpha-7-builder-1","role":"builder","expiresAt":"soon"}', /lock\/7 holds no/],
		['{"machine":"studio","run":7,"role":"builder","expiresAt":1}', /refs\/limen\/lock\/7 holds no machine/],
		[
			'{"machine":"studio","run":"alpha-7-builder-1","role":"builder","expiresAt":1}',
			/refs\/limen\/lock\/7 holds no machine, run, role and times expiresAt and sawUpTo/,
		],
		[
			'{"machine":"studio","run":"probe-03","role":"builder","expiresAt":1,"sawUpTo":0}',
			/^The lock refs\/limen\/lock\/7 names "probe-03", which is no run of that issue\.$/,
		],
		[
			'{"machine":"studio","run":"alpha-8-builder-1","role":"builder","expiresAt":1,"sawUpTo":0}',
			/^The lock refs\/limen\/lock\/7 names "alpha-8-builder-1", which is no run of that issue\.$/,
		],
	] as const;
	const good = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	const theGoodLock = { issue: ISSUE, sha: good, data: lockOf("studio", SOON), attempt: 1 };
	const theOneBadLockOf = (place: typeof studio, message: string) => {
		const { locks, bad } = readLocks(place);
		assert.deepEqual(locks, [theGoodLock], message);
		assert.equal(bad.length, 1, message);
		return bad[0];
	};
	for (const [message, reason] of badData) {
		const sha = world.inTheRemote(["commit-tree", tree], message);
		world.inTheRemote(["update-ref", lockReference(7), sha]);
		const bad = theOneBadLockOf(studio, message);
		assert.deepEqual([bad?.issue, bad?.sha], [7, sha], message);
		assert.match(bad?.reason ?? "", reason, message);
	}
	world.inTheRemote(["update-ref", lockReference(7), world.inTheRemote(["hash-object", "-w", "--stdin"], "a file")]);
	assert.match(theOneBadLockOf(studio, "a file")?.reason ?? "", /refs\/limen\/lock\/7 is not JSON/);
});

test("a refusal is read from the exit code and the sha on the remote: a git that says nothing is refused the same way", (t) => {
	const world = lockWorld(t);
	const silent: Exec = (call) => ({ ...execOf("git")(call), stderr: "" });
	const first = written(createLock(world.placeOf("studio"), ISSUE, lockOf("studio", SOON)));
	const laptop = world.placeOf("laptop", silent);
	assert.deepEqual(createLock(laptop, ISSUE, lockOf("laptop", SOON)), { lock: "refused", held: first });
	const stale = A_COMMIT_THAT_THE_LOCK_NEVER_HELD;
	assert.deepEqual(moveLock(laptop, ISSUE, stale, lockOf("laptop", SOON)), { lock: "refused", held: first });
	assert.deepEqual(deleteLock(laptop, ISSUE, stale), { lock: "refused", held: first });
});

test("a push that the remote refuses with a right lease is no refusal: the write throws with what git said", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	world.hookOfTheRemote("update", "echo 'a rule of the remote holds this reference' >&2; exit 1");
	const noOtherWrite = /exit 1\) and no other write explains it: .*a rule of the remote holds this reference/;
	assert.throws(() => moveLock(studio, ISSUE, first, lockOf("studio", LATER)), noOtherWrite);
	assert.throws(() => deleteLock(studio, ISSUE, first), noOtherWrite);
	assert.throws(() => createLock(studio, 6, lockOf("studio", SOON, 6)), noOtherWrite);
	assert.equal(world.referencesOfTheRemote(), `${first} ${LOCK}`);
});

test("a push that died is no refusal, also when another machine holds the lock: the write throws and reads no remote", (t) => {
	const world = lockWorld(t);
	const first = written(createLock(world.placeOf("studio"), ISSUE, lockOf("studio", SOON)));
	const seen: string[] = [];
	const dies: Exec = (call) => {
		seen.push(call.argv.find((word) => ["push", "ls-remote"].includes(word)) ?? "");
		const died = { status: EXIT_OF_GIT_THAT_DIED, stdout: "", stderr: "fatal: unable to access the remote\n" };
		return call.argv.includes("push") ? died : execOf("git")(call);
	};
	const laptop = world.placeOf("laptop", dies);
	const theReasonOfGit = /exit 128\).*fatal: unable to access the remote/;
	assert.throws(() => createLock(laptop, ISSUE, lockOf("laptop", SOON)), theReasonOfGit);
	assert.throws(() => moveLock(laptop, ISSUE, first, lockOf("laptop", SOON)), theReasonOfGit);
	assert.deepEqual(seen.filter(Boolean), ["push", "push"]);
});

test("a failed read of the remote throws: the check of a lock and the read of the locks never say that no lock exists", (t) => {
	const world = lockWorld(t);
	const studio = world.placeOf("studio");
	written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	const nowhere = { ...studio, remote: join(world.base, "no-remote.git") };
	assert.throws(() => shaOfLock(nowhere, ISSUE), /git ls-remote of refs\/limen\/lock\/5 failed/);
	assert.throws(() => readLocks(nowhere), /git fetch of the locks failed/);
	assert.throws(() => createLock(nowhere, ISSUE, lockOf("studio", LATER)), /exit 128/);
});

test("each write is a push of the git of the host with the credential of the token, from a folder that is no clone", (t) => {
	const world = lockWorld(t);
	world.inTheRemote([
		"update-ref",
		"refs/heads/main",
		world.inTheRemote(["commit-tree", world.inTheRemote(["mktree"], "")], "a commit of the project"),
	]);
	const seen: { readonly argv: readonly string[]; readonly environment: Readonly<Record<string, string>> }[] = [];
	const gitOfTheHost = withTheTokenAsGitCredential((call) => {
		seen.push({ argv: call.argv, environment: call.environment ?? {} });
		return execOf("git")(call);
	});
	const studio = world.placeOf("studio", gitOfTheHost);
	const first = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	written(moveLock(studio, ISSUE, first, lockOf("studio", LATER)));
	readLocks(studio);
	const pushes = seen.filter((call) => call.argv.includes("push"));
	assert.equal(pushes.length, 2);
	for (const push of pushes) {
		assert.equal(push.environment.GIT_CONFIG_KEY_1, "credential.https://github.com.helper");
		assert.equal(push.environment.GIT_COMMITTER_NAME, "studio");
		assert.ok(push.argv.includes(world.remote));
	}
	assert.deepEqual(pushes[0]?.argv.slice(-3), [`--force-with-lease=${LOCK}:`, world.remote, `${first}:${LOCK}`]);
	assert.equal(seen.filter((call) => call.argv.includes("clone")).length, 0);
	const inTheFolder = execOf("git")({ argv: ["for-each-ref", "--format=%(refname)"], cwd: studio.folder }).stdout;
	assert.equal(inTheFolder.trim(), LOCK, "the folder holds the locks of the last read and no branch of the project");
});

test("a hook of the machine does not hold the push of a lock", (t) => {
	const world = lockWorld(t);
	const hooks = join(world.base, "hooks-of-the-machine");
	const config = join(world.base, "gitconfig-of-the-machine");
	mkdirSync(hooks);
	writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	writeFileSync(config, `[core]\n\thooksPath = ${hooks}\n`);
	const onTheMachine: Exec = (call) =>
		execOf("git")({ ...call, environment: { ...call.environment, GIT_CONFIG_GLOBAL: config } });
	const studio = world.placeOf("studio", onTheMachine);
	const sha = written(createLock(studio, ISSUE, lockOf("studio", SOON)));
	assert.equal(world.referencesOfTheRemote(), `${sha} ${LOCK}`);
});

test("the folder of the locks is made once and opened again: a second open keeps the place and its empty tree", (t) => {
	const world = lockWorld(t);
	const first = world.placeOf("studio");
	assert.ok(existsSync(join(first.folder, "HEAD")));
	const sha = written(createLock(first, ISSUE, lockOf("studio", SOON)));
	const again = world.placeOf("studio");
	assert.equal(again.emptyTree, first.emptyTree);
	assert.deepEqual(readLocks(again).locks, [{ issue: ISSUE, sha, data: lockOf("studio", SOON), attempt: 1 }]);
});
