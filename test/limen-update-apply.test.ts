import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dispatch } from "../bin/dispatch.ts";
import { timeOutOf } from "../host/exec.ts";
import { liveWatchOf, lockLineOf, WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { DRAIN_FILE, localRunsHere } from "../host/machine.ts";
import { readLocalRun, runFolderOf } from "../host/run-folder.ts";
import { LABEL_OF_THE_LAUNCH_AGENT, UNIT_OF_SYSTEMD } from "../machine/update-service.ts";
import { commitFiles, gitIn } from "./project-repository.ts";
import { putRun } from "./runs-world.ts";
import {
	GOOD_CONFIG,
	PROJECT_SECRET,
	PUBLIC_REPOSITORY,
	publicSource,
	remoteWithAnOlderAndThisLimen,
	stateOfTheCheckout,
	UID_OF_THE_WORLD,
	updateWorld,
} from "./update-world.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const remote = remoteWithAnOlderAndThisLimen();
const short = (commit: string) => gitIn(remote.bare, "rev-parse", "--short", commit);
const flat = (text: string) => text.replace(/\s+/g, " ");
const STARTED = Date.parse("2026-12-11T10:00:00Z");
const DONE = { status: 0, stdout: "", stderr: "" };
const WORDS_THAT_STOP_THE_SERVICE = ["bootout", "stop"];
const SLEEPS_UNTIL_THE_LATE_RUN_ENDS = 8;
const SECONDS_UNTIL_THE_SLOW_WATCH_LEAVES = 10;
const MS_THAT_THE_UPDATE_WAITS_FOR_THE_END_OF_THE_WATCH = 90_000;
const BOOTSTRAP_FAILED = { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error\n" };

type World = ReturnType<typeof updateWorld>;
type WatchOfTheService = {
	readonly startsAt: (head: string) => boolean;
	readonly onStop?: () => void;
	readonly leavesTheDrainAt?: string;
	readonly staysAfterTheStop?: boolean;
};

const fileOfTheService = (world: World, platform: "darwin" | "linux") =>
	platform === "darwin"
		? join(world.home, "Library", "LaunchAgents", "limen.watch.plist")
		: join(world.home, ".config", "systemd", "user", "limen-watch.service");

function worldWithTheService(
	platform: "darwin" | "linux",
	watch: WatchOfTheService = { startsAt: () => true },
	source = remote,
) {
	const world = updateWorld(source, { at: "older", config: GOOD_CONFIG, builderApp: true, platform });
	const { runs, watchLog } = world.places;
	const lock = join(runs, WATCH_LOCK_FILE);
	const file = fileOfTheService(world, platform);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, "the file of the service\n");
	mkdirSync(dirname(watchLog), { recursive: true });
	mkdirSync(runs, { recursive: true });
	const startTheWatch = () => {
		const head = gitIn(world.copy, "rev-parse", "HEAD");
		if (!watch.startsAt(head)) {
			appendFileSync(watchLog, `limen: the watch of commit ${head} refuses its configuration\n`);
			return;
		}
		writeFileSync(lock, lockLineOf(process.pid));
		if (head !== watch.leavesTheDrainAt) {
			rmSync(join(runs, DRAIN_FILE), { force: true });
		}
		appendFileSync(watchLog, `the watch of commit ${head} started\n`);
	};
	world.hooks.service = ({ call }) => {
		if (call.argv.some((word) => WORDS_THAT_STOP_THE_SERVICE.includes(word))) {
			if (!watch.staysAfterTheStop) {
				rmSync(lock, { force: true });
			}
			watch.onStop?.();
		} else {
			startTheWatch();
		}
		return DONE;
	};
	startTheWatch();
	return world;
}

const headOf = (world: World) => gitIn(world.copy, "rev-parse", "HEAD");
const drains = (world: World) => existsSync(join(world.places.runs, DRAIN_FILE));
const stepsOf = (world: World) =>
	world.calls
		.filter(({ binary, call }) => binary !== "git" || ["merge", "reset"].includes(call.argv[0] ?? ""))
		.filter(({ binary }) => binary === "git" || binary === "launchctl" || binary === "systemctl")
		.map(({ binary, call }) => [binary, ...call.argv].join(" "));
function endTheRun({ places: { runs } }: World, name: string) {
	const local = readLocalRun(runFolderOf(runs, name).record);
	assert.ok(local);
	const { repository, issue, started } = local;
	putRun(runs, { repository, issue, started, over: STARTED }, name === local.run ? "legacy" : "scoped");
}

const pin = (commit: string) => `octo/limen@${commit}`;

function pinnedWorld(source = remote, watch?: WatchOfTheService) {
	const world = worldWithTheService("darwin", watch, source);
	const real = world.parts.machine.program;
	const program: typeof real = (binary) => (call) => {
		if (binary === "git" && call.argv.join(" ") === "remote get-url origin") {
			return { ...DONE, stdout: "git@github.com:octo/limen.git\n" };
		}
		return real(binary)(call);
	};
	const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
	const run = (...args: string[]) => dispatch(["update", "--pin", pin(source.newer), ...args], parts);
	return { ...world, parts, run };
}

test("a pinned preview and apply use one commit even when main advances between them", async () => {
	const source = remoteWithAnOlderAndThisLimen();
	const world = pinnedWorld(source);
	assert.equal(await world.run(), 2, world.script.shown());
	assert.ok(world.script.shown().includes(source.newer));
	const seed = join(dirname(source.bare), "seed");
	commitFiles(seed, {}, "Later main");
	gitIn(seed, "push", "-q", "origin", "main");
	assert.equal(await world.run("--yes"), 1);
	assert.equal(headOf(world), source.older);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(drains(world), false);
	assert.ok(!world.script.shown().includes("This machine drains"));
});

test("a pinned apply refuses a moved tracking ref after staging and before the drain", async () => {
	const world = pinnedWorld();
	const real = world.parts.machine.program;
	const program: typeof real = (binary) => (call) => {
		const answer = real(binary)(call);
		if (binary === process.execPath) {
			gitIn(world.copy, "update-ref", "refs/remotes/origin/main", remote.older);
		}
		return answer;
	};
	const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
	assert.equal(await dispatch(["update", "--pin", pin(remote.newer), "--yes"], parts), 1);
	assert.equal(gitIn(world.copy, "rev-parse", "origin/main"), remote.older);
	assert.match(flat(world.script.shown()), /must both match --pin/);
	assert.equal(headOf(world), remote.older);
	assert.deepEqual(stepsOf(world), []);
	assert.ok(!world.script.shown().includes("This machine drains"));
});

test("a pinned update checks the configured source before a fetch and refuses malformed or repeated pins", async () => {
	const world = worldWithTheService("darwin");
	for (const args of [
		[pin(remote.newer.slice(0, 7))],
		[pin(`${"f".repeat(39)}g`)],
		[pin(remote.newer), "--pin", pin(remote.newer)],
		[],
	]) {
		assert.notEqual(await dispatch(["update", "--yes", "--pin", ...args], world.parts), 0);
	}
	assert.equal(world.calls.length, 0);
	assert.equal(await dispatch(["update", "--yes", "--pin", pin(remote.newer)], world.parts), 1);
	assert.equal(
		world.calls.some(({ call }) => call.argv[0] === "fetch"),
		false,
	);
	assert.deepEqual(stepsOf(world), []);
});

test("a missing pin never stages code or fetches an arbitrary object", async () => {
	const world = pinnedWorld();
	const target = "a".repeat(40);
	assert.equal(await dispatch(["update", "--pin", pin(target), "--yes"], world.parts), 1);
	assert.ok(world.script.shown().includes("does not match --pin"));
	assert.equal(
		world.calls.some(({ binary }) => binary === process.execPath),
		false,
	);
	assert.equal(
		world.calls.some(({ call }) => call.argv.includes(target)),
		false,
	);
	assert.deepEqual(stepsOf(world), []);
});

test("a pinned update refuses dirty and diverged copies before draining", async () => {
	for (const dirty of [true, false]) {
		const world = pinnedWorld();
		if (dirty) {
			writeFileSync(join(world.copy, "unpublished"), "not ready");
		} else {
			commitFiles(world.copy, {}, "Different version");
		}
		const before = stateOfTheCheckout(world.copy);
		assert.equal(await world.run("--yes"), 1);
		assert.deepEqual(stateOfTheCheckout(world.copy), before);
		assert.deepEqual(stepsOf(world), []);
		assert.equal(drains(world), false);
	}
});

test("the pinned switch rechecks after service stop, then either installs the pin or restores the previous watch", async () => {
	for (const mode of ["success", "changed", "failed"]) {
		const world = pinnedWorld(remote, {
			startsAt: (head) => mode !== "failed" || head === remote.older,
			onStop: () => {
				if (mode === "changed") {
					gitIn(world.copy, "update-ref", "refs/remotes/origin/main", remote.older);
				}
			},
		});
		assert.equal(await world.run("--yes"), mode === "success" ? 0 : 1, world.script.shown());
		assert.equal(headOf(world), mode === "success" ? remote.newer : remote.older);
		assert.equal(liveWatchOf(world.places.runs), process.pid);
		assert.equal(drains(world), false);
		assert.equal(stepsOf(world).includes(`git merge --ff-only ${remote.newer}`), mode !== "changed");
		assert.equal(stepsOf(world).includes(`git reset --keep ${remote.older}`), mode === "failed");
		if (mode === "success") {
			const shown = flat(world.script.shown());
			assert.ok(shown.includes(`(commit ${short(remote.newer)}). Watch process ${process.pid} holds the runs folder.`));
			assert.ok(shown.includes("The running build is unverified."));
		}
	}
});

const BOOTOUT = `launchctl bootout gui/${UID_OF_THE_WORLD}/limen.watch`;
const bootstrapOf = (world: World) =>
	`launchctl bootstrap gui/${UID_OF_THE_WORLD} ${fileOfTheService(world, "darwin")}`;
const theStartFails = (world: World, times: number) => {
	const service = world.hooks.service;
	let left = times;
	world.hooks.service = (program) => {
		if (program.call.argv.includes("bootstrap") && left > 0) {
			left -= 1;
			return BOOTSTRAP_FAILED;
		}
		return service(program);
	};
};
const SYSTEMD_STOP = "systemctl --user stop limen-watch.service";
const SYSTEMD_START = "systemctl --user start limen-watch.service";

async function applyPublicPin(world: World, expected: string) {
	const { parts, transfers } = publicSource(world, remote);
	const args = ["update", "--public", "--pin", `${PUBLIC_REPOSITORY}@${remote.newer}`, "--yes"];
	const exit = await dispatch(args, parts);
	assert.equal(transfers.length, 1);
	const log = readFileSync(world.places.watchLog, "utf8");
	assert.ok(log.endsWith(`the watch of commit ${expected} started\n`));
	assert.ok(!log.includes(PROJECT_SECRET));
	assert.ok(!world.script.shown().includes(PROJECT_SECRET));
	return exit;
}

for (const [when, owner] of [
	["before", "update"],
	["after", "update"],
	["after", "operator"],
]) {
	test(`a pin timeout ${when} the stop leaves the old watch live and preserves drain ownership (${owner})`, async () => {
		const world = pinnedWorld();
		const drain = join(world.places.runs, DRAIN_FILE);
		if (owner === "operator") {
			writeFileSync(drain, "owner");
		}
		const real = world.parts.machine.program;
		const program: typeof real = (binary) => (call) => {
			const reached = when === "before" ? drains(world) : stepsOf(world).includes(BOOTOUT);
			if (binary === "git" && call.argv[0] === "merge-base" && reached) {
				throw timeOutOf(binary, call.argv, 60_000);
			}
			return real(binary)(call);
		};
		const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
		assert.equal(await dispatch(["update", "--pin", pin(remote.newer), "--yes"], parts), 1);
		const shown = flat(world.script.shown());
		assert.match(shown, /--pin: git merge-base .* timed out/);
		assert.ok(shown.includes("The copy did not move."), shown);
		assert.deepEqual(stepsOf(world), when === "after" ? [BOOTOUT, bootstrapOf(world)] : []);
		assert.equal(headOf(world), remote.older);
		assert.equal(liveWatchOf(world.places.runs), process.pid);
		assert.equal(drains(world), owner === "operator");
		if (owner === "operator") {
			assert.equal(readFileSync(drain, "utf8"), "owner");
		}
	});
}

const release = (() => {
	const source = remoteWithAnOlderAndThisLimen();
	const seed = join(dirname(source.bare), "seed");
	const newer = commitFiles(seed, { "release.txt": "current\n" }, "Next Limen");
	gitIn(seed, "push", "-q", "origin", "main");
	return { bare: source.bare, older: source.newer, newer };
})();
const pair = `${pin(release.newer)}..${release.older}`;

function rollbackWorld(watch?: WatchOfTheService) {
	const world = worldWithTheService("linux", watch, release);
	gitIn(world.copy, "merge", "--ff-only", release.newer);
	gitIn(world.copy, "remote", "set-url", "origin", "git@github.com:octo/limen.git");
	const rollback = (...args: string[]) => dispatch(["update", "--rollback", pair, ...args], world.parts);
	return { ...world, rollback };
}

test("a predecessor without the launcher entry refuses rollback before a watch, drain or service change", async () => {
	const world = worldWithTheService("linux");
	gitIn(world.copy, "merge", "--ff-only", remote.newer);
	gitIn(world.copy, "remote", "set-url", "origin", "git@github.com:octo/limen.git");
	const before = stateOfTheCheckout(world.copy);
	const flags = ["update", "--rollback", `${pin(remote.newer)}..${remote.older}`];
	for (const more of [[], ["--yes"]]) {
		assert.equal(await dispatch([...flags, ...more], world.parts), 1);
		assert.match(flat(world.script.shown()), /Rollback refused.*bin\/limen\.ts.*MIGRATION\.md/);
		assert.deepEqual(stateOfTheCheckout(world.copy), before);
		assert.ok(world.calls.every(({ binary, call }) => binary === "git" && call.argv[0] !== "fetch"));
		assert.equal(drains(world), false);
		assert.equal(liveWatchOf(world.places.runs), process.pid);
	}
});

test("rollback previews the exact last fast-forward locally and only --yes switches and verifies the watch", async () => {
	const world = rollbackWorld();
	const before = stateOfTheCheckout(world.copy);
	assert.equal(await world.rollback(), 2, world.script.shown());
	assert.ok(world.script.shown().includes(pair), world.script.shown());
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(drains(world), false);
	assert.equal(await world.rollback("--yes"), 0, world.script.shown());
	assert.equal(headOf(world), release.older);
	assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, `git reset --keep ${release.older}`, SYSTEMD_START]);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
	assert.equal(drains(world), false);
	assert.equal(await world.rollback("--yes"), 1);
	assert.ok(!world.calls.some(({ call }) => call.argv[0] === "fetch"));
});

