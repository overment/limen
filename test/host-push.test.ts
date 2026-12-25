import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { execOf } from "../host/exec.ts";
import type { LocalRunHere } from "../host/machine.ts";
import { branchMovedOf, everyLineOfAFailedPush, pushAndRemember, pushWithALease } from "../host/push.ts";
import { createRunFolder, type LocalRunFacts, readLocalRun, writeLocalRun } from "../host/run-folder.ts";
import { prepareWorkspace } from "../host/workspace.ts";
import { branchHead } from "./fake-gh.ts";
import { hostWorld } from "./host-world.ts";
import { IDENTITY } from "./repository-templates.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const git = execOf("git");
const BRANCH = "run/7";
const ON_EVENTS = { git, pushOnEvents: true };
const AT_A_RENEW = { git, pushOnEvents: false };
type World = ReturnType<typeof hostWorld>;

function commitIn(world: World, code: string, file: string, ...how: string[]): string {
	writeFileSync(join(code, file), `${file}\n`);
	world.gitIn(code, "add", file);
	world.gitIn(code, ...IDENTITY, "commit", "-q", ...how, "-m", `Add ${file}`);
	return world.gitIn(code, "rev-parse", "HEAD");
}

function localRunIn(world: World, name: string, more: Partial<LocalRunFacts> = {}) {
	const { folder, record } = createRunFolder(world.runsRoot, name);
	const workspace = prepareWorkspace({ git, cloneUrl: world.bare, localCopy: undefined }, folder.code, BRANCH);
	const facts: LocalRunFacts = {
		...{ repository: "octo/alpha", issue: 7, run: name, attempt: 1, pid: process.pid },
		...{ branch: BRANCH, defaultBranch: workspace.defaultBranch, base: workspace.base, pushed: workspace.head },
		...{ branchOnRemote: workspace.branchExisted, started: 1000, model: "m", sandbox: "none" },
		...more,
	};
	writeLocalRun(record, facts);
	const here = (): LocalRunHere => {
		const written = readLocalRun(folder.record) ?? facts;
		return { folder, facts: written, processAlive: true, hasResult: false, lastOutputAt: 1000, notesGot: 0 };
	};
	return { code: folder.code, here, base: workspace.base, record };
}

const knownOf = (local: LocalRunHere) => {
	const { pushed, branchOnRemote, pushing } = local.facts;
	return { pushed, branchOnRemote, pushing };
};

test(
	"a run branch is pushed only when its head is not the commit that code pushed last, with no hook of the clone, and no other branch of the clone is pushed",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const { code, here } = localRunIn(world, "alpha-7-builder-1");
		assert.equal(pushAndRemember(AT_A_RENEW, here()), undefined);
		assert.equal(branchHead(world.bare, BRANCH), undefined, "a branch with no commit of the run is not created");
		const marker = join(world.base, "the-hook-ran");
		writeFileSync(join(code, ".git", "hooks", "pre-push"), `#!/bin/sh\ntouch '${marker}'\n`);
		chmodSync(join(code, ".git", "hooks", "pre-push"), 0o755);
		const commit = commitIn(world, code, "hello.txt");
		assert.equal(pushAndRemember(AT_A_RENEW, here()), commit);
		assert.equal(branchHead(world.bare, BRANCH), commit);
		assert.deepEqual(knownOf(here()), { pushed: commit, branchOnRemote: true, pushing: undefined });
		assert.equal(existsSync(marker), false, "a hook that a run wrote in its clone does not run when the host pushes");
		world.gitIn(code, "switch", "-q", "-c", "elsewhere");
		commitIn(world, code, "other.txt");
		assert.equal(pushAndRemember(AT_A_RENEW, here()), undefined);
		assert.equal(branchHead(world.bare, BRANCH), commit);
		assert.equal(branchHead(world.bare, "elsewhere"), undefined);
	},
);

test(
	"a branch that the run amended after its push is pushed again, at a renew as on events, and only a repository that pushes on events reads its branch as moved",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const { code, here } = localRunIn(world, "alpha-7-builder-1");
		const moved = branchMovedOf(ON_EVENTS);
		assert.equal(moved(here()), false);
		const first = commitIn(world, code, "hello.txt");
		assert.equal(moved(here()), true);
		assert.equal(
			branchMovedOf(AT_A_RENEW)(here()),
			false,
			"a repository that pushes at a renew has no push of its own",
		);
		assert.equal(pushAndRemember(ON_EVENTS, here()), first);
		assert.equal(moved(here()), false);
		const amended = commitIn(world, code, "world.txt", "--amend");
		assert.notEqual(amended, first);
		assert.equal(moved(here()), true);
		assert.equal(pushAndRemember(AT_A_RENEW, here()), amended);
		assert.equal(branchHead(world.bare, BRANCH), amended);
		assert.deepEqual(knownOf(here()), { pushed: amended, branchOnRemote: true, pushing: undefined });
		assert.equal(moved(here()), false);
		const again = commitIn(world, code, "more.txt", "--amend");
		assert.equal(pushAndRemember(ON_EVENTS, here()), again);
		assert.equal(branchHead(world.bare, BRANCH), again);
		assert.equal(pushAndRemember(ON_EVENTS, here()), undefined);
	},
);

