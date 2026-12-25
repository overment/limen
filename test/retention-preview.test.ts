import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	linkSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE, LOCAL_RUN_FILE, OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { WATCH_LOCK_FILE } from "../extension/watch-lock.ts";
import { KEEP_ENDED_MS } from "../host/cleanup.ts";
import { readRunsFolder } from "../host/machine.ts";
import {
	createRunFolder,
	type LocalRunFacts,
	localRunText,
	markOver,
	readLocalRun,
	runFolderName,
	writeLocalRun,
} from "../host/run-folder.ts";
import { estimate, inFolder, inRunsRoot } from "../machine/preview-tree.ts";
import { retentionPreview } from "../machine/retention-preview.ts";
import { DAY_MS } from "./runs-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const NOW = Date.parse("2026-12-11T00:00:00Z");
const TWO_DAYS = 2 * DAY_MS;
const SECRET = "do-not-print";
const rootOfTest = () => realpathSync(tempFolderOfATest("limen-preview-"));

function put(root: string, attempt: number, age = TWO_DAYS, overrides: Partial<LocalRunFacts> = {}) {
	const run = `${SECRET}-7-builder-${attempt}`;
	const { folder, record } = createRunFolder(root, run);
	writeLocalRun(record, {
		repository: `octo/${SECRET}`,
		issue: 7,
		run,
		attempt,
		pid: 2 ** 22 + 1,
		branch: "run/7",
		defaultBranch: "main",
		base: "a",
		pushed: "b",
		branchOnRemote: true,
		started: NOW - age - DAY_MS,
		model: SECRET,
		sandbox: "none",
		...overrides,
	});
	markOver(folder.record, NOW - age);
	record.replaceWhole(RESULT_FILE, JSON.stringify({ outcome: "ready", summary: SECRET }));
	return folder;
}

async function rows(root: string) {
	const report = await retentionPreview(root, NOW);
	assert.equal(report.candidates, 0);
	assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
	return report.runs.sort((a, b) => a.attempt - b.attempt);
}

test("the watch and preview accept scoped and legacy records but leave a mismatched folder alone", async () => {
	const root = rootOfTest();
	const run = `${SECRET}-7-builder-1`;
	for (const owner of ["octo", "rook"]) {
		renameSync(put(root, 1).root, join(root, runFolderName(`${owner}/${SECRET}`, run)));
	}
	put(root, 1);
	const runs = await rows(root);
	assert.equal(new Set(runs.map((row) => row.id)).size, 3);
	assert.equal(runs.filter((row) => row.retain === "Within seven days").length, 2);
	assert.equal(runs.filter((row) => row.retain.startsWith("Missing, unsafe")).length, 1);
	const { others, runs: found } = readRunsFolder(root);
	assert.equal(found.length, 2);
	assert.equal(others[0]?.name, runFolderName(`rook/${SECRET}`, run));
});

test("inventory reports the local clock, never a second publication decision", async () => {
	const root = rootOfTest();
	put(root, 1, KEEP_ENDED_MS, { pid: process.pid });
	put(root, 2, KEEP_ENDED_MS, { pushing: "c" });
	const old = put(root, 3, KEEP_ENDED_MS);
	writeFileSync(join(old.record, "publication"), SECRET);
	rmSync(old.work, { recursive: true });
	put(root, 4, KEEP_ENDED_MS - 1);
	mkdirSync(join(root, `${SECRET}-7-former-5`));
	const before = snapshot(root);
	const report = await retentionPreview(root, NOW, false);
	assert.deepEqual(report.coverage, { matched: 4, unmatched: 1, hidden: 0 });
	assert.equal(report.unmatched[0]?.retain, "Unsupported role or attempt");
	const ordered = report.runs.sort((a, b) => a.attempt - b.attempt);
	assert.deepEqual(
		ordered.map((row) => row.retain),
		["Engine PID still live or inaccessible", "Push unresolved", "At or past seven days", "Within seven days"],
	);
	assert.equal(ordered[2]?.absent, true);
	assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
	assert.deepEqual(snapshot(root), before);
});

test("a rollback keeps the repository ID in place without inventing one for earlier runs", () => {
	const root = rootOfTest();
	const folder = put(root, 1);
	const legacy = readLocalRun(folder.record);
	assert.ok(legacy);
	assert.equal(Object.hasOwn(legacy, "repositoryId"), false);
	const file = join(folder.record, LOCAL_RUN_FILE);
	for (const fixture of [
		legacy,
		{ ...legacy, repositoryId: 123, prCreateAttempted: true },
		{ ...legacy, review: { pullRequest: 8, commit: "b" }, repositoryId: 123 },
	]) {
		const original = `${JSON.stringify(fixture, null, 2)}\n`;
		writeFileSync(file, original);
		const read = readLocalRun(folder.record);
		assert.ok(read);
		assert.equal(localRunText(read), original);
	}
});

test("missing, partial, future and oversized evidence cannot supply a completion time", async () => {
	const root = rootOfTest();
	rmSync(join(put(root, 1).record, OVER_FILE));
	writeFileSync(join(put(root, 2).record, OVER_FILE), "2026-12-01");
	put(root, 3, -1);
	writeFileSync(join(put(root, 4).record, LOCAL_RUN_FILE), `{${SECRET}`);
	writeFileSync(join(put(root, 5).record, LOCAL_RUN_FILE), " ".repeat(70_000));
	rmSync(put(root, 6).record, { recursive: true });
	const runs = await rows(root);
	assert.deepEqual(
		runs.map((row) => row.overAgeMs),
		[null, null, null, TWO_DAYS, TWO_DAYS, null],
	);
	assert.ok(runs.slice(3).every((row) => row.retain.includes("record")));
	assert.equal(runs[5]?.record, null);
});

