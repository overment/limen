import assert from "node:assert/strict";
import { test } from "node:test";
import { ruleOfFile } from "../github/repository-rule.ts";
import { configOfContent, parseMachineConfig } from "../host/config.ts";

const name = "Octo/alpha";
const repositories = [name];
const command = "npm run check";

test("the retired landing field is unknown and permits no merge", () => {
	const read = ruleOfFile('{"merge":"ready","landing":"studio"}');
	assert.match(read.problem ?? "", /field "landing", which is not known/);
	assert.equal(read.rule.merge, "owner");
});

test("only the operator grants a sandboxed command and bounded timeout to a listed repository", () => {
	const read = (mergeCheck: unknown, sandbox = "bwrap") =>
		configOfContent("config", { repositories, mergeCheck, sandbox }, { platform: "linux", home: "/home/developer" });
	const valid = { [name]: { command } };
	const config = read(valid);
	assert.ok(typeof config !== "string", String(config));
	assert.deepEqual(config.mergeCheck, { "octo/alpha": { command, timeoutMs: 600_000 } });
	assert.match(String(read(valid, "none")), /mergeCheck/);
	for (const change of [{ command: " " }, { timeoutMs: 0 }, { timeoutMs: 2 ** 31 }, { other: true }]) {
		assert.match(String(read({ [name]: { command, ...change } })), /mergeCheck/);
	}
	assert.match(String(read({ "octo/beta": { command } })), /mergeCheck/);
	assert.throws(() => parseMachineConfig('{"mergeCheck":{"Octo/alpha":{"command":"a","command":"b"}}}'), /duplicate/);
});
