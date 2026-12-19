import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { limenWorld } from "./limen-world.ts";
import fixture from "./readiness.json" with { type: "json" };
import { scriptedTerminal } from "./scripted-terminal.ts";

const { target, grants, observations } = fixture;
const grant = grants.render;
const job = observations.render;
const { workspace, checks } = job;
const { profile, snapshot } = workspace;
const render = { name: "render", required: true, inputs: ["private.lock"] };
const declared = (...capabilities: unknown[]) => ({
	state: "present",
	text: JSON.stringify({ schema: 1, capabilities }),
});
const observation = (change: object) => ({ observations: { render: { ...job, ...change } } });
const observed = (change: object) => observation({ workspace: { ...workspace, ...change } });

function world() {
	const { parts, calls } = limenWorld();
	const home = realpathSync(parts.watch.home);
	const path = join(home, "secret-fixture");
	const shared = join(home, "runs", ".shared");
	mkdirSync(shared, { recursive: true });
	writeFileSync(join(shared, "marker"), "untouched");
	let attempts = 0;
	const forbidden = () => {
		attempts++;
		return assert.fail("No watch, Git, GitHub, model or machine probes");
	};
	const watch = { ...parts.watch, gh: forbidden, git: forbidden, store: forbidden, now: forbidden };
	async function call(args: string[], expected: number) {
		const script = scriptedTerminal();
		const code = await dispatch(["doctor", ...args], {
			...parts,
			watch,
			terminal: script.terminal,
			stopSignal: forbidden,
		});
		assert.equal(code, expected, script.raw());
		assert.equal(attempts, 0);
		assert.deepEqual(calls, []);
		assert.deepEqual(readdirSync(join(home, "runs")), [".shared"]);
		assert.deepEqual(readdirSync(shared), ["marker"]);
		assert.equal(readFileSync(join(shared, "marker"), "utf8"), "untouched");
		assert.doesNotMatch(script.raw(), /private-|private\.lock|secret|press-4|3d440929|40a3a9cd|run-this/);
		assert.ok(!script.raw().includes(home));
		return script.raw();
	}
	async function read(changes: object = {}, expected = 1) {
		const text = JSON.stringify({ ...fixture, ...changes });
		writeFileSync(path, text);
		const raw = await call(["--readiness", path, "--json"], expected);
		assert.equal(readFileSync(path, "utf8"), text);
		return JSON.parse(raw);
	}
	return { call, read, path };
}

test("doctor reports one synthetic candidate, not a check pass or permission to start", async (t) => {
	const requests = t.mock.method(globalThis, "fetch", () => assert.fail("No network request"));
	const { read, call, path } = world();
	const report = await read({}, 0);
	assert.equal(report.scope, "synthetic");
	assert.equal(report.state, "satisfied");
	assert.equal(report.capabilities[0].findings[0].state, "present");
	assert.match(report.pending, /Private checkout.*No project check ran/);
	assert.deepEqual(await read({}, 0), report);
	const text = await call(["--readiness", path], 0);
	assert.match(text, /Synthetic/);
	assert.match(text, /render \(required\).*present/);
	assert.match(text, /operator:.*private checkout/);
	assert.ok(text.includes(report.pending));
	assert.equal(requests.mock.callCount(), 0);
});