test(
	"a later run that rebased the branch of an earlier run on the new default branch publishes it, and a commit that a person then put on the branch is not overwritten: the reason holds the line of Git that rejects",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const earlier = localRunIn(world, "alpha-7-builder-1");
		const beforeTheRebase = commitIn(world, earlier.code, "hello.txt");
		assert.equal(pushAndRemember(AT_A_RENEW, earlier.here()), beforeTheRebase);
		const person = join(world.base, "person");
		world.gitIn(world.base, "clone", "-q", world.bare, person);
		const newMain = commitIn(world, person, "main.txt");
		world.gitIn(person, "push", "-q", "origin", "main");
		const later = localRunIn(world, "alpha-7-builder-2");
		assert.deepEqual(knownOf(later.here()), { pushed: beforeTheRebase, branchOnRemote: true, pushing: undefined });
		world.gitIn(later.code, ...IDENTITY, "rebase", "-q", "origin/main");
		const rebased = commitIn(world, later.code, "fix.txt");
		assert.equal(pushAndRemember(AT_A_RENEW, later.here()), rebased);
		assert.equal(branchHead(world.bare, BRANCH), rebased);
		assert.deepEqual(knownOf(later.here()), { pushed: rebased, branchOnRemote: true, pushing: undefined });
		assert.equal(world.gitIn(world.bare, "merge-base", "main", BRANCH), newMain, "the branch is on the new main");
		const onTheBranch = world.gitIn(world.bare, "rev-list", `main..${BRANCH}`).split("\n");
		assert.equal(onTheBranch.length, 2);
		assert.ok(!onTheBranch.includes(beforeTheRebase), "the commit from before the rebase left the branch");
		world.gitIn(person, "fetch", "-q", "origin");
		world.gitIn(person, "switch", "-q", BRANCH);
		const ofThePerson = commitIn(world, person, "person.txt");
		world.gitIn(person, "push", "-q", "origin", BRANCH);
		const amended = commitIn(world, later.code, "more.txt", "--amend");
		const rejected = new RegExp(
			`^Error: git push failed \\(exit 1\\): To \\S+; ! \\[rejected\\] ${amended} -> run/7 \\(stale info\\); error: failed to push some refs to '\\S+'$`,
		);
		assert.throws(() => pushAndRemember(AT_A_RENEW, later.here()), rejected);
		assert.equal(branchHead(world.bare, BRANCH), ofThePerson);
		assert.deepEqual(knownOf(later.here()), { pushed: rebased, branchOnRemote: true, pushing: amended });
	},
);

test(
	"a commit that another clone put on the run branch is not overwritten: the failure holds the line of Git that rejects it and no hint, and the next push tries again; a branch that is no run branch is never pushed with a lease",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const ours = localRunIn(world, "alpha-7-builder-1");
		const theirs = localRunIn(world, "alpha-7-builder-2");
		const first = commitIn(world, ours.code, "hello.txt");
		const other = commitIn(world, theirs.code, "other.txt");
		assert.equal(pushAndRemember(ON_EVENTS, theirs.here()), other);
		const rejected = new RegExp(
			`^Error: git push failed \\(exit 1\\): To \\S+; ! \\[rejected\\] ${first} -> run/7 \\(stale info\\); error: failed to push some refs to '\\S+'$`,
		);
		assert.throws(() => pushAndRemember(ON_EVENTS, ours.here()), rejected);
		assert.equal(branchHead(world.bare, BRANCH), other);
		assert.deepEqual(knownOf(ours.here()), { pushed: ours.base, branchOnRemote: false, pushing: first });
		assert.equal(branchMovedOf(ON_EVENTS)(ours.here()), true);
		assert.throws(() => pushAndRemember(ON_EVENTS, ours.here()), rejected);
		assert.equal(branchHead(world.bare, BRANCH), other);
		const moved = commitIn(world, theirs.code, "more.txt");
		const lease = { branch: BRANCH, pushed: other, onRemote: false };
		assert.throws(() => pushWithALease(git, theirs.code, moved, lease), /\(stale info\)/);
		assert.equal(branchHead(world.bare, BRANCH), other, "a branch that must not exist yet is not overwritten either");
		for (const noRunBranch of ["main", "run/7/x", "feature/run/7", "run/x"]) {
			const known = { branch: noRunBranch, pushed: ours.base, onRemote: noRunBranch === "main" };
			assert.throws(
				() => pushWithALease(git, theirs.code, moved, known),
				new RegExp(`^Error: code pushes with a lease only a run branch, and ${noRunBranch} is none$`),
			);
			assert.equal(branchHead(world.bare, noRunBranch), noRunBranch === "main" ? ours.base : undefined);
		}
	},
);

