import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fetchedBasesIn } from "../extension/guide-boundary.ts";
import { type Call, execOf, timeOutOf } from "../host/exec.ts";
import type { LocalRunHere } from "../host/machine.ts";
import {
	lineOfTheNewestBase,
	MOST_MS_FOR_THE_BASES_OF_A_TICK,
	offerTheNewestBase,
	TRY_AGAIN_AFTER_A_FAILURE_MS,
} from "../host/newest-base.ts";
import { createRunFolder, type LocalRunFacts } from "../host/run-folder.ts";
import { localCopyFolderOf, prepareWorkspace } from "../host/workspace.ts";
import { branchHead } from "./fake-gh.ts";
import { hostWorld } from "./host-world.ts";
import { commitFiles, gitIn } from "./project-repository.ts";
import { IDENTITY } from "./repository-templates.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const BRANCH = "run/7";
const FETCHES = (call: Call) => call.argv.includes("fetch");

function baseWorld(targetBranch?: string) {
	const world = hostWorld();
	const { bare, runsRoot, base } = world;
	const branch = targetBranch ?? "main";
	if (targetBranch) {
		gitIn(bare, "branch", targetBranch, "main");
	}
	const person = join(base, "person");
	gitIn(base, "clone", "-q", "--branch", branch, bare, person);
	const push = (file: string) => {
		const commit = commitFiles(person, { [file]: `${file}\n` });
		gitIn(person, "push", "-qf", "origin", branch);
		return commit;
	};
	const calls: Call[] = [];
	const clock = { now: 1000 };
	const network = { fails: false, hangs: false };
	const git = (call: Call) => {
		calls.push(call);
		if (network.hangs && FETCHES(call)) {
			throw timeOutOf("git", call.argv, call.timeoutMs ?? 0);
		}
		const refused = network.fails && FETCHES(call);
		return refused ? { status: 128, stdout: "", stderr: "fatal: no route\n" } : execOf("git")(call);
	};
	const localCopy = { folder: localCopyFolderOf(join(runsRoot, ".repositories"), "octo/alpha"), say: () => undefined };
	const timeForBases = { leftMs: MOST_MS_FOR_THE_BASES_OF_A_TICK };
	const host = { git, cloneUrl: bare, localCopy, baseFailures: new Map(), timeForBases, now: () => clock.now };
	const start = (run: string, more: Partial<LocalRunFacts> = {}): LocalRunHere => {
		const { folder } = createRunFolder(runsRoot, run);
		const workspace = prepareWorkspace({ ...host, targetBranch }, folder.code, BRANCH);
		const facts: LocalRunFacts = {
			...{ repository: "octo/alpha", issue: 7, run, attempt: 1, pid: process.pid, branch: BRANCH },
			...{ defaultBranch: branch, base: workspace.base, pushed: workspace.head, branchOnRemote: false },
			...{ started: 1, model: "m", sandbox: "none" },
			...more,
		};
		calls.splice(0);
		return { folder, facts, processAlive: true, hasResult: false, lastOutputAt: 1, notesGot: 0 };
	};
	const offer = (local: LocalRunHere, commit = branchHead(bare, branch) ?? "") =>
		offerTheNewestBase(host, { branch, commit }, local);
	const take = ({ folder }: LocalRunHere) => {
		const line = lineOfTheNewestBase({ defaultBranch: branch, folders: [folder.code] });
		const [, command = ""] = /`(git fetch .+?)`/.exec(line) ?? [];
		execFileSync("/bin/bash", ["-c", command], { cwd: folder.code, stdio: "pipe" });
		return gitIn(folder.code, "rev-parse", `refs/remotes/origin/${branch}`);
	};
	return { host, calls, clock, network, person, push, start, offer, take };
}

const holds = (commit: string, branch = "main") => `its base.bundle holds ${branch} at ${commit.slice(0, 7)}`;
const bundleOf = ({ folder }: LocalRunHere) => join(folder.work, "base.bundle");
const everyFileIn = (folder: string) =>
	readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => join(entry.parentPath, entry.name))
		.map((path) => [path, readFileSync(path).toString("base64")]);

