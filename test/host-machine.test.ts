import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE } from "../extension/record.ts";
import { type LocalRunHere, localRunsHere, machineViewFor, placesOf, shortHostName } from "../host/machine.ts";
import { createRunFolder, type LocalRunFacts, markOver, runFolderOf, writeLocalRun } from "../host/run-folder.ts";

const local = (repository: string, issue: number, processAlive: boolean, hasResult = false): LocalRunHere => {
	const run = `${repository.split("/")[1]}-${issue}-builder-1`;
	const facts: LocalRunFacts = {
		repository,
		issue,
		run,
		attempt: 1,
		pid: 1,
		branch: `run/${issue}`,
		defaultBranch: "main",
		base: "b",
		pushed: "b",
		branchOnRemote: false,
		started: 1000,
		model: "m",
		sandbox: "none",
	};
	return { folder: runFolderOf("/runs", run), facts, processAlive, hasResult, lastOutputAt: 5000, notesGot: 0 };
};

test("the machine view holds the local runs of one repository, and live runs of other repositories take room", () => {
	const runs = [local("o/alpha", 7, true, true), local("o/other", 7, true), local("o/other", 8, false)];
	assert.deepEqual(
		machineViewFor(
			"o/alpha",
			runs,
			{ machine: "studio", places: ["studio", "mac"], mostRunsAtOneTime: 2 },
			(each) => each.facts.issue === 7,
		),
		{
			machine: "studio",
			places: ["studio", "mac"],
			mostRunsAtOneTime: 1,
			localRuns: [
				{
					issue: 7,
					run: "alpha-7-builder-1",
					processAlive: true,
					hasResult: true,
					branchMoved: true,
					startedAt: 1000,
					lastOutputAt: 5000,
				},
			],
		},
	);
	const full = [local("o/other", 1, true), local("o/other", 2, true), local("o/other", 3, true)];
	assert.equal(
		machineViewFor("o/alpha", full, { machine: "m", places: [], mostRunsAtOneTime: 2 }, () => false).mostRunsAtOneTime,
		0,
	);
});

test("a machine is named by its short host name, and it serves its own name and its platform", () => {
	assert.equal(shortHostName("Octos-MacBook-Pro.local"), "Octos-MacBook-Pro");
	assert.equal(shortHostName("studio"), "studio");
	assert.deepEqual(placesOf("studio", "darwin"), ["studio", "mac"]);
	assert.deepEqual(placesOf("box", "linux"), ["box", "linux"]);
	assert.deepEqual(placesOf("pc", "win32"), ["pc"]);
});

test("a local run that is over is no longer a local run of this machine, and its folder stays", () => {
	const runsRoot = mkdtempSync(join(tmpdir(), "limen-machine-"));
	try {
		const stillOpen = local("o/alpha", 7, false);
		const ended = local("o/alpha", 8, false);
		for (const each of [stillOpen, ended]) {
			writeLocalRun(createRunFolder(runsRoot, each.facts.run).record, each.facts);
		}
		const runsOf = () => localRunsHere(runsRoot).map((here) => here.facts.run);
		assert.deepEqual(runsOf().sort(), [stillOpen.facts.run, ended.facts.run]);
		markOver(runFolderOf(runsRoot, ended.facts.run).record, 1_700_000_000_000);
		assert.deepEqual(runsOf(), [stillOpen.facts.run]);
		assert.deepEqual(localRunsHere(join(runsRoot, "no-such-folder")), []);
	} finally {
		rmSync(runsRoot, { recursive: true, force: true });
	}
});

test("the last output of a local run is the modification time of its engine output, and its start while the engine wrote nothing", () => {
	const runsRoot = mkdtempSync(join(tmpdir(), "limen-machine-"));
	try {
		const silent = local("o/alpha", 7, false);
		const talking = local("o/alpha", 8, false);
		for (const each of [silent, talking]) {
			writeLocalRun(createRunFolder(runsRoot, each.facts.run).record, each.facts);
		}
		const output = join(runFolderOf(runsRoot, talking.facts.run).record, ENGINE_OUTPUT_FILE);
		writeFileSync(output, "{}\n");
		utimesSync(output, new Date(1_700_000_000_000), new Date(1_700_000_123_000));
		const lastOutputs = localRunsHere(runsRoot).map((here) => [here.facts.run, here.lastOutputAt]);
		assert.deepEqual(lastOutputs.sort(), [
			[silent.facts.run, 1000],
			[talking.facts.run, 1_700_000_123_000],
		]);
	} finally {
		rmSync(runsRoot, { recursive: true, force: true });
	}
});
