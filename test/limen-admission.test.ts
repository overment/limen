import assert from "node:assert/strict";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { limenWorld } from "./limen-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

test("admission explains a proposed issue locally without dispatch, fallbacks or printing label text", async (t) => {
	const { parts, calls } = limenWorld();
	const home = realpathSync(parts.watch.home);
	const config = join(home, "settings");
	const deep = { provider: "one", model: "large-model", thinking: "high" };
	writeFileSync(config, JSON.stringify({ repositories: ["private/project"], places: ["mac"], engines: { deep } }));
	const forbidden = () => assert.fail("no engine, GitHub or Git");
	const network = t.mock.method(globalThis, "fetch", forbidden);
	const watch = {
		...parts.watch,
		home,
		environment: { LIMEN_CONFIG: config },
		store: forbidden,
		git: forbidden,
		gh: forbidden,
	};
	async function check(labels: string[], state: string, expected = 1) {
		const script = scriptedTerminal();
		const code = await dispatch(["doctor", "--admission", ...labels, "--json"], {
			...parts,
			watch,
			terminal: script.terminal,
			stopSignal: forbidden,
		});
		assert.equal(code, expected, script.raw());
		assert.doesNotMatch(script.raw(), /secret|private|researcher/);
		if (expected !== 2) {
			assert.deepEqual(JSON.parse(script.raw()), { scope: "local-labels", state, eligibility: "not-checked" });
		}
	}
	await check(["run:mac"], "served", 0);
	await check(["run:mac", "role:builder", "review"], "served", 0);
	await check(["run:mac", "role:researcher"], "unsupported-role");
	await check(["run:mac", "role:investigator", "review"], "unsupported-role");
	await check(["run:mac", "role:reviewer"], "unsupported-role");
	await check(["run:mac", "role:"], "unsupported-role");
	await check(["run:mac", "role:builder", "Role:secret"], "conflicting-roles");
	await check(["run:mac", "run:linux"], "conflicting-places");
	await check(["run:"], "invalid-place");
	await check(["run:secret/other"], "invalid-place");
	await check(["role:builder"], "no-place");
	await check(["RUN:mac"], "unserved-place");
	await check(["run:other"], "unserved-place");
	await check(["run:mac", "needs-owner"], "held");
	await check(["run:mac", "stop"], "stopped");
	await check(["run:mac", "engine:deep"], "served", 0);
	await check(["run:mac", "Engine:Deep", "review"], "served", 0);
	await check(["run:mac", "engine:secret"], "unserved-engine");
	await check(["run:mac", "engine:"], "unserved-engine");
	await check(["run:other", "engine:secret"], "unserved-place");
	await check(["run:mac", "engine:deep", "engine:secret"], "conflicting-engines");
	await check(["engine:deep"], "no-place");
	await check(["run:mac", "--engine"], "", 2);
	writeFileSync(config, "bad");
	await check(["run:mac"], "unknown-configuration");
	assert.deepEqual(calls, []);
	assert.equal(network.mock.callCount(), 0);
});
