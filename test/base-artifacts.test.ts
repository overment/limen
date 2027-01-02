import assert from "node:assert/strict";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readSandboxSettings } from "../extension/sandbox-settings.ts";
import { artifactsOf } from "../extension/work-folder.ts";
import { type ArtifactHost, generateArtifacts } from "../host/artifact-generation.ts";
import {
	artifactBaseOf,
	artifactSlot,
	checkReplacement,
	pruneArtifacts,
	publishArtifacts,
	verifiedArtifacts,
	withBaseArtifacts,
} from "../host/base-artifacts.ts";
import { configOfContent, parseMachineConfig } from "../host/config.ts";
import { createRunFolder, markOver, writeLocalRun } from "../host/run-folder.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { artifactGrant, settingsOf } from "../host/settings.ts";
import { artifactRefresh } from "../host/watch-artifacts.ts";
import { branchHead } from "./fake-gh.ts";
import { hostWorld, REPOSITORY } from "./host-world.ts";
import { gitHubOfTheQuestion, hostOfTheQuestion } from "./question-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { ALPHA, BETA, FAKE_MODEL, watchWorld } from "./watch-world.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const baseOf = (commit: string) => ({ repositoryId: 12345, branch: "main", commit });
const RECIPE = {
	toolchainDigest: "c".repeat(64),
	command: 'cp README.md "$LIMEN_BASE_ARTIFACTS/report"',
	keep: 1,
	timeoutMs: 2000,
};
const MACHINE = { home: "/home/developer", platform: "darwin", hostName: "studio" };
const sandbox = sandboxChoiceOf({}, MACHINE);
const PROJECT = { repository: REPOSITORY, baseArtifacts: () => RECIPE, sandbox };
const fresh = () => realpathSync(tempFolderOfATest("limen-artifacts-"));
const signal = new AbortController().signal;

test("baseArtifacts is opt-in, exact, bounded and disabled immediately on removal or a recipe change", () => {
	const file = join(fresh(), "config.json");
	const name = "Octo/Alpha";
	const config = { repositories: [name] };
	const legacy = { command: RECIPE.command, keep: 1 };
	const content = { ...config, baseArtifacts: { [name]: { ...legacy, toolchainDigest: RECIPE.toolchainDigest } } };
	const read = (value: unknown) => configOfContent(file, value, MACHINE);
	const off = read(config);
	assert.ok(typeof off !== "string" && !("baseArtifacts" in off));
	assert.equal(typeof read({ ...content, sandbox: "none" }), "string");
	const wrong = [null, {}, { [REPOSITORY]: RECIPE }, { "octo/beta": RECIPE }];
	for (const baseArtifacts of wrong) {
		assert.equal(typeof read({ ...config, baseArtifacts }), "string");
	}
	const old = read({ ...config, baseArtifacts: { [name]: legacy } });
	assert.ok(typeof old === "object");
	const flags = { machine: undefined, places: undefined };
	assert.deepEqual(artifactGrant(settingsOf(old, flags, MACHINE), name, MACHINE), {});
	const bad = [
		{ toolchainDigest: "unknown" },
		{ toolchainDigest: "0".repeat(64) },
		{ toolchainDigest: null },
		{ keep: 0 },
		{ keep: 1.5 },
		{ command: " " },
		{ timeoutMs: -1 },
		{ timeoutMs: 2 ** 31 },
		{ other: true },
	];
	for (const change of bad) {
		assert.equal(typeof read({ ...config, baseArtifacts: { [name]: { ...RECIPE, ...change } } }), "string");
	}
	assert.throws(() => parseMachineConfig('{"baseArtifacts":{"octo/alpha":{"keep":1,"keep":2}}}'), /duplicate/);
	writeFileSync(file, JSON.stringify(content));
	const valid = read(content);
	assert.notEqual(typeof valid, "string");
	assert.ok(typeof valid === "object");
	const settings = settingsOf(valid, flags, MACHINE);
	const grant = artifactGrant(settings, name, MACHINE);
	assert.deepEqual(grant.baseArtifacts?.(), { ...RECIPE, timeoutMs: 600_000 });
	assert.deepEqual(artifactGrant(settings, "octo/beta", MACHINE), {});
	for (const change of [{ command: "false" }, { toolchainDigest: "d".repeat(64) }]) {
		writeFileSync(
			file,
			JSON.stringify({ ...config, baseArtifacts: { [name]: { ...content.baseArtifacts[name], ...change } } }),
		);
		assert.equal(grant.baseArtifacts?.(), undefined);
	}
	writeFileSync(file, JSON.stringify(config));
	assert.equal(grant.baseArtifacts?.(), undefined);
});

