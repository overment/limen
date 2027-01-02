import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { updateFactsOf } from "../bin/parts.ts";
import { timeOutOf } from "../host/exec.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { DRAIN_FILE, endTheDrainAtTheStart } from "../host/machine.ts";
import { releasePaths, selectedCopy } from "../host/release-path.ts";
import { createRunFolder, runFolderName } from "../host/run-folder.ts";
import { setWatchBuild, WATCH_BUILD_FILE } from "../host/watch-build.ts";
import { prepareRelease } from "../machine/release.ts";
import { gitIn, pushCommit } from "./project-repository.ts";
import { putRun } from "./runs-world.ts";
import { GOOD_CONFIG, remoteWithAnOlderAndThisLimen, updateWorld } from "./update-world.ts";

const source = remoteWithAnOlderAndThisLimen();
const target = pushCommit(source.bare, { "release.txt": "new" });
const origin = "git@github.com:octo/limen.git";
const pin = `octo/limen@${target}`;
const ok = { status: 0, stdout: "", stderr: "" };

function installed() {
	const world = updateWorld(source, { at: "newer", config: GOOD_CONFIG, builderApp: true, platform: "darwin" });
	const home = realpathSync(world.home);
	const environment = { ...world.parts.watch.environment, HOME: home, XDG_DATA_HOME: join(home, "data") };
	const { anchor, root, current, data } = releasePaths({ home, environment });
	mkdirSync(data, { recursive: true });
	renameSync(world.copy, anchor);
	gitIn(anchor, "remote", "set-url", "origin", origin);
	const file = join(home, "Library", "LaunchAgents", "limen.watch.plist");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "service");
	const runs = world.places.runs;
	const drain = join(runs, DRAIN_FILE);
	const active = () => selectedCopy({ home, environment }, anchor);
	const events: string[] = [];
	const conditions = {
		wrongReceipt: false,
		wrongPid: false,
		leavesDrain: false,
		exit: "last exit code = 0",
		afterStop: () => {},
	};
	let running = true;
	const start = () => {
		const release = gitIn(active(), "rev-parse", "HEAD");
		const lock = takeWatchLock(runs);
		assert.notEqual(typeof lock, "string");
		if (typeof lock === "string") {
			throw new Error(lock);
		}
		if (!conditions.leavesDrain || release !== target) {
			endTheDrainAtTheStart(runs, "test", () => {}, { home, environment });
		}
		setWatchBuild(runs, lock, conditions.wrongReceipt && release === target ? source.older : release);
		return () => {
			setWatchBuild(runs, lock, undefined);
			lock.release();
		};
	};
	let releaseLock = start();
	const stop = () => {
		running = false;
		releaseLock();
		conditions.afterStop();
	};
	world.hooks.service = ({ binary, call }) => {
		assert.equal(binary, "launchctl");
		if (call.argv[0] === "print") {
			const pid = conditions.wrongPid ? process.pid + 1 : process.pid;
			return { ...ok, stdout: running ? `pid = ${pid}\n` : `state = not running\n${conditions.exit}\n` };
		}
		events.push(call.argv.join(" "));
		if (call.argv[0] === "kill") {
			stop();
		} else {
			running = true;
			releaseLock = start();
		}
		return ok;
	};
	const original = world.parts.machine.program;
	const program: typeof original = (binary) => (call) => {
		if (binary === "git" && call.argv[0] === "fetch" && call.argv[1] === "origin") {
			return original(binary)({ ...call, argv: ["fetch", source.bare, ...call.argv.slice(2)] });
		}
		return original(binary)(call);
	};
	const parts = () => ({
		...world.parts,
		watch: { ...world.parts.watch, home, environment },
		machine: { ...world.parts.machine, program },
		package: { ...world.parts.package, folder: active() },
	});
	const update = (...args: string[]) => dispatch(["update", ...args], parts());
	return { anchor, root, current, active, runs, drain, conditions, events, world, environment, update, parts, stop };
}

const live = { repository: "octo/alpha", issue: 7, started: Date.parse("2026-12-11T11:00:00Z"), pid: process.pid };

