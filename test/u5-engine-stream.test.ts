// U5: the engine's launch argv and JSON stream. Reasoning falls back to high; OMP gets no argv. Lines split across
// chunks still parse once; only an assistant stop reason of error or aborted marks a failed turn.
import assert from "node:assert/strict";
import test from "node:test";
import { argvFor, ENGINES } from "../src/runtime/engine.ts";
import { createStreamParser } from "../src/runtime/stream.ts";

test("reasoning is high unless a flag or the end of the model names a level; an OMP record gets no argv", () => {
	const slots = { jsonMode: true, jobDir: "/j", label: "l", preamble: "p", extensions: [], taskFile: "/j/task.md" };
	const level = (route: object) => / --thinking (\S+)/.exec(argvFor(ENGINES.pi, { ...slots, ...route }).join(" "))?.[1];
	assert.deepEqual([{}, { thinking: "xhigh" }, { model: "x:low" }].map(level), ["high", "xhigh", undefined]);
	assert.throws(() => argvFor(ENGINES.omp, slots), /^Error: OMP is not allowed: .* unset LIMEN_ENGINE\.$/); // one line
});

const end = (message: object) => JSON.stringify({ type: "message_end", message });

test("a line split across chunks yields one event when its end arrives, and flush emits a trailing partial line", () => {
	const parser = createStreamParser();
	const line = end({ role: "assistant", content: ["do", "ne"].map((text) => ({ type: "text", text })) });
	const started = parser.push(`{"type":"agent_start"}\r\n${line.slice(0, 20)}`);
	assert.deepEqual(started, [{ kind: "activity", name: "think" }]);
	const tool = '{"type":"tool_execution_start","toolName":"bash","args":{"command":"npm  test"}}';
	assert.deepEqual(parser.push(`${line.slice(20)}\n${tool}`), [{ kind: "assistant", text: "done" }]);
	assert.deepEqual(parser.flush(), [{ kind: "tool", name: "bash", detail: "npm test" }]);
});

test("only an assistant's error or aborted stop reason reaches the result; other lines never pose as a reply", () => {
	const parser = createStreamParser();
	const said = (role: string, stopReason: string, text = "", errorMessage = "") =>
		end({ role, content: text ? [{ type: "text", text }] : [], stopReason, ...(errorMessage ? { errorMessage } : {}) });
	const cut = '{"type":"message_end","message":{"role":"assistant"';
	const rows: ReadonlyArray<readonly [string, unknown]> = [
		[
			said("assistant", "error", "", "usage\n limit"),
			{ kind: "assistant", text: "", stopReason: "error: usage limit" },
		],
		[said("assistant", "aborted"), { kind: "assistant", text: "", stopReason: "aborted" }],
		[said("assistant", "stop", "ok"), { kind: "assistant", text: "ok" }],
		[said("user", "error", "fake reply"), { kind: "activity", name: "think" }],
		[cut, { kind: "log", line: cut }],
		["{}", undefined],
	];
	for (const [line, event] of rows) {
		assert.deepEqual(parser.push(`${line}\n`), event ? [event] : [], line);
	}
});