test("rollback requires one pair of distinct full revisions and cannot accompany a pin", async () => {
	const world = rollbackWorld();
	for (const args of [
		[],
		[pair.slice(0, -1)],
		[`${pin(release.newer.slice(0, 7))}..${release.older}`],
		[`${pin(release.newer)}..${release.newer}`],
		[pair, "--rollback", pair],
		[pair, "--pin", pin(release.newer)],
	]) {
		assert.equal(await dispatch(["update", "--yes", "--rollback", ...args], world.parts), 2);
	}
	assert.deepEqual(world.calls, []);
});

test("rollback refuses a different source, wrong current or earlier ancestor and missing or superseded evidence", async () => {
	const world = rollbackWorld();
	const older = gitIn(world.copy, "rev-parse", "HEAD~2");
	for (const wrong of [
		pair.replace("octo/", "other/"),
		`${pin(older)}..${release.older}`,
		`${pin(release.newer)}..${older}`,
	]) {
		assert.equal(await dispatch(["update", "--rollback", wrong, "--yes"], world.parts), 1);
	}
	gitIn(world.copy, "reset", "--keep", release.older);
	gitIn(world.copy, "reset", "--keep", release.newer);
	assert.equal(await world.rollback("--yes"), 1);
	const log = join(world.copy, ".git", "logs", "refs", "heads", "main");
	appendFileSync(log, `${release.older} ${release.newer} invalid\tmerge ${release.newer}: Fast-forward\n`);
	assert.equal(await world.rollback("--yes"), 1);
	rmSync(log);
	assert.equal(await world.rollback("--yes"), 1);
	assert.ok(world.calls.every(({ binary, call }) => binary === "git" && call.argv[0] !== "fetch"));
	assert.deepEqual(stepsOf(world), []);
	assert.equal(headOf(world), release.newer);
});

