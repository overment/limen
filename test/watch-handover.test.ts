import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { configOfContent } from "../host/config.ts";
import { takeWatchLock, WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { drainFileIn, runsToDrain, sayEachNotARunOnce } from "../host/machine.ts";
import { settingsOf } from "../host/settings.ts";
import { watchTick } from "../host/tick.ts";
import { hostsOfThisTick } from "../host/watch-hosts.ts";
import type { WatchMemory } from "../host/watch-reads.ts";
import { capacityReport } from "../machine/capacity.ts";
import { LONGER_THAN_THE_LEASE_MS } from "./crash-world.ts";
import { runMarksOf } from "./fake-gh.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine, shaOfTheLockIn } from "./locks-in-a-remote.ts";
import { putRun } from "./runs-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const TARGET = {
	repositories: [ALPHA],
	places: ["studio", "mac"],
	engine: FAKE_MODEL,
	limits: TIMES_LONGER_THAN_A_TEST,
};
const PIN = "b".repeat(40);
const text = (file: string) => readFileSync(file, "utf8");

function identity(file: string) {
	const info = lstatSync(file, { bigint: true });
	assert.ok(info.isFile());
	return [info.dev, info.ino, info.ctimeNs, text(file)].join(":");
}

function rehearsal() {
	const world = watchWorld([ALPHA]);
	const { runsRoot, configFile } = world;
	const drain = drainFileIn(runsRoot);
	const owner = randomUUID();
	mkdirSync(runsRoot, { recursive: true });
	writeFileSync(drain, owner, { flag: "wx" });
	world.writeConfig({ operatorHold: owner, build: PIN, target: TARGET });
	const guard = identity(drain);
	const source = identity(configFile);
	const sameFile = () => identity(configFile) === source;
	const unchanged = () => existsSync(drain) && identity(drain) === guard && sameFile();
	const github = world.githubOf(ALPHA);
	const bare = world.repositories[0]?.bare ?? "";
	const offer = (number: number, place: string) =>
		github.addIssue({
			number,
			labels: [`run:${place}`],
			body: "Fake engine: wait-for-the-test",
			created_at: minutesAgo(5),
		});
	return { world, owner, unchanged, sameFile, drain, github, bare, offer };
}

type Trial = ReturnType<typeof rehearsal>;

function inventory({ world }: Trial) {
	return capacityReport({
		...world.parts,
		environment: { ...world.parts.environment, LIMEN_RUNS_DIR: realpathSync(world.runsRoot) },
	});
}

async function idle(trial: Trial) {
	const report = await inventory(trial);
	return (
		report.watchLock === "live-pid" &&
		report.drain === "present" &&
		report.liveBuilders === 0 &&
		report.liveReviewers === 0 &&
		report.unfinishedWithoutLiveEngine === 0 &&
		runsToDrain(trial.world.runsRoot).length === 0
	);
}

async function replacement(trial: Trial, build: string) {
	const { world, unchanged, owner, drain } = trial;
	const { runsRoot, configFile } = world;
	const parts = { ...world.parts, print: (line: string) => world.lines.push(line) };
	const held = JSON.parse(text(configFile));
	assert.ok(unchanged() && held.build === build && held.operatorHold === owner, "wrong replacement");
	const config = configOfContent(configFile, held.target, parts);
	assert.ok(typeof config !== "string");
	const settings = settingsOf(config, { machine: undefined, places: undefined }, parts);
	const lock = takeWatchLock(runsRoot);
	assert.ok(typeof lock === "object", "already held");
	const memory: WatchMemory = new Map();
	const lockFile = join(runsRoot, WATCH_LOCK_FILE);
	const acquired = identity(lockFile);
	const sameLock = () => lock.held() && identity(lockFile) === acquired;
	const generation = randomUUID();
	let acknowledged = false;
	let released = false;
	let stopped = false;
	const current = () => !stopped && !released && sameLock() && unchanged();
	const close = () => {
		if (!stopped && sameLock()) {
			lock.release();
		}
		stopped = true;
	};
	try {
		assert.ok(await idle(trial), "not idle");
		const hosts = await hostsOfThisTick({ ...parts, memory }, settings, config.repositories, new Map(), []);
		const tick = () => {
			assert.ok(!stopped && sameLock() && (released || unchanged()));
			watchTick(config.repositories, hosts, memory, settings, parts.print, sayEachNotARunOnce(parts.print), undefined);
		};
		async function acknowledge() {
			assert.ok(!acknowledged && (await idle(trial)) && current());
			assert.deepEqual(settings.machine.places, TARGET.places);
			const start = world.lines.length;
			tick();
			assert.ok(
				world.lines
					.slice(start)
					.some((line) => line.startsWith(`${ALPHA}: one poll of the open issues and pull requests costs `)),
			);
			assert.ok((await idle(trial)) && current());
			acknowledged = true;
			return generation;
		}
		async function release(operator: string, ack: string, interruptBeforeCommit = false) {
			if (
				!acknowledged ||
				operator !== owner ||
				ack !== generation ||
				released ||
				stopped ||
				!(await idle(trial)) ||
				!current()
			) {
				return false;
			}
			acknowledged = false;
			const next = `${configFile}.${generation}`;
			writeFileSync(next, JSON.stringify(held.target), { flag: "wx", mode: 0o600 });
			assert.ok(current());
			unlinkSync(drain);
			if (interruptBeforeCommit) {
				close();
				return false;
			}
			assert.ok(sameLock() && trial.sameFile() && !existsSync(drain));
			renameSync(next, configFile);
			released = true;
			return true;
		}
		return { close, tick, acknowledge, release };
	} catch (error) {
		close();
		throw error;
	}
}