test("an observed absence, a cache miss, a permission decision and a failed job check give different actions", async () => {
	const { read, path, call } = world();
	for (const [changes, state, reason] of [
		[observation({ workspace: "missing" }), "absent", "Missing in the job"],
		[observed({ snapshot: { state: "missing" } }), "absent", "Cache miss"],
		[observed({ snapshot: { ...snapshot, state: "unverified" } }), "unverified", "Unverified snapshot"],
		[observed({ snapshot: { ...snapshot, key: "a".repeat(64) } }), "stale", "Snapshot key mismatch"],
		[observed({ coverage: "unknown" }), "unverified", "Candidate inputs not proven"],
		[{ grants: {} }, "forbidden", "No matching grant"],
		[{ target: { ...target, repository: "other" } }, "forbidden", "No matching grant"],
		[{ grants: { render: { ...grant, use: false, provision: true } }, observations: {} }, "forbidden", "Use denied"],
		[observation({ checks: { ...checks, program: "failed" } }), "incompatible", "Job resource check ran and failed"],
	] as const) {
		const result = await read(changes);
		assert.equal(result.state, "unavailable");
		const finding = result.capabilities[0].findings[0];
		assert.equal(finding.state, state);
		assert.equal(finding.reason, reason);
		assert.equal(finding.responsible, "operator");
		assert.ok(finding.next);
		const text = await call(["--readiness", path], 1);
		assert.ok(text.includes(reason) && text.includes(finding.next));
	}
});

test("a complete group fits the private file ceiling; an overflow is not a cache miss", async () => {
	const { read } = world();
	const group = "sheets";
	const files = [
		...workspace.files,
		...Array.from({ length: 255 }, (_, i) => ({
			path: `${group}/${String(i).padStart(3, "0")}`,
			kind: "regular",
			sha256: "a".repeat(64),
		})),
	];
	const tree = hash("sha256", JSON.stringify(files.map(({ path, kind, sha256 }) => [path, kind, sha256])));
	const current = { ...target, tree };
	const inspect = (rows: typeof files) =>
		read({
			target: current,
			defaultBranch: declared({ ...render, group }),
			...observation({
				target: current,
				workspace: { ...workspace, tree, files: rows, snapshot: { state: "missing" } },
			}),
		});
	assert.equal((await inspect(files)).capabilities[0].findings[0].reason, "Cache miss");
	const extra = { path: "sheets/extra", kind: "regular", sha256: "b".repeat(64) };
	const overflow = await inspect([...files, extra]);
	assert.equal(overflow.state, "unavailable");
	assert.equal(overflow.capabilities[0].findings[0].reason, "Input inventory exceeds the supported bounds");
});

test("a missing or incompatible workspace does not hide a failed check or a denial from the same job", async () => {
	const { read, call, path } = world();
	const mixed = { ...checks, "offline-release": "failed", "isolated-display": "forbidden" };
	const mismatch = { ...workspace, profile: { ...profile, toolchain: "press-3" } };
	for (const [workspace, reason] of [
		["missing", "Missing in the job"],
		[mismatch, "Recipe or operating profile mismatch"],
	] as const) {
		const report = await read(observation({ workspace, checks: mixed }));
		assert.equal(report.state, "unavailable");
		const [problem, release, display] = report.capabilities[0].findings;
		assert.equal(problem.reason, reason);
		assert.equal(release?.resource, "offline-release");
		assert.equal(release.state, "incompatible");
		assert.match(release.reason, /ran and failed/);
		assert.equal(display.resource, "isolated-display");
		assert.equal(display.state, "forbidden");
		const text = await call(["--readiness", path], 1);
		for (const finding of [problem, release, display]) {
			assert.ok(text.includes(finding.reason));
			assert.ok(text.includes(`operator: ${finding.next}`));
		}
	}
	for (const change of [{ machine: "other" }, { assessment: "previous" }]) {
		const report = await read(observation({ target: { ...target, ...change }, checks: mixed }));
		assert.equal(report.capabilities[0].findings.length, 1);
	}
});

