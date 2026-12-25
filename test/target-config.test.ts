import assert from "node:assert/strict";
import { test } from "node:test";
import { configOfContent, parseMachineConfig, readMachineConfig } from "../host/config.ts";
import { repositoriesOfEachTick, sandboxForStart, settingsOf } from "../host/settings.ts";
import { hostsOfThisTick } from "../host/watch-hosts.ts";
import { memoryOf, type WatchMemory } from "../host/watch-reads.ts";
import { ALPHA, BETA, watchWorld } from "./watch-world.ts";

const repository = "octo/Alpha";
const target = "feature/Next-1.0_rc";
const configured = { repositories: [repository, BETA], targetBranches: { [repository]: target } };

test("targetBranches names each repository once with its full configured spelling", () => {
	for (const targetBranches of [
		null,
		[],
		{},
		"next",
		{ Alpha: target },
		{ "rook/Alpha": target },
		{ [ALPHA]: target },
		{ [repository]: target, [ALPHA]: "other" },
	]) {
		const config = configOfContent("config", { ...configured, targetBranches });
		assert.match(String(config), /targetBranches/);
	}
	const repeated = '"octo/Alpha":"next","octo/\\u0041lpha":"other"';
	assert.throws(() => parseMachineConfig(`{"targetBranches":{${repeated}}}`), /targetBranches.*duplicate JSON keys/);
	assert.throws(() => parseMachineConfig('{"targetBranches":{},"targetBranches":{}}'), /duplicate JSON keys/);
});

test("a target is a short branch name, not a revision, ref path, option or run branch", () => {
	const read = (branch: unknown) =>
		configOfContent("config", { ...configured, targetBranches: { [repository]: branch } });
	for (const branch of ["main", "feature/next", target, "release/2026/12"]) {
		const config = read(branch);
		assert.ok(typeof config !== "string", String(config));
		assert.deepEqual(config.targetBranches, { [ALPHA]: branch });
	}
	for (const branch of [
		null,
		1,
		["main"],
		{},
		"",
		" main",
		"main\n",
		"a\0b",
		"../other",
		"a..b",
		"feature/.",
		"feature/.hidden",
		"next.",
		"next.lock/more",
		"next.LOCK",
		"/next",
		"next/",
		"next//more",
		"--upload-pack",
		"next:other",
		"next~1",
		"next^",
		"next@{1}",
		"next\\more",
		"next*",
		"next;echo",
		"HEAD",
		"head",
		"FETCH_HEAD",
		"run/7",
		"Run/next",
		"refs/heads/next",
		"heads/next",
		"tags/next",
		"remotes/origin/next",
		"origin/next",
		"deadbeef",
		"a".repeat(40),
		"A".repeat(64),
	]) {
		assert.match(String(read(branch)), /targetBranches/, JSON.stringify(branch));
	}
});

test("a changed target excludes only that repository until restart or restoration, even between poll and start", async () => {
	const world = watchWorld(configured.repositories);
	world.writeConfig(configured);
	const config = readMachineConfig({ path: world.configFile }, world.parts);
	assert.ok(typeof config !== "string", String(config));
	const settings = settingsOf(config, { machine: undefined, places: undefined }, world.parts);
	assert.deepEqual(settings.targetBranches, { [ALPHA]: target });
	const parts = { ...world.parts, memory: new Map(), print: (line: string) => world.lines.push(line) };
	const hosts = await hostsOfThisTick(parts, settings, config.repositories, new Map(), []);
	const alpha = hosts.get(repository);
	const beta = hosts.get(BETA);
	assert.ok(alpha && typeof alpha !== "string", String(alpha));
	assert.ok(beta && typeof beta !== "string", String(beta));
	assert.equal(alpha.targetBranch, target);
	assert.equal(beta.targetBranch, undefined);
	assert.ok(alpha.sandboxAtStart && beta.sandboxAtStart);
	assert.deepEqual(alpha.sandboxAtStart(), sandboxForStart(settings.sandbox, repository, world.configFile, parts));
	const watched = repositoriesOfEachTick(config, parts.print, parts);
	assert.deepEqual(watched(), config.repositories);
	world.writeConfig({ ...configured, targetBranches: { [repository]: target.toLowerCase() } });
	assert.throws(alpha.sandboxAtStart, /Cannot confirm/);
	assert.doesNotThrow(beta.sandboxAtStart);
	assert.deepEqual(watched(), [BETA]);
	assert.match(world.lines.join("\n"), /restart of the watch.*targetBranches/);
	world.writeConfig({ repositories: config.repositories });
	assert.throws(alpha.sandboxAtStart, /Cannot confirm/);
	assert.deepEqual(watched(), [BETA]);
	world.writeConfig({ ...configured, targetBranches: { ...configured.targetBranches, [BETA]: "next" } });
	assert.throws(beta.sandboxAtStart, /Cannot confirm/);
	assert.doesNotThrow(alpha.sandboxAtStart);
	assert.deepEqual(watched(), [repository]);
	const added = "octo/new";
	world.writeConfig({
		repositories: [...config.repositories, added],
		targetBranches: { ...configured.targetBranches, [added]: "next" },
	});
	assert.deepEqual(watched(), config.repositories);
	world.writeConfig(configured);
	assert.deepEqual(watched(), config.repositories);
	world.writeConfig({ ...configured, targetBranches: { [repository]: "HEAD" } });
	assert.deepEqual(watched(), config.repositories);
	assert.throws(alpha.sandboxAtStart, /Cannot confirm/);
});

test("watch reads and landing observations do not survive a change of target", () => {
	const memory: WatchMemory = new Map();
	const identity = { markAuthor: "builder", reviewerLogin: undefined };
	const first = memoryOf(memory, repository, identity);
	const next = { ...identity, targetBranch: target };
	const changed = memoryOf(memory, repository, next);
	assert.notEqual(changed.issues, first.issues);
	assert.notEqual(changed.landing, first.landing);
	assert.equal(memoryOf(memory, repository, next), changed);
	assert.notEqual(memoryOf(memory, repository, { ...next, targetBranch: target.toLowerCase() }), changed);
});