test("rollback refuses a dirty checkout, an operator drain, incompatible configuration and unfinished work before stop", async () => {
	const world = rollbackWorld();
	const { runs, configFile } = world.places;
	const note = join(world.copy, "note");
	writeFileSync(note, "keep");
	assert.equal(await world.rollback("--yes"), 1);
	assert.equal(readFileSync(note, "utf8"), "keep");
	rmSync(note);
	const drain = join(runs, DRAIN_FILE);
	writeFileSync(drain, "owner");
	assert.equal(await world.rollback("--yes"), 1);
	assert.equal(readFileSync(drain, "utf8"), "owner");
	rmSync(drain);
	writeFileSync(configFile, JSON.stringify({ ...GOOD_CONFIG, unknown: true }));
	assert.equal(await world.rollback("--yes"), 1);
	assert.match(flat(world.script.shown()), /watch ended with exit code 4/);
	writeFileSync(configFile, JSON.stringify(GOOD_CONFIG));
	rmSync(join(runs, WATCH_LOCK_FILE));
	putRun(runs, { repository: "octo/alpha", issue: 8, started: STARTED });
	assert.equal(await world.rollback("--yes"), 1);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(drains(world), false);
	assert.equal(headOf(world), release.newer);
});

test("an interrupted rollback removes its drain without stopping or switching", async () => {
	const world = rollbackWorld();
	world.interrupt.abort();
	assert.equal(await world.rollback("--yes"), 2);
	assert.equal(drains(world), false);
	assert.equal(headOf(world), release.newer);
	assert.deepEqual(stepsOf(world), []);
});

for (const change of ["branch", "file", "work", "config", "tracking ref"]) {
	test(`rollback rechecks ${change} after stop and restarts without resetting`, async () => {
		const world = rollbackWorld();
		const service = world.hooks.service;
		const file = join(world.copy, "release.txt");
		world.hooks.service = (program) => {
			const result = service(program);
			if (program.call.argv.includes("stop")) {
				if (change === "branch") {
					gitIn(world.copy, "switch", "-q", "-c", "elsewhere");
				} else if (change === "file") {
					writeFileSync(file, "private");
				} else if (change === "work") {
					putRun(world.places.runs, { repository: "octo/alpha", issue: 7, started: STARTED });
				} else if (change === "config") {
					writeFileSync(world.places.configFile, "{}");
				} else {
					gitIn(world.copy, "update-ref", "refs/remotes/origin/main", release.older);
				}
			}
			return result;
		};
		assert.equal(await world.rollback("--yes"), 1, world.script.shown());
		assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, SYSTEMD_START]);
		assert.equal(readFileSync(file, "utf8"), change === "file" ? "private" : "current\n");
		assert.equal(headOf(world), release.newer);
		assert.equal(liveWatchOf(world.places.runs), process.pid);
		assert.equal(drains(world), false);
	});
}

test("a failed rollback launch restores the original revision only after the replacement stops", async () => {
	const world = rollbackWorld({ startsAt: (head) => head === release.newer });
	assert.equal(await world.rollback("--yes"), 1, world.script.shown());
	assert.deepEqual(stepsOf(world), [
		SYSTEMD_STOP,
		`git reset --keep ${release.older}`,
		SYSTEMD_START,
		SYSTEMD_STOP,
		`git reset --keep ${release.newer}`,
		SYSTEMD_START,
	]);
	assert.equal(headOf(world), release.newer);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
	assert.equal(drains(world), false);
});

