import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Answer, type Call, execOf } from "../host/exec.ts";
import { lockFileOfTheLocalCopy, lockLineOf } from "../host/lock-file.ts";
import { headOfBranch, pushWithALease } from "../host/push.ts";
import type { Sharing } from "../host/shared-objects.ts";
import { cloneOf, localCopyFolderOf, MOST_MS_OF_A_FULL_CLONE, prepareWorkspace } from "../host/workspace.ts";
import { branchHead } from "./fake-gh.ts";
import { hostWorld } from "./host-world.ts";
import { pushCommit } from "./project-repository.ts";
import { IDENTITY } from "./repository-templates.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const USER_OF_THE_COPY = join(import.meta.dirname, "local-copy-user.ts");
const A_PROCESS_THAT_DOES_NOT_EXIST = 2_147_483_646;
const SHORT_WAIT_FOR_THE_LOCK_MS = 120;
const sharing: Sharing = {
	whyNot: () => "this test shares nothing",
	take: () => assert.fail("this test shares nothing"),
};
const WHOLE = "with a whole copy of its objects, because this test shares nothing.";
type Refusal = (call: Call) => boolean;

function copyWorld(refuses: Refusal = () => false) {
	const world = hostWorld();
	const folder = localCopyFolderOf(join(world.base, "repositories"), "Octo/Alpha");
	const calls: string[][] = [];
	const lines: string[] = [];
	const refused: Answer = { status: 128, stdout: "", stderr: "fatal: the test refused this call\n" };
	const git = (call: Call) => {
		calls.push([...call.argv]);
		return refuses(call) ? refused : execOf("git")(call);
	};
	const localCopy = {
		folder,
		say: (line: string) => lines.push(line),
		mostWaitForTheLockMs: SHORT_WAIT_FOR_THE_LOCK_MS,
		sharing,
	};
	const source = { git, cloneUrl: world.bare, localCopy };
	const next = { clone: 0 };
	const clone = () => {
		next.clone += 1;
		const to = join(world.base, `clone-${next.clone}`);
		cloneOf(source, [], to);
		return to;
	};
	const verbs = () =>
		calls.splice(0).map((argv) => argv.filter((word) => /^(clone|fetch|--bare|--reference)$/.test(word)));
	return { world, folder, calls, lines, source, clone, verbs };
}

test(
	"each clone names a limit of 180 seconds, and the fetch into the local copy names none, so it gets the limit of the runner",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const limits: string[] = [];
		const git = (call: Call) => {
			const verb = call.argv.find((word) => word === "clone" || word === "fetch") ?? "another call";
			limits.push(`${verb}${call.argv.includes("--bare") ? " --bare" : ""}: ${call.timeoutMs ?? "no limit named"}`);
			return execOf("git")(call);
		};
		const folder = localCopyFolderOf(join(world.base, "repositories"), "Octo/Alpha");
		const localCopy = { folder, say: () => undefined, sharing };
		assert.equal(MOST_MS_OF_A_FULL_CLONE, 180_000);
		cloneOf({ git, cloneUrl: world.bare, localCopy: undefined }, [], join(world.base, "with-no-copy"));
		cloneOf({ git, cloneUrl: world.bare, localCopy }, [], join(world.base, "first-use"));
		cloneOf({ git, cloneUrl: world.bare, localCopy }, [], join(world.base, "second-use"));
		assert.deepEqual(limits, [
			"clone: 180000",
			"clone --bare: 180000",
			"clone: 180000",
			"fetch: no limit named",
			"clone: 180000",
		]);
	},
);

const WITH_THE_COPY = ["clone", "--reference"];
const BUILD = ["clone", "--bare"];