test("a pinned switch selects the new entry while a detached process finishes from the original copy", async () => {
	const w = installed();
	const child = spawn(
		process.execPath,
		[
			"-e",
			`process.stdout.write('ready');process.stdin.once('data',()=>console.log(require('node:fs').existsSync('release.txt')?'moved':'original'))`,
		],
		{ cwd: w.anchor, detached: true },
	);
	try {
		await once(child.stdout, "data");
		assert.ok(child.pid);
		putRun(w.runs, { ...live, pid: child.pid });
		const { folder } = createRunFolder(w.runs, runFolderName(live.repository, "alpha-8-reviewer-1"));
		const partial = join(folder.record, ".local.json.tmp");
		writeFileSync(partial, "");
		assert.equal(await w.update("--pin", pin, "--yes"), 1);
		assert.match(w.world.script.shown(), /Cannot verify local work for handover/);
		assert.deepEqual(w.events, []);
		rmSync(partial);
		w.world.hooks.onSleep = () => assert(!existsSync(w.drain));
		assert.equal(await w.update("--pin", pin, "--yes"), 0, w.world.script.shown());
		assert.equal(realpathSync(w.current), join(w.root, target));
		assert.equal(gitIn(w.anchor, "rev-parse", "HEAD"), source.newer);
		assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch", "kickstart gui/501/limen.watch"]);
		const version = execFileSync(process.execPath, [join(w.anchor, "bin", "limen.ts"), "version"], {
			env: { ...process.env, ...w.environment },
			encoding: "utf8",
		});
		const expected = process.platform === "darwin" ? target : source.newer;
		assert.ok(version.includes(expected.slice(0, 7)), version);
		assert.equal(child.exitCode, null);
		const output = once(child.stdout, "data");
		const exit = once(child, "exit");
		child.stdin.end("finish");
		assert.equal(String((await output)[0]).trim(), "original");
		assert.equal((await exit)[0], 0);
	} finally {
		child.stdin.end();
	}
});

test("explicit drain waits for closure, and a checked rollback selects the retained anchor", async () => {
	const w = installed();
	const name = putRun(w.runs, live);
	let waited = false;
	w.world.hooks.onSleep = () => {
		if (existsSync(w.drain)) {
			assert.deepEqual(w.events, []);
			waited = true;
			putRun(w.runs, { repository: live.repository, issue: 7, started: live.started, over: live.started });
		}
	};
	assert.equal(await w.update("--pin", pin, "--drain", "--yes"), 0, w.world.script.shown());
	assert.ok(waited && existsSync(join(w.runs, name, "record", "over")));
	assert.equal(await w.update("--rollback", `${pin}..${source.older}`), 1);
	assert.equal(await w.update("--rollback", `${pin}..${source.newer}`, "--yes"), 0, w.world.script.shown());
	assert.equal(w.active(), w.anchor);
	assert.equal(gitIn(join(w.root, target), "rev-parse", "HEAD"), target);
});

for (const replaced of [false, true]) {
	test(`a drain retry waits for exit and checks drain ownership (replaced: ${replaced})`, async () => {
		const w = installed();
		const service = w.world.hooks.service;
		let exiting = false;
		let waited = false;
		w.conditions.afterStop = () => {
			putRun(w.runs, live);
			exiting = true;
			w.conditions.afterStop = () => {};
		};
		w.world.hooks.service = (request) => {
			if (exiting && request.call.argv[0] === "print") {
				return { ...ok, stdout: `pid = ${process.pid}\n` };
			}
			return service(request);
		};
		w.world.hooks.onSleep = (ms) => {
			if (exiting) {
				assert.equal(ms, 250);
				assert.equal(w.events.length, 1);
				waited = true;
				exiting = false;
				if (replaced) {
					writeFileSync(w.drain, "owner");
				}
			} else if (existsSync(w.drain)) {
				putRun(w.runs, { repository: live.repository, issue: 7, started: live.started, over: live.started });
			}
		};
		assert.equal(await w.update("--pin", pin, "--drain", "--yes"), replaced ? 1 : 0, w.world.script.shown());
		assert.ok(waited);
		if (replaced) {
			assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch"]);
			assert.equal(readFileSync(w.drain, "utf8"), "owner");
		} else {
			assert.equal(w.events.length, 4);
			assert.equal(w.active(), join(w.root, target));
		}
	});
}

