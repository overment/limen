import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
	endWhatTheRunLeft,
	type PartsToEndProcesses,
	type ProcessOfTheUser,
	processesInTheOutputOfLsof,
	processesOfTheUser,
} from "../host/process.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";

const RUN = "alpha-1-builder-1";
const A_COMMAND_CANNOT_LIST_THE_PROCESSES =
	"a command cannot list the processes of the user there, so the clean cannot find the processes that the test starts";

function runsWithTwoRuns() {
	const runs = realpathSync(mkdtempSync(join(tmpdir(), "limen-left-")));
	const own = join(runs, RUN);
	const other = join(runs, "alpha-1-builder-10");
	for (const folder of [join(own, "work", "code", "deep"), join(other, "work")]) {
		mkdirSync(folder, { recursive: true });
	}
	return { runs, own, other };
}

function fakeParts(processes: readonly ProcessOfTheUser[]): PartsToEndProcesses & { readonly killed: number[] } {
	const killed: number[] = [];
	return {
		killed,
		list: () => ({ processes }),
		kill: (pid) => {
			killed.push(pid);
			return true;
		},
	};
}

test("the clean ends each process in the folder of the run or below, and none of another run whose name starts the same, of the runs folder, of the loop or of process 1", () => {
	const { runs, own, other } = runsWithTwoRuns();
	const parts = fakeParts([
		{ pid: 101, name: "yes", folder: join(own, "work", "code", "deep") },
		{ pid: 102, name: "bash", folder: own },
		{ pid: 103, name: "yes", folder: join(other, "work") },
		{ pid: 104, name: "yes", folder: runs },
		{ pid: 105, name: "yes", folder: `${own}0` },
		{ pid: process.pid, name: "node", folder: own },
		{ pid: 1, name: "launchd", folder: own },
		{ pid: 106, name: "node", folder: "/" },
	]);
	assert.equal(endWhatTheRunLeft(own, RUN, parts), `ended 2 processes that ${RUN} left: yes, bash`);
	assert.deepEqual(parts.killed, [101, 102]);
});

test("the line names the count and the first names of the ended processes, and is empty with none", () => {
	const { own } = runsWithTwoRuns();
	const loops = Array.from({ length: 40 }, (_, index) => ({ pid: 1000 + index, name: "yes", folder: own }));
	assert.equal(
		endWhatTheRunLeft(own, "alpha-34-reviewer-2", fakeParts(loops)),
		"ended 40 processes that alpha-34-reviewer-2 left: yes",
	);
	const many = ["a", "b", "c", "d"].map((name, index) => ({ pid: 2000 + index, name, folder: own }));
	assert.equal(endWhatTheRunLeft(own, RUN, fakeParts(many)), `ended 4 processes that ${RUN} left: a, b, c`);
	assert.equal(endWhatTheRunLeft(own, RUN, fakeParts([])), "");
});

test("when the list of processes cannot be read, the clean kills nothing and says why", () => {
	const { own } = runsWithTwoRuns();
	const killed: number[] = [];
	const parts: PartsToEndProcesses = {
		list: () => ({ whyNot: "/usr/sbin/lsof took more than 10 s" }),
		kill: (pid) => killed.push(pid) > 0,
	};
	assert.equal(
		endWhatTheRunLeft(own, RUN, parts),
		`the processes that ${RUN} left are not ended: /usr/sbin/lsof took more than 10 s`,
	);
	assert.match(
		endWhatTheRunLeft(join(own, "gone"), RUN, parts),
		/^the processes that .* left are not ended: its folder has no real path/,
	);
	assert.deepEqual(killed, []);
	assert.match(processesOfTheUser("freebsd").whyNot ?? "", /freebsd/);
});

test("the output of lsof gives each process with its name and its working folder, also a folder with a line break", () => {
	const output = "p12\0cyes\0\nfcwd\0n/runs/r1/work\0\np13\0cmy tool\0\nfcwd\0n/runs/r1/a\nb\0\n";
	assert.deepEqual(processesInTheOutputOfLsof(output), [
		{ pid: 12, name: "yes", folder: "/runs/r1/work" },
		{ pid: 13, name: "my tool", folder: "/runs/r1/a\nb" },
	]);
});

function sleepIn(folder: string): ChildProcess {
	return spawn("sleep", ["300"], { cwd: folder, stdio: "ignore" });
}

test(
	"after the clean of a run, its real process is gone, and the processes of another run and of the runs folder live",
	skippedInsideTheSandbox(A_COMMAND_CANNOT_LIST_THE_PROCESSES, { timeout: 30_000 }),
	async (t) => {
		const { runs, own, other } = runsWithTwoRuns();
		const ofTheRun = sleepIn(join(own, "work", "code", "deep"));
		const ofAnotherRun = sleepIn(join(other, "work"));
		const ofTheRunsFolder = sleepIn(runs);
		const children = [ofTheRun, ofAnotherRun, ofTheRunsFolder];
		t.after(() => {
			for (const child of children) {
				child.kill("SIGKILL");
			}
		});
		await Promise.all(children.map((child) => once(child, "spawn")));
		const ended = once(ofTheRun, "exit");
		assert.equal(endWhatTheRunLeft(own, RUN), `ended 1 process that ${RUN} left: sleep`);
		assert.deepEqual(await ended, [null, "SIGKILL"]);
		assert.deepEqual(
			[ofAnotherRun, ofTheRunsFolder].map((child) => [child.exitCode, child.signalCode]),
			[
				[null, null],
				[null, null],
			],
		);
	},
);