test("a verified snapshot does not prove a usable program, offline release, local dependency or isolated display", async () => {
	const { read } = world();
	for (const resource of grant.needs) {
		for (const [check, state] of [
			["absent", "absent"],
			["forbidden", "forbidden"],
			["lookup-only", "unverified"],
			[undefined, "unverified"],
		]) {
			const report = await read(observation({ checks: { ...checks, [resource]: check } }));
			const finding = report.capabilities[0].findings[0];
			assert.equal(finding.resource, resource);
			assert.equal(finding.state, state);
		}
	}
	const gaps = { ...checks, "offline-release": "failed", "project-dependency": "absent" };
	const mixed = await read(observation({ checks: gaps, workspace: { ...workspace, snapshot: { state: "missing" } } }));
	const [cache, release, dependency] = mixed.capabilities[0].findings;
	assert.equal(cache.reason, "Cache miss");
	assert.match(release.reason, /ran and failed/);
	assert.equal(dependency.responsible, "maintainer");
	const wrongProof = observation({ checks: { ...checks, "offline-release": "executed" } });
	assert.equal((await read(wrongProof)).state, "invalid-fixture");
	for (const change of [{ toolchain: "press-4.0" }, { sandbox: "login-shell" }]) {
		const report = await read(observed({ profile: { ...profile, ...change } }));
		assert.equal(report.capabilities[0].findings[0].state, "incompatible");
	}
});

test("only current job evidence for the selected machine, scope, grant and candidate counts", async () => {
	const { read } = world();
	for (const source of ["host", "branch", "comment"]) {
		const report = await read(observation({ source, command: "run-this" }));
		assert.equal(report.capabilities[0].findings[0].state, "unverified");
	}
	for (const change of [{ machine: "other" }, { trust: "other" }, { repository: "other" }]) {
		const report = await read(observation({ target: { ...target, ...change } }));
		assert.equal(report.capabilities[0].findings[0].state, "unverified");
	}
	for (const change of [{ assessment: "previous" }, { tree: "b".repeat(64) }]) {
		const report = await read(observation({ target: { ...target, ...change } }));
		assert.equal(report.capabilities[0].findings[0].state, "stale");
	}
	assert.equal((await read(observation({ revision: "old" }))).capabilities[0].findings[0].state, "stale");
	assert.equal((await read(observed({ tree: "a".repeat(64) }))).capabilities[0].findings[0].state, "stale");
	const other = { ...target, machine: "other" };
	const second = await read({ target: other, ...observation({ target: other, workspace: "missing" }) });
	assert.equal(second.capabilities[0].findings[0].state, "absent");
	assert.equal((await read({}, 0)).state, "satisfied");
});

test("only confirmed absence preserves the old behavior; an optional miss stays visible", async () => {
	const { read } = world();
	assert.equal((await read({ defaultBranch: { state: "missing" } }, 0)).state, "missing");
	assert.equal((await read({ defaultBranch: { state: "unknown" } })).state, "unknown");
	const untrusted = { ...fixture.defaultBranch, source: "candidate" };
	assert.equal((await read({ defaultBranch: untrusted })).state, "invalid-fixture");
	assert.equal((await read({ defaultBranch: declared({ ...render, command: "run-this" }) })).state, "invalid");
	const optional = { ...render, name: "preview", required: false };
	const result = await read({ defaultBranch: declared(render, optional) }, 0);
	assert.equal(result.capabilities[1].required, false);
	assert.equal(result.capabilities[1].findings[0].state, "forbidden");
});

test("the offline mode refuses other flags, unsafe reads, oversized evidence and malformed facts without echoing them", async () => {
	const { read, call, path } = world();
	for (const flag of ["--capacity", "--engine", "--repo", "--secret"]) {
		await call([flag, "--readiness", path], 2);
	}
	await call(["--readiness"], 2);
	await call([`--readiness=${path}`], 2);
	const refused = async () => assert.match(await call(["--readiness", path], 1), /unverified/);
	await refused();
	writeFileSync(path, "secret");
	await refused();
	writeFileSync(path, JSON.stringify(fixture).padEnd(512 * 1024 + 1));
	await refused();
	assert.equal((await read({ grants: { render: { ...grant, use: "false" } } })).state, "invalid-fixture");
	await read({}, 0);
	symlinkSync(path, `${path}-link`);
	assert.match(await call(["--readiness", `${path}-link`], 1), /unverified/);
});