for (const reply of ["nonzero", "timeout", "last attempt before lock"]) {
	test(`a kickstart with a lost reply (${reply}) verifies the replacement without a second signal`, async () => {
		const w = installed();
		const service = w.world.hooks.service;
		const failed = { ...ok, status: 1 };
		let attempts = 0;
		let starting: (() => void) | undefined;
		let healthMs = 0;
		w.world.hooks.service = (request) => {
			const { binary, call } = request;
			if (call.argv[0] === "print" && starting) {
				return { ...ok, stdout: `pid = ${process.pid}\n` };
			}
			if (call.argv[0] !== "kickstart" || w.active() === w.anchor) {
				return service(request);
			}
			attempts++;
			if (reply === "last attempt before lock") {
				if (attempts === 3) {
					starting = () => service(request);
				}
				return failed;
			}
			service(request);
			if (reply === "timeout") {
				throw timeOutOf(binary, call.argv, 120_000);
			}
			return failed;
		};
		w.world.hooks.onSleep = (ms) => {
			if (ms === 1000 && starting) {
				starting();
				starting = undefined;
			} else if (ms === 1000) {
				healthMs += ms;
			}
		};
		assert.equal(await w.update("--pin", pin, "--yes"), 0, w.world.script.shown());
		assert.equal(attempts, reply === "last attempt before lock" ? 3 : 1);
		assert.ok(healthMs >= 5000);
		assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch", "kickstart gui/501/limen.watch"]);
		assert.equal(w.active(), join(w.root, target));
	});
}

test("a late launch after a lost reply cannot consume an operator drain", async () => {
	const w = installed();
	const service = w.world.hooks.service;
	let delayed: (() => void) | undefined;
	w.world.hooks.service = (request) => {
		if (request.call.argv[0] === "kickstart") {
			delayed = () => service(request);
			writeFileSync(w.drain, "owner");
			return { ...ok, status: 1 };
		}
		if (request.call.argv[0] === "print" && delayed) {
			return { ...ok, stdout: `pid = ${process.pid}\n` };
		}
		return service(request);
	};
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.ok(delayed);
	delayed();
	assert.equal(readFileSync(w.drain, "utf8"), "owner");
	assert.ok(existsSync(releasePaths(w.parts().watch).guard));
	assert.equal(w.events.length, 2);
});

test("a failed drain receipt rename removes temporary output and returns a structured refusal", async () => {
	const w = installed();
	const { drainReceipt } = releasePaths(w.parts().watch);
	w.conditions.afterStop = () => mkdirSync(drainReceipt);
	assert.equal(await w.update("--pin", pin, "--drain", "--yes"), 1);
	assert.ok(!existsSync(`${drainReceipt}.new`));
	assert.match(w.world.script.shown(), /rename/);
	assert.doesNotMatch(w.world.script.shown(), /The copy did not move/);
	assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch"]);
});

test("a drain retry with a lost kickstart reply cannot accept an unverified watch", async () => {
	const w = installed();
	w.conditions.afterStop = () => putRun(w.runs, live);
	const service = w.world.hooks.service;
	w.world.hooks.service = (request) => {
		const answer = service(request);
		if (request.call.argv[0] === "kickstart") {
			rmSync(join(w.runs, WATCH_BUILD_FILE));
			return { ...answer, status: 1 };
		}
		return answer;
	};
	assert.equal(await w.update("--pin", pin, "--drain", "--yes"), 1);
	assert.match(w.world.script.shown(), /receipt/i);
	assert.doesNotMatch(w.world.script.shown(), /Waiting until each live run ends/);
	assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch", "kickstart gui/501/limen.watch"]);
	assert.equal(w.active(), w.anchor);
});