function publish(runsRoot: string, commit: string, choice = sandbox) {
	const entry = artifactSlot({ ...PROJECT, runsRoot, sandbox: choice }, baseOf(commit), RECIPE, true);
	const scratch = mkdtempSync(join(entry.cache, ".build-"));
	const output = join(scratch, "output");
	mkdirSync(output);
	writeFileSync(join(output, "report"), commit);
	publishArtifacts(entry, output, scratch);
	return { entry, scratch };
}

test("only a matching, complete, private entry can supply a snapshot; damage never changes a running copy", () => {
	const runsRoot = fresh();
	const host = { ...PROJECT, runsRoot };
	const work = fresh();
	const granted = () => withBaseArtifacts(host, sandbox, baseOf(A), work);
	assert.equal(granted(), sandbox);
	assert.deepEqual(readdirSync(runsRoot), []);
	const { entry } = publish(runsRoot, A);
	const { slot, cache } = entry;
	const report = join(slot, "content", "report");
	const receipt = join(slot, "receipt.json");
	assert.equal(withBaseArtifacts(host, sandbox, baseOf(B), work), sandbox);
	assert.equal(withBaseArtifacts({ ...host, repository: "octo/beta" }, sandbox, baseOf(A), work), sandbox);
	assert.equal(verifiedArtifacts(artifactSlot(host, baseOf(A), { ...RECIPE, command: "false" })), undefined);
	const saved = readFileSync(receipt);
	unlinkSync(receipt);
	assert.equal(granted(), sandbox);
	writeFileSync(receipt, "{}", { mode: 0o400 });
	assert.equal(granted(), sandbox);
	unlinkSync(receipt);
	writeFileSync(receipt, saved, { mode: 0o400 });
	const changed = join(cache, "outside");
	linkSync(report, changed);
	assert.equal(granted(), sandbox);
	unlinkSync(changed);
	renameSync(report, changed);
	symlinkSync(changed, report);
	assert.equal(granted(), sandbox);
	unlinkSync(report);
	renameSync(changed, report);
	chmodSync(slot, 0o755);
	assert.equal(granted(), sandbox);
	chmodSync(slot, 0o700);
	assert.deepEqual(readdirSync(work), []);
	assert.equal(granted().artifactCommit, A);
	chmodSync(report, 0o600);
	writeFileSync(report, B);
	chmodSync(report, 0o400);
	assert.equal(withBaseArtifacts(host, sandbox, baseOf(A), fresh()), sandbox);
	assert.equal(readFileSync(join(artifactsOf(work, A), "report"), "utf8"), A);
	const restored = publish(runsRoot, A);
	assert.ok(verifiedArtifacts(restored.entry));
	renameSync(cache, `${cache}-old`);
	symlinkSync(`${cache}-old`, cache);
	assert.equal(withBaseArtifacts(host, sandbox, baseOf(A), fresh()), sandbox);
});

test("retention keeps a pinned SHA through restart and a later sweep drops it after over", async () => {
	const runsRoot = fresh();
	const older = publish(runsRoot, A);
	const newer = publish(runsRoot, B);
	const { record, folder } = createRunFolder(runsRoot, "alpha-1-builder-1");
	assert.equal(checkReplacement(older.entry), true, "empty start");
	mkdirSync(folder.code);
	const sweep = () => pruneArtifacts(newer.entry, newer.scratch);
	sweep();
	assert.ok(verifiedArtifacts(older.entry), "workspace but no local record yet");
	const local = {
		repository: REPOSITORY,
		issue: 1,
		run: "alpha-1-builder-1",
		attempt: 1,
		pid: process.pid,
		branch: "run/1",
		defaultBranch: "main",
		base: A,
		pushed: A,
		branchOnRemote: false,
		started: Date.now(),
		model: "fake",
		sandbox: "bwrap",
	};
	writeLocalRun(record, local);
	const changed = { ...PROJECT, runsRoot, cloneUrl: "missing", baseArtifacts: () => ({ ...RECIPE, command: "false" }) };
	await assert.rejects(generateArtifacts(changed, baseOf(A), signal), /Cannot retire/);
	sweep();
	assert.ok(verifiedArtifacts(older.entry));
	markOver(record.dir, Date.now());
	sweep();
	assert.ok(verifiedArtifacts(older.entry), "the process still lives");
	const pidThatNoProcessHas = 2 ** 30;
	writeLocalRun(record, { ...local, pid: pidThatNoProcessHas });
	sweep();
	assert.equal(existsSync(older.entry.slot), false);
	assert.ok(verifiedArtifacts(newer.entry));
});