for (const reason of ["watch still live", "stop refused", "local edit"]) {
	test(`no automatic recovery move or restart after failed replacement: ${reason}`, async () => {
		const world = rollbackWorld({ startsAt: () => true, leavesTheDrainAt: release.older });
		const service = world.hooks.service;
		const file = join(world.copy, "package.json");
		world.hooks.service = (program) => {
			if (program.call.argv.includes("stop") && headOf(world) === release.older) {
				if (reason === "watch still live") {
					return DONE;
				}
				if (reason === "stop refused") {
					service(program);
					return BOOTSTRAP_FAILED;
				}
				writeFileSync(file, "private");
			}
			return service(program);
		};
		assert.equal(await world.rollback("--yes"), 1);
		assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, `git reset --keep ${release.older}`, SYSTEMD_START, SYSTEMD_STOP]);
		assert.equal(headOf(world), release.older);
		assert.match(flat(world.script.shown()), /Automatic recovery stopped/);
		if (reason === "local edit") {
			assert.equal(readFileSync(file, "utf8"), "private");
		}
	});
}

const STAGED_LIMIT_MS = 2_000;
const CLEANUP_ALLOWANCE_MS = 1_000;
const WATCH_THAT_SURVIVES_SIGTERM = `
import { writeFileSync } from "node:fs";
setTimeout(() => process.exit(0), 5_000);
process.on("SIGTERM", () => writeFileSync("handled", String(process.pid)));
process.kill(process.pid, "SIGTERM");
`;

test("a staged watch that handles SIGTERM exits before cleanup and --yes fails within the bound", {
	timeout: 30_000,
}, async () => {
	const world = worldWithTheService("darwin");
	const live = putRun(world.places.runs, { repository: "octo/alpha", issue: 7, pid: process.pid, started: STARTED });
	const before = stateOfTheCheckout(world.copy);
	const runs = localRunsHere(world.places.runs);
	world.hooks.onSleep = () => world.interrupt.abort();
	const real = world.parts.machine.program;
	let started = 0;
	let exitedBeforeCleanup = false;
	const program: typeof real = (binary) => (call) => {
		if (binary !== process.execPath) {
			return real(binary)(call);
		}
		assert.equal(call.timeoutMs, 30_000);
		assert.ok(call.cwd);
		assert.ok(call.cwd.startsWith(`${world.tempFolder}/`));
		writeFileSync(join(call.cwd, "bin", "limen.ts"), WATCH_THAT_SURVIVES_SIGTERM);
		started = performance.now();
		try {
			return real(binary)({ ...call, timeoutMs: STAGED_LIMIT_MS });
		} finally {
			const pid = Number(readFileSync(join(call.cwd, "handled"), "utf8"));
			assert.ok(Number.isSafeInteger(pid) && pid > 0);
			assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
			exitedBeforeCleanup = true;
		}
	};
	const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
	const code = await dispatch(["update", "--yes"], parts);
	const elapsed = performance.now() - started;
	const shown = flat(world.script.shown());
	assert.equal(exitedBeforeCleanup, true, shown);
	assert.ok(elapsed <= STAGED_LIMIT_MS + CLEANUP_ALLOWANCE_MS, `staged check took ${elapsed} ms`);
	assert.deepEqual(readdirSync(world.tempFolder), []);
	assert.equal(code, 1, shown);
	assert.ok(shown.includes("The staged limen watch timed out after 2 s. The process ended on SIGKILL."), shown);
	assert.ok(shown.includes("No update can start: New version failed."), shown);
	assert.ok(shown.includes(`${live} octo/alpha#7`), shown);
	assert.deepEqual(localRunsHere(world.places.runs), runs);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(drains(world), false);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
});

test("an unfinished run outside the configuration refuses the update before any service call", async () => {
	const world = worldWithTheService("darwin");
	const { runs } = world.places;
	const run = putRun(runs, { repository: "rook/beta", issue: 7, started: STARTED });
	const before = stateOfTheCheckout(world.copy);
	const records = localRunsHere(runs);
	let waited = 0;
	world.hooks.onSleep = (ms) => {
		waited += ms;
		if (waited >= 3_600_000) {
			world.interrupt.abort();
		}
	};
	const code = await dispatch(["update", "--yes"], world.parts);
	const shown = flat(world.script.shown());
	assert.equal(code, 1, shown);
	assert.equal(waited, 0);
	assert.ok(shown.includes(`rook/beta#7: ${run}`), shown);
	assert.ok(shown.includes("not listed"), shown);
	assert.ok(shown.includes("re-add"), shown);
	assert.ok(shown.includes(".drain"), shown);
	assert.deepEqual(stepsOf(world), []);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(localRunsHere(runs), records);
	assert.equal(drains(world), false);
	assert.equal(liveWatchOf(runs), process.pid);
});

for (const layout of ["legacy", "scoped"] as const) {
	test(`a live ${layout} run of octo/.github refuses the update before any service call`, async () => {
		const world = worldWithTheService("darwin");
		const { runs } = world.places;
		const live = { repository: "octo/.github", issue: 7, pid: process.pid, started: STARTED };
		const name = putRun(runs, live, layout);
		const { record } = runFolderOf(runs, name);
		const before = readLocalRun(record);
		assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
		const shown = flat(world.script.shown());
		assert.ok(shown.includes(".github-7-builder-1 octo/.github#7, started"), shown);
		assert.ok(shown.includes("octo/.github#7: .github-7-builder-1, engine live"), shown);
		assert.ok(shown.includes(join(runs, name)), shown);
		assert.deepEqual(stepsOf(world), []);
		assert.equal(headOf(world), remote.older);
		assert.equal(drains(world), false);
		assert.deepEqual(readLocalRun(record), before);
		assert.equal(localRunsHere(runs).length, layout === "legacy" ? 0 : 1);
	});
}

for (const [why, facts] of [
	["an over marker but an unverifiable engine PID", { started: STARTED, pid: 2 ** 31, over: STARTED }],
	["an invalid start time", { started: Number.MAX_SAFE_INTEGER }],
] as const) {
	test(`the update refuses a legacy dot run with ${why}`, async () => {
		const world = worldWithTheService("darwin");
		const { runs } = world.places;
		const name = putRun(runs, { repository: "octo/.github", issue: 7, ...facts });
		assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
		const shown = flat(world.script.shown());
		assert.ok(shown.includes(`Cannot verify ${join(runs, name)}`), shown);
		assert.deepEqual(stepsOf(world), []);
		assert.equal(headOf(world), remote.older);
		assert.equal(drains(world), false);
	});
}

