import assert from "node:assert/strict";
import { test } from "node:test";
import type { Exec } from "../host/exec.ts";
import { commandWorld } from "./command-world.ts";
import { branchHead, runMarksOf } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const REFUSED_BY_THE_REMOTE = "! [remote rejected] run/7 -> run/7 (the remote is read-only)";
const HELD = "publish failed: issue #7 closed, stopped or already holds the end of alpha-7-builder-1";

type LateChange = "stop" | "close";

function runWhosePushEndsAsTheOwnerActs(pushIsRefused: boolean, act: () => void) {
	const { world, parts, run, lines, onLine } = commandWorld();
	const { github, bare } = world;
	const pushes: string[] = [];
	const git: Exec = (call) => {
		if (!call.argv.at(-1)?.endsWith(":refs/heads/run/7")) {
			return parts.git(call);
		}
		const isTheFirst = pushes.push(call.argv.at(-1) ?? "") === 1;
		const answer =
			isTheFirst && pushIsRefused ? { status: 1, stdout: "", stderr: REFUSED_BY_THE_REMOTE } : parts.git(call);
		if (isTheFirst) {
			act();
		}
		return answer;
	};
	const issue = () => {
		const found = github.issues.get(7);
		assert.ok(found);
		return found;
	};
	return {
		github,
		lines,
		onLine,
		pushes,
		issue,
		change: (what: LateChange) =>
			Object.assign(issue(), what === "stop" ? { labels: ["run:mac", "stop"] } : { state: "closed" }),
		undo: () => Object.assign(issue(), { labels: ["run:mac"], state: "open" }),
		creates: () => github.calls.filter(({ argv }) => argv[0] === "pr" && argv[1] === "create").length,
		commentsOnTheIssue: () => github.comments.filter((comment) => comment.issue === 7).map(({ body }) => body),
		marks: () => runMarksOf(github, 7).map((mark) => `${mark.run} ${mark.outcome}`),
		head: () => branchHead(bare, "run/7"),
		isAncestorOfTheBranch: (commit: string) => world.gitIn(bare, "merge-base", commit, "run/7") === commit,
		lock: () => lockIn(bare, 7),
		run: (more: Parameters<typeof run>[0] = {}) => run({ git, ...more }),
	};
}

type LateWorld = ReturnType<typeof runWhosePushEndsAsTheOwnerActs>;

function lateWorld(what: LateChange, pushIsRefused = false): LateWorld {
	const late: LateWorld = runWhosePushEndsAsTheOwnerActs(pushIsRefused, () => late.change(what));
	return late;
}

for (const what of ["stop", "close"] as const) {
	test(
		`a ${what} after the push of the branch holds back the first pull request: the run ends stopped and its commit stays on the branch; when the owner takes the ${what} back, the next run goes on from that commit and opens one pull request`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const late = lateWorld(what);
			assert.equal(await late.run(), 0);
			const said = late.lines.join("\n");
			assert.ok(said.includes(HELD), said);
			assert.equal(late.creates(), 0, said);
			assert.deepEqual(late.marks(), ["alpha-7-builder-1 stopped"]);
			assert.equal(late.commentsOnTheIssue().length, 1);
			assert.ok(!late.issue().labels.includes("needs-owner"));
			assert.equal(late.lock(), undefined);
			const held = late.head();
			assert.ok(held, "the work is on the branch");

			late.undo();
			assert.equal(await late.run(), 0);
			assert.deepEqual(late.marks(), ["alpha-7-builder-1 stopped", "alpha-7-builder-2 ready"]);
			assert.equal(late.creates(), 1);
			assert.equal(late.github.pullRequests.length, 1);
			assert.equal(late.github.pullRequests[0]?.comments.length, 1);
			assert.equal(late.commentsOnTheIssue().length, 2);
			assert.notEqual(late.head(), held);
			assert.ok(late.isAncestorOfTheBranch(held));
		},
	);

	test(
		`a ${what} after a refused push holds back the question about that push: the run ends stopped, and nobody is asked`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const late = lateWorld(what, true);
			assert.equal(await late.run(), 0);
			const said = late.lines.join("\n");
			assert.ok(said.includes(HELD), said);
			assert.deepEqual(late.marks(), ["alpha-7-builder-1 stopped"]);
			const comments = late.commentsOnTheIssue();
			assert.equal(comments.length, 1);
			assert.ok(!comments[0]?.includes(REFUSED_BY_THE_REMOTE), comments[0]);
			assert.ok(!late.issue().labels.includes("needs-owner"));
			assert.equal(late.creates(), 0);

			late.undo();
			assert.equal(await late.run(), 0);
			assert.deepEqual(late.marks(), ["alpha-7-builder-1 stopped", "alpha-7-builder-2 ready"]);
			assert.equal(late.github.pullRequests.length, 1);
		},
	);
}

for (const pushIsRefused of [false, true]) {
	const push = pushIsRefused ? "refused" : "accepted";
	test(
		`a stop that the owner takes back before the next tick lets the same run publish once (first push ${push})`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const late = lateWorld("stop", pushIsRefused);
			late.onLine.push((line) => {
				if (line.startsWith(HELD)) {
					late.undo();
				}
			});
			assert.equal(await late.run(), 0);
			const said = late.lines.join("\n");
			assert.ok(said.includes(HELD), said);
			assert.deepEqual(late.marks(), ["alpha-7-builder-1 ready"], said);
			assert.equal(late.pushes.length, pushIsRefused ? 2 : 1);
			assert.equal(late.creates(), 1);
			assert.equal(late.github.pullRequests[0]?.comments.length, 1);
			assert.equal(late.commentsOnTheIssue().length, 1);
			assert.deepEqual(late.issue().labels, ["run:mac"]);
			assert.equal(late.lock(), undefined);
		},
	);
}

test(
	"a failed read of the issue after the push asks nobody: the next tick reads it again and opens the pull request",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		let readsToFail = 0;
		const late = runWhosePushEndsAsTheOwnerActs(false, () => {
			readsToFail = 1;
		});
		late.github.failWhen = (argv) => {
			if (readsToFail === 0 || !argv.at(-1)?.endsWith("/issues/7")) {
				return undefined;
			}
			readsToFail -= 1;
			return "HTTP 502 from the fake";
		};
		assert.equal(await late.run(), 0);
		const said = late.lines.join("\n");
		assert.ok(said.includes("publish failed: the issue read failed (exit 1): HTTP 502 from the fake"), said);
		assert.deepEqual(late.marks(), ["alpha-7-builder-1 ready"], said);
		assert.equal(late.creates(), 1);
		assert.equal(late.commentsOnTheIssue().length, 1);
		assert.deepEqual(late.issue().labels, ["run:mac"]);
	},
);