test(
	"when the base moved, a bundle beside the checkout holds it, and the command of the first message takes it, also after a bundle that the run missed; the host starts no Git in the clone and writes nothing there",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { push, start, offer, take, calls } = baseWorld();
		const local = start("alpha-7-builder-1");
		const { code, record } = local.folder;
		assert.equal(offer(local), "");
		assert.equal(calls.length, 0, "a base that did not move starts no program");
		assert.equal(existsSync(bundleOf(local)), false);
		const before = everyFileIn(code);
		const first = push("one.txt");
		assert.equal(offer(local), holds(first));
		const second = push("two.txt");
		assert.equal(offer(local), holds(second));
		assert.deepEqual(everyFileIn(code), before);
		const places = calls.flatMap((call) => [call.cwd ?? "", ...call.argv, ...Object.values(call.environment ?? {})]);
		assert.ok(places.every((place) => !place.startsWith(code)));
		assert.deepEqual(fetchedBasesIn(record), [first, second]);
		assert.ok(readFileSync(bundleOf(local), "latin1").includes(`\n-${local.facts.base} `), "it starts at that base");
		calls.splice(0);
		assert.equal(offer(local), "");
		assert.equal(calls.length, 0, "a bundle that holds the newest base starts no program");
		assert.equal(take(local), second);
		gitIn(code, ...IDENTITY, "merge", "-q", "--no-edit", "origin/main");
		assert.equal(readFileSync(join(code, "one.txt"), "utf8"), "one.txt\n");
	},
);

test(
	"two runs of one repository share one fetch, and a reviewer and a poll of another branch get no bundle",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { host, push, start, offer, take, calls } = baseWorld();
		const locals = [start("alpha-7-builder-1"), start("alpha-8-builder-1")];
		const reviewer = start("alpha-9-reviewer-1", { review: { pullRequest: 9, commit: "c" } });
		const newest = push("one.txt");
		assert.equal(offer(reviewer), "");
		assert.equal(offerTheNewestBase(host, { branch: "next", commit: newest }, reviewer), "");
		assert.equal(offerTheNewestBase(host, undefined, reviewer), "");
		assert.deepEqual([calls.length, existsSync(bundleOf(reviewer))], [0, false]);
		for (const local of locals) {
			assert.equal(offer(local), holds(newest));
			assert.equal(take(local), newest);
		}
		assert.equal(calls.filter(FETCHES).length, 1);
	},
);

test(
	"a fetch that fails is said once for all runs of the repository and waits five minutes, and no memory of it names a run",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { host, push, start, offer, calls, network, clock } = baseWorld();
		const [local, other] = [start("alpha-7-builder-1"), start("alpha-8-builder-1")];
		const newest = push("one.txt");
		network.fails = true;
		assert.equal(offer(local), "no bundle of the newest main: git fetch failed (exit 128): fatal: no route");
		assert.deepEqual([offer(local), offer(other)], ["", ""]);
		assert.equal(calls.filter(FETCHES).length, 1);
		clock.now += TRY_AGAIN_AFTER_A_FAILURE_MS;
		assert.equal(offer(local), "", "the same reason is not said again");
		assert.equal(calls.filter(FETCHES).length, 2);
		assert.deepEqual([...host.baseFailures.keys()], ["main"]);
		assert.deepEqual([fetchedBasesIn(local.folder.record), existsSync(bundleOf(local))], [[], false]);
		network.fails = false;
		network.hangs = true;
		for (const said of ["no bundle of the newest main: Git did not end in time", ""]) {
			clock.now += TRY_AGAIN_AFTER_A_FAILURE_MS;
			assert.equal(offer(local), said, "each try has another limit, and the reason is still said once");
		}
		network.hangs = false;
		clock.now += TRY_AGAIN_AFTER_A_FAILURE_MS;
		assert.deepEqual([offer(local), offer(other)], [holds(newest), holds(newest)]);
		assert.equal(host.baseFailures.size, 0);
	},
);

test(
	"each Git call gets only the time that is left for the bases of the tick, and with too little left nothing starts and nothing counts as a failure",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { host, push, start, offer, calls } = baseWorld();
		const local = start("alpha-7-builder-1");
		const newest = push("one.txt");
		assert.equal(MOST_MS_FOR_THE_BASES_OF_A_TICK, 15_000);
		host.timeForBases.leftMs = 4999;
		assert.equal(offer(local), "");
		assert.deepEqual([calls.length, host.baseFailures.size], [0, 0]);
		host.timeForBases.leftMs = 9000;
		assert.equal(offer(local), holds(newest));
		const limits = calls.map((call) => call.timeoutMs ?? Number.POSITIVE_INFINITY);
		assert.ok(limits.every((limit, index) => limit <= (limits[index - 1] ?? 9000)));
		assert.ok(host.timeForBases.leftMs < 9000);
	},
);

test(
	"a run with a separate target branch gets that branch, also one with a slash in its name, and a base that was rewritten on GitHub reaches the clone too",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const { person, push, start, offer, take } = baseWorld("release/next");
		const local = start("alpha-7-builder-1");
		const first = push("one.txt");
		assert.equal(offer(local), holds(first, "release/next"));
		assert.equal(take(local), first);
		gitIn(person, "reset", "-q", "--hard", local.facts.base);
		const rewritten = push("two.txt");
		assert.equal(offer(local), holds(rewritten, "release/next"));
		assert.equal(take(local), rewritten);
	},
);
