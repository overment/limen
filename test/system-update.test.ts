import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { updateFactsOf } from "../bin/parts.ts";
import { administer, serviceControl, systemPlan } from "../bin/update-system.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { drainFileIn } from "../host/machine.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { probeUnderDrain, systemGuard } from "../host/system-drain.ts";
import { setWatchBuild } from "../host/watch-build.ts";
import { updateSystemService } from "../machine/system-update.ts";
import { publicUpdate } from "../machine/update-public.ts";
import { gitIn } from "./project-repository.ts";
import { putRun } from "./runs-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";
import { PUBLIC_REPOSITORY, publicSource, remoteWithAnOlderAndThisLimen, updateWorld } from "./update-world.ts";

const remote = remoteWithAnOlderAndThisLimen();
const unit = "limen-example@studio.service";
const repositories = ["octo/alpha", "rook/beta"];
const args = ["--unit", unit, "--user", "worker", "--public", "--pin", `${PUBLIC_REPOSITORY}@${remote.newer}`];
const live = { repository: "octo/alpha", issue: 7, pid: process.pid, started: Date.now() };

function watchAt(runs: string, commit: string, read: string[]) {
	const lock = takeWatchLock(runs);
	if (typeof lock === "string") {
		throw new Error(lock);
	}
	setWatchBuild(runs, lock, commit);
	probeUnderDrain(runs, lock)?.(new Set(read), repositories);
	return () => {
		setWatchBuild(runs, lock, undefined);
		lock.release();
	};
}

function systemWorld(replacement = "healthy", current = false) {
	const runs = tempFolderOfATest("system-runs-");
	const config = { runsFolder: runs, repositories, limits: { mostRunMs: 60_000 } };
	const world = updateWorld(remote, { at: current ? "newer" : "older", platform: "linux", config, builderApp: true });
	const { copy, places } = world;
	const { parts } = publicSource(world, remote);
	const environment = { ...parts.watch.environment, LIMEN_RUNS_DIR: undefined };
	const facts = publicUpdate(updateFactsOf({ ...parts, watch: { ...parts.watch, environment } }), systemPlan(args).pin);
	const head = () => gitIn(copy, "rev-parse", "HEAD");
	let stop: (() => void) | undefined = watchAt(runs, head(), []);
	const changes: string[] = [];
	const lines: string[] = [];
	const start = () => {
		const commit = head();
		if (commit === remote.newer && replacement === "start refused") {
			throw new Error("Unit failed to start.");
		}
		if (commit === remote.newer && replacement === "never starts") {
			writeFileSync(places.configFile, "broken configuration");
			return;
		}
		const read = replacement === "partial poll" ? repositories.slice(1) : repositories;
		stop = watchAt(runs, commit, read);
	};
	const systemctl = (argv: readonly string[]) => {
		assert.deepEqual(argv.slice(-2), ["--", unit]);
		if (argv[0] === "show") {
			return `User=worker\nMainPID=${stop ? process.pid : 0}\nActiveState=${stop ? "active" : "inactive"}\n`;
		}
		changes.push(`${argv[0]} ${head()}`);
		if (argv[0] === "stop") {
			if (replacement === "late claim") {
				putRun(runs, live);
			}
			stop?.();
			stop = undefined;
			return "";
		}
		assert.equal(argv[0], "start");
		start();
		return "";
	};
	const run = (yes: boolean) => {
		const control = serviceControl(systemPlan(yes ? [...args, "--yes"] : args), systemctl);
		const service = async (request: string) => control(request);
		const interrupt = world.interrupt.signal;
		return updateSystemService(facts, { unit, service, interrupt, tell: (line) => lines.push(line) }, yes);
	};
	const shown = () => lines.join("\n");
	return { ...world, changes, runs, run, shown, head, systemctl };
}

test("the administrator invokes the worker with runuser and passes no administrator environment", async () => {
	const world = systemWorld("healthy", true);
	const app = join(world.home, ".local", "share", "limen", "app");
	mkdirSync(dirname(app), { recursive: true });
	renameSync(world.copy, app);
	const runuser = (binary: string, argv: string[], env: NodeJS.ProcessEnv) => {
		assert.equal(binary, "/usr/sbin/runuser");
		assert.deepEqual(argv.slice(0, 4), ["-u", "worker", "--", process.execPath]);
		assert.deepEqual(Object.keys(env), ["PATH"]);
		return spawn(process.execPath, argv.slice(4), {
			env: { PATH: process.env.PATH, HOME: world.home },
			stdio: ["pipe", "pipe", "inherit"],
		});
	};
	const code = await administer(args, runuser, world.systemctl);
	assert.equal(code, process.getuid?.() === 0 ? 1 : 0);
	assert.deepEqual(world.changes, []);
});

test("preview can only ask systemctl for status, even if the worker asks to stop a unit", () => {
	const control = serviceControl(systemPlan(args), (argv) => {
		assert.equal(argv[0], "show");
		return "User=worker\nMainPID=20\nActiveState=active";
	});
	assert.throws(() => control("stop"), /Unexpected operation/);
	assert.throws(() => systemPlan(["--unit", "*.service", ...args.slice(2)]));
	assert.throws(() => systemPlan([...args, "--user", "root"]));
	assert.throws(() => systemPlan([...args, "--pin", `octo/app@${remote.older}`]));
	assert.throws(() => serviceControl(systemPlan(args), () => "User=another")("status"), /does not run as/);
});

