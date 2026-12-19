import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { SANDBOX_EXEC } from "../extension/sandbox.ts";
import { BWRAP } from "../extension/sandbox-bwrap.ts";
import { NO_SANDBOX, type SandboxName, sandboxOfThePlatform } from "../extension/sandbox-settings.ts";
import type { TestOptions } from "./sandbox-skip.ts";

export const SANDBOX_HERE: SandboxName = sandboxOfThePlatform(process.platform);
const PROBE_OF_BWRAP = ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc", "/usr/bin/true"];

function whyTheSandboxCannotRunHere(): string | undefined {
	if (SANDBOX_HERE === NO_SANDBOX) {
		return `this platform (${process.platform}) has no sandbox`;
	}
	if (SANDBOX_HERE === "sandbox-exec") {
		return existsSync(SANDBOX_EXEC) ? undefined : `${SANDBOX_EXEC} is missing`;
	}
	const probe = spawnSync(BWRAP, PROBE_OF_BWRAP, { encoding: "utf8" });
	const reason = (probe.stderr || probe.error?.message || "").split("\n")[0];
	return probe.status === 0 ? undefined : `${BWRAP} cannot make its namespaces here (${reason})`;
}

const WHY_THE_SANDBOX_CANNOT_RUN_HERE = whyTheSandboxCannotRunHere();

export function whereTheSandboxRuns(reason: string, options: TestOptions = {}): TestOptions {
	const why = WHY_THE_SANDBOX_CANNOT_RUN_HERE;
	return why === undefined ? options : { ...options, skip: `the real sandbox does not run: ${why}; ${reason}` };
}
