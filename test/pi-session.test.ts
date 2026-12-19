import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE } from "../extension/record.ts";
import { type Attempt, traceOf } from "../host/attempt-trace.ts";
import { type PiUsage, piUsageIn } from "../host/pi-usage.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const HEADER = {
	type: "session",
	version: 3,
	id: "123e4567-e89b-42d3-a456-426614174000",
	timestamp: "2026-02-01T10:00:00.000Z",
	cwd: "/synthetic/private-workspace",
	parentSession: "/synthetic/123e4567-e89b-42d3-a456-426614174002.jsonl",
	text: "private-session-text",
};
const RETRY = { ...HEADER, id: "123e4567-e89b-42d3-a456-426614174001" };
const FIRST_REF = "41878f0a56634fcc8b74ba3f4f75082b";
const RETRY_REF = "f125baa547ee8b0db57b5cab0c301334";
const PRIVATE = /123e4567|1b039ae213a98195|synthetic|private-|parentSession|2026-02-01/;
const ATTEMPT: Attempt = {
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
		branch: "run/42",
		pullRequest: undefined,
		sandbox: undefined,
	},
};
const RESPONSE = JSON.stringify({
	type: "message_end",
	message: {
		role: "assistant",
		timestamp: 110,
		durationMs: 10,
		provider: "fake",
		model: "model",
		content: [{ type: "text", text: "public-answer" }],
		usage: { input: 5, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 9 },
	},
});
const FIRST = JSON.stringify(HEADER);
const SECOND = JSON.stringify(RETRY);
const NESTED = JSON.stringify({ type: "agent_start", session: RETRY });
const REF = "langfuse.trace.metadata.piSessionRef";
const STATE = "langfuse.trace.metadata.piSessionState";

async function scan(text: string) {
	const record = tempFolderOfATest("pi-session-");
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), text);
	const usage = await piUsageIn(record, new AbortController().signal);
	assert.doesNotMatch(JSON.stringify(usage), PRIVATE);
	return usage;
}

function trace(usage: PiUsage, attempt = 1, secrets: string[] = []) {
	const wire = traceOf(77, { ...ATTEMPT, attempt }, usage, secrets);
	assert.ok(wire);
	assert.doesNotMatch(wire, PRIVATE);
	const [root, ...children] = JSON.parse(wire).resourceSpans[0].scopeSpans[0].spans;
	assert.equal(root.name, "limen.attempt");
	assert.doesNotMatch(JSON.stringify(children), /piSession/);
	const fields = Object.fromEntries(
		root.attributes.map(({ key, value }: { key: string; value: unknown }) => [key, value]),
	);
	return { wire, root, children, fields };
}

test("a retry on one issue changes the private Pi reference, not the issue session or attempt ID rules", async () => {
	const complaint = { toolName: "complain", toolCallId: "feedback", args: { text: "private-complaint" } };
	const output = [
		NESTED,
		RESPONSE,
		JSON.stringify({ type: "tool_execution_start", ...complaint }),
		JSON.stringify({ type: "tool_execution_end", ...complaint, isError: false, result: "private-reply" }),
	].join("\n");
	const first = await scan(`${FIRST}\n${output}`);
	const replay = await scan(`${JSON.stringify({ ...HEADER, cwd: "/other" })}\r\n${output}`);
	const retry = await scan(`${SECOND}\n${output}`);
	assert.equal(first.piSessionRef, FIRST_REF);
	assert.deepEqual(replay, first);
	assert.equal(retry.piSessionRef, RETRY_REF);
	for (const [usage, attempt, ref] of [
		[first, 1, FIRST_REF],
		[retry, 2, RETRY_REF],
	] as const) {
		const { wire, root, children, fields } = trace(usage, attempt);
		assert.deepEqual(fields[REF], { stringValue: ref });
		assert.deepEqual(fields[STATE], { stringValue: "known" });
		assert.deepEqual(fields["session.id"], { stringValue: "github:77:42" });
		assert.equal(wire.split(ref).length, 2);
		assert.doesNotMatch(wire, /userId|user\.id/);
		assert.match(wire, /public-answer/);
		assert.equal(children.length, 2);
		const baseline = trace(await scan(output), attempt);
		assert.equal(root.traceId, baseline.root.traceId);
		assert.equal(root.spanId, baseline.root.spanId);
		assert.deepEqual(children, baseline.children);
		assert.deepEqual(fields["langfuse.trace.tags"], baseline.fields["langfuse.trace.tags"]);
	}
	assert.notEqual(trace(first).root.traceId, trace(retry, 2).root.traceId);
	assert.equal(trace(first, 1, [FIRST_REF]).fields[REF], undefined);
});