test("recovery never signals a replacement with the wrong startup receipt", async () => {
	const w = installed();
	w.conditions.wrongReceipt = true;
	putRun(w.runs, live);
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.equal(w.active(), join(w.root, target));
	assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch", "kickstart gui/501/limen.watch"]);
	assert.match(w.world.script.shown(), /receipt/i);
});

test("recovery can stop a verified replacement that left the updater's drain in place", async () => {
	const w = installed();
	w.conditions.leavesDrain = true;
	assert.equal(await w.update("--pin", pin, "--drain", "--yes"), 1);
	assert.equal(w.active(), w.anchor);
	assert.ok(!existsSync(w.drain));
	assert.equal(w.events.length, 4, w.world.script.shown());
	assert.match(w.world.script.shown(), /Previous watch restored/);
});

test("a service PID that differs from the watch lock cannot be signalled", async () => {
	const w = installed();
	w.conditions.wrongPid = true;
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.deepEqual(w.events, []);
	assert.equal(w.active(), w.anchor);
});

for (const [reason, exit] of [
	["a nonzero exit", "last exit code = 1"],
	["no exit status", ""],
	["a conflicting signal", "last exit code = 0\nlast terminating signal = Terminated: 15"],
] as const) {
	test(`a stopped launch agent with ${reason} requires inspection without restart`, async () => {
		const w = installed();
		w.conditions.exit = exit;
		const args = exit ? [] : ["--drain"];
		assert.equal(await w.update("--pin", pin, "--yes", ...args), 1);
		assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch"]);
		assert.equal(w.active(), w.anchor);
		assert.equal(existsSync(w.drain), false);
	});
}

for (const mode of ["hot", "drained"]) {
	test(`an operator drain arriving during ${mode} kickstart survives replacement startup`, async () => {
		const w = installed();
		const service = w.world.hooks.service;
		w.world.hooks.service = (request) => {
			if (request.call.argv[0] === "kickstart") {
				rmSync(w.drain, { force: true });
				writeFileSync(w.drain, "owner");
			}
			return service(request);
		};
		const args = mode === "hot" ? [] : ["--drain"];
		assert.equal(await w.update("--pin", pin, "--yes", ...args), 1);
		assert.equal(readFileSync(w.drain, "utf8"), "owner");
		assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch", "kickstart gui/501/limen.watch"]);
		assert.doesNotMatch(w.world.script.shown(), /Release switch/);
	});

	test(`an operator drain arriving after the ${mode} stop prevents even a recovery restart`, async () => {
		const w = installed();
		w.conditions.afterStop = () => {
			rmSync(w.drain, { force: true });
			writeFileSync(w.drain, "owner");
		};
		const args = mode === "hot" ? [] : ["--drain"];
		assert.equal(await w.update("--pin", pin, "--yes", ...args), 1);
		assert.deepEqual(w.events, ["kill SIGTERM gui/501/limen.watch"]);
		assert.equal(w.active(), w.anchor);
		assert.equal(readFileSync(w.drain, "utf8"), "owner");
	});
}

for (const change of ["service PID", "receipt", "drain", "retry PID"]) {
	test(`a changed ${change} while draining prevents the next signal`, async () => {
		const w = installed();
		const retry = change === "retry PID";
		const run = () => putRun(w.runs, live);
		if (retry) {
			w.conditions.afterStop = run;
		} else {
			run();
		}
		w.world.hooks.onSleep = () => {
			if (!existsSync(w.drain)) {
				return;
			}
			putRun(w.runs, { repository: live.repository, issue: 7, started: live.started, over: live.started });
			if (change === "receipt") {
				rmSync(join(w.runs, WATCH_BUILD_FILE));
			} else if (change === "drain") {
				writeFileSync(w.drain, "owner");
			} else {
				w.conditions.wrongPid = true;
				w.conditions.afterStop = () => {};
			}
		};
		assert.equal(await w.update("--pin", pin, "--drain", "--yes"), 1);
		assert.deepEqual(w.events, retry ? ["kill SIGTERM gui/501/limen.watch", "kickstart gui/501/limen.watch"] : []);
		assert.equal(w.active(), w.anchor);
		if (change === "drain") {
			assert.equal(readFileSync(w.drain, "utf8"), "owner");
		} else {
			assert.ok(!existsSync(w.drain));
		}
	});
}

