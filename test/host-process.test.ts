import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { test } from "node:test";
import { processAlive, stopProcessTree } from "../host/process.ts";
import { TEST_THAT_STARTS_PROCESSES, until } from "./session.ts";

const LONG_ENOUGH_FOR_THE_CHILD_TO_END = "0.3";

test(
	"a stop of an engine that ended, and that Node did not collect yet, is no failure: the signal to its group is refused on a Mac, and the process is gone",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const ended = spawn(process.execPath, ["-e", "process.exit(3)"], { detached: true, stdio: "ignore" });
		const pid = ended.pid ?? 0;
		assert.ok(pid > 0);
		execFileSync("sleep", [LONG_ENOUGH_FOR_THE_CHILD_TO_END]);
		assert.equal(processAlive(pid), true, "the ended process is still in the table, because this test blocked Node");
		assert.doesNotThrow(() => stopProcessTree(pid, "SIGKILL"));
		await until(() => !processAlive(pid), "Node collects the ended process");
		assert.doesNotThrow(() => stopProcessTree(pid, "SIGKILL"));
	},
);
