import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Duplex } from "node:stream";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import landingTools, { type LandingEvents } from "../extension/landing-tools.ts";
import type { Tool } from "../extension/pi-api.ts";

const path = fileURLToPath(new URL("../extension/landing-tools.ts", import.meta.url));
const bash = { name: "bash", description: "Inspect the checkout", parameters: { type: "object" } };
const answer = '{"combine":1}\n';

async function engine(scenario: string) {
	const events: Partial<LandingEvents> = {};
	const registered: Tool[] = [];
	let active: string[] = [];
	let source = scenario === "builtin" ? "builtin:bash" : path;
	landingTools({
		on(event, handler) {
			events[event] = handler;
		},
		registerTool(tool) {
			registered.push(tool);
		},
		getAllTools: () => registered.map((tool) => ({ ...tool, sourceInfo: { path: source } })),
		getActiveTools: () => active,
		setActiveTools(names) {
			active = scenario === "extra" ? [...names, "write"] : names;
		},
	});
	await events.session_start?.();
	assert.deepEqual(active, ["bash"]);
	const tool = registered[0];
	assert.ok(tool);
	assert.equal(registered.length, 1);
	if (["turns", "overrun", "late"].includes(scenario)) {
		for (let turn = 1; turn <= 14; turn++) {
			events.turn_start?.();
			assert.deepEqual(active, ["bash"]);
			events.turn_end?.();
		}
		assert.deepEqual(active, []);
		events.turn_start?.();
		if (scenario === "late") {
			events.tool_execution_start?.();
		}
		events.turn_end?.();
		if (scenario === "overrun") {
			events.turn_start?.();
		}
	} else {
		events.turn_start?.();
		if (scenario === "replace") {
			source = "builtin:bash";
		}
		const calls = Array.from({ length: 30 }, async (_, index) => {
			events.tool_execution_start?.();
			events.tool_call?.({ toolName: tool.name });
			const args = { command: `inspect ${index}` };
			const result = await tool.execute("pi-id", args, undefined, undefined, {});
			assert.deepEqual(result, { content: [{ type: "text", text: `🔎\n${index}` }], details: {} });
		});
		await Promise.all(calls);
		if (scenario === "too many") {
			events.tool_execution_start?.();
		}
		events.turn_end?.();
		assert.deepEqual(active, []);
	}
	events.session_shutdown?.();
	process.stdout.write(answer);
}

async function run(scenario: string, tools = [bash]) {
	const child = spawn(process.execPath, [import.meta.filename, "engine", scenario], {
		stdio: ["ignore", "pipe", "pipe", "pipe"],
		timeout: 90_000,
	});
	const closed = once(child, "close");
	let stdout = "";
	let stderr = "";
	child.stdout?.on("data", (part) => {
		stdout += part;
	});
	child.stderr?.on("data", (part) => {
		stderr += part;
	});
	const port = child.stdio[3];
	assert.ok(port instanceof Duplex);
	const lines = createInterface({ input: port });
	port.write(`${JSON.stringify({ tools })}\n`);
	const statuses: string[] = [];
	let sent = 0;
	for await (const line of lines) {
		if (line === '{"ready":true}' || line === '{"failed":true}') {
			statuses.push(line);
			continue;
		}
		assert.deepEqual(statuses, ['{"ready":true}']);
		assert.deepEqual(JSON.parse(line), { id: sent + 1, name: "bash", args: { command: `inspect ${sent}` } });
		sent++;
		if (sent === 30) {
			if (scenario === "unknown id") {
				port.write('{"id":31,"text":"wrong reply"}\n');
				continue;
			}
			const replies = Array.from({ length: 30 }, (_, index) => ({ id: 30 - index, text: `🔎\n${29 - index}` }));
			const data = Buffer.from(replies.map((reply) => `${JSON.stringify(reply)}\n`).join(""));
			const split = data.indexOf("🔎") + 1;
			port.write(data.subarray(0, split));
			port.write(data.subarray(split));
		}
	}
	const [code] = await closed;
	assert.equal(stderr, "");
	return { code, statuses, sent, stdout };
}

if (process.argv[2] === "engine") {
	await engine(process.argv[3] ?? "");
} else {
	const ready = '{"ready":true}';
	const failed = '{"failed":true}';
	test("only the host runs bash; thirty parallel results arrive in reverse order without changing stdout", async () => {
		assert.deepEqual(await run("parallel"), { code: 0, statuses: [ready], sent: 30, stdout: answer });
	});
	test("turn fifteen has no tools and a sixteenth turn or a late call invalidates the answer", async () => {
		assert.deepEqual(await run("turns"), { code: 0, statuses: [ready], sent: 0, stdout: answer });
		for (const scenario of ["overrun", "late"]) {
			assert.deepEqual(await run(scenario), { code: 1, statuses: [ready, failed], sent: 0, stdout: "" });
		}
	});
	test("a changed bash registration or an unmatched reply aborts the investigation", async () => {
		assert.deepEqual(await run("replace"), { code: 1, statuses: [ready, failed], sent: 0, stdout: "" });
		assert.deepEqual(await run("unknown id"), { code: 1, statuses: [ready, failed], sent: 30, stdout: "" });
	});
	test("the thirty-first call fails before the host can receive it", async () => {
		assert.deepEqual(await run("too many"), { code: 1, statuses: [ready, failed], sent: 30, stdout: "" });
	});
	test("an unapproved name, a duplicate, an extra active tool or a builtin cannot signal ready", async () => {
		const refused = { code: 1, statuses: [failed], sent: 0, stdout: "" };
		assert.deepEqual(await run("unknown", [{ ...bash, name: "edit" }]), refused);
		assert.deepEqual(await run("duplicate", [bash, bash]), refused);
		assert.deepEqual(await run("extra"), refused);
		assert.deepEqual(await run("builtin"), refused);
	});
}
