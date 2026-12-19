import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openRunRecord } from "../extension/record.ts";
import { commandFormOf, spawnHookOf } from "../extension/sandbox.ts";
import { linuxSystemOf } from "../extension/sandbox-bwrap.ts";
import { commandEnvironment, sandboxPlanOf } from "../extension/sandbox-plan.ts";
import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { endWhatTheRunLeft } from "../host/process.ts";
import { copyOfEmptyRepository } from "./repository-templates.ts";
import { SANDBOX_HERE, whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { until } from "./session.ts";

const RUN = "alpha-1-builder-1";
const SECONDS_THAT_NAME_THE_BACKGROUND_PROCESS = 86_400 + (process.pid % 100_000);
const BACKGROUND_PROCESS = `sleep ${SECONDS_THAT_NAME_THE_BACKGROUND_PROCESS}`;
const MOST_MS_OF_THE_COMMAND = 30_000;
const A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX =
	"the test starts the sandbox of its platform, and sandbox-exec cannot apply a profile inside a sandbox";

function aRunInItsRunsFolder() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-left-sandbox-")));
	const root = join(base, "runs", RUN);
	const code = join(root, "work", "code");
	const record = join(root, "record");
	const owner = join(base, "users", "owner-home");
	for (const folder of [code, record, owner]) {
		mkdirSync(folder, { recursive: true });
	}
	copyOfEmptyRepository(code);
	return { root, code, record, owner };
}

function commandInTheSandbox(run: ReturnType<typeof aRunInItsRunsFolder>, command: string) {
	if (SANDBOX_HERE === NO_SANDBOX) {
		throw new Error("no sandbox on this platform");
	}
	const host = { PATH: process.env.PATH, LANG: "en_US.UTF-8" };
	const plan = sandboxPlanOf({
		checkout: run.code,
		record: run.record,
		readOnly: [],
		machServices: [],
		localSockets: [],
		environment: host,
		ownerHome: run.owner,
	});
	const environment = commandEnvironment(plan, host, SANDBOX_HERE, {});
	const inTheSandbox = commandFormOf(SANDBOX_HERE, plan, openRunRecord(run.record), linuxSystemOf, environment);
	const hook = spawnHookOf(inTheSandbox, environment)({ command, cwd: run.code, env: {} });
	return spawnSync("/bin/bash", ["-c", hook.command], {
		cwd: hook.cwd,
		env: hook.env,
		encoding: "utf8",
		timeout: MOST_MS_OF_THE_COMMAND,
	});
}

const backgroundProcesses = () =>
	spawnSync("pgrep", ["-f", `^${BACKGROUND_PROCESS}$`], { encoding: "utf8" })
		.stdout.split("\n")
		.filter(Boolean)
		.map(Number);

test(
	"a process that a command of a run leaves in the background of the real sandbox is gone after the clean of the run; bwrap ends it with the command",
	skippedInsideTheSandbox(
		A_SANDBOX_DOES_NOT_START_IN_A_SANDBOX,
		whereTheSandboxRuns("the test starts a command in it", { timeout: 60_000 }),
	),
	async (t) => {
		t.after(() => {
			for (const pid of backgroundProcesses()) {
				try {
					process.kill(pid, "SIGKILL");
				} catch {}
			}
		});
		const run = aRunInItsRunsFolder();
		const shell = commandInTheSandbox(run, `mkdir -p deep && cd deep && (${BACKGROUND_PROCESS} > /dev/null 2>&1 &)`);
		assert.equal(shell.status, 0, shell.stderr);
		if (SANDBOX_HERE === "bwrap") {
			await until(() => backgroundProcesses().length === 0, "bwrap ends each process of the command with the command");
			assert.equal(endWhatTheRunLeft(run.root, RUN), "");
			return;
		}
		await until(() => backgroundProcesses().length === 1, "the background process runs on after its command");
		assert.equal(endWhatTheRunLeft(run.root, RUN), `ended 1 process that ${RUN} left: sleep`);
		await until(() => backgroundProcesses().length === 0, "the background process is gone after the clean");
	},
);
