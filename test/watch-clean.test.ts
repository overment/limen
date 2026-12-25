import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { LOCAL_RUN_FILE, OVER_FILE } from "../extension/record.ts";
import { cleanup, KEEP_ENDED_MS } from "../host/cleanup.ts";
import { readRunsFolder } from "../host/machine.ts";
import { isOver, localRunText, readLocalRun, runFolderOf } from "../host/run-folder.ts";
import { runMarksOf } from "./fake-gh.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { TEST_THAT_STARTS_PROCESSES, until, WAIT_FOR_A_CHILD_PROCESS_MS } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchProcessTableInSandbox, watchWorld } from "./watch-world.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const settings = { repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL, limits: TIMES_LONGER_THAN_A_TEST };

function fixture() {
	watchProcessTableInSandbox();
	const root = tempFolderOfATest("limen-cleanup-");
	const lines: string[] = [];
	const cleaner = cleanup(root, "studio", (line) => lines.push(line));
	const ended = (issue: number, age = KEEP_ENDED_MS, pid?: number) => {
		const name = putRun(root, {
			repository: ALPHA,
			issue,
			started: NOW - age - DAY_MS,
			over: NOW - age,
			...(pid ? { pid } : {}),
		});
		return runFolderOf(root, name);
	};
	const sweep = async (now = NOW) => {
		cleaner.expire(readRunsFolder(root).runs, now);
		await cleaner.settled();
	};
	return { root, ended, sweep, lines };
}

test("seven days from the end, not the start; never expire an open, live or unresolved push", async () => {
	const { root, ended, sweep } = fixture();
	const live = ended(1, 15 * DAY_MS, process.pid);
	const pending = runFolderOf(root, putRun(root, { repository: ALPHA, issue: 2, started: NOW - 30 * DAY_MS }));
	const young = ended(3, KEEP_ENDED_MS - 1);
	const expired = ended(4);
	const pushing = ended(5);
	const facts = readLocalRun(pushing.record);
	assert.ok(facts);
	writeFileSync(join(pushing.record, LOCAL_RUN_FILE), localRunText({ ...facts, pushing: "a".repeat(40) }));
	await sweep();
	for (const folder of [live, pending, young, pushing]) {
		assert.ok(existsSync(folder.work));
	}
	assert.equal(existsSync(expired.root), false);
	await sweep(NOW + 1);
	assert.ok(existsSync(young.work));
	await sweep(NOW + 60 * 60 * 1000);
	assert.equal(existsSync(young.root), false);
});

test("the default watch clears hundreds of expired attempts with a live neighbour and leaves shared data alone", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(settings);
	const now = Date.now();
	const old = { repository: ALPHA, started: now - 10 * DAY_MS, over: now - 8 * DAY_MS };
	for (let issue = 1; issue <= 200; issue++) {
		const name = putRun(world.runsRoot, { ...old, issue }, issue % 2 ? "scoped" : "legacy");
		if (issue % 3 === 0) {
			rmSync(runFolderOf(world.runsRoot, name).work, { recursive: true });
		}
	}
	const live = putRun(world.runsRoot, { ...old, issue: 201, pid: process.pid });
	mkdirSync(join(world.runsRoot, ".shared", "cache"), { recursive: true });
	Object.assign(world.parts, {
		sleep: async () => {
			await until(
				() => readdirSync(world.runsRoot).every((name) => name.startsWith(".") || name === live),
				"expiry with another live engine",
				WAIT_FOR_A_CHILD_PROCESS_MS,
			);
			world.controller.abort();
		},
	});
	assert.equal(await world.watch(), 0);
	assert.deepEqual(
		readdirSync(world.runsRoot).filter((n) => !n.startsWith(".") || n.startsWith(".removing-")),
		[live],
		world.lines.join("\n"),
	);
	assert.ok(existsSync(join(world.runsRoot, ".shared", "cache")));
});

