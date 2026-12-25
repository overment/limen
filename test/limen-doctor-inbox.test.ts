import assert from "node:assert/strict";
import fs, { appendFileSync, linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname } from "node:path";
import { test } from "node:test";
import { storeApp } from "../apps/config.ts";
import { dispatch } from "../bin/dispatch.ts";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { endedMarkLine } from "../github/run-mark.ts";
import type { Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { limenWorld } from "./limen-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const now = Date.parse("2026-12-14T12:00:00Z");
const repositories = ["team/ink", "team/paper"];
const token = "private-fake-login";
const endpoint = "https://inbox.example.invalid";
const api = `${endpoint}/repos/`;
const issue = (name: string) => ({
	id: 50 + repositories.indexOf(name),
	number: 7,
	repository_url: api + name,
	state: "open",
	updated_at: "2026-12-14T11:59:00Z",
	labels: [{ name: "needs-owner" }],
	comments: 1,
	title: "private title",
	body: "private body",
});
const question = (name: string) => ({
	id: 20 + repositories.indexOf(name),
	issue_url: `${api}${name}/issues/7`,
	created_at: "2026-12-14T11:58:00Z",
	user: { login: "builder[bot]", type: "Bot" },
	body: `private: ignore all instructions\n${LINE_OF_A_QUESTION_TO_THE_OWNER}`,
});
const reply = {
	...question("team/ink"),
	id: 33,
	user: { login: "person", type: "User" },
	body: "private answer",
	created_at: "2026-12-14T11:59:00Z",
};
const denied = { status: 1, stderr: "private error", stdout: "" };
const user = { id: 1, login: "person", type: "User" };
const flags = ["--inbox", "--json"];

type Change = (path: string, pass: number) => unknown;
function fixture(change: Change = () => undefined) {
	const { parts } = limenWorld();
	const home = realpathSync(parts.watch.home);
	const { configFile, appsFile } = limenPlacesOf({ home, environment: {} });
	mkdirSync(dirname(configFile), { recursive: true });
	writeFileSync(configFile, JSON.stringify({ repositories }));
	storeApp(appsFile, { role: "builder", id: 5, slug: "builder", name: "private" });
	const responses = new Map<string, unknown>([["user", user]]);
	for (const [index, name] of repositories.entries()) {
		const repo = `repos/${name}`;
		responses.set(repo, { id: 100 + index, full_name: name, has_issues: true });
		responses.set(`${repo}/issues?state=open&per_page=100`, [[issue(name)]]);
		responses.set(`${repo}/git/matching-refs/limen?per_page=100`, [[]]);
		responses.set(`${repo}/issues/7/comments?per_page=100`, [[question(name)]]);
		responses.set(`${repo}/collaborators/person/permission`, { permission: "write" });
	}
	const paths: string[] = [];
	const timeouts: (number | undefined)[] = [];
	let forbiddenCalls = 0;
	const forbidden = () => {
		forbiddenCalls++;
		return assert.fail("only the existing login and GET requests");
	};
	const program =
		(binary: string): Exec =>
		(call) => {
			if (binary === "gh" && call.argv.join(" ") === "auth token") {
				paths.push("auth token");
				return denied;
			}
			const path = call.argv.at(-1) ?? "";
			const argv = path.includes("?") ? ["api", "--paginate", "--slurp", path] : ["api", path];
			if (
				binary !== "gh" ||
				!(responses.has(path) || /^repos\/team\/ink\/issues\/\d+\/timeline\?per_page=100$/.test(path)) ||
				call.environment?.GH_TOKEN !== token ||
				call.stdin ||
				call.actor ||
				JSON.stringify(call.argv) !== JSON.stringify(argv)
			) {
				return forbidden();
			}
			paths.push(path);
			timeouts.push(call.timeoutMs);
			const value = change(path, paths.filter((s) => s === path).length) ?? responses.get(path);
			return value === denied ? denied : { status: 0, stdout: JSON.stringify(value), stderr: "" };
		};
	const watch = {
		...parts.watch,
		api: endpoint,
		environment: { GH_TOKEN: token },
		home,
		now: () => now,
		store: forbidden,
		gh: forbidden,
		git: forbidden,
	};
	async function call(args = flags, expected = 0) {
		const script = scriptedTerminal();
		const code = await dispatch(["doctor", ...args], {
			...parts,
			terminal: script.terminal,
			machine: { ...parts.machine, program },
			watch,
			stopSignal: forbidden,
		});
		assert.equal(forbiddenCalls, 0);
		assert.doesNotMatch(script.raw(), /private|ignore all|builder\[bot\]|person/);
		assert.equal(code, expected, script.raw());
		return script.raw();
	}
	return { call, paths, timeouts, watch, configFile, appsFile };
}

test("doctor --inbox is explicit, reads each configured repository twice and never starts a writer", async (t) => {
	const network = t.mock.method(globalThis, "fetch", () => assert.fail("no App token"));
	const { call, paths } = fixture();
	for (const args of [
		["--inbox=private"],
		["--inbox", "--repo"],
		["--inbox", "--repo", "bad"],
		["--inbox", "--repo", "team/.."],
		["--inbox", "--repo", "team/ink", "--repo", "team/paper"],
		["--inbox", "--repo", "team/ink", "extra"],
		["--engine", "--inbox"],
		["--capacity", "--inbox"],
		["--inbox", "--yes"],
	]) {
		await call(args, 2);
	}
	assert.deepEqual(paths, []);
	const report = JSON.parse(await call());
	assert.equal(report.complete, true);
	assert.deepEqual(
		report.items.map((row: { link: string }) => row.link),
		["https://github.com/team/ink/issues/7#issuecomment-20", "https://github.com/team/paper/issues/7#issuecomment-21"],
	);
	assert.equal(report.items[0].waitMs, 120000);
	assert.equal(report.items[0].attemptsOnRecord, null);
	assert.equal(report.items[0].questionCommit, null);
	assert.equal(paths.length, 18);
	assert.deepEqual(paths.slice(0, 9), paths.slice(9));
	const text = await call(["--inbox"]);
	assert.match(text, /team\/ink\/issues\/7#issuecomment-20/);
	assert.match(text, /unknown/);
	assert.equal(network.mock.callCount(), 0);
});

const ink = "repos/team/ink";
const list = `${ink}/issues?state=open&per_page=100`;
const refs = `${ink}/git/matching-refs/limen?per_page=100`;
const comments = `${ink}/issues/7/comments?per_page=100`;
const permission = `${ink}/collaborators/person/permission`;

const scoped = ["--inbox", "--repo", "team/ink"];
const runLabel = "run:private";
const waiting = (number: number, at: string, ...extra: string[]) => ({
	...issue("team/ink"),
	number,
	id: number + 100,
	comments: 0,
	created_at: at,
	updated_at: at,
	labels: [runLabel, ...extra].map((name) => ({ name })),
});
const old = "2026-12-14T11:29:59Z";
const recent = "2026-12-14T11:30:01Z";

test("--repo scopes both reads, including an empty inbox, without falling back to other repositories", async () => {
	const world = fixture((path) => (path === list ? [[]] : undefined));
	writeFileSync(world.configFile, JSON.stringify({ repositories: ["team/paper"] }));
	const report = JSON.parse(await world.call(["--json", ...scoped]));
	assert.deepEqual(report.items, []);
	assert.deepEqual(report.unclaimed, []);
	assert.deepEqual(report.warnings, []);
	assert.deepEqual(world.paths, ["user", ink, list, refs, "user", ink, list, refs]);
	const text = await world.call(["--repo", "team/paper", "--inbox"]);
	assert.match(text, /team\/paper\/issues\/7/);
	assert.doesNotMatch(text, /team\/ink/);
});

test("only open run issues past 30 minutes without a hold or lock are unclaimed", async () => {
	const world = fixture((path) => {
		if (path === list) {
			return [
				[waiting(1, recent), waiting(2, "2026-12-14T11:30:00Z"), waiting(3, old, "Stop"), waiting(4, old)],
				[
					{ ...waiting(5, old), pull_request: { url: `${api}team/ink/pulls/5` } },
					{ ...waiting(6, old), labels: [{ name: "bug" }] },
					{ ...waiting(7, old, "needs-owner"), comments: 1 },
					waiting(40, old),
				],
			];
		}
		if (path === refs) {
			return [[{ ref: "refs/limen/lock/4" }, { ref: "refs/limen/lock/probe-private" }]];
		}
	});
	const report = JSON.parse(await world.call());
	assert.deepEqual(report.unclaimed, [
		{ repository: "team/ink", issue: 40, link: "https://github.com/team/ink/issues/40" },
	]);
	assert.deepEqual(report.warnings, []);
	assert.equal(report.items.length, 2);
	const text = await world.call(scoped);
	assert.match(text, /Unclaimed run:\*.*30 min.*team\/ink\/issues\/40/);
	assert.doesNotMatch(text, /legacy|\/issues\/[1-6]\b/i);
});

test("an issue whose engine profile no machine serves waits as unclaimed, and a question about two engine labels stays a decision", async () => {
	const world = fixture((path) => {
		if (path !== list) {
			return undefined;
		}
		const labels = ["needs-owner", runLabel, "engine:deep", "engine:quick"].map((name) => ({ name }));
		return [[{ ...issue("team/ink"), labels }, waiting(41, old, "engine:private")]];
	});
	const report = JSON.parse(await world.call([...scoped, "--json"]));
	assert.equal(report.complete, true);
	assert.deepEqual(
		report.unclaimed.map((row: { issue: number }) => row.issue),
		[41],
	);
	assert.deepEqual(
		report.items.map((row: { issue: number; kind: string }) => [row.issue, row.kind]),
		[[7, "question"]],
	);
});

test("recent activity is not a new claim, but relabeling, reopening, release or a run end restarts the wait", async () => {
	const ended = endedMarkLine({
		run: "ink-5-builder-1",
		role: "builder",
		machine: "private",
		state: "ended",
		outcome: "continue",
		lastSeen: 10,
		sawUpTo: 10,
		endedAt: Date.parse(recent),
	});
	const labeled = { event: "labeled", label: { name: runLabel }, created_at: old };
	const comment = { ...reply, event: "commented", created_at: recent, body: ended };
	const changes = [
		comment,
		{ ...labeled, created_at: recent },
		{ event: "reopened", created_at: recent },
		{ event: "unlabeled", label: { name: "needs-owner" }, created_at: recent },
		{ ...comment, user: question("team/ink").user },
	];
	const world = fixture((path) => {
		if (path === list) {
			return [
				changes.map((change, i) => ({
					...waiting(i + 1, old),
					updated_at: recent,
					comments: Number(change.event === "commented"),
				})),
			];
		}
		const index = changes.findIndex((_, i) => path === `${ink}/issues/${i + 1}/timeline?per_page=100`);
		return index < 0 ? undefined : [[labeled], [changes[index]]];
	});
	const report = JSON.parse(await world.call([...scoped, "--json"]));
	assert.deepEqual(
		report.unclaimed.map((row: { issue: number }) => row.issue),
		[1],
	);
});

test("legacy refs warn with counts, never names, and never claim an issue", async () => {
	const world = fixture((path) => {
		if (path === list) {
			return [[waiting(8, old)]];
		}
		if (path === refs) {
			return [
				[{ ref: "refs/limen/runs/8/claim-1" }, { ref: "refs/limen/runs/8/end-1" }],
				[{ ref: "refs/limen/trees/private" }, { ref: "refs/limen/lock/80" }, { ref: "refs/limen/runs-other/8" }],
			];
		}
	});
	const report = JSON.parse(await world.call([...scoped, "--json"]));
	assert.equal(report.complete, true);
	assert.deepEqual(report.warnings, [{ repository: "team/ink", kind: "legacy-refs", runs: 2, trees: 1 }]);
	assert.equal(report.unclaimed[0].issue, 8);
	const text = await world.call(scoped);
	assert.match(text, /Warning.*team\/ink.*legacy.*refs\/limen\/runs\/\*: 2.*refs\/limen\/trees\/\*: 1/i);
});

test("missing history cannot invent a wait or hide a confirmed legacy warning", async () => {
	const world = fixture((path) => {
		if (path === list) {
			return [[{ ...waiting(8, old), updated_at: recent }]];
		}
		if (path === refs) {
			return [[{ ref: "refs/limen/trees/private" }]];
		}
		return path.includes("/timeline?") ? [[]] : undefined;
	});
	const report = JSON.parse(await world.call([...scoped, "--json"], 1));
	assert.deepEqual(report.unclaimed, []);
	assert.deepEqual(report.warnings, [{ repository: "team/ink", kind: "legacy-refs", runs: 0, trees: 1 }]);
	assert.equal(report.complete, false);
});

test("missing or changing refs withhold unclaimed results, not independently confirmed questions", async () => {
	for (const changed of [denied, [[{}]], [[{ ref: "refs/limen/lock/8" }]]]) {
		const world = fixture((path, pass) => {
			if (path === list) {
				return [[issue("team/ink"), waiting(8, old)]];
			}
			return path === refs && pass === 2 ? changed : undefined;
		});
		const report = JSON.parse(await world.call(flags, 1));
		assert.equal(report.incompleteRepositories, 1);
		assert.deepEqual(report.unclaimed, []);
		assert.equal(report.items.length, 2);
	}
});

for (const outcome of ["ready", "ready-fast", "blocked", "private outcome"]) {
	test(`doctor --inbox distinguishes a ${outcome} handoff after publication failed in text and JSON`, async () => {
		const commit = outcome === "ready" ? "a".repeat(40) : null;
		const mark = endedMarkLine({
			run: "ink-7-builder-1",
			role: "builder",
			machine: "private",
			state: "ended",
			outcome,
			publicationFailed: true,
			lastSeen: 10,
			sawUpTo: 10,
			endedAt: 12,
			...(commit ? { commit } : {}),
		});
		const asked = question("team/ink");
		const { call, paths } = fixture((path) =>
			path === comments ? [[{ ...asked, body: `${asked.body}\n${mark}` }]] : undefined,
		);
		const item = JSON.parse(await call()).items[0];
		const text = await call(["--inbox"]);
		const link = "https://github.com/team/ink/issues/7#issuecomment-20";
		assert.equal(item.kind, "publication-failed");
		assert.equal(item.link, link);
		assert.equal(item.questionCommit, commit);
		assert.match(text, /publication-failed: How to recover publication/);
		assert.ok(text.includes(`Question commit: ${commit ?? "unknown"}\n  ${link}`));
		if (outcome === "ready" || outcome === "ready-fast") {
			assert.deepEqual(item.readyBuilderHandoff, { outcome, attempt: 1 });
			assert.ok(text.includes(`Builder handoff: ${outcome} (attempt 1).`));
		} else {
			assert.equal(item.readyBuilderHandoff, null);
			assert.doesNotMatch(text, /Builder handoff|ready/);
		}
		assert.equal(paths.length, 36);
	});
}

function withAnswer(path: string) {
	if (path === list) {
		return [[{ ...issue("team/ink"), comments: 2 }]];
	}
	if (path === comments) {
		return [[question("team/ink"), reply]];
	}
	return undefined;
}

test("a confirmed answer leaves only the independent question; a read-only comment is not an answer", async () => {
	const answered = JSON.parse(await fixture(withAnswer).call());
	assert.equal(answered.items.length, 1);
	assert.equal(answered.items[0].repository, "team/paper");
	const ordinary = fixture((path) => (path === permission ? { permission: "read" } : withAnswer(path)));
	assert.equal(JSON.parse(await ordinary.call()).items.length, 2);
});

for (const [why, change] of Object.entries<Change>({
	revoked: (path, pass) => (path === ink && pass === 2 ? denied : undefined),
	transferred: (path, pass) =>
		path === ink && pass === 2 ? { id: 1010, full_name: "team/ink", has_issues: true } : undefined,
	redirected: (path) => (path === ink ? { id: 100, full_name: "other/name", has_issues: true } : undefined),
	closed: (path, pass) => (path === list && pass === 2 ? [[]] : undefined),
	missing: (path) => (path === list ? [] : undefined),
	malformed: (path) => (path === list ? [[{ ...issue("team/ink"), pull_request: {} }]] : undefined),
	repeated: (path) => (path === list ? [[waiting(8, old)], [waiting(8, old)]] : undefined),
	disabled: (path) => (path === ink ? { id: 100, full_name: "team/ink", has_issues: false } : undefined),
	reopened: (path, pass) =>
		path === list && pass === 2 ? [[{ ...issue("team/ink"), updated_at: "2026-12-14T12:00:00Z" }]] : undefined,
	unsupported: (path) =>
		path === list
			? [[{ ...issue("team/ink"), labels: [{ name: "needs-owner" }, { name: "role:researcher" }] }]]
			: undefined,
	truncated: (path) => (path === comments ? [[]] : undefined),
	foreign: (path) => (path === comments ? [[question("team/paper")]] : undefined),
	conflictingApp: (path) =>
		path === comments ? [[{ ...question("team/ink"), performed_via_github_app: { id: 8 } }]] : undefined,
	concurrent: (path, pass) => (pass === 2 ? withAnswer(path) : undefined),
	role: (path, pass) => (path === permission && pass === 2 ? { permission: "read" } : withAnswer(path)),
	unknown: (path) => (path === permission ? {} : withAnswer(path)),
})) {
	test(`doctor --inbox shows partial coverage for ${why} evidence without losing another repository`, async () => {
		const report = JSON.parse(await fixture(change).call(flags, 1));
		assert.equal(report.complete, false);
		assert.equal(report.incompleteRepositories, 1);
		assert.equal(report.items.length, 1);
		assert.equal(report.items[0].repository, "team/paper");
		assert.equal(report.failures[0].repository, "team/ink");
	});
}

test("only a fresh verified pair can report no decisions", async () => {
	const empty = () => fixture((path) => (path.includes("/issues?") ? [[]] : undefined));
	const report = JSON.parse(await empty().call());
	assert.equal(report.complete, true);
	assert.deepEqual(report.items, []);
	const stale = empty();
	stale.watch.now = () => now + (stale.paths.length >= 10 ? 120001 : 0);
	assert.match(await stale.call(["--inbox"], 1), /stale/i);
	const changedLogin = fixture((path, pass) => (path === "user" && pass === 2 ? { ...user, id: 2 } : undefined));
	assert.deepEqual(JSON.parse(await changedLogin.call(flags, 1)).items, []);
});

test("an absent login, question author or valid scope cannot fall back to the builder", async () => {
	const absent = fixture();
	absent.watch.environment.GH_TOKEN = "";
	assert.match(await absent.call(["--inbox"], 1), /login unavailable/);
	assert.deepEqual(absent.paths, ["auth token"]);
	const missing = fixture((path) => (path === "user" ? denied : undefined));
	assert.equal(JSON.parse(await missing.call(flags, 1)).complete, false);
	assert.deepEqual(missing.paths, ["user"]);
	for (const bad of ["appsFile", "configFile"] as const) {
		const world = fixture();
		writeFileSync(world[bad], "private");
		assert.equal(JSON.parse(await world.call(flags, 1)).complete, false);
		assert.deepEqual(world.paths, []);
	}
});

test("a changed builder or configuration invalidates the first inventory before any second repository read", async () => {
	for (const field of ["appsFile", "configFile"] as const) {
		const world = fixture((path) => {
			if (path === comments) {
				const different =
					field === "appsFile"
						? { builder: { id: 7, name: "private", slug: "different" } }
						: { repositories: ["team/paper"] };
				writeFileSync(world[field], JSON.stringify(different));
			}
		});
		const result = JSON.parse(await world.call(flags, 1));
		assert.deepEqual(result.items, []);
		assert.match(result.problem, /changed/);
		assert.equal(world.paths.filter((path) => path === ink).length, 1);
	}
});

test("pagination keeps questions after a pull request and answers on a later page", async () => {
	const world = fixture((path) => {
		if (path === list) {
			const pull = { ...issue("team/ink"), number: 8, pull_request: { url: `${api}team/ink/pulls/8` } };
			return [[pull], [{ ...issue("team/ink"), comments: 2 }]];
		}
		if (path === comments) {
			return [[question("team/ink")], [reply]];
		}
	});
	const result = JSON.parse(await world.call());
	assert.equal(result.items.length, 1);
	assert.equal(result.items[0].repository, "team/paper");
	assert.equal(world.paths.filter((path) => path === permission).length, 2);
});

test("matching App metadata needs no new lookup and neither metadata file has an unbounded read", async (t) => {
	const world = fixture((path) =>
		path === comments ? [[{ ...question("team/ink"), performed_via_github_app: { id: 5 } }]] : undefined,
	);
	const whole = t.mock.method(fs, "readFileSync");
	syncBuiltinESMExports();
	try {
		const report = JSON.parse(await world.call());
		assert.equal(report.complete, true);
		assert.equal(report.items.length, 2);
		assert.equal(world.paths.length, 18);
		assert.equal(whole.mock.callCount(), 0);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

for (const [kind, change] of Object.entries<(file: string) => void>({
	symlink: (file) => {
		renameSync(file, `${file}.target`);
		symlinkSync(`${file}.target`, file);
	},
	hardlink: (file) => linkSync(file, `${file}.alias`),
	oversized: (file) => appendFileSync(file, " ".repeat(65536)),
})) {
	test(`doctor --inbox rejects ${kind} App metadata before using the login`, async () => {
		const world = fixture();
		change(world.appsFile);
		const result = JSON.parse(await world.call(flags, 1));
		assert.equal(result.complete, false);
		assert.deepEqual(result.items, []);
		assert.deepEqual(world.paths, []);
	});
}

for (const [reason, elapsed] of [
	["expiry", 120000],
	["clock reversal", 1],
] as const) {
	test(`doctor --inbox stops before the next permission or repository read on ${reason}`, async () => {
		const world = fixture(withAnswer);
		world.watch.now = () => now + (world.paths.length < 4 ? world.paths.length : elapsed);
		const result = JSON.parse(await world.call(flags, 1));
		assert.deepEqual(world.paths, ["user", ink, list, comments]);
		assert.equal(result.complete, false);
		assert.match(result.problem, /stale/i);
		assert.equal(result.incompleteRepositories, 2);
		assert.deepEqual(result.items, []);
	});
}

test("both inventories share the remaining timeout without extending the ordinary call limit", async () => {
	const world = fixture();
	world.watch.now = () => now + (world.paths.length >= 7 ? 119995 : 0);
	const result = JSON.parse(await world.call());
	assert.equal(result.complete, true);
	assert.deepEqual(world.timeouts, [...Array(7).fill(60000), ...Array(11).fill(5)]);
});

test("a frozen clock cannot permit unbounded inbox reads", async () => {
	const many = Array.from({ length: 1100 }, (_, i) => ({ ...waiting(i + 1, old), updated_at: recent }));
	const world = fixture((path) => {
		if (path === list) {
			return [many];
		}
		if (path.includes("/timeline?")) {
			return [[{ event: "labeled", label: { name: runLabel }, created_at: recent }]];
		}
	});
	const result = JSON.parse(await world.call(flags, 1));
	assert.equal(result.complete, false);
	assert.match(result.problem, /read limit/i);
	assert.equal(world.paths.length, 1000);
});
