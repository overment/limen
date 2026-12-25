import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { spawnHookOf } from "../extension/sandbox.ts";
import { endWhatTheRunLeft } from "../host/process.ts";
import {
	aRunInItsRunsFolder,
	endEachProcessOf,
	processesOf,
	type RunInItsFolder,
	sandboxOfTheRun,
	sleepThatOnlyThisTestStarts,
} from "./run-in-the-sandbox.ts";
import { SANDBOX_HERE, whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { until } from "./session.ts";

const RUN = "alpha-1-builder-1";
const BACKGROUND_PROCESS = sleepThatOnlyThisTestStarts(0);
const MOST_MS_OF_THE_COMMAND = 30_000;
const A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX =
	"the test starts the sandbox of its platform, and sandbox-exec cannot apply a profile inside a sandbox";

function commandInTheSandbox(run: RunInItsFolder, command: string) {
	const { environment, inTheSandbox } = sandboxOfTheRun(run);
	const hook = spawnHookOf(inTheSandbox, environment)({ command, cwd: run.code, env: {} });
	return spawnSync("/bin/bash", ["-c", hook.command], {
		cwd: hook.cwd,
		env: hook.env,
		encoding: "utf8",
		timeout: MOST_MS_OF_THE_COMMAND,
	});
}

test(
	"a process that a command of a run leaves in the background of the real sandbox is gone after the clean of the run; bwrap ends it with the command",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts a command in it", { timeout: 60_000 }),
	),
	async (t) => {
		t.after(() => endEachProcessOf([BACKGROUND_PROCESS]));
		const run = aRunInItsRunsFolder(RUN);
		const shell = commandInTheSandbox(run, `mkdir -p deep && cd deep && (${BACKGROUND_PROCESS} > /dev/null 2>&1 &)`);
		assert.equal(shell.status, 0, shell.stderr);
		const inTheBackground = () => processesOf(BACKGROUND_PROCESS).length;
		if (SANDBOX_HERE === "bwrap") {
			await until(() => inTheBackground() === 0, "bwrap ends each process of the command with the command");
			assert.equal(endWhatTheRunLeft(run.root, RUN), "");
			return;
		}
		await until(() => inTheBackground() === 1, "the background process runs on after its command");
		assert.equal(endWhatTheRunLeft(run.root, RUN), `ended 1 process that ${RUN} left: sleep`);
		await until(() => inTheBackground() === 0, "the background process is gone after the clean");
	},
);