test("preview names both commits, the unit and external live runs without fetching, draining or backing up", async () => {
	const world = systemWorld();
	const { runs, places, copy } = world;
	putRun(runs, live);
	const { folder } = createRunFolder(runs, "alpha-8-reviewer-1");
	gitIn(copy, "update-ref", "refs/remotes/origin/main", remote.older);
	const files = readdirSync(runs);
	const config = readdirSync(dirname(places.configFile));
	const index = readFileSync(join(copy, ".git", "index"));
	assert.equal(await world.run(false), 2);
	for (const name of [remote.older, remote.newer, unit, runs, "octo/alpha#7", "alpha-7-builder-1"]) {
		assert.ok(world.shown().includes(name), world.shown());
	}
	assert.equal(gitIn(copy, "rev-parse", "origin/main"), remote.older);
	assert.equal(world.head(), remote.older);
	assert.deepEqual(readFileSync(join(copy, ".git", "index")), index);
	assert.deepEqual(readdirSync(runs), files);
	assert.deepEqual(readdirSync(dirname(places.configFile)), config);
	mkdirSync(folder.code);
	gitIn(folder.code, "init", "-q");
	await assert.rejects(world.run(false), /Cannot verify work in alpha-8-reviewer-1/);
	assert.deepEqual(world.changes, []);
});

test("a system unit waits under drain, fast-forwards to the exact pin and verifies the replacement polls", async () => {
	const world = systemWorld();
	const { runs, places } = world;
	putRun(runs, live);
	let waited = false;
	world.hooks.onSleep = () => {
		if (!waited) {
			assert.ok(existsSync(drainFileIn(runs)));
			assert.deepEqual(world.changes, []);
			putRun(runs, { repository: live.repository, issue: 7, started: live.started, over: Date.now() });
			waited = true;
		}
	};
	assert.equal(await world.run(true), 0, world.shown());
	assert.ok(waited);
	assert.deepEqual(world.changes, [`stop ${remote.older}`, `start ${remote.newer}`]);
	assert.match(world.shown(), /Polled: octo\/alpha, rook\/beta/);
	assert.equal(world.head(), remote.newer);
	const dir = dirname(places.configFile);
	const backup = readdirSync(dir).find((file) => file.endsWith(".before-update"));
	assert.ok(backup);
	assert.deepEqual(readFileSync(join(dir, backup)), readFileSync(places.configFile));
	assert.equal(statSync(join(dir, backup)).mode & 0o077, 0);
	assert.ok(!existsSync(drainFileIn(runs)) && !existsSync(systemGuard(runs)));
});

test("a bounded wait removes only the update drain and leaves the old watch running", async () => {
	const world = systemWorld();
	putRun(world.runs, live);
	let waited = 0;
	world.hooks.onSleep = (ms) => {
		waited += ms;
		assert.ok(waited <= 360_000);
	};
	await assert.rejects(world.run(true), /Drain timed out.*still running with the old configuration/);
	assert.equal(waited, 360_000);
	assert.equal(world.head(), remote.older);
	assert.deepEqual(world.changes, []);
	assert.ok(!existsSync(drainFileIn(world.runs)) && !existsSync(systemGuard(world.runs)));
	writeFileSync(drainFileIn(world.runs), "operator");
	await assert.rejects(world.run(true), /Existing drain/);
	assert.equal(readFileSync(drainFileIn(world.runs), "utf8"), "operator");
});

test("cancelling the drain keeps the service running and resumes admission", async () => {
	const world = systemWorld();
	putRun(world.runs, live);
	world.hooks.onSleep = () => world.interrupt.abort();
	await assert.rejects(world.run(true), /aborted.*still running with the old configuration/);
	assert.deepEqual(world.changes, []);
	assert.ok(!existsSync(drainFileIn(world.runs)) && !existsSync(systemGuard(world.runs)));
});

test("a run that slips in during stop gets the original watch back without a checkout change", async () => {
	const world = systemWorld("late claim");
	assert.equal(await world.run(true), 1, world.shown());
	assert.deepEqual(world.changes, [`stop ${remote.older}`, `start ${remote.older}`]);
	assert.equal(world.head(), remote.older);
	assert.match(world.shown(), /Unfinished work after service stop/);
	assert.ok(!existsSync(drainFileIn(world.runs)) && !existsSync(systemGuard(world.runs)));
});

test("an operator changing the drain while the updater waits keeps control", async () => {
	const world = systemWorld();
	putRun(world.runs, live);
	const file = drainFileIn(world.runs);
	world.hooks.onSleep = () => writeFileSync(file, "operator");
	await assert.rejects(world.run(true), /drain changed/);
	assert.deepEqual(world.changes, []);
	assert.equal(readFileSync(file, "utf8"), "operator");
});

for (const failure of ["start refused", "never starts", "partial poll"]) {
	test(`replacement ${failure}: stop it, restore the original checkout and configuration and verify restart`, async () => {
		const world = systemWorld(failure);
		const config = readFileSync(world.places.configFile);
		assert.equal(await world.run(true), 1, world.shown());
		assert.deepEqual(world.changes, [
			`stop ${remote.older}`,
			`start ${remote.newer}`,
			`stop ${remote.newer}`,
			`start ${remote.older}`,
		]);
		assert.equal(world.head(), remote.older);
		assert.deepEqual(readFileSync(world.places.configFile), config);
		assert.ok(world.shown().includes(`Restored ${remote.older} and the old configuration`), world.shown());
		assert.ok(!existsSync(drainFileIn(world.runs)) && !existsSync(systemGuard(world.runs)));
	});
}