test(
	"a push whose end code did not write is settled against the remote before the next push: the lease then expects the commit that arrived, and a commit that the run dropped since leaves the remote",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const { code, here, record } = localRunIn(world, "alpha-7-builder-1");
		const first = commitIn(world, code, "hello.txt");
		writeLocalRun(record, { ...here().facts, pushing: first });
		world.gitIn(code, "push", "-q", "origin", `${first}:refs/heads/${BRANCH}`);
		assert.equal(branchMovedOf(ON_EVENTS)(here()), true);
		assert.equal(pushAndRemember(ON_EVENTS, here()), first);
		assert.deepEqual(knownOf(here()), { pushed: first, branchOnRemote: true, pushing: undefined });
		const second = commitIn(world, code, "world.txt", "--amend");
		writeLocalRun(record, { ...here().facts, pushing: second });
		assert.equal(pushAndRemember(ON_EVENTS, here()), second, "a push that never reached the remote is made again");
		assert.equal(branchHead(world.bare, BRANCH), second);
		assert.deepEqual(knownOf(here()), { pushed: second, branchOnRemote: true, pushing: undefined });
		const third = commitIn(world, code, "more.txt");
		world.gitIn(code, "push", "-q", "origin", `${third}:refs/heads/${BRANCH}`);
		world.gitIn(code, "reset", "-q", "--hard", second);
		writeLocalRun(record, { ...here().facts, pushing: third });
		const moved = branchMovedOf(ON_EVENTS);
		assert.equal(
			moved(here()),
			true,
			"an open push is settled in the next tick, also when the head is the pushed commit",
		);
		assert.equal(pushAndRemember(ON_EVENTS, here()), undefined);
		assert.equal(branchHead(world.bare, BRANCH), second, "the commit that the run dropped leaves the remote");
		assert.deepEqual(knownOf(here()), { pushed: second, branchOnRemote: true, pushing: undefined });
		assert.equal(moved(here()), false);
	},
);

test(
	"a run of a reviewer pushes nothing and its branch never reads as moved, and a branch that cannot be read reads as moved so that the push says why",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const review = { pullRequest: 9, commit: "c" };
		const facts: LocalRunFacts = {
			...{ repository: "octo/alpha", issue: 7, run: "alpha-7-reviewer-1", attempt: 1, pid: 1, branch: BRANCH },
			...{
				defaultBranch: "main",
				base: "b",
				pushed: "b",
				branchOnRemote: true,
				started: 1,
				model: "m",
				sandbox: "none",
			},
		};
		const folder = createRunFolder(hostWorld().runsRoot, facts.run).folder;
		const local = { folder, facts, processAlive: true, hasResult: false, lastOutputAt: 1, notesGot: 0 };
		const ofTheReviewer = { ...local, facts: { ...facts, review } };
		assert.equal(branchMovedOf(ON_EVENTS)(ofTheReviewer), false);
		assert.equal(pushAndRemember(ON_EVENTS, ofTheReviewer), undefined);
		assert.equal(branchMovedOf(ON_EVENTS)(local), true);
		assert.throws(() => pushAndRemember(ON_EVENTS, local), /^Error: the head of the branch failed/);
	},
);

test("a failed push reports each line of Git on one line, the lines of the remote and the rejecting line with them, and of a long answer the last 12 lines", () => {
	const stderr = [
		"remote: error: GH006: Protected branch update failed for refs/heads/run/7.",
		"remote: error: Changes must be made through a pull request.",
		"To https://github.com/octo/alpha.git",
		" ! [remote rejected]   run/7 -> run/7 (protected branch hook declined)",
		"error: failed to push some refs to 'https://github.com/octo/alpha.git'",
		"",
	].join("\n");
	assert.equal(
		everyLineOfAFailedPush({ status: 1, stdout: "", stderr }),
		[
			"remote: error: GH006: Protected branch update failed for refs/heads/run/7.",
			"remote: error: Changes must be made through a pull request.",
			"To https://github.com/octo/alpha.git",
			"! [remote rejected] run/7 -> run/7 (protected branch hook declined)",
			"error: failed to push some refs to 'https://github.com/octo/alpha.git'",
		].join("; "),
	);
	const long = Array.from({ length: 15 }, (_, index) => `remote: line ${index + 1}`).join("\n");
	const said = everyLineOfAFailedPush({ status: 1, stdout: "", stderr: long });
	assert.ok(said.startsWith("(3 earlier lines left out); remote: line 4; "), said);
	assert.ok(said.endsWith("; remote: line 15"), said);
	assert.equal(everyLineOfAFailedPush({ status: 1, stdout: "", stderr: "\n" }), "no reason given");
});

test(
	"the push of a live run goes to the remote of its clone, also when a command names another configuration in .git/commondir",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const { code, here } = localRunIn(world, "alpha-7-builder-1");
		const commit = commitIn(world, code, "hello.txt");
		const elsewhere = join(world.base, "elsewhere");
		cpSync(join(code, ".git"), elsewhere, { recursive: true });
		world.gitIn(world.base, "config", "--file", join(elsewhere, "config"), "remote.origin.url", "/nowhere");
		writeFileSync(join(code, ".git", "commondir"), `${elsewhere}\n`);
		assert.equal(world.gitIn(code, "remote", "get-url", "origin"), "/nowhere");
		assert.equal(pushAndRemember(AT_A_RENEW, here()), commit);
		assert.equal(branchHead(world.bare, BRANCH), commit);
	},
);