test("a malformed, mismatched or linked record never authorizes expiry", async () => {
	const { root, ended, sweep } = fixture();
	const held = ended(7);
	writeFileSync(join(held.record, ".retirement"), "");
	const wrong = ended(1);
	renameSync(wrong.root, join(root, "other-1-builder-1"));
	const broken = ended(2);
	writeFileSync(join(broken.record, OVER_FILE), "2026-01-01");
	const linked = ended(3);
	const outside = tempFolderOfATest("limen-outside-");
	renameSync(linked.record, join(outside, "record"));
	symlinkSync(join(outside, "record"), linked.record);
	const sharedMarker = ended(4);
	linkSync(join(sharedMarker.record, OVER_FILE), join(outside, "over"));
	const alias = join(outside, "alias");
	symlinkSync(root, alias);
	const old = ended(5);
	const viaLink = cleanup(alias, "studio", assert.fail);
	viaLink.expire(readRunsFolder(alias).runs, NOW);
	await viaLink.settled();
	assert.ok(existsSync(old.root));
	const inventory = readRunsFolder(root);
	const changed = ended(6);
	const queued = cleanup(root, "studio", () => undefined);
	queued.expire(inventory.runs, NOW);
	renameSync(old.root, join(outside, "original"));
	renameSync(changed.root, old.root);
	await queued.settled();
	await sweep();
	assert.equal(readdirSync(root).length, 6);
	assert.ok(existsSync(held.work));
	assert.ok(existsSync(join(outside, "original", "work")));
});

test(
	"a published continuation and an owner question do not need a pull request to clear clean work",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 10 });
		world.writeConfig(settings);
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: continue" });
		github.addIssue({ number: 8, labels: ["run:mac"], body: "Fake engine: ask-the-owner" });
		const folders = ["alpha-7-builder-1", "alpha-7-builder-2", "alpha-8-builder-1"].map((name) => world.folderOf(name));
		world.afterEachTick.push(() => {
			if (folders.every((folder) => isOver(folder.record))) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		assert.deepEqual(
			runMarksOf(github, 7).map((mark) => mark.outcome),
			["continue", "ready"],
		);
		assert.equal(runMarksOf(github, 8)[0]?.outcome, "blocked");
		for (const folder of folders) {
			assert.equal(existsSync(folder.work), false, world.lines.join("\n"));
			assert.ok(isOver(folder.record));
		}
	},
);

test("a failed publication keeps even a clean pushed checkout", TEST_THAT_STARTS_PROCESSES, async () => {
	const world = watchWorld([ALPHA], { realPauseMs: 10 });
	world.writeConfig(settings);
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: 7, labels: ["run:mac"] });
	github.failWhen = (argv) => (argv[0] === "pr" && argv[1] === "create" ? "permission denied" : undefined);
	const folder = world.folderOf("alpha-7-builder-1");
	world.afterEachTick.push(() => {
		if (isOver(folder.record)) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	assert.ok(runMarksOf(github, 7)[0]?.publicationFailed, world.lines.join("\n"));
	assert.ok(readLocalRun(folder.record)?.branchOnRemote);
	assert.ok(existsSync(folder.code));
});

for (const leftover of ["ignored", "dirty", "untracked", "stash", "unpushed", "other branch"]) {
	test(
		`the normal watch checks the actual checkout after publication: ${leftover}`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const world = watchWorld([ALPHA], { realPauseMs: 10 });
			world.writeConfig(settings);
			const github = world.githubOf(ALPHA);
			github.addIssue({ number: 7, labels: ["run:mac"] });
			const folder = world.folderOf("alpha-7-builder-1");
			const git = (...args: string[]) =>
				execFileSync("git", args, { cwd: folder.code, env: withoutLocalGitVariables() });
			const outside = tempFolderOfATest("limen-neighbour-");
			writeFileSync(join(outside, "keep"), "not scratch");
			let changed = false;
			world.afterEachTick.push(() => {
				if (isOver(folder.record)) {
					world.controller.abort();
					return;
				}
				if (changed || !runMarksOf(github, 7).length) {
					return;
				}
				changed = true;
				if (leftover === "ignored") {
					const deps = join(folder.code, "node_modules");
					mkdirSync(deps);
					writeFileSync(join(folder.code, ".git", "info", "exclude"), "node_modules/\n");
					symlinkSync(outside, join(deps, "link"));
					linkSync(join(outside, "keep"), join(deps, "hard"));
				} else if (leftover === "other branch") {
					git("branch", "private");
				} else if (leftover === "untracked") {
					writeFileSync(join(folder.code, "local"), "keep");
				} else {
					writeFileSync(join(folder.code, "hello.txt"), "never pushed");
					if (leftover === "stash") {
						git("stash", "push", "--quiet");
					}
					if (leftover === "unpushed") {
						git("commit", "--quiet", "-am", "local only");
					}
				}
			});
			assert.equal(await world.watch(), 0);
			assert.equal(changed, true);
			assert.equal(existsSync(folder.work), leftover !== "ignored", world.lines.join("\n"));
			assert.equal(readFileSync(join(outside, "keep"), "utf8"), "not scratch");
			assert.ok(isOver(folder.record));
		},
	);
}