test("a header across reads needs no response or start facts; raw IDs and prefixes are not join keys", async () => {
	const header = JSON.stringify({ ...HEADER, text: "x".repeat(256 * 1024) });
	const usage = await scan(`${header}\n`);
	assert.deepEqual(usage, { piSessionRef: FIRST_REF });
	const { measurement, ...attempt } = ATTEMPT;
	const wire = traceOf(77, attempt, usage);
	assert.ok(wire);
	assert.match(wire, new RegExp(FIRST_REF));
	assert.doesNotMatch(wire, PRIVATE);
	for (const piSessionRef of [HEADER.id, FIRST_REF.slice(0, 12)]) {
		assert.equal(trace({ piSessionRef }).fields[REF], undefined);
	}
});

test("only a complete first Pi header can identify a session, independently of valid usage", async () => {
	const malformed = [
		{ version: 2 },
		{ version: "3" },
		{ type: "session_start" },
		{ id: undefined },
		{ id: "not-a-uuid" },
		{ id: HEADER.id.toUpperCase() },
		{ id: `${HEADER.id} ` },
		{ id: "00000000-0000-0000-0000-000000000000" },
		{ timestamp: "2026-02-30T10:00:00.000Z" },
		{ timestamp: undefined },
		{ cwd: "" },
		{ cwd: undefined },
	];
	for (const prefix of [
		"",
		`${NESTED}\n`,
		`\n${FIRST}\n`,
		`not JSON\n${FIRST}\n`,
		`${FIRST.slice(0, -1)}\n`,
		`${FIRST.replace("{", `{"id":"${RETRY.id}",`)}\n`,
		`${JSON.stringify({ ...HEADER, text: "x".repeat(1024 ** 2) })}\n${SECOND}\n`,
		...malformed.map((patch) => `${JSON.stringify({ ...HEADER, ...patch })}\n`),
	]) {
		const usage = await scan(`${prefix}${RESPONSE}`);
		assert.equal(usage.piSessionRef, undefined);
		assert.equal(usage.modelCalls, 1);
		assert.equal(usage.totalTokens, 9);
		const { fields } = trace(usage);
		assert.equal(fields[REF], undefined);
		assert.deepEqual(fields[STATE], { stringValue: "unknown" });
		assert.deepEqual(fields["langfuse.trace.metadata.piTotalTokens"], { intValue: "9" });
	}
	assert.equal((await scan(FIRST)).piSessionRef, undefined);
});

test("conflicting or unreadable later headers withdraw the reference, not the usage", async () => {
	for (const conflict of [
		SECOND,
		SECOND.replace("session", "se\\u0073sion"),
		`${SECOND}\n${FIRST}`,
		SECOND.slice(0, -1),
		JSON.stringify({ ...RETRY, text: "x".repeat(1024 ** 2) }),
	]) {
		const usage = await scan(`${FIRST}\n${RESPONSE}\n${conflict}\n${RESPONSE}`);
		assert.equal(usage.piSessionRef, undefined);
		assert.equal(usage.modelCalls, 2);
		assert.equal(usage.totalTokens, 18);
		const { fields } = trace(usage);
		assert.equal(fields[REF], undefined);
		assert.deepEqual(fields[STATE], { stringValue: "ambiguous" });
	}
});