test("the watch sweeps the polled base and starts two repositories on the same SHA with only one grant", async () => {
	const world = watchWorld([ALPHA, BETA]);
	const { runsRoot } = world;
	mkdirSync(runsRoot);
	const commit = branchHead(world.repositories[0]?.bare ?? "", "main");
	assert.ok(commit);
	const choice = sandboxChoiceOf({}, world.parts);
	const old = publish(runsRoot, A, choice);
	publish(runsRoot, commit, choice);
	world.writeConfig({ repositories: [ALPHA, BETA], engine: FAKE_MODEL, baseArtifacts: { [ALPHA]: RECIPE } });
	for (const name of [ALPHA, BETA]) {
		const repo = world.githubOf(name);
		repo.pollNamesTheBases = true;
		repo.addIssue({ number: 1, labels: ["run:mac"] });
	}
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0);
	const first = world.folderOf("alpha-1-builder-1");
	const second = world.folderOf("beta-1-builder-1", BETA);
	const task = (record: string) => readFileSync(join(record, "task.md"), "utf8");
	assert.equal(readSandboxSettings(first.record, "darwin").artifactCommit, commit);
	assert.match(task(first.record), /\$LIMEN_BASE_ARTIFACTS holds read-only results for this base/);
	assert.equal(readFileSync(join(artifactsOf(first.work, commit), "report"), "utf8"), commit);
	assert.equal(readSandboxSettings(second.record, "darwin").artifactCommit, undefined);
	assert.doesNotMatch(task(second.record), /LIMEN_BASE_ARTIFACTS/);
	assert.equal(existsSync(old.entry.slot), false, world.lines.join("\n"));
});

test("a slow refresh never overlaps another; a failed SHA backs off without holding a newer base", async () => {
	let now = 0;
	const host = { ...hostOfTheQuestion(gitHubOfTheQuestion()), ...PROJECT, sandbox, runsRoot: fresh(), now: () => now };
	const hosts = new Map([[REPOSITORY, host]]);
	const seen: string[] = [];
	const lines: string[] = [];
	const wait = Promise.withResolvers<void>();
	const stop = new AbortController();
	const refresh = artifactRefresh(
		(line) => lines.push(line),
		stop.signal,
		async (_host, base) => {
			seen.push(base.commit);
			if (base.commit === A) {
				await wait.promise;
				throw Error("failed");
			}
			return "generated";
		},
	);
	const tick = (commit: string, admitted = true) =>
		refresh.afterTick(new Map([[REPOSITORY, baseOf(commit)]]), hosts, () => admitted);
	tick(A, false);
	assert.deepEqual(seen, []);
	tick(A);
	tick(B);
	assert.deepEqual(seen, [A]);
	wait.resolve();
	await refresh.settled();
	tick(A);
	tick(B);
	await refresh.settled();
	now = 299_999;
	tick(A);
	await refresh.settled();
	assert.deepEqual(seen, [A, B]);
	now++;
	tick(A);
	await refresh.settled();
	stop.abort();
	tick(B);
	assert.deepEqual(seen, [A, B, A]);
	assert.match(lines.join("\n"), /unavailable.*\n.*ready/);
});

function generation() {
	const world = hostWorld();
	mkdirSync(world.runsRoot);
	const host: ArtifactHost = {
		...PROJECT,
		runsRoot: world.runsRoot,
		cloneUrl: world.bare,
		sandbox,
		readerEnvironment: () => ({ GH_TOKEN: "fake" }),
	};
	const base = baseOf(world.gitIn(world.bare, "rev-parse", "HEAD"));
	return { host, base };
}

