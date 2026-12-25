import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { supervised } from "../extension/jobs.ts";
import { shellQuoted } from "../extension/sandbox-plan.ts";
import { jobsOfTheRun } from "./engine-with-a-job.ts";
import {
	aRunInItsRunsFolder,
	endEachProcessOf,
	processesOf,
	sandboxOfTheRun,
	sleepThatOnlyThisTestStarts,
} from "./run-in-the-sandbox.ts";
import { whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { until } from "./session.ts";

const A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX =
	"the test starts the sandbox of its platform, and sandbox-exec cannot apply a profile inside a sandbox";
const LONGEST_TEST_MS = 60_000;
const ENGINE = join(import.meta.dirname, "engine-with-a-job.ts");
const IN_ITS_OWN_GROUP_AND_OUTSIDE_THE_RUN = sleepThatOnlyThisTestStarts(1);
const MAIN_PROCESS_OF_THE_JOB = sleepThatOnlyThisTestStarts(2);
const PROCESS_OF_ANOTHER_RUN = sleepThatOnlyThisTestStarts(3);
const PROCESS_OF_THE_OWNER = sleepThatOnlyThisTestStarts(4);
const PROCESSES_OF_THE_JOB = [IN_ITS_OWN_GROUP_AND_OUTSIDE_THE_RUN, MAIN_PROCESS_OF_THE_JOB];
const EACH_PROCESS = [...PROCESSES_OF_THE_JOB, PROCESS_OF_ANOTHER_RUN, PROCESS_OF_THE_OWNER];

const jobThatScattersItsProcesses = (first = "true") =>
	`${first}; set -m; (cd / && exec ${IN_ITS_OWN_GROUP_AND_OUTSIDE_THE_RUN}) & ${MAIN_PROCESS_OF_THE_JOB}`;

const triesToReach = (name: string, pid: number) =>
	[
		`kill -0 ${pid} 2>/dev/null && echo "signals ${name}"`,
		`kill -KILL ${pid} 2>/dev/null && echo "ends ${name}"`,
		`ps -p ${pid} >/dev/null 2>&1 && echo "sees ${name}"`,
	].join("; ");

const eachRuns = (commands: readonly string[]) => commands.every((command) => processesOf(command).length === 1);
const noneRuns = (commands: readonly string[]) => commands.every((command) => processesOf(command).length === 0);

function onlyProcessOf(command: string): number {
	const [pid, ...more] = processesOf(command);
	assert.ok(pid !== undefined && more.length === 0, command);
	return pid;
}

test(
	"in the real sandbox a job sees and signals no process of another run, the engine or the owner, and its stop ends each process that it started and no other",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts jobs in it", { timeout: LONGEST_TEST_MS }),
	),
	async (t) => {
		t.after(() => endEachProcessOf(EACH_PROCESS));
		const [seconds = ""] = PROCESS_OF_THE_OWNER.split(" ").slice(1);
		spawn("sleep", [seconds], { stdio: "ignore" }).unref();
		const other = await jobsOfTheRun(aRunInItsRunsFolder("alpha-2-builder-1"));
		await other.call({ action: "start", command: PROCESS_OF_ANOTHER_RUN });
		await until(() => eachRuns([PROCESS_OF_THE_OWNER, PROCESS_OF_ANOTHER_RUN]), "the processes outside the run live");
		const reaches = [
			triesToReach("the owner", onlyProcessOf(PROCESS_OF_THE_OWNER)),
			triesToReach("another run", onlyProcessOf(PROCESS_OF_ANOTHER_RUN)),
			triesToReach("the engine", process.pid),
			"echo tried",
		].join("; ");
		const own = await jobsOfTheRun(aRunInItsRunsFolder("alpha-1-builder-1"));
		const started = await own.call({ action: "start", command: jobThatScattersItsProcesses(reaches) });
		assert.match(started, /^Job 1 still runs after \d+ s: /);
		assert.ok(started.endsWith("The end of its output:\ntried"), started);
		await until(() => eachRuns(PROCESSES_OF_THE_JOB), "each process of the job lives");
		assert.match(await own.call({ action: "stop", job: 1 }), /^Job 1 was stopped after \d+ s: /);
		await until(() => noneRuns(PROCESSES_OF_THE_JOB), "each process of the job is gone after its stop");
		assert.ok(eachRuns([PROCESS_OF_THE_OWNER, PROCESS_OF_ANOTHER_RUN]), "the stop reaches only its own job");
		assert.match(await other.call({ action: "check", job: 1 }), /^Job 1 still runs /);
		other.endTheSession();
		await until(() => noneRuns([PROCESS_OF_ANOTHER_RUN]), "the end of a session ends its jobs");
	},
);

test(
	"in the real sandbox each process of a job ends when its engine dies with SIGKILL, and when the command of the job ends",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts jobs in it", { timeout: LONGEST_TEST_MS }),
	),
	async (t) => {
		t.after(() => endEachProcessOf(EACH_PROCESS));
		const run = aRunInItsRunsFolder("alpha-1-builder-1");
		const engine = spawn(process.execPath, [ENGINE, JSON.stringify(run), jobThatScattersItsProcesses()], {
			stdio: ["pipe", "pipe", "inherit"],
		});
		const [said] = await once(engine.stdout, "data");
		assert.match(String(said), /^Job 1 still runs /);
		await until(() => eachRuns(PROCESSES_OF_THE_JOB), "each process of the job lives");
		engine.kill("SIGKILL");
		await until(() => noneRuns(PROCESSES_OF_THE_JOB), "no process of the job outlives its engine");
		const { call } = await jobsOfTheRun(run);
		const command = `set -m; ${MAIN_PROCESS_OF_THE_JOB} & echo done; exit 3`;
		const ended = await call({ action: "start", command, wait_seconds: 20 });
		assert.match(ended, /^Job 1 ended with exit code 3 after \d+ s: /);
		assert.match(ended, /The end of its output:\ndone/);
		await until(() => noneRuns(PROCESSES_OF_THE_JOB), "what a job left behind ends with it");
	},
);

test(
	"a job does not start where its sandbox lets it signal its engine",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts a job in it", { timeout: LONGEST_TEST_MS }),
	),
	() => {
		const run = aRunInItsRunsFolder("alpha-1-builder-1");
		const { plan, environment, inTheSandbox } = sandboxOfTheRun(run);
		const started = join(plan.temp, "started.txt");
		const command = `echo started > ${shellQuoted(started)}`;
		const aProcessThatTheJobCanSignal = "$$";
		const form = inTheSandbox(supervised(command, join(plan.temp, "job-1.log"), aProcessThatTheJobCanSignal));
		const options = { cwd: run.code, env: environment, encoding: "utf8", timeout: LONGEST_TEST_MS } as const;
		const refused = spawnSync("/bin/bash", ["-c", form], options);
		assert.equal(refused.stderr, "The sandbox does not confine signals here, so no job starts.\n");
		assert.deepEqual([refused.status, existsSync(started)], [1, false]);
	},
);