test("a listed legacy dot run cannot wait for a watch that skips it", async () => {
	const world = worldWithTheService("linux");
	const { runs, configFile } = world.places;
	writeFileSync(configFile, JSON.stringify({ repositories: ["octo/.github"] }));
	const name = putRun(runs, { repository: "octo/.github", issue: 7, started: STARTED });
	world.hooks.onSleep = () => world.interrupt.abort();
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(join(runs, name)), shown);
	assert.ok(shown.includes("manual recovery"), shown);
	assert.ok(!shown.includes("re-add"), shown);
	assert.deepEqual(stepsOf(world), []);
});

test("a legacy dot record linked into .shared during the stop refuses the update without following the link", async () => {
	const world: World = worldWithTheService("linux", {
		startsAt: () => true,
		onStop: () => {
			const { runs } = world.places;
			const shared = join(runs, ".shared");
			const name = putRun(shared, { repository: "octo/.github", issue: 7, started: STARTED, over: STARTED });
			mkdirSync(join(runs, name));
			symlinkSync(join(shared, name, "record"), join(runs, name, "record"));
		},
	});
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`Cannot verify ${join(world.places.runs, ".github-7-builder-1")}`), shown);
	assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, SYSTEMD_START]);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
});

test("removal during a drain leaves the live engine, its handoff and a person's drain intact", async () => {
	const world = worldWithTheService("linux");
	const { runs, configFile } = world.places;
	const run = putRun(runs, { repository: "octo/alpha", issue: 7, pid: process.pid, started: STARTED }, "scoped");
	const { record } = runFolderOf(runs, run);
	const drain = join(runs, DRAIN_FILE);
	writeFileSync(drain, "owner");
	let sleeps = 0;
	world.hooks.onSleep = () => {
		if (++sleeps > 1) {
			world.interrupt.abort();
		}
		writeFileSync(join(record, "result.json"), "private handoff");
		writeFileSync(configFile, JSON.stringify({ repositories: ["rook/alpha"] }));
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("octo/alpha#7: alpha-7-builder-1"), shown);
	assert.ok(shown.includes("engine live"), shown);
	assert.ok(shown.includes("result.json present"), shown);
	assert.ok(!shown.includes("private handoff"), shown);
	assert.equal(readFileSync(drain, "utf8"), "owner");
	assert.equal(readFileSync(join(record, "result.json"), "utf8"), "private handoff");
	assert.equal(existsSync(join(record, "over")), false);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(headOf(world), remote.older);
});

test("a live engine holds the update even if a local fence wrote over", async () => {
	const world = worldWithTheService("linux");
	const run = { repository: "octo/alpha", issue: 7, pid: process.pid, started: STARTED, over: STARTED };
	putRun(world.places.runs, run);
	world.hooks.onSleep = () => world.interrupt.abort();
	assert.equal(await dispatch(["update", "--yes"], world.parts), 2);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
});

test("without a watch an unlisted record still refuses the update", async () => {
	const world = worldWithTheService("linux");
	const { runs } = world.places;
	rmSync(join(runs, WATCH_LOCK_FILE));
	putRun(runs, { repository: "rook/beta", issue: 7, started: STARTED });
	world.hooks.onSleep = () => world.interrupt.abort();
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	assert.ok(flat(world.script.shown()).includes("rook/beta#7: beta-7-builder-1"));
	assert.deepEqual(stepsOf(world), []);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
});

for (const engine of ["live", "dead"]) {
	test(`a watch lock cannot keep the drain waiting indefinitely for a listed ${engine} engine`, async () => {
		const world = worldWithTheService("linux");
		const { runs, configFile } = world.places;
		const mostRunMs = 60_000;
		const limit = 300_000 + (engine === "live" ? mostRunMs : 0);
		writeFileSync(configFile, JSON.stringify({ ...GOOD_CONFIG, limits: { mostRunMs } }));
		const live = engine === "live" ? { pid: process.pid } : {};
		putRun(runs, { repository: "octo/alpha", issue: 7, started: STARTED, ...live });
		const before = localRunsHere(runs);
		let waited = 0;
		world.hooks.onSleep = (ms) => {
			waited += ms;
			if (waited > limit) {
				world.interrupt.abort();
			}
		};
		assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
		const shown = flat(world.script.shown());
		assert.equal(waited, limit, shown);
		assert.ok(shown.includes("octo/alpha#7: alpha-7-builder-1"), shown);
		assert.ok(shown.includes("watch.log"), shown);
		assert.ok(shown.includes("access"), shown);
		assert.deepEqual(stepsOf(world), []);
		assert.equal(headOf(world), remote.older);
		assert.equal(drains(world), false);
		assert.deepEqual(localRunsHere(runs), before);
	});
}

test("on a Mac, the drain names both repositories and waits for both runs before stopping the launch agent", async () => {
	const world = worldWithTheService("darwin");
	const { runs, configFile } = world.places;
	writeFileSync(configFile, JSON.stringify({ repositories: ["octo/alpha", "rook/alpha"] }));
	const run = { issue: 7, pid: process.pid, started: STARTED };
	const first = putRun(runs, { ...run, repository: "octo/alpha" }, "scoped");
	const live = putRun(runs, { ...run, repository: "rook/alpha" });
	const seenWhileTheRunLived: unknown[] = [];
	let sleeps = 0;
	world.hooks.onSleep = () => {
		sleeps += 1;
		if (sleeps <= 3) {
			seenWhileTheRunLived.push({ drains: drains(world), head: headOf(world), steps: stepsOf(world) });
		}
		if (sleeps === 1) {
			endTheRun(world, first);
		}
		if (sleeps === 3) {
			endTheRun(world, live);
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 0);
	const shown = flat(world.script.shown());
	const waiting = { drains: true, head: remote.older, steps: [] };
	assert.deepEqual(seenWhileTheRunLived, [waiting, waiting, waiting], shown);
	assert.deepEqual(stepsOf(world), [BOOTOUT, `git merge --ff-only ${remote.newer}`, bootstrapOf(world)], shown);
	assert.equal(headOf(world), remote.newer);
	assert.equal(gitIn(world.copy, "status", "--porcelain"), "");
	assert.equal(drains(world), false);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
	const waits = [...shown.matchAll(/Waiting until each live run ends: (.*?)\. Ctrl-C/g)];
	assert.deepEqual(
		waits.map((match) => match[1]?.split(", ").sort()),
		[[`${live} (octo/alpha)`, `${live} (rook/alpha)`], [`${live} (rook/alpha)`]],
	);
	assert.ok(
		shown.includes(`Moving the copy from commit ${short(remote.older)} to commit ${short(remote.newer)}.`),
		shown,
	);
	assert.ok(
		shown.includes(
			`This copy is at ${world.versionOfThisLimen} (commit ${short(remote.newer)}). Watch process ${process.pid} holds the runs folder.`,
		),
		shown,
	);
});

test("on Linux a public pinned update ignores .shared and ended dot runs and restarts the user unit around the move", async () => {
	const world = worldWithTheService("linux");
	const { runs } = world.places;
	const run = { repository: "octo/.github", issue: 7, started: STARTED };
	putRun(runs, { ...run, over: STARTED });
	putRun(join(runs, ".shared"), { ...run, pid: process.pid });
	assert.equal(await applyPublicPin(world, remote.newer), 0, world.script.shown());
	assert.equal(liveWatchOf(runs), process.pid);
	assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, `git merge --ff-only ${remote.newer}`, SYSTEMD_START]);
	assert.equal(headOf(world), remote.newer);
	assert.equal(drains(world), false);
});