test("a clean clone at the polled commit produces one receipt and a warm hit needs neither Git nor a generator", async () => {
	const { host, base } = generation();
	const entry = artifactSlot(host, base, RECIPE, true);
	const generated = await generateArtifacts(host, base, signal, async (_bin, args, { cwd, env, timeoutMs }) => {
		assert.equal(existsSync(entry.slot), false);
		assert.ok(args.join(" ").includes("sandbox-exec"));
		assert.equal(timeoutMs, RECIPE.timeoutMs);
		assert.equal(env.GH_TOKEN, undefined);
		assert.equal(env.npm_config_cache, undefined);
		assert.ok(env.LIMEN_BASE_ARTIFACTS);
		writeFileSync(join(env.LIMEN_BASE_ARTIFACTS, "report"), readFileSync(join(cwd, "README.md")));
		return "";
	});
	assert.equal(generated, "generated");
	assert.deepEqual(readdirSync(entry.cache), [base.commit]);
	assert.equal(verifiedArtifacts(entry)?.files[0]?.bytes.toString(), "# alpha\n");
	assert.equal(await generateArtifacts({ ...host, cloneUrl: "missing" }, base, signal), "reused");
});

test("a moved base, failed command or unsafe output leaves no slot or staging folder", async () => {
	const { host, base } = generation();
	const entry = artifactSlot(host, base, RECIPE, true);
	await assert.rejects(generateArtifacts(host, { ...base, commit: A }, signal), /polled base/);
	await assert.rejects(
		generateArtifacts(host, base, signal, async () => {
			throw Error("command failed");
		}),
		/failed/,
	);
	await assert.rejects(
		generateArtifacts(host, base, signal, async (_bin, _args, { env }) => {
			assert.ok(env.LIMEN_BASE_ARTIFACTS);
			symlinkSync(host.runsRoot, join(env.LIMEN_BASE_ARTIFACTS, "link"));
			return "";
		}),
		/regular file/,
	);
	assert.deepEqual(readdirSync(entry.cache), []);
	assert.equal(withBaseArtifacts(host, sandbox, base, fresh()), sandbox);
});

test("the poll and checkout must agree on branch and SHA; a recreated repository cannot read a copied entry", () => {
	const runsRoot = fresh();
	const host = { ...PROJECT, runsRoot };
	const base = baseOf(A);
	const poll = { repositoryId: base.repositoryId, newestBase: base };
	const workspace = { defaultBranch: "main", base: A };
	assert.deepEqual(artifactBaseOf(poll, workspace), base);
	assert.equal(artifactBaseOf({ ...poll, repositoryId: undefined }), undefined);
	assert.equal(artifactBaseOf({ ...poll, newestBase: undefined }, workspace), undefined);
	assert.equal(artifactBaseOf(poll, { ...workspace, defaultBranch: "dev" }), undefined);
	assert.equal(artifactBaseOf(poll, { ...workspace, base: B }), undefined);
	const { entry } = publish(runsRoot, A);
	const other = { ...base, repositoryId: base.repositoryId + 1 };
	for (const miss of [undefined, { ...base, branch: "dev" }, other]) {
		assert.equal(withBaseArtifacts(host, sandbox, miss, fresh()), sandbox);
	}
	assert.equal(withBaseArtifacts({ ...host, targetBranch: "dev" }, sandbox, base, fresh()), sandbox);
	const recreated = artifactSlot(host, other, RECIPE, true);
	assert.notEqual(entry.cache, recreated.cache);
	renameSync(entry.slot, recreated.slot);
	assert.equal(withBaseArtifacts(host, sandbox, other, fresh()), sandbox);
});

