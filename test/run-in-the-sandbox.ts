import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openRunRecord } from "../extension/record.ts";
import { commandFormOf } from "../extension/sandbox.ts";
import { linuxSystemOf } from "../extension/sandbox-bwrap.ts";
import { commandEnvironment, sandboxPlanOf } from "../extension/sandbox-plan.ts";
import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { copyOfEmptyRepository } from "./repository-templates.ts";
import { SANDBOX_HERE } from "./sandbox-runs.ts";

export type RunInItsFolder = ReturnType<typeof aRunInItsRunsFolder>;

const A_DAY_IN_SECONDS = 86_400;

export function aRunInItsRunsFolder(name: string) {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-left-sandbox-")));
	const root = join(base, "runs", name);
	const code = join(root, "work", "code");
	const record = join(root, "record");
	const owner = join(base, "users", "owner-home");
	for (const folder of [code, record, owner]) {
		mkdirSync(folder, { recursive: true });
	}
	copyOfEmptyRepository(code);
	return { root, code, record, owner };
}

export function sandboxOfTheRun(run: RunInItsFolder) {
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
	return { plan, environment, inTheSandbox };
}

export const sleepThatOnlyThisTestStarts = (which: number) =>
	`sleep ${A_DAY_IN_SECONDS + which * 100_000 + (process.pid % 100_000)}`;

export const processesOf = (command: string) =>
	spawnSync("pgrep", ["-f", `^${command}$`], { encoding: "utf8" })
		.stdout.split("\n")
		.filter(Boolean)
		.map(Number);

export function endEachProcessOf(commands: readonly string[]): void {
	for (const pid of commands.flatMap(processesOf)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
}