test("the names of the service in the code are the names in templates/service", () => {
	assert.equal(LABEL_OF_THE_LAUNCH_AGENT, "limen.watch");
	assert.equal(UNIT_OF_SYSTEMD, "limen-watch.service");
	const plist = readFileSync(join(root, "templates", "service", "limen.watch.plist"), "utf8");
	assert.ok(plist.includes(`<key>Label</key>\n\t<string>${LABEL_OF_THE_LAUNCH_AGENT}</string>`));
	assert.ok(existsSync(join(root, "templates", "service", UNIT_OF_SYSTEMD)));
});

test("an unhealthy public pin rolls back to the old commit, starts the service again, shows the end of watch.log and ends with 1", async () => {
	const world = worldWithTheService("darwin", { startsAt: (head) => head === remote.older });
	assert.equal(await applyPublicPin(world, remote.older), 1);
	const shown = flat(world.script.shown());
	assert.deepEqual(
		stepsOf(world),
		[
			BOOTOUT,
			`git merge --ff-only ${remote.newer}`,
			bootstrapOf(world),
			BOOTOUT,
			`git reset --keep ${remote.older}`,
			bootstrapOf(world),
		],
		shown,
	);
	assert.equal(headOf(world), remote.older);
	assert.equal(gitIn(world.copy, "status", "--porcelain"), "");
	assert.equal(drains(world), false);
	assert.equal(liveWatchOf(world.places.runs), process.pid, "the watch of the old commit runs again");
	assert.ok(
		shown.includes(`The update failed. The watch of the new version (commit ${short(remote.newer)}) is not healthy`),
		shown,
	);
	assert.ok(shown.includes(`The copy is at the old commit ${short(remote.older)} again.`), shown);
	assert.ok(shown.includes(`the launch agent limen.watch started again: the watch is process ${process.pid}.`), shown);
	assert.ok(shown.includes("The end of ~/.local/share/limen/watch.log:"), shown);
	assert.ok(shown.includes(`limen: the watch of commit ${remote.newer} refuses its configuration`), shown);
});

test("a new watch that takes the runs folder and ends 2 seconds later is not healthy: the checkout goes back to the old commit", async () => {
	const world = worldWithTheService("linux");
	let sleepsOfTheNewWatch = 0;
	world.hooks.onSleep = () => {
		const theNewWatchRuns = headOf(world) === remote.newer && liveWatchOf(world.places.runs) !== undefined;
		sleepsOfTheNewWatch += theNewWatchRuns ? 1 : 0;
		if (theNewWatchRuns && sleepsOfTheNewWatch === 2) {
			rmSync(join(world.places.runs, WATCH_LOCK_FILE));
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`after 60 s no live watch held ${world.places.runs} for 5 s`), shown);
	assert.equal(headOf(world), remote.older);
	assert.equal(liveWatchOf(world.places.runs), process.pid, "the watch of the old commit runs again");
});

test("a new watch that holds the runs folder and leaves the drain file is not healthy: the checkout goes back to the old commit", async () => {
	const world = worldWithTheService("darwin", { startsAt: () => true, leavesTheDrainAt: remote.newer });
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes(`after 60 s ${join(world.places.runs, DRAIN_FILE)} is still there`), shown);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
});

test("a switch that fails leaves the checkout alone, starts the service again and ends with 1", async () => {
	const world = worldWithTheService("linux");
	const real = world.parts.machine.program;
	const program: typeof real = (binary) => (call) =>
		real(binary)(call.argv[0] === "merge" ? { ...call, argv: ["merge", "--ff-only", "no-such-commit"] } : call);
	const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
	assert.equal(await dispatch(["update", "--yes"], parts), 1);
	const shown = flat(world.script.shown());
	assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, "git merge --ff-only no-such-commit", SYSTEMD_START], shown);
	assert.equal(headOf(world), remote.older);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
	assert.equal(drains(world), false);
	assert.ok(shown.includes(`The update failed. The copy did not move to commit ${short(remote.newer)}:`), shown);
	assert.ok(shown.includes("The end of ~/.local/share/limen/watch.log:"), shown);
});

test("an interrupt during the wait for a live run removes the drain file and leaves the checkout, the service and the watch as they were", async () => {
	const world = worldWithTheService("darwin");
	putRun(world.places.runs, { repository: "octo/alpha", issue: 7, pid: process.pid, started: STARTED });
	const before = stateOfTheCheckout(world.copy);
	let drainedBeforeTheInterrupt = false;
	world.hooks.onSleep = () => {
		drainedBeforeTheInterrupt = drains(world);
		world.interrupt.abort();
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 2);
	const shown = flat(world.script.shown());
	assert.equal(drainedBeforeTheInterrupt, true);
	assert.equal(drains(world), false);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
	assert.ok(shown.includes("Interrupted: the drain file is removed. Nothing else changed."), shown);
});

