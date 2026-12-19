import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { processAlive } from "../host/process.ts";
import {
	pause,
	runOnRealFilesAndGit,
	TEARDOWN_SOON_MS,
	TEST_THAT_STARTS_PROCESSES,
	until,
	WAIT_FOR_A_CHILD_PROCESS_MS,
} from "./session.ts";

const LONGER_THAN_THE_TEARDOWN_MS = TEARDOWN_SOON_MS * 5;
const processEnd = fileURLToPath(new URL(join("..", "extension", "process-end.ts"), import.meta.url));

test("when the session quits in json or print mode, the process ends after the teardown of that mode", async () => {
	for (const mode of ["json", "print"]) {
		const run = runOnRealFilesAndGit();
		run.quit(mode);
		assert.equal(run.session.processEnds, 0, "the teardown of the mode runs first");
		await until(() => run.session.processEnds === 1, `the ${mode} mode ends the process`);
		assert.match(run.log(), new RegExp(`the process ends in ${TEARDOWN_SOON_MS} ms: ${mode} mode has quit`));
	}
});

test("a session in tui or rpc mode, and a session that is replaced, never ends the process", async () => {
	const shutdowns = [
		{ reason: "quit", mode: "tui" },
		{ reason: "quit", mode: "rpc" },
		{ reason: "reload", mode: "json" },
		{ reason: "fork", mode: "json" },
		{ reason: "new", mode: "print" },
	];
	for (const { reason, mode } of shutdowns) {
		const run = runOnRealFilesAndGit();
		run.session.on.session_shutdown?.({ reason }, { mode });
		await pause(LONGER_THAN_THE_TEARDOWN_MS);
		assert.equal(run.session.processEnds, 0, `${reason} in ${mode} mode`);
	}
});

test(
	"a process that a child with open pipes keeps alive ends after a quit in json mode, and so does the child",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const script = [
			`import { spawn } from "node:child_process";`,
			`import { endAfterTheTeardownOfPrintMode } from ${JSON.stringify(processEnd)};`,
			`const child = spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] });`,
			`process.stdout.write(String(child.pid) + "\\n");`,
			`endAfterTheTeardownOfPrintMode({ log() {} }, undefined, 50)({ reason: "quit" }, { mode: "json" });`,
		].join("\n");
		const engine = spawn(process.execPath, ["--input-type=module", "-e", script], {
			stdio: ["ignore", "pipe", "ignore"],
		});
		let output = "";
		engine.stdout.on("data", (chunk) => {
			output += String(chunk);
		});
		const exit = new Promise<number | null>((resolve) => engine.on("exit", resolve));
		let limit: NodeJS.Timeout | undefined;
		const stillAlive = new Promise<"still alive">((resolve) => {
			limit = setTimeout(() => resolve("still alive"), WAIT_FOR_A_CHILD_PROCESS_MS);
		});
		const code = await Promise.race([exit, stillAlive]);
		clearTimeout(limit);
		if (code === "still alive") {
			engine.kill("SIGKILL");
		}
		assert.equal(code, 0);
		const child = Number(output.trim());
		assert.ok(child > 0, `the child reported its pid: ${output}`);
		await until(() => !processAlive(child), "the child ends when its pipes close", WAIT_FOR_A_CHILD_PROCESS_MS);
	},
);
