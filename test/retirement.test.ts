import assert from "node:assert/strict";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { PUBLICATION_RECEIPT } from "../extension/record.ts";
import { diskAdmission } from "../host/disk-reserve.ts";
import { execOf } from "../host/exec.ts";
import { removerOfOldRuns } from "../host/machine.ts";
import { type RetentionAuthority, retire } from "../host/retirement.ts";
import { runFolderOf } from "../host/run-folder.ts";
import { commandWorld } from "./command-world.ts";
import { branchHead } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { DAY_MS, putRun } from "./runs-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, stopTheLiveEnginesIn, watchWorld } from "./watch-world.ts";

const work = { kind: "work" } as const;
async function fixture() {
	const { world, run } = commandWorld();
	assert.equal(await run({ cloneUrl: () => pathToFileURL(world.bare).href }), 0);
	const root = realpathSync(world.runsRoot);
	const name = basename(world.folderOf("alpha-7-builder-1").root);
	const folder = runFolderOf(root, name);
	const receipt = join(folder.record, PUBLICATION_RECEIPT);
	const text = readFileSync(receipt, "utf8");
	const completed = Number(text.split(" ")[2]);
	const now = completed + 2 * DAY_MS;
	const head = branchHead(world.bare, "run/7");
	assert.ok(head);
	const proof = {
		activeProcesses: false,
		pendingRecovery: false,
		pendingExport: false,
		locked: false,
		held: false,
		disposable: true,
		remoteCommit: head,
		checkoutHead: head,
		clean: true,
	};
	let busy = false;
	const authority: RetentionAuthority = {
		acquire: () => {
			if (busy) {
				return undefined;
			}
			busy = true;
			return {
				held: () => busy,
				release: () => {
					busy = false;
				},
				isolatedGit: execOf("git"),
				inspect: (attempt, target, inventory) => ({ ...proof, attempt, inventory, target }),
			};
		},
	};
	const apply = () => retire(root, name, now, work, authority, "apply");
	return { root, folder, name, receipt, text, now, proof, authority, apply };
}

test("pressure before day 14: a restart and two passes retire only verified work, then admission can resume", async () => {
	const { root, folder, name, now, authority, receipt, text } = await fixture();
	const before = readdirSync(folder.record).sort();
	const lines: string[] = [];
	const print = (s: string) => lines.push(s);
	const disk = () => ({ available: existsSync(folder.work) ? 1n : 8n, size: 100n });
	assert.equal(diskAdmission(root, {}, print, disk)(), false);
	assert.equal(retire(root, name, now - 1, work, authority, "apply").result, "young");
	assert.equal(retire(root, name, now, work, authority).result, "eligible");
	assert.ok(existsSync(folder.code));
	const restart = () => removerOfOldRuns(root, { now: () => now, print, retention: authority });
	const resumed = diskAdmission(root, {}, print, disk);
	assert.equal(resumed(), false);
	restart()();
	assert.ok(!existsSync(folder.work), lines.join("\n"));
	assert.ok(resumed());
	restart()();
	assert.deepEqual(readdirSync(folder.record).sort(), before);
	assert.equal(readFileSync(receipt, "utf8"), text);
	assert.equal(lines.filter((l) => l.includes(": removed;")).length, 1);
	assert.ok(lines.some((l) => l.includes("work-absent")));
	assert.ok(lines.some((l) => /removed; available byte change -?\d+/.test(l)));
});

test(
	"the watch restarts under pressure and claims only after an eligible cleanup",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { root, folder, now, authority, receipt, text } = await fixture();
		const uncertain = putRun(root, { repository: ALPHA, issue: 10, started: now - 5 * DAY_MS, over: now - 4 * DAY_MS });
		const lines: string[] = [];
		for (const time of [now - 1, now, now + 1]) {
			const world = watchWorld([ALPHA]);
			world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL });
			Object.assign(world.parts, {
				environment: { ...world.parts.environment, LIMEN_RUNS_DIR: root },
				now: () => time,
				retention: authority,
				readDisk: () => ({ available: existsSync(folder.work) ? 1n : 8n, size: 100n }),
			});
			if (time !== now) {
				world.githubOf(ALPHA).addIssue({
					number: 8,
					labels: ["run:mac"],
					body: "Fake engine: wait-for-the-test",
					created_at: minutesAgo(1),
				});
			}
			world.afterEachTick.push(() => world.controller.abort());
			try {
				assert.equal(await world.watch(), 0);
				lines.push(...world.lines);
				assert.equal(existsSync(folder.work), time < now, world.lines.join("\n"));
				assert.equal(
					lockIn(world.repositories[0]?.bare ?? "", 8)?.run,
					time > now ? "alpha-8-builder-1" : undefined,
					world.lines.join("\n"),
				);
				assert.ok(existsSync(runFolderOf(root, uncertain).work));
				assert.equal(readFileSync(receipt, "utf8"), text);
			} finally {
				stopTheLiveEnginesIn(root);
			}
		}
		assert.equal(lines.filter((line) => line.includes(": removed;")).length, 1);
		assert.ok(lines.some((line) => line.includes("work-absent")));
		assert.ok(lines.some((line) => line.includes("new claims paused")));
	},
);