test(
	"the first use builds the local copy with one bare clone, and the clone takes its objects from the copy, keeps no link to it and has the remote of the project",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, folder, calls, lines, clone, verbs } = copyWorld();
		assert.equal(folder, join(world.base, "repositories", "octo", "alpha.git"));
		const to = clone();
		assert.deepEqual(calls, [
			["clone", "--quiet", "--bare", world.bare, `${folder}.new`],
			["clone", "--quiet", "--reference", folder, "--dissociate", world.bare, to],
		]);
		assert.deepEqual(verbs(), [BUILD, WITH_THE_COPY]);
		assert.deepEqual(lines, [
			`The local copy ${folder} gave the project to ${to} after a build of the copy with git clone --bare, ${WHOLE}`,
		]);
		assert.equal(world.gitIn(folder, "rev-parse", "--is-bare-repository"), "true");
		assert.equal(world.gitIn(folder, "rev-parse", "main"), world.gitIn(world.bare, "rev-parse", "main"));
		assert.equal(existsSync(join(to, ".git", "objects", "info", "alternates")), false);
		assert.equal(world.gitIn(to, "remote", "get-url", "origin"), world.bare);
		assert.equal(existsSync(`${folder}.new`), false);
		assert.equal(existsSync(lockFileOfTheLocalCopy(folder)), false, "the lock is free after the use");
	},
);

test(
	"the second use only fetches: no clone reads the whole project again, a new commit and a new branch reach the copy, and a branch that the remote lost leaves it",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, folder, calls, lines, clone, verbs } = copyWorld();
		pushCommit(world.bare, { "old.txt": "old\n" }, "run/1");
		clone();
		calls.length = 0;
		lines.length = 0;
		const main = pushCommit(world.bare, { "new.txt": "new\n" });
		const branch = pushCommit(world.bare, { "more.txt": "more\n" }, "run/7");
		world.gitIn(world.bare, "update-ref", "-d", "refs/heads/run/1");
		const to = clone();
		assert.deepEqual(calls[0], [
			"-c",
			"gc.autoDetach=false",
			"fetch",
			"--quiet",
			"--prune",
			world.bare,
			"+refs/heads/*:refs/heads/*",
		]);
		assert.deepEqual(verbs(), [["fetch"], WITH_THE_COPY]);
		assert.deepEqual(lines, [`The local copy ${folder} gave the project to ${to} after git fetch, ${WHOLE}`]);
		assert.equal(world.gitIn(folder, "rev-parse", "main"), main);
		assert.equal(world.gitIn(folder, "rev-parse", "run/7"), branch);
		assert.equal(world.gitIn(folder, "for-each-ref", "refs/heads/run/1"), "");
		assert.equal(world.gitIn(to, "rev-parse", "HEAD"), main);
	},
);

test(
	"a broken copy is built again one time: a copy that Git cannot fetch into, and a copy that fetches and then gives no clone",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const noGitFolder = copyWorld();
		noGitFolder.clone();
		rmSync(join(noGitFolder.folder, "HEAD"));
		rmSync(join(noGitFolder.folder, "objects"), { recursive: true });
		noGitFolder.verbs();
		noGitFolder.lines.length = 0;
		const to = noGitFolder.clone();
		assert.deepEqual(noGitFolder.verbs(), [["fetch"], BUILD, WITH_THE_COPY]);
		assert.match(noGitFolder.lines[0] ?? "", / did not give the project to .*: git fetch failed \(exit 128\): fatal: /);
		assert.match(
			noGitFolder.lines[1] ?? "",
			/ gave the project to .* after a build of the copy with git clone --bare, with a whole copy/,
		);
		assert.equal(noGitFolder.lines.length, 2);
		assert.equal(noGitFolder.world.gitIn(noGitFolder.folder, "fsck", "--no-dangling"), "");
		assert.equal(
			noGitFolder.world.gitIn(to, "rev-parse", "HEAD"),
			noGitFolder.world.gitIn(to, "rev-parse", "origin/main"),
		);

		const seen = { clonesWithTheCopy: 0 };
		const firstCloneWithTheCopyAfterAFetch: Refusal = ({ argv }) => {
			seen.clonesWithTheCopy += argv.includes("--reference") ? 1 : 0;
			return argv.includes("--reference") && seen.clonesWithTheCopy === 2;
		};
		const givesNoClone = copyWorld(firstCloneWithTheCopyAfterAFetch);
		givesNoClone.clone();
		givesNoClone.verbs();
		givesNoClone.clone();
		assert.deepEqual(givesNoClone.verbs(), [["fetch"], WITH_THE_COPY, BUILD, WITH_THE_COPY]);
		assert.match(givesNoClone.lines[1] ?? "", /: git clone failed \(exit 128\): fatal: the test refused this call$/);
		givesNoClone.clone();
		assert.deepEqual(givesNoClone.verbs(), [["fetch"], WITH_THE_COPY], "the copy that was built again is the copy");
	},
);