for (const missing of ["anchor", "selected", "retained"]) {
	test(`a Mac ${missing} copy without the entry blocks update and rollback before fetch or stop`, async () => {
		const w = installed();
		const release = prepareRelease(updateFactsOf(w.parts()), target);
		release.switchTo();
		release.finish(assert.fail);
		const active = w.active();
		const pair = join(dirname(w.current), ".release-pair");
		const previous = readFileSync(pair, "utf8");
		if (missing === "retained") {
			mkdirSync(join(w.root, source.older));
		} else {
			rmSync(join(missing === "anchor" ? w.anchor : active, "bin", "limen.ts"));
		}
		w.world.calls.length = 0;
		assert.equal(await w.update("--pin", pin, "--yes"), 1);
		assert.equal(await w.update("--rollback", `${pin}..${source.newer}`, "--yes"), 1);
		assert.match(w.world.script.shown(), /MIGRATION\.md/);
		assert.deepEqual(w.world.calls, []);
		assert.equal(w.active(), active);
		assert.equal(readFileSync(pair, "utf8"), previous);
		assert.equal(existsSync(w.drain), false);
		assert.equal(existsSync(releasePaths(w.parts().watch).guard), false);
	});
}

test("an identical pin after selection without kickstart is a preview, not a successful apply", async () => {
	const w = installed();
	const release = prepareRelease(updateFactsOf(w.parts()), target);
	w.stop();
	release.switchTo();
	assert.equal(await w.update("--pin", pin), 0);
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.equal(w.active(), join(w.root, target));
	assert.deepEqual(w.events, []);
});

test("an identical managed apply checks the switch guard and live service without restarting", async () => {
	const w = installed();
	assert.equal(await w.update("--pin", pin, "--yes"), 0);
	w.events.length = 0;
	const guard = join(dirname(w.current), ".release-switch");
	mkdirSync(guard);
	assert.equal(await w.update("--pin", pin), 0);
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	rmSync(guard, { recursive: true });
	assert.equal(await w.update("--pin", pin, "--yes"), 0);
	w.conditions.wrongPid = true;
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	w.conditions.wrongPid = false;
	rmSync(join(w.runs, WATCH_BUILD_FILE));
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.deepEqual(w.events, []);
});

test("operator drain and changed candidate are never overwritten", async () => {
	const w = installed();
	writeFileSync(w.drain, "owner");
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.deepEqual(w.events, []);
	assert.equal(readFileSync(w.drain, "utf8"), "owner");
	rmSync(w.drain);
	w.conditions.afterStop = () => writeFileSync(join(w.root, target, "modified"), "owner");
	assert.equal(await w.update("--pin", pin, "--yes"), 1);
	assert.equal(w.active(), w.anchor);
	assert.equal(w.events.length, 2);
});

test("pruning retains live and recent copies, skips unknown runs, then retires only an unused managed tree", () => {
	const w = installed();
	const facts = () => updateFactsOf(w.parts());
	const first = prepareRelease(facts(), target);
	first.switchTo();
	const name = putRun(w.runs, live);
	const local = join(w.runs, name, "record", "local.json");
	const latest: ReturnType<typeof prepareRelease>[] = [];
	for (let i = 0; i < 4; i++) {
		const next = pushCommit(source.bare, { "release.txt": String(i) });
		gitIn(w.active(), "fetch", "-q", source.bare, next);
		const stage = prepareRelease(facts(), next);
		stage.switchTo();
		stage.finish(assert.fail);
		latest.push(stage);
	}
	const finish = () => latest.at(-1)?.finish(assert.fail);
	const path = join(w.root, target);
	assert.ok(existsSync(path));
	writeFileSync(local, JSON.stringify({ ...JSON.parse(readFileSync(local, "utf8")), releaseCommit: target }));
	finish();
	assert.ok(existsSync(path));
	rmSync(join(w.runs, name), { recursive: true });
	finish();
	assert(!existsSync(path));
	assert.ok(existsSync(w.current));
});
