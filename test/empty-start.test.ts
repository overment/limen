import assert from "node:assert/strict";
import { mkdirSync, readdirSync, realpathSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readRunsFolder } from "../host/machine.ts";
import { createRunFolder, runFolderName } from "../host/run-folder.ts";
import { localFriction } from "../machine/local-friction.ts";
import { retentionPreview } from "../machine/retention-preview.ts";
import { runTime } from "../machine/run-time.ts";
import { legacyDotRuns } from "../machine/update-legacy.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const repository = "octo/alpha";
const name = runFolderName(repository, "alpha-8-reviewer-1");
const rootOfTest = () => realpathSync(tempFolderOfATest("empty-start-"));

test("the watch leaves an empty start intact but an extra entry, link or incomplete layout is uncertain", () => {
	const root = rootOfTest();
	const { folder } = createRunFolder(root, name);
	assert.deepEqual(readRunsFolder(root), { runs: [], others: [] });
	assert.deepEqual(readdirSync(folder.record), []);
	assert.deepEqual(readdirSync(folder.work), []);
	const uncertain = () => assert.equal(readRunsFolder(root).others[0]?.name, name);
	for (const path of [folder.root, folder.record, folder.work]) {
		const hidden = join(path, ".hidden");
		writeFileSync(hidden, "");
		uncertain();
		unlinkSync(hidden);
	}
	rmdirSync(folder.work);
	uncertain();
	symlinkSync(folder.record, folder.work);
	uncertain();
	unlinkSync(folder.work);
	mkdirSync(folder.work);
	rmdirSync(folder.record);
	uncertain();
	symlinkSync(folder.work, folder.record);
	uncertain();
});

test("offline counts and legacy checks distinguish empty starts from partial ones", async () => {
	const root = rootOfTest();
	createRunFolder(root, name);
	const partial = createRunFolder(root, "alpha-9-builder-1").folder;
	writeFileSync(join(partial.work, "file"), "");
	const from = "2026-12-10";
	const until = "2026-12-11";
	assert.equal((await localFriction(root, from, until)).invalid, 1);
	assert.equal((await runTime(root, from, until)).notMeasured.unidentified, 1);
	assert.deepEqual(
		(await retentionPreview(root)).runs.map(({ issue }) => issue),
		[9],
	);
	const legacy = createRunFolder(root, ".alpha-10-builder-1").folder;
	assert.deepEqual(legacyDotRuns(root), { pending: [], uncertain: [] });
	writeFileSync(join(legacy.record, "file"), "");
	assert.deepEqual(legacyDotRuns(root).uncertain, [legacy.root]);
});