test(
	"a copy that cannot be built again is left out: Git clones the whole project, the log says why, and the old copy stays for the next use",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const noCopyWorks: Refusal = ({ argv }) => argv.includes("fetch") || argv.includes("--bare");
		const { world, folder, lines, clone, verbs, source } = copyWorld(noCopyWorks);
		mkdirSync(folder, { recursive: true });
		writeFileSync(join(folder, "kept"), "of the old copy\n");
		const to = clone();
		assert.deepEqual(verbs(), [["fetch"], BUILD, ["clone"]]);
		assert.deepEqual(lines, [
			`The local copy ${folder} did not give the project to ${to}: git fetch failed (exit 128): fatal: the test refused this call`,
			`The local copy ${folder} did not give the project to ${to}: git clone --bare failed (exit 128): fatal: the test refused this call`,
			`Git clones the whole project from ${world.bare} to ${to}, with no local copy.`,
		]);
		assert.equal(world.gitIn(to, "rev-parse", "HEAD"), world.gitIn(world.bare, "rev-parse", "main"));
		assert.equal(existsSync(join(folder, "kept")), true);
		assert.equal(existsSync(lockFileOfTheLocalCopy(folder)), false);
		const noRemote = { ...source, git: execOf("git"), cloneUrl: join(world.base, "missing.git") };
		assert.throws(() => cloneOf(noRemote, [], join(world.base, "never")), /^Error: git clone failed \(exit 128\)/);
	},
);

test(
	"the lock of the copy: a use waits for a live holder and then clones the whole project with the reason, and takes over the lock of a dead process",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, folder, lines, clone, verbs } = copyWorld();
		const lock = lockFileOfTheLocalCopy(folder);
		mkdirSync(join(folder, ".."), { recursive: true });
		writeFileSync(lock, lockLineOf(process.ppid));
		const to = clone();
		assert.deepEqual(verbs(), [["clone"]]);
		const waited = `process ${process.ppid} held its lock ${lock} for more than ${SHORT_WAIT_FOR_THE_LOCK_MS / 1000} s`;
		assert.deepEqual(lines.splice(0), [
			`The local copy ${folder} did not give the project to ${to}: ${waited}`,
			`Git clones the whole project from ${world.bare} to ${to}, with no local copy.`,
		]);
		assert.equal(existsSync(folder), false);
		assert.equal(existsSync(lock), true, "the lock of the other process stays");
		writeFileSync(lock, `${A_PROCESS_THAT_DOES_NOT_EXIST}\n`);
		clone();
		assert.deepEqual(verbs(), [BUILD, WITH_THE_COPY]);
		assert.equal(existsSync(lock), false);
	},
);

test(
	"a clone that Git keeps after an error, as after a checkout that fails, got its objects: the copy is not built again, no whole clone starts, and the error is the error of the place",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const world = hostWorld();
		const folder = join(world.base, "repositories", "octo", "alpha.git");
		const verbs: string[] = [];
		const lines: string[] = [];
		const checkoutFails = (call: Call): Answer => {
			const answer = execOf("git")(call);
			verbs.push(call.argv.includes("--bare") ? "build" : "clone");
			const withTheCopy = call.argv.includes("--reference");
			return withTheCopy ? { status: 128, stdout: "", stderr: "fatal: unable to checkout working tree\n" } : answer;
		};
		const source = {
			git: checkoutFails,
			cloneUrl: world.bare,
			localCopy: { folder, say: (line: string) => lines.push(line), sharing },
		};
		assert.throws(
			() => cloneOf(source, [], join(world.base, "code")),
			/^Error: git clone failed \(exit 128\): fatal: unable to checkout working tree$/,
		);
		assert.deepEqual(verbs, ["build", "clone"]);
		assert.deepEqual(lines, []);
		assert.equal(existsSync(lockFileOfTheLocalCopy(folder)), false, "the lock is free after the error");
	},
);

