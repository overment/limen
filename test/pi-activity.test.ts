import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE } from "../extension/record.ts";
import { type Attempt, traceOf } from "../host/attempt-trace.ts";
import { piUsageIn } from "../host/pi-usage.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const header = {
	type: "session",
	version: 3,
	id: "123e4567-e89b-42d3-a456-426614174000",
	timestamp: "2026-02-01T10:00:00.000Z",
	cwd: "/synthetic",
};
const attempt: Attempt = {
	issue: 42,
	attempt: 1,
	role: "builder",
	machine: "worker",
	model: "fake/model off",
	started: 100,
	endedAt: 200,
	outcome: "ready",
	measurement: {
		publisher: "worker",
		workerOutcome: "ready",
		ownerHold: false,
		start: undefined,
		base: undefined,
		candidate: undefined,
		reviewedHead: undefined,
		branch: undefined,
		pullRequest: undefined,
		sandbox: undefined,
	},
};
const path = "synthetic/file.ts";
function call(toolCallId: string, toolName: string, timestamp: number, isError = false, offset = 1) {
	const details = { toolCallId, toolName };
	const args = toolName === "bash" ? { command: "pwd" } : { path, offset, limit: 10 };
	return [
		{ type: "tool_execution_start", ...details, args },
		{ type: "tool_execution_end", ...details, isError, durationMs: 2 },
		{ type: "message_end", message: { role: "toolResult", ...details, timestamp, durationMs: 2, isError } },
	];
}
async function metrics(events: unknown[], run = attempt, ending = "\n") {
	const record = tempFolderOfATest("pi-activity-");
	writeFileSync(
		join(record, ENGINE_OUTPUT_FILE),
		`${events.map((event) => (typeof event === "string" ? event : JSON.stringify(event))).join("\n")}${ending}`,
	);
	const usage = await piUsageIn(record, new AbortController().signal);
	const wire = traceOf(77, run, usage);
	assert.ok(wire);
	const trace = JSON.parse(wire);
	const [root] = trace.resourceSpans[0].scopeSpans[0].spans;
	const prefix = "langfuse.trace.metadata.piActivity";
	const result: Record<string, string> = {};
	const unchanged = [];
	for (const a of root.attributes) {
		if (!a.key.startsWith(prefix)) {
			unchanged.push(a);
			continue;
		}
		const field = a.key.slice(prefix.length);
		assert.match(field, /^(ReadPaths|RepeatReads|RepeatRanges|ChangedPaths|FirstChangeMs)$/);
		assert.ok(!Object.hasOwn(result, field));
		assert.match(a.value.stringValue, /^\d+$/);
		assert.deepEqual(a, { key: a.key, value: { stringValue: a.value.stringValue } });
		result[field] = a.value.stringValue;
	}
	root.attributes = unchanged;
	const baseline = { ...usage };
	delete baseline.activity;
	assert.equal(JSON.stringify(trace), traceOf(77, run, baseline));
	return result;
}

test("Pi activity separates revisiting a path from repeating a range and counts only successful changes", async () => {
	const events = [
		header,
		...call("one", "read", 110),
		...call("two", "read", 115, false, 7),
		...call("three", "read", 120),
		...call("four", "edit", 130, true),
		...call("five", "write", 150),
		...call("six", "edit", 160),
		...call("seven", "complain", 170),
	];
	assert.deepEqual(await metrics(events), {
		ReadPaths: "1",
		RepeatReads: "2",
		RepeatRanges: "1",
		ChangedPaths: "1",
		FirstChangeMs: "50",
	});
	assert.deepEqual(await metrics([header, ...call("one", "read", 110, true)]), {
		ReadPaths: "0",
		RepeatReads: "0",
		RepeatRanges: "0",
		ChangedPaths: "0",
	});
});

test("a lost read update makes activity unknown even beside a complete bash call", async () => {
	const update = {
		type: "tool_execution_update",
		toolCallId: "lost",
		toolName: "read",
		args: { path },
		partialResult: { content: [] },
	};
	const [start, end, result] = call("b", "bash", 110);
	const progress = { ...start, type: "tool_execution_update", partialResult: { content: [] } };
	const bash = [header, start, progress, progress, end, result];
	assert.deepEqual(await metrics(bash), { ReadPaths: "0", RepeatReads: "0", RepeatRanges: "0", ChangedPaths: "0" });
	assert.deepEqual(await metrics([...bash, update]), {});
});

test("a truncated event after a complete bash call withholds Pi activity, not a missing final newline", async () => {
	const bash = [header, ...call("b", "bash", 110)];
	const zero = { ReadPaths: "0", RepeatReads: "0", RepeatRanges: "0", ChangedPaths: "0" };
	for (const ending of ["", "\n"]) {
		assert.deepEqual(await metrics(bash, attempt, ending), zero);
		assert.deepEqual(await metrics([...bash, { type: "agent_end" }], attempt, ending), zero);
		for (const prefix of ['{"type":"tool_exec', '{"type":"mess', '{"ty', '{"args":{},"type":"tool_']) {
			assert.deepEqual(await metrics([...bash, prefix], attempt, ending), {});
		}
	}
	assert.deepEqual(await metrics([...bash, '{"args":{}'], attempt, ""), {});
});

test("Pi activity accepts repeated updates only for a matching active call", async () => {
	const [start, end, result] = call("r", "read", 130);
	const update = { ...start, type: "tool_execution_update", partialResult: { content: [] } };
	assert.deepEqual(await metrics([header, start, update, update, end, result]), {
		ReadPaths: "1",
		RepeatReads: "0",
		RepeatRanges: "0",
		ChangedPaths: "0",
	});
	for (const events of [
		[start, end, update, result],
		[start, end, result, update],
		[start, { ...update, toolName: "write" }, end, result],
		[start, { ...update, args: { path: "other", limit: 10 } }, end, result],
		[start, { ...update, args: { path, offset: 2, limit: 10 } }, end, result],
	]) {
		assert.deepEqual(await metrics([header, ...events]), {});
	}
});

test("Pi activity refuses ambiguous, truncated, unmatched, malformed and oversized samples", async () => {
	const read = call("r", "read", 130);
	for (const events of [
		read,
		[header],
		[header, ...read, header],
		[header, ...read, '{"type":"tool_execution_end"'],
		[header, ...read, ...read],
		[header, ...read, read[0]],
		[header, ...read.slice(1)],
		[header, { ...read[0], args: {} }, ...read.slice(1)],
		[header, read[0], { ...read[1], toolName: "write" }, read[2]],
		[header, read[0], { ...read[1], isError: undefined }, read[2]],
		[header, ...Array.from({ length: 257 }, (_, i) => call(String(i), "read", 110)).flat()],
	]) {
		assert.deepEqual(await metrics(events), {});
	}
});

test("first change requires a timed successful result within the actual attempt", async () => {
	for (const end of [0, 99, 201]) {
		assert.equal((await metrics([header, ...call("i", "edit", end)])).FirstChangeMs, undefined);
	}
	const writes = [header, ...call("i", "edit", 151)];
	assert.equal((await metrics(writes, { ...attempt, started: undefined })).FirstChangeMs, undefined);
	assert.equal((await metrics(writes.slice(0, -1))).FirstChangeMs, undefined);
});
