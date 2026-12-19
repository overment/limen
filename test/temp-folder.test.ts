import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempFolderOfATest } from "./temp-folder.ts";

test("a temp folder of a test is there while its test works, and it is gone with its files when the test ends, after the step that the test names for that moment", async (t) => {
	const seen: { folder: string; steps: string[] } = { folder: "", steps: [] };
	await t.test("the test that makes the folder", () => {
		seen.folder = tempFolderOfATest("limen-temp-folder-", (folder) => {
			seen.steps.push(`the step ran for ${folder}, which ${existsSync(folder) ? "is there" : "is gone"}`);
		});
		writeFileSync(join(seen.folder, "a-file-of-the-test"), "text\n");
		assert.ok(existsSync(seen.folder));
		assert.deepEqual(seen.steps, []);
	});
	assert.deepEqual(seen.steps, [`the step ran for ${seen.folder}, which is there`]);
	assert.equal(existsSync(seen.folder), false);
});
