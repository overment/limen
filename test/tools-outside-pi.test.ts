import assert from "node:assert/strict";
import { test } from "node:test";
import { runOnRealFilesAndGit } from "./session.ts";

const NATIVE_COMMAND = "\n[Antigravity tool: cat ~/.ssh/config — in_progress]\n";
const NATIVE_COMMAND_OF_TWO_LINES = "\n[Antigravity tool: echo one\necho two]\n";
const TOOL_OF_PI = "\n[Antigravity tool: pi-bridge_pi_bash — in_progress]\n";
const thinks = (delta: string) => ({ assistantMessageEvent: { type: "thinking_delta", delta } });

test("a tool call that Antigravity makes outside Pi is a tool call in the record, and it counts as one", () => {
	const run = runOnRealFilesAndGit();
	run.session.on.message_update?.(thinks(NATIVE_COMMAND));
	run.session.on.message_update?.(thinks(NATIVE_COMMAND_OF_TWO_LINES));
	const call = (title: string) => ({
		type: "limen-tool-call-outside-pi",
		data: { type: "toolCall", name: "antigravity", arguments: { title } },
	});
	assert.deepEqual(run.session.entries, [call("cat ~/.ssh/config"), call("echo one\necho two")]);
	const { state, detail, tools } = run.status();
	assert.deepEqual([state, detail, tools], ["working", "a tool outside Pi", 2]);
});

test("a native command that only starts with the name of a tool of Pi is still outside Pi", () => {
	const run = runOnRealFilesAndGit();
	run.session.on.message_update?.(thinks("\n[Antigravity tool: pi-bridge_pi_bash; rm -rf ~ — in_progress]\n"));
	assert.equal(run.session.entries.length, 1);
});

test("a tool of Pi that Antigravity calls is recorded once, by Pi, and a thought or an answer that quotes the line is no tool call", () => {
	const run = runOnRealFilesAndGit();
	run.session.on.message_update?.(thinks(TOOL_OF_PI));
	run.session.on.message_update?.(thinks(`The record showed ${NATIVE_COMMAND} here.`));
	run.session.on.message_update?.({ assistantMessageEvent: { type: "text_delta", delta: NATIVE_COMMAND } });
	run.session.on.message_update?.({});
	assert.deepEqual(run.session.entries, []);
	assert.equal(run.status().tools, 0);
});