test(
	"a switch that would overwrite a file stops without discarding it or retrying the clone",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, folder, source, verbs } = copyWorld(({ argv, cwd }) => {
			if (argv[0] === "switch" && cwd) {
				writeFileSync(join(cwd, "README.md"), "keep this\n");
			}
			return false;
		});
		const code = join(world.base, "code");
		assert.throws(() => prepareWorkspace(source, code, "run/7"), /git switch failed/);
		assert.equal(readFileSync(join(code, "README.md"), "utf8"), "keep this\n");
		assert.deepEqual(
			verbs().filter((argv) => argv.includes("clone")),
			[BUILD, WITH_THE_COPY],
		);
		assert.equal(existsSync(lockFileOfTheLocalCopy(folder)), false);
	},
);

const endOf = (child: ReturnType<typeof spawn>) =>
	new Promise<{ code: number | null; output: string }>((resolve) => {
		const output: string[] = [];
		child.stdout?.on("data", (chunk) => output.push(String(chunk)));
		child.stderr?.on("data", (chunk) => output.push(String(chunk)));
		child.on("close", (code) => resolve({ code, output: output.join("") }));
	});

test(
	"two processes that use the copy at the same time: one builds it, the other waits and fetches, and the copy and both clones are whole",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, folder } = copyWorld();
		const targets = [join(world.base, "first"), join(world.base, "second")];
		const ends = await Promise.all(
			targets.map((to) => endOf(spawn(process.execPath, [USER_OF_THE_COPY, world.bare, folder, to]))),
		);
		assert.deepEqual(
			ends.map((end) => end.code),
			[0, 0],
			ends.map((end) => end.output).join("\n"),
		);
		const said = ends.flatMap((end) => end.output.split("\n").filter((line) => line.startsWith("The local copy")));
		assert.deepEqual(said.map((line) => line.replace(/^.* after (.*?), with .*$/, "$1")).sort(), [
			"a build of the copy with git clone --bare",
			"git fetch",
		]);
		assert.equal(world.gitIn(folder, "fsck", "--no-dangling"), "");
		for (const to of targets) {
			assert.equal(world.gitIn(to, "fsck", "--no-dangling"), "");
			assert.equal(world.gitIn(to, "rev-parse", "HEAD"), world.gitIn(world.bare, "rev-parse", "main"));
		}
		assert.equal(existsSync(lockFileOfTheLocalCopy(folder)), false);
	},
);

test(
	"a workspace from the local copy has the options of the clone, checks out the run branch of the remote, and its branch is pushed to the remote, not to the copy",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { world, folder, source, verbs } = copyWorld();
		const earlier = pushCommit(world.bare, { "earlier.txt": "earlier\n" }, "run/7");
		const code = join(world.base, "code");
		const identity = { name: "limen-builder[bot]", email: "1+limen-builder[bot]@users.noreply.github.com" };
		const workspace = prepareWorkspace(source, code, "run/7", identity);
		assert.deepEqual(verbs().slice(0, 2), [BUILD, WITH_THE_COPY]);
		assert.deepEqual(
			[workspace.branchExisted, workspace.head, workspace.base],
			[true, earlier, world.gitIn(world.bare, "rev-parse", "main")],
		);
		assert.equal(world.gitIn(code, "config", "--local", "user.name"), identity.name);
		assert.equal(world.gitIn(code, "config", "--local", "commit.gpgsign"), "false");
		writeFileSync(join(code, "work.txt"), "work\n");
		world.gitIn(code, "add", "work.txt");
		world.gitIn(code, ...IDENTITY, "commit", "-q", "-m", "Work of the run");
		const head = headOfBranch(source.git, code, "run/7");
		pushWithALease(source.git, code, head, { branch: "run/7", pushed: workspace.head, onRemote: true });
		assert.equal(branchHead(world.bare, "run/7"), head);
		assert.equal(world.gitIn(folder, "rev-parse", "run/7"), earlier, "the copy moves only at a fetch");
	},
);
