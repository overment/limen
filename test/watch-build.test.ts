import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildOfTheCopy, cleanCommitOfTheCopy } from "../host/build.ts";
import { execOf, succeeded } from "../host/exec.ts";
import { bootTimeMs, lockLineOf, sameBoot, WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { drainFileIn } from "../host/machine.ts";
import { watchCommand } from "../host/watch.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, watchWorld } from "./watch-world.ts";

const git = execOf("git");
const commit = "b0b0b0b0".repeat(5);

function idleWatch() {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA] });
	mkdirSync(world.runsRoot, { recursive: true });
	const lock = join(world.runsRoot, WATCH_LOCK_FILE);
	const receipt = join(world.runsRoot, ".watch-build.json");
	return { ...world, lock, receipt };
}

function installation() {
	const world = idleWatch();
	const folder = tempFolderOfATest("limen-install-");
	const run = (...argv: string[]) => succeeded(git({ cwd: folder, argv }), "git").trim();
	run("clone", "-q", world.repositories[0]?.bare ?? "", ".");
	return { ...world, folder, run };
}

test("an idle watch reports its startup commit and exact lock, even after HEAD moves and another watch tries", async () => {
	const world = installation();
	const { lock, receipt, run, folder } = world;
	const initial = run("rev-parse", "HEAD");
	const short = run("rev-parse", "--short", "HEAD");
	const parts = {
		...world.parts,
		get build() {
			return buildOfTheCopy(git, folder);
		},
		get fullBuild() {
			return cleanCommitOfTheCopy(git, folder);
		},
	};
	assert.equal(parts.build, short);
	writeFileSync(lock, `${process.pid} ${bootTimeMs() - 86_400_000}\n`);
	writeFileSync(receipt, "stale");
	const beside: Promise<number>[] = [];
	world.afterEachTick.push(({ number }) => {
		const [pid, boot] = readFileSync(lock, "utf8").trim().split(" ").map(Number);
		assert.equal(pid, process.pid);
		assert.ok(boot && sameBoot(boot));
		const info = lstatSync(receipt);
		assert.ok(info.isFile() && info.size <= 128);
		assert.equal(info.mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(readFileSync(receipt, "utf8")), { pid, bootTimeMs: boot, commit: initial });
		if (number === 1) {
			run("update-ref", "-d", "HEAD");
			assert.equal(parts.fullBuild, undefined);
			beside.push(watchCommand([], { ...world.parts, fullBuild: commit }, AbortSignal.abort()));
			beside.push(watchCommand([], world.parts, AbortSignal.abort()));
			return;
		}
		world.controller.abort();
	});
	assert.equal(await watchCommand([], parts, world.controller.signal), 0);
	assert.deepEqual(await Promise.all(beside), [0, 0]);
	assert.equal(existsSync(receipt), false);
	assert.equal(existsSync(lock), false);
});

test("the watch clears stale evidence but cannot confirm startup before handling its drain", async () => {
	const world = idleWatch();
	const drain = drainFileIn(world.runsRoot);
	writeFileSync(world.receipt, JSON.stringify({ pid: process.pid, bootTimeMs: bootTimeMs(), commit }));
	writeFileSync(drain, "");
	let handled = false;
	const print = (line: string) => {
		if (!handled) {
			assert.ok(!existsSync(world.receipt));
		}
		if (line.includes("ends its drain, because")) {
			handled = true;
		}
	};
	world.afterEachTick.push(() => {
		assert.ok(handled);
		assert.equal(JSON.parse(readFileSync(world.receipt, "utf8")).commit, commit);
		world.controller.abort();
	});
	assert.equal(await watchCommand([], { ...world.parts, fullBuild: commit, print }, world.controller.signal), 0);
	assert.ok(handled);
});

test("a missing or uncertain build clears stale evidence before the first tick without refusing startup", async () => {
	const { parts, receipt, lock } = idleWatch();
	for (const fullBuild of [undefined, "unknown", commit.toUpperCase(), "0".repeat(40), commit.slice(0, 7)]) {
		writeFileSync(receipt, JSON.stringify({ pid: process.pid, bootTimeMs: bootTimeMs(), commit }));
		let started = false;
		const print = () => {
			started = true;
			assert.ok(existsSync(lock));
			assert.ok(!existsSync(receipt));
		};
		assert.equal(await watchCommand([], { ...parts, fullBuild, print }, AbortSignal.abort()), 0);
		assert.ok(started);
	}
});

test("a former holder removes neither a successor's lock nor its receipt", async () => {
	const world = idleWatch();
	const successor = lockLineOf(process.ppid);
	world.afterEachTick.push(() => {
		writeFileSync(world.lock, successor);
		writeFileSync(world.receipt, "successor");
		world.controller.abort();
	});
	assert.equal(await watchCommand([], { ...world.parts, fullBuild: commit }, world.controller.signal), 0);
	assert.equal(readFileSync(world.lock, "utf8"), successor);
	assert.equal(readFileSync(world.receipt, "utf8"), "successor");
});

test("only the clean installation itself supplies a full build, independently of the short mark", () => {
	const { run, folder } = installation();
	const short = run("rev-parse", "--short", "HEAD");
	const nested = join(folder, "nested");
	mkdirSync(nested);
	assert.equal(cleanCommitOfTheCopy(git, nested), undefined);
	const extra = join(folder, "extra");
	run("config", "status.showUntrackedFiles", "no");
	writeFileSync(extra, "not tracked");
	assert.equal(cleanCommitOfTheCopy(git, folder), undefined);
	rmSync(extra);
	writeFileSync(join(folder, "README.md"), "changed");
	assert.equal(cleanCommitOfTheCopy(git, folder), undefined);
	run("add", "README.md");
	assert.equal(cleanCommitOfTheCopy(git, folder), undefined);
	assert.equal(buildOfTheCopy(git, folder), short);
	const timedOut = () => {
		throw new Error("Git timed out");
	};
	for (const missing of [timedOut, execOf(join(folder, "absent"))]) {
		assert.equal(cleanCommitOfTheCopy(missing, folder), undefined);
		assert.equal(buildOfTheCopy(missing, folder), "unknown");
	}
});