test("only the same toolchain, command, options, platform and resolved environment can share a receipt", (t) => {
	const runsRoot = fresh();
	const host = { ...PROJECT, runsRoot };
	const base = baseOf(A);
	const { LANG, DEVELOPER_DIR } = process.env;
	t.after(() => {
		for (const [key, value] of Object.entries({ LANG, DEVELOPER_DIR })) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});
	process.env.LANG = "before";
	const developer = fresh();
	process.env.DEVELOPER_DIR = developer;
	const { entry } = publish(runsRoot, A);
	const receipt = readFileSync(join(entry.slot, "receipt.json"), "utf8");
	assert.equal(JSON.parse(receipt).version, 2);
	for (const privateInput of [RECIPE.command, RECIPE.toolchainDigest, developer, process.env.LANG]) {
		assert.ok(!receipt.includes(privateInput));
	}
	const { toolchainDigest: _missing, ...legacy } = RECIPE;
	for (const recipe of [legacy, { ...RECIPE, toolchainDigest: "d".repeat(64) }, { ...RECIPE, timeoutMs: 1 }]) {
		assert.equal(withBaseArtifacts({ ...host, baseArtifacts: () => recipe }, sandbox, base, fresh()), sandbox);
	}
	const linux = sandboxChoiceOf({}, { ...MACHINE, platform: "linux" });
	assert.equal(withBaseArtifacts({ ...host, sandbox: linux }, linux, base, fresh()), linux);
	const granted = () => withBaseArtifacts(host, sandbox, base, fresh());
	assert.equal(granted().artifactCommit, A);
	process.env.LANG = "after";
	assert.equal(granted(), sandbox);
	process.env.LANG = "before";
	mkdirSync(join(developer, "SDKs", "MacOSX.sdk"), { recursive: true });
	assert.equal(granted(), sandbox);
});

test("a changed toolchain during generation or snapshot copying disables publication and consumption", async () => {
	const { host, base } = generation();
	const changed = { ...RECIPE, toolchainDigest: "d".repeat(64) };
	let recipe = RECIPE;
	const current = { ...host, baseArtifacts: () => recipe };
	await assert.rejects(
		generateArtifacts(current, base, signal, async (_bin, _args, { env }) => {
			assert.ok(env.LIMEN_BASE_ARTIFACTS);
			writeFileSync(join(env.LIMEN_BASE_ARTIFACTS, "report"), "result");
			recipe = changed;
			return "";
		}),
		/inputs changed/,
	);
	assert.equal(existsSync(artifactSlot(host, base, RECIPE).slot), false);
	publish(host.runsRoot, base.commit);
	let checks = 0;
	const revoked = { ...host, baseArtifacts: () => (++checks === 1 ? RECIPE : changed) };
	const work = fresh();
	assert.equal(withBaseArtifacts(revoked, sandbox, base, work), sandbox);
	assert.deepEqual(readdirSync(work), []);
});

test("a blocked replacement skips the clone and rechecks pins after an admitted generation", async () => {
	const { host, base } = generation();
	const { entry } = publish(host.runsRoot, base.commit);
	const changed = { ...host, baseArtifacts: () => ({ ...RECIPE, timeoutMs: 3000 }) };
	const blocked = /Cannot retire/;
	await assert.rejects(
		generateArtifacts(changed, base, signal, async (_bin, _args, { env }) => {
			assert.ok(env.LIMEN_BASE_ARTIFACTS);
			writeFileSync(join(env.LIMEN_BASE_ARTIFACTS, "report"), "changed");
			createRunFolder(host.runsRoot, "unfinished");
			return "";
		}),
		blocked,
	);
	await assert.rejects(generateArtifacts({ ...changed, cloneUrl: "missing" }, base, signal), blocked);
	assert.ok(verifiedArtifacts(entry));
});

test("an unsafe older slot is reported without paths and does not prevent retirement of other entries", async () => {
	const runsRoot = fresh();
	const host = { ...hostOfTheQuestion(gitHubOfTheQuestion()), ...PROJECT, runsRoot };
	const unsafe = publish(runsRoot, A).entry;
	chmodSync(unsafe.slot, 0o755);
	const eligible = publish(runsRoot, B).entry;
	const base = baseOf("c".repeat(40));
	const newest = publish(runsRoot, base.commit).entry;
	const linked = join(newest.cache, "d".repeat(40));
	symlinkSync(newest.slot, linked);
	const lines: string[] = [];
	const refresh = artifactRefresh((line) => lines.push(line), signal);
	refresh.afterTick(new Map([[REPOSITORY, base]]), new Map([[REPOSITORY, host]]), () => true);
	await refresh.settled();
	assert.ok(existsSync(unsafe.slot));
	assert.ok(existsSync(linked));
	assert.equal(existsSync(eligible.slot), false);
	assert.ok(verifiedArtifacts(newest));
	assert.match(lines.join("\n"), /retirement deferred/);
	assert.ok(!lines.join("\n").includes(runsRoot));
});
