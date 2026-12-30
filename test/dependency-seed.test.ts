import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { restoreSeed, saveSeed, seedFor } from "../host/dependency-seed.ts";
import { limenFoldersOf } from "../host/limen-home.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { pushCommit, repositoryWith } from "./project-repository.ts";
import { reviewWorld } from "./review-world.ts";
import { insideTheSandboxOfARun } from "./sandbox-skip.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA } from "./watch-world.ts";

const files = { "project.lock": "one", ".gitignore": "vendor/\n" };
const paths = { inputs: ["project.lock", "optional.config"], output: "vendor" };
const library = (root: string) => join(root, paths.output, "library");
const api = await fakeGitHubOfThisFile();
const noDeadline = () => undefined;

function capture(machine: Parameters<typeof sandboxChoiceOf>[1]) {
	const { data } = limenFoldersOf({ home: machine.home, environment: machine.environment ?? {} });
	const sandbox = sandboxChoiceOf({}, machine);
	const seed = seedFor(data, ALPHA, sandbox);
	assert.ok(seed);
	const source = realpathSync(repositoryWith(files).folder);
	mkdirSync(join(source, paths.output));
	writeFileSync(library(source), "original");
	saveSeed(seed, source, paths);
	return { source, seed, sandbox, data };
}

function matchingSeedStatus() {
	if (process.platform === "darwin" && insideTheSandboxOfARun(process.env)) {
		const env = { PATH: "/usr/bin:/bin", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
		const git = spawnSync("git", ["--version"], { env, encoding: "utf8" });
		if (git.status !== 0 && git.stderr.includes("xcrun:") && git.stderr.includes("file system sandbox blocked")) {
			return "unavailable";
		}
	}
	return "restored";
}

for (const warm of [true, false]) {
	const expected = warm ? matchingSeedStatus() : "changed";
	test(`both roles start privately, matching key: ${warm}, copy: ${expected}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const review = reviewWorld(api, "Fake reviewer: approve");
		const { world } = review;
		Object.assign(world.parts, { home: realpathSync(world.parts.home) });
		Object.assign(world.parts.environment, { LIMEN_RUNS_DIR: join(realpathSync(join(world.runsRoot, "..")), "runs") });
		const { source } = capture(world.parts);
		pushCommit(review.bare, warm ? files : { ...files, "project.lock": "two" });
		const jobs = [world.folderOf("alpha-7-builder-1"), world.folderOf("alpha-7-reviewer-2")];
		let checked = 0;
		world.afterEachTick.push(() => {
			const job = jobs[checked];
			if (!job || !existsSync(join(job.record, "dependency-copy"))) {
				return;
			}
			assert.equal(existsSync(library(job.code)), expected === "restored");
			if (expected === "restored") {
				assert.equal(readFileSync(library(job.code), "utf8"), "original");
				writeFileSync(library(job.code), "private edit");
				assert.equal(readFileSync(library(source), "utf8"), "original");
			}
			checked++;
		});
		review.stopWhen(review.endedOrAsked);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.equal(review.issue()?.state, "closed");
			assert.equal(checked, jobs.length);
			for (const job of jobs) {
				const status = readFileSync(join(job.record, "dependency-copy"), "utf8").trim();
				assert.equal(status, expected);
				assert.equal(existsSync(job.work), false, world.lines.join("\n"));
			}
		} finally {
			review.stopTheEngines();
		}
	});
}

test("a changed profile, added input, occupied destination or damaged copy never replaces checkout files", () => {
	const home = realpathSync(tempFolderOfATest("seed-"));
	const { seed, sandbox, data } = capture({ home, platform: "darwin" });
	const code = realpathSync(repositoryWith(files).folder);
	const changed = seedFor(data, ALPHA, { ...sandbox, commandVariables: { LANG: "C" } });
	assert.ok(changed);
	assert.equal(restoreSeed(changed, code, noDeadline), "changed");
	const matching = realpathSync(repositoryWith(files).folder);
	assert.equal(restoreSeed(seed, matching, noDeadline), "restored");
	assert.equal(readFileSync(library(matching), "utf8"), "original");
	assert.notEqual(seedFor(data, "other/alpha", sandbox)?.slot, seed.slot);
	assert.equal(seedFor(data, ALPHA, { ...sandbox, name: "none" }), undefined);
	const extra = realpathSync(repositoryWith({ ...files, "optional.config": "extra" }).folder);
	assert.equal(restoreSeed(seed, extra, noDeadline), "changed");
	const occupied = realpathSync(repositoryWith(files).folder);
	symlinkSync(code, join(occupied, paths.output));
	assert.throws(() => restoreSeed(seed, occupied, noDeadline));
	const expired = () => {
		throw Error("deadline");
	};
	assert.throws(() => restoreSeed(seed, code, expired), /deadline/);
	assert.equal(existsSync(join(code, paths.output)), false);
	writeFileSync(join(seed.slot, "content", "library"), "other");
	assert.throws(() => restoreSeed(seed, code, noDeadline));
	assert.equal(existsSync(join(code, paths.output)), false);
});