for (const place of TARGET.places) {
	test(`ordinary restart can claim ${place} before verification`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, drain, offer, bare } = rehearsal();
		world.writeConfig(TARGET);
		offer(7, place);
		world.afterEachTick.push(() => world.controller.abort());
		try {
			assert.equal(await world.watch(), 0);
			assert.equal(world.ticks.length, 1);
			assert.equal(existsSync(drain), false);
			assert.equal(lockIn(bare, 7)?.run, "alpha-7-builder-1");
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	});
	test(
		`only this replacement's acknowledgement releases ${place} in the serial rehearsal`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const trial = rehearsal();
			const { world, github, bare, owner, offer, unchanged } = trial;
			offer(7, place);
			const first = await replacement(trial, PIN);
			const stale = await first.acknowledge().finally(first.close);
			world.afterEachTick.push(() => world.controller.abort());
			await assert.rejects(replacement(trial, "a".repeat(40)), /wrong replacement/);
			assert.equal(await world.watch(), 4);
			assert.ok(unchanged());
			offer(8, place);
			const next = await replacement(trial, PIN);
			try {
				await assert.rejects(replacement(trial, PIN), /already held/);
				assert.equal(await next.release(owner, stale), false);
				const ack = await next.acknowledge();
				assert.notEqual(ack, stale);
				assert.equal(await first.release(owner, stale), false);
				assert.equal(await next.release(owner, stale), false);
				assert.equal(await next.release(randomUUID(), ack), false);
				offer(9, place);
				const expired = anotherMachineLocks(
					bare,
					9,
					lockOfAnotherMachine("alpha-9-builder-1", Date.now() - LONGER_THAN_THE_LEASE_MS),
				);
				next.tick();
				assert.equal(shaOfTheLockIn(bare, 9), expired);
				assert.equal(github.comments.length, 0);
				for (const issue of [7, 8, 9]) {
					assert.deepEqual(runMarksOf(github, issue), []);
					assert.deepEqual(github.issues.get(issue)?.labels, [`run:${place}`]);
				}
				assert.equal(lockIn(bare, 7), undefined);
				assert.equal(lockIn(bare, 8), undefined);
				assert.ok(unchanged());
				assert.ok(await next.release(owner, ack));
				assert.equal(await next.release(owner, ack), false);
				next.tick();
				assert.equal(lockIn(bare, 7)?.run, "alpha-7-builder-1");
				assert.equal(lockIn(bare, 8)?.run, "alpha-8-builder-1");
			} finally {
				next.close();
				stopTheLiveEnginesIn(world.runsRoot);
			}
		},
	);
}

test("interruption after removing the drain leaves both readers unable to start work", async () => {
	const trial = rehearsal();
	const { world, owner, drain, bare, offer } = trial;
	const next = await replacement(trial, PIN);
	try {
		const ack = await next.acknowledge();
		offer(7, "mac");
		assert.equal(await next.release(owner, ack, true), false);
		assert.ok(!existsSync(drain) && trial.sameFile());
		assert.equal(await next.release(owner, ack), false);
		await assert.rejects(replacement(trial, PIN), /wrong replacement/);
		world.afterEachTick.push(() => world.controller.abort());
		assert.equal(await world.watch(), 4);
		assert.equal(world.ticks.length, 0);
		assert.equal(lockIn(bare, 7), undefined);
	} finally {
		next.close();
	}
});

for (const change of ["configuration", "drain", "handoff", "watch lock"]) {
	test(`a changed ${change} invalidates the acknowledgement`, async () => {
		const trial = rehearsal();
		const { world, drain, owner } = trial;
		const next = await replacement(trial, PIN);
		try {
			const ack = await next.acknowledge();
			if (change === "configuration") {
				world.writeConfig({ operatorHold: randomUUID() });
			}
			if (change === "drain") {
				unlinkSync(drain);
				writeFileSync(drain, "another operator", { flag: "wx" });
			}
			if (change === "handoff") {
				putRun(world.runsRoot, { repository: ALPHA, issue: 7, started: Date.now() - 1000 });
			}
			const lock = join(world.runsRoot, WATCH_LOCK_FILE);
			if (change === "watch lock") {
				const sameHolder = text(lock);
				renameSync(lock, `${lock}.previous`);
				writeFileSync(lock, sameHolder, { flag: "wx" });
			}
			const before = [identity(drain), identity(world.configFile), identity(lock)];
			assert.equal(await next.release(owner, ack), false);
			assert.deepEqual([identity(drain), identity(world.configFile), identity(lock)], before);
			if (change === "watch lock") {
				next.close();
				assert.equal(identity(lock), before[2]);
			}
			if (change === "handoff") {
				assert.equal((await inventory(trial)).unfinishedWithoutLiveEngine, 1);
			}
		} finally {
			next.close();
		}
	});
}
