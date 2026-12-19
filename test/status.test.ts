import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openRunRecord } from "../extension/record.ts";
import { trackStatus } from "../extension/status.ts";
import { runOnRealFilesAndGit } from "./session.ts";

test("the status file follows the session: starting, working with the tool, waiting, done", async () => {
	const run = runOnRealFilesAndGit({ firstRunStarted: false });
	assert.equal(run.status().state, "starting");
	run.session.on.agent_start?.();
	assert.deepEqual([run.status().state, run.status().detail], ["working", ""]);
	run.session.on.tool_execution_start?.({ toolName: "bash" });
	assert.deepEqual([run.status().state, run.status().detail], ["working", "bash"]);
	run.session.on.agent_settled?.();
	assert.equal(run.status().state, "waiting");
	run.session.on.agent_start?.();
	await run.reflect({ outcome: "ready", summary: "s" });
	assert.equal(await run.call("finish", { outcome: "ready", summary: "s" }), "done");
	assert.deepEqual([run.status().state, run.status().detail], ["done", "ready"]);
});

test("the status file counts the tool calls of the session: 0 until the first one, and a turn with no tool adds none", () => {
	const run = runOnRealFilesAndGit({ firstRunStarted: false });
	const tools = () => JSON.parse(readFileSync(join(run.dir, "status.json"), "utf8")).tools;
	assert.equal(tools(), 0);
	run.session.on.agent_start?.();
	assert.equal(tools(), 0);
	run.session.on.tool_execution_start?.({ toolName: "bash" });
	run.session.on.tool_execution_start?.({ toolName: "read" });
	run.session.on.agent_settled?.();
	assert.equal(tools(), 2);
});

test("nothing after finish changes done", async () => {
	const run = runOnRealFilesAndGit();
	await run.reflect({ outcome: "ready", summary: "s" });
	await run.call("finish", { outcome: "ready", summary: "s" });
	run.session.on.agent_start?.();
	run.session.on.tool_execution_start?.({ toolName: "bash" });
	run.session.on.agent_settled?.();
	assert.deepEqual([run.status().state, run.status().detail], ["done", "ready"]);
});

test("finished is the last phase: later work or a second finish changes neither the phase nor the file", () => {
	const run = runOnRealFilesAndGit();
	const status = trackStatus(openRunRecord(run.dir), "builder");
	status.finished("blocked");
	status.working("bash");
	status.waiting();
	status.finished("ready");
	assert.equal(status.phase(), "finished");
	assert.deepEqual([run.status().state, run.status().detail], ["blocked", "blocked"]);
});

test("a finished run whose outcome asks the owner reads blocked, as its publication does: blocked of each role, and nothing-to-do of a builder; continue asks nobody and reads done", () => {
	const ends = [
		["builder", "nothing-to-do", "blocked"],
		["builder", "blocked", "blocked"],
		["builder", "continue", "done"],
		["reviewer", "request-changes", "done"],
	] as const;
	for (const [role, outcome, state] of ends) {
		const run = runOnRealFilesAndGit();
		trackStatus(openRunRecord(run.dir), role).finished(outcome);
		assert.deepEqual([run.status().state, run.status().detail], [state, outcome], `${role} ${outcome}`);
	}
});

test("a record folder that is deleted under a live session does not break the session", () => {
	const run = runOnRealFilesAndGit();
	rmSync(run.dir, { recursive: true });
	assert.doesNotThrow(() => {
		run.session.on.agent_start?.();
		run.session.on.tool_execution_start?.({ toolName: "bash" });
		run.session.on.agent_settled?.();
		run.quit();
	});
});