test("a run that started before the watch read the drain is found after the stop: the service starts again, the wait starts again, and the checkout moves only after that run ended", async () => {
	let late: string | undefined;
	const world: World = worldWithTheService("darwin", {
		startsAt: () => true,
		onStop: () => {
			late ??= putRun(world.places.runs, { repository: "octo/alpha", issue: 8, pid: process.pid, started: STARTED });
		},
	});
	const headsWhileTheLateRunLived = new Set<string>();
	let sleepsWithTheLateRun = 0;
	world.hooks.onSleep = () => {
		if (late === undefined || sleepsWithTheLateRun === SLEEPS_UNTIL_THE_LATE_RUN_ENDS) {
			return;
		}
		sleepsWithTheLateRun += 1;
		headsWhileTheLateRunLived.add(headOf(world));
		if (sleepsWithTheLateRun === SLEEPS_UNTIL_THE_LATE_RUN_ENDS) {
			endTheRun(world, late);
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 0);
	const shown = flat(world.script.shown());
	assert.deepEqual(
		stepsOf(world),
		[BOOTOUT, bootstrapOf(world), BOOTOUT, `git merge --ff-only ${remote.newer}`, bootstrapOf(world)],
		shown,
	);
	assert.deepEqual([...headsWhileTheLateRunLived], [remote.older], shown);
	assert.equal(headOf(world), remote.newer);
	assert.ok(shown.includes(`Work remains after the stop: ${late} (octo/alpha).`), shown);
});

for (const owner of ["update", "operator"]) {
	test(`an unlisted handoff found after the stop preserves drain ownership (${owner}) across restart`, async () => {
		const world: World = worldWithTheService("linux", {
			startsAt: () => true,
			onStop: () => {
				const { runs } = world.places;
				const name = putRun(runs, { repository: "rook/beta", issue: 8, started: STARTED });
				writeFileSync(join(runs, name, "record", "result.json"), "private handoff");
			},
		});
		const drain = join(world.places.runs, DRAIN_FILE);
		if (owner === "operator") {
			writeFileSync(drain, "owner");
		}
		assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
		assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, SYSTEMD_START]);
		const shown = flat(world.script.shown());
		assert.ok(shown.includes("rook/beta#8: beta-8-builder-1"), shown);
		assert.equal(headOf(world), remote.older);
		assert.equal(localRunsHere(world.places.runs)[0]?.hasResult, true);
		assert.equal(drains(world), owner === "operator", shown);
		if (owner === "operator") {
			assert.equal(readFileSync(drain, "utf8"), "owner");
			assert.ok(shown.includes("The existing drain stays."), shown);
		} else {
			assert.ok(shown.includes("The update removed its drain."), shown);
		}
	});
}

test("with no file of the service, limen update --yes ends with 1, names the file, and writes no drain file", async () => {
	const world = updateWorld(remote, { at: "older", config: GOOD_CONFIG, builderApp: true, platform: "linux" });
	const before = stateOfTheCheckout(world.copy);
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("~/.config/systemd/user/limen-watch.service is not there"), shown);
	assert.ok(shown.includes("No switch. A fetch can change origin/main."), shown);
	assert.equal(drains(world), false);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
});

test("with no --yes, an update that is ready names the flag, ends with 2 and calls no program of a service", async () => {
	const world = worldWithTheService("darwin");
	assert.equal(await dispatch(["update"], world.parts), 2);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("No switch yet: give --yes to update this copy."), shown);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
});

test("a watch that the stop of the service does not end holds the checkout: after 90 seconds nothing moved, the service starts again, and the command ends with 1", async () => {
	const world = worldWithTheService("darwin", { startsAt: () => true, staysAfterTheStop: true });
	let msWaitedForTheEndOfTheWatch = 0;
	world.hooks.onSleep = (ms) => {
		const onlyTheStopRan = stepsOf(world).length === 1;
		msWaitedForTheEndOfTheWatch += onlyTheStopRan ? ms : 0;
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.deepEqual(stepsOf(world), [BOOTOUT, bootstrapOf(world)], shown);
	assert.equal(msWaitedForTheEndOfTheWatch, MS_THAT_THE_UPDATE_WAITS_FOR_THE_END_OF_THE_WATCH);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
	assert.ok(
		shown.includes(
			`The update failed. The stop of the launch agent limen.watch did not end the watch: process ${process.pid} holds ${world.places.runs} after 90 s. ${BOOTOUT} ended with exit code 0.`,
		),
		shown,
	);
	assert.ok(shown.includes("The copy did not move."), shown);
});

test("a watch that leaves the runs folder 10 seconds after the stop holds the move of the checkout until it left", async () => {
	const world = worldWithTheService("linux", { startsAt: () => true, staysAfterTheStop: true });
	const headsWhileTheOldWatchLived = new Set<string>();
	let sleepsAfterTheStop = 0;
	world.hooks.onSleep = () => {
		const onlyTheStopRan = stepsOf(world).length === 1;
		if (!onlyTheStopRan) {
			return;
		}
		sleepsAfterTheStop += 1;
		headsWhileTheOldWatchLived.add(headOf(world));
		if (sleepsAfterTheStop === SECONDS_UNTIL_THE_SLOW_WATCH_LEAVES) {
			rmSync(join(world.places.runs, WATCH_LOCK_FILE));
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 0);
	const shown = flat(world.script.shown());
	assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, `git merge --ff-only ${remote.newer}`, SYSTEMD_START], shown);
	assert.equal(sleepsAfterTheStop, SECONDS_UNTIL_THE_SLOW_WATCH_LEAVES);
	assert.deepEqual([...headsWhileTheOldWatchLived], [remote.older], shown);
	assert.equal(headOf(world), remote.newer);
});