function snapshot(root: string) {
	return ["", ...readdirSync(root, { recursive: true, encoding: "utf8" }).sort()].map((name) => {
		const path = join(root, name);
		const { ino, mode, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true });
		return { name, ino, mode, mtimeNs, ctimeNs, content: lstatSync(path).isFile() ? readFileSync(path) : null };
	});
}

test("the standalone preview reports work apart from evidence and changes no file, lock or marker", async () => {
	const root = rootOfTest();
	const { work, record } = put(root, 1, 20 * DAY_MS);
	mkdirSync(join(work, "a", "b"), { recursive: true });
	writeFileSync(join(work, "a", "b", SECRET), "12345");
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), SECRET);
	writeFileSync(join(root, WATCH_LOCK_FILE), SECRET);
	writeFileSync(join(root, ".drain"), "");
	put(join(root, ".shared"), 2);
	const bytes = readdirSync(record).reduce((sum, file) => sum + lstatSync(join(record, file)).size, 0);
	const before = snapshot(root);
	const child = spawnSync(process.execPath, ["bin/retention-preview.ts"], {
		env: { LIMEN_RUNS_DIR: root },
		encoding: "utf8",
	});
	assert.equal(child.status, 0, child.stderr);
	assert.doesNotMatch(child.stdout + child.stderr, new RegExp(SECRET));
	const report = JSON.parse(child.stdout);
	assert.equal(report.dryRun, true);
	assert.equal(report.watchLockObserved, true);
	assert.equal(report.candidates, 0);
	assert.equal(report.runs.length, 1);
	assert.deepEqual(report.observed.work, { bytes: "5", partial: false });
	assert.deepEqual(report.observed.record, { bytes: String(bytes), partial: false });
	assert.match(report.sizes, /not reclaimable/);
	assert.deepEqual(snapshot(root), before);
	rmSync(work, { recursive: true });
	assert.deepEqual((await retentionPreview(root)).observed.work, { bytes: "0", partial: false });
});

test("no root component, run, workspace, record or evidence file can redirect inspection", async () => {
	const parent = rootOfTest();
	const root = join(parent, "runs");
	const outside = put(join(parent, "outside"), 1);
	writeFileSync(join(outside.work, SECRET), SECRET);
	const alias = join(parent, "alias");
	symlinkSync(parent, alias);
	await assert.rejects(retentionPreview(alias));
	await assert.rejects(retentionPreview(join(alias, "outside")));
	await assert.rejects(retentionPreview("/"));
	await assert.rejects(retentionPreview(""));
	mkdirSync(root);
	symlinkSync(outside.root, join(root, "alpha-7-builder-1"));
	const replace = (path: string, target: string) => {
		rmSync(path, { recursive: true });
		symlinkSync(target, path);
	};
	replace(put(root, 2).work, outside.work);
	replace(put(root, 3).record, outside.record);
	replace(join(put(root, 4).record, OVER_FILE), join(outside.record, OVER_FILE));
	const hard = join(put(root, 5).record, OVER_FILE);
	rmSync(hard);
	linkSync(join(outside.record, OVER_FILE), hard);
	const nested = put(root, 6);
	symlinkSync(outside.work, join(nested.work, "link"));
	symlinkSync(nested.work, join(nested.work, "cycle"));
	const runs = await rows(root);
	assert.equal(runs[0]?.work, null);
	assert.equal(runs[1]?.work, null);
	assert.equal(runs[2]?.record, null);
	assert.equal(runs[3]?.overAgeMs, null);
	assert.equal(runs[4]?.overAgeMs, null);
	assert.equal(runs[5]?.work?.bytes, "0");
});

test("a concurrent swap cannot turn an open folder into a walk of the link target", async () => {
	const root = rootOfTest();
	const outside = rootOfTest();
	const work = join(root, "work");
	mkdirSync(work);
	writeFileSync(join(outside, SECRET), SECRET);
	utimesSync(root, 1, 1);
	let seen: string | undefined;
	const { changed } = await inRunsRoot(root, (parent) => {
		assert.throws(() =>
			inFolder(parent, "work", (folder) => {
				renameSync(work, join(root, "moved"));
				symlinkSync(outside, work);
				seen = estimate(folder, () => true).bytes;
			}),
		);
	});
	assert.equal(changed, true);
	assert.equal(seen, "0");
});

test("depth, entry and volume boundaries produce partial estimates, not a walk beyond the limit", async () => {
	const root = rootOfTest();
	const { work } = put(root, 1);
	const deep = join(work, "d/".repeat(50));
	mkdirSync(deep, { recursive: true });
	writeFileSync(join(deep, "file"), SECRET);
	assert.deepEqual((await rows(root))[0]?.work, { bytes: "0", partial: true });
	await inRunsRoot(root, (folder) => {
		assert.equal(estimate(folder, () => false).partial, true);
		assert.equal(estimate({ ...folder, device: -1n }, () => true).partial, true);
	});
});
