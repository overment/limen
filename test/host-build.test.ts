import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BUILD_THAT_GIT_DOES_NOT_NAME, buildOfTheCopy } from "../host/build.ts";
import type { Answer, Call } from "../host/exec.ts";

const folder = mkdtempSync(join(tmpdir(), "limen-build-"));
const ONE_READ_OF_THE_TOP_FOLDER_AND_THE_SHORT_COMMIT: Call = {
	argv: ["rev-parse", "--show-toplevel", "--short", "HEAD"],
	cwd: folder,
};

function gitThatAnswers(answer: Answer) {
	const calls: Call[] = [];
	const git = (call: Call) => {
		calls.push(call);
		return answer;
	};
	return { git, calls };
}

test("the build of a copy is the short commit of its checkout, and unknown when the folder is no checkout of its own", () => {
	const ofTheCheckout = gitThatAnswers({ status: 0, stdout: `${folder}\nb012345\n`, stderr: "" });
	const ofAFolderInsideAnotherCheckout = gitThatAnswers({ status: 0, stdout: `${tmpdir()}\nb012345\n`, stderr: "" });
	const ofNoCheckout = gitThatAnswers({ status: 128, stdout: "", stderr: "fatal: not a git repository" });
	assert.equal(buildOfTheCopy(ofTheCheckout.git, folder), "b012345");
	assert.equal(buildOfTheCopy(ofAFolderInsideAnotherCheckout.git, folder), BUILD_THAT_GIT_DOES_NOT_NAME);
	assert.equal(buildOfTheCopy(ofNoCheckout.git, folder), "unknown");
	for (const { calls } of [ofTheCheckout, ofAFolderInsideAnotherCheckout, ofNoCheckout]) {
		assert.deepEqual(calls, [ONE_READ_OF_THE_TOP_FOLDER_AND_THE_SHORT_COMMIT]);
	}
});