test("a file that a person wrote in the copy during the wait stops the update before the move: no merge, no reset, the file stays, and the service starts again", async () => {
	const world = worldWithTheService("darwin");
	const live = putRun(world.places.runs, { repository: "octo/alpha", issue: 7, pid: process.pid, started: STARTED });
	const fileOfAPerson = join(world.copy, "a-note-of-a-person.txt");
	let wrote = false;
	world.hooks.onSleep = () => {
		if (!wrote) {
			writeFileSync(fileOfAPerson, "written during the wait\n");
			endTheRun(world, live);
			wrote = true;
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.deepEqual(stepsOf(world), [BOOTOUT, bootstrapOf(world)], shown);
	assert.equal(headOf(world), remote.older);
	assert.equal(readFileSync(fileOfAPerson, "utf8"), "written during the wait\n");
	assert.equal(drains(world), false);
	assert.equal(liveWatchOf(world.places.runs), process.pid, "the watch of the old commit runs again");
	assert.ok(shown.includes("The update failed. The watch stopped, and the copy cannot move:"), shown);
	assert.ok(shown.includes("a-note-of-a-person.txt"), shown);
	assert.ok(shown.includes("The copy did not move."), shown);
});

test("while a watch lives, a run that is not over holds the update also after its process ended, until the watch wrote its end", async () => {
	const world = worldWithTheService("darwin");
	const ended = putRun(world.places.runs, { repository: "octo/alpha", issue: 7, started: STARTED });
	const seenWhileTheRunWasNotOver: unknown[] = [];
	let sleeps = 0;
	world.hooks.onSleep = () => {
		sleeps += 1;
		if (sleeps <= 3) {
			seenWhileTheRunWasNotOver.push({ drains: drains(world), head: headOf(world), steps: stepsOf(world) });
		}
		if (sleeps === 3) {
			endTheRun(world, ended);
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 0);
	const shown = flat(world.script.shown());
	const waiting = { drains: true, head: remote.older, steps: [] };
	assert.deepEqual(seenWhileTheRunWasNotOver, [waiting, waiting, waiting], shown);
	assert.ok(shown.includes(`Waiting until each live run ends: ${ended} (octo/alpha).`), shown);
	assert.equal(headOf(world), remote.newer);
});

test("without a watch a listed handoff needs recovery before the update", async () => {
	const world = worldWithTheService("linux");
	const { runs } = world.places;
	rmSync(join(runs, WATCH_LOCK_FILE));
	const run = putRun(runs, { repository: "octo/alpha", issue: 7, started: STARTED });
	writeFileSync(join(runs, run, "record", "result.json"), "private handoff");
	world.hooks.onSleep = () => world.interrupt.abort();
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("No watch holds"), shown);
	assert.ok(shown.includes("octo/alpha#7: alpha-7-builder-1"), shown);
	assert.deepEqual(stepsOf(world), []);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
});

for (const when of ["before the drain", "during the stop"]) {
	test(`without a watch a spelling mismatch ${when} prevents deferral to the next watch`, async () => {
		const repository = "Octo/alpha";
		const world: World = worldWithTheService("darwin", {
			startsAt: () => true,
			onStop: () => writeFileSync(world.places.configFile, JSON.stringify(GOOD_CONFIG)),
		});
		const { runs, configFile } = world.places;
		rmSync(join(runs, WATCH_LOCK_FILE));
		if (when === "during the stop") {
			writeFileSync(configFile, JSON.stringify({ repositories: [repository] }));
		}
		const name = putRun(runs, { repository, issue: 7, started: STARTED }, "scoped");
		const before = localRunsHere(runs);
		const code = await dispatch(["update", "--yes"], world.parts);
		const shown = flat(world.script.shown());
		assert.equal(code, 1, shown);
		assert.ok(shown.includes("Octo/alpha#7: alpha-7-builder-1"), shown);
		assert.ok(shown.includes("not listed with this spelling"), shown);
		assert.ok(shown.includes("re-add"), shown);
		assert.ok(shown.includes(join(runs, name)), shown);
		assert.deepEqual(stepsOf(world), when === "during the stop" ? [BOOTOUT, bootstrapOf(world)] : []);
		assert.equal(headOf(world), remote.older);
		assert.deepEqual(localRunsHere(runs), before);
		assert.equal(drains(world), false);
	});
}

test("without a watch a listed dead engine with no handoff can wait for the next watch", async () => {
	const world = worldWithTheService("darwin");
	rmSync(join(world.places.runs, WATCH_LOCK_FILE));
	putRun(world.places.runs, { repository: "octo/alpha", issue: 7, started: STARTED });
	world.hooks.onSleep = () => {
		const theUpdateWaitsBeforeTheStop = stepsOf(world).length === 0;
		if (theUpdateWaitsBeforeTheStop) {
			world.interrupt.abort();
		}
	};
	assert.equal(await dispatch(["update", "--yes"], world.parts), 0);
	const shown = flat(world.script.shown());
	assert.deepEqual(stepsOf(world), [BOOTOUT, `git merge --ff-only ${remote.newer}`, bootstrapOf(world)], shown);
	assert.ok(!shown.includes("Waiting until each live run ends"), shown);
	assert.equal(headOf(world), remote.newer);
});

test("a drain file that was there before the command stays after an interrupt, and the last line says so", async () => {
	const world = worldWithTheService("darwin");
	putRun(world.places.runs, { repository: "octo/alpha", issue: 7, pid: process.pid, started: STARTED });
	writeFileSync(join(world.places.runs, DRAIN_FILE), "");
	const before = stateOfTheCheckout(world.copy);
	world.hooks.onSleep = () => world.interrupt.abort();
	assert.equal(await dispatch(["update", "--yes"], world.parts), 2);
	const shown = flat(world.script.shown());
	assert.equal(drains(world), true);
	assert.deepEqual(stateOfTheCheckout(world.copy), before);
	assert.deepEqual(stepsOf(world), []);
	assert.ok(
		shown.includes(
			"Interrupted: the drain file stays, because it was there before this command. Nothing else changed.",
		),
		shown,
	);
});

test("a start of the launch agent that fails twice after the bootout succeeds at the third try, and the update ends with 0", async () => {
	const world = worldWithTheService("darwin");
	theStartFails(world, 2);
	assert.equal(await dispatch(["update", "--yes"], world.parts), 0);
	const shown = flat(world.script.shown());
	const start = bootstrapOf(world);
	assert.deepEqual(stepsOf(world), [BOOTOUT, `git merge --ff-only ${remote.newer}`, start, start, start], shown);
	assert.equal(headOf(world), remote.newer);
	assert.equal(liveWatchOf(world.places.runs), process.pid);
});

test("a launch agent that never starts again leaves the checkout at the old commit and no drain file, names the command that starts it, and ends with 1", async () => {
	const world = worldWithTheService("darwin");
	theStartFails(world, Number.POSITIVE_INFINITY);
	assert.equal(await dispatch(["update", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	const start = bootstrapOf(world);
	assert.deepEqual(
		stepsOf(world),
		[
			BOOTOUT,
			`git merge --ff-only ${remote.newer}`,
			start,
			start,
			start,
			BOOTOUT,
			`git reset --keep ${remote.older}`,
			start,
			start,
			start,
		],
		shown,
	);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
	assert.equal(liveWatchOf(world.places.runs), undefined);
	assert.ok(
		shown.includes(
			`the launch agent limen.watch did not start the watch again: ${start} ended with exit code 5: Bootstrap failed: 5: Input/output error. Start it with: ${start}`,
		),
		shown,
	);
});

test("when Git names no commit for HEAD after the stop, the checkout does not move and the service starts again", async () => {
	const world = worldWithTheService("linux");
	const real = world.parts.machine.program;
	const program: typeof real = (binary) => (call) =>
		real(binary)(
			call.argv.includes("HEAD^{commit}") ? { ...call, argv: ["rev-parse", "--verify", "no-such^{commit}"] } : call,
		);
	const parts = { ...world.parts, machine: { ...world.parts.machine, program } };
	assert.equal(await dispatch(["update", "--yes"], parts), 1);
	const shown = flat(world.script.shown());
	assert.deepEqual(stepsOf(world), [SYSTEMD_STOP, SYSTEMD_START], shown);
	assert.equal(headOf(world), remote.older);
	assert.equal(drains(world), false);
	assert.ok(
		shown.includes(
			"The update failed. The watch stopped, and the copy cannot move: Git names no commit for HEAD of the copy.",
		),
		shown,
	);
});