test("no authority, stale remote, active, held, pending, unpublished or dirty work survives every pass", async () => {
	const { root, name, now, folder, proof, authority, apply, receipt } = await fixture();
	assert.equal(retire(root, name, now, work, { acquire: () => undefined }).result, "busy");
	const before = { ...proof };
	for (const change of [
		{ activeProcesses: true },
		{ pendingRecovery: true },
		{ pendingExport: true },
		{ held: true },
		{ locked: true },
		{ clean: false },
		{ disposable: false },
		{ remoteCommit: "a".repeat(40) },
		{ checkoutHead: "b".repeat(40) },
	]) {
		Object.assign(proof, change);
		assert.notEqual(apply().result, "removed");
		Object.assign(proof, before);
	}
	const dirty = join(folder.code, "new.txt");
	writeFileSync(dirty, "keep");
	assert.equal(apply().result, "dirty");
	assert.equal(readFileSync(dirty, "utf8"), "keep");
	rmSync(dirty);
	const other = join(folder.work, "local-link");
	symlinkSync(receipt, other);
	assert.equal(apply().result, "unverified");
	rmSync(other);
	const marker = join(folder.record, ".retirement");
	writeFileSync(marker, "another owner");
	assert.equal(apply().result, "busy");
	assert.equal(readFileSync(marker, "utf8"), "another owner");
	rmSync(marker);
	rmSync(receipt);
	assert.equal(retire(root, name, now + 30 * DAY_MS, work, authority).result, "no-receipt");
	assert.ok(existsSync(folder.code));
});

test("a lost lease after the rename parks the exact tree for inspection across restart", async () => {
	const { root, folder, name, now, authority, apply, receipt, text } = await fixture();
	const lost: RetentionAuthority = {
		acquire: (attempt) => {
			const lease = authority.acquire(attempt);
			assert.ok(lease);
			return { ...lease, held: () => existsSync(folder.work) };
		},
	};
	assert.equal(retire(root, name, now, work, lost, "apply").result, "interrupted");
	const held = readdirSync(folder.root).find((file) => file.startsWith(".retiring-"));
	assert.ok(held && existsSync(join(folder.root, held, "code", "hello.txt")));
	assert.equal(apply().result, "interrupted");
	assert.equal(readFileSync(receipt, "utf8"), text);
});

test("a cache needs separate proof and cannot remove a checkout or follow a replaced path", async () => {
	const { root, name, now, folder, authority, proof } = await fixture();
	const cache = join(folder.work, "home", "fixture");
	mkdirSync(cache, { recursive: true });
	writeFileSync(join(cache, "item"), "cache");
	const attempt = (path: string) =>
		retire(root, name, now - DAY_MS, { kind: "cache", path, recipe: "fixture" }, authority, "apply");
	for (const path of ["code", "home", "code/.git", "../record", "home/../code", "/tmp"]) {
		assert.equal(attempt(path).result, "unverified");
	}
	proof.disposable = false;
	assert.equal(attempt("home/fixture").result, "not-disposable");
	proof.disposable = true;
	const changed: RetentionAuthority = {
		acquire: (attempt) => {
			const lease = authority.acquire(attempt);
			assert.ok(lease);
			return {
				...lease,
				inspect: (...args) => {
					renameSync(cache, `${cache}-old`);
					mkdirSync(cache);
					return lease.inspect(...args);
				},
			};
		},
	};
	assert.equal(
		retire(root, name, now, { kind: "cache", path: "home/fixture", recipe: "fixture" }, changed, "apply").result,
		"changed",
	);
	assert.ok(existsSync(cache));
	assert.equal(attempt("home/fixture-old").result, "removed");
	assert.ok(existsSync(folder.code) && existsSync(cache) && existsSync(folder.record));
});
