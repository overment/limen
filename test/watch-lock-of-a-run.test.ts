import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { type LockData, lockReference, moveLock, openLocks } from "../github/claim.ts";
import { type Exec, execOf } from "../host/exec.ts";
import { localRunsHere } from "../host/machine.ts";
import { LONGER_THAN_THE_LEASE_MS } from "./crash-world.ts";
import { type FakeGitHub, markLine, runMarksOf } from "./fake-gh.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, minutesAgo, stopTheLiveEnginesIn, watchWorld } from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const TICK_OF_THE_TEST_CLOCK_MS = 15_000;
const LEASE_MS = 600_000;
const LIMITS = { renewMs: TICK_OF_THE_TEST_CLOCK_MS, leaseMs: LEASE_MS, stallMs: 7_200_000, mostRunMs: 7_200_000 };
const RUN = "alpha-7-builder-1";
const A_LEASE_ON_A_SHA = /^--force-with-lease=.*:[0-9a-f]{40}$/;
const A_MOVE_OF_THE_LOCK = new RegExp(`^[0-9a-f]{40}:${lockReference(7)}$`);

type World = ReturnType<typeof watchWorld>;
const A_LEASE = /^--force-with-lease=.*:([0-9a-f]{40})$/;
const ENDED_BY_ANOTHER_MACHINE = {
	run: RUN,
	role: "builder",
	machine: "other",
	state: "ended",
	outcome: "died",
} as const;

function anotherMachineTakesTheLockFirst(world: World, bare: string, taken: LockData, when = () => true) {
	const gitOfTheMachine = world.parts.git;
	const laptop = { name: "laptop", email: "laptop@limen.invalid" };
	const took: { write?: ReturnType<typeof moveLock> } = {};
	const git: Exec = (call) => {
		const [, readByThisTick] = call.argv.flatMap((each) => A_LEASE.exec(each) ?? []);
		const movesTheLock = readByThisTick !== undefined && A_MOVE_OF_THE_LOCK.test(call.argv.at(-1) ?? "");
		if (took.write === undefined && movesTheLock && when()) {
			const folder = `${bare}.locks-of-the-laptop`;
			const place = openLocks({ git: execOf("git"), remote: bare, folder, identity: laptop });
			took.write = moveLock(place, 7, readByThisTick, taken);
		}
		return gitOfTheMachine(call);
	};
	Object.assign(world.parts, { git });
	return took;
}

function worldWithOneIssue(limits: object = LIMITS, body = "Fake engine: sleep", pushOnEvents = false) {
	const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
	const onEvents = pushOnEvents ? { pushOnEvents: [ALPHA] } : {};
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits, engine: FAKE_MODEL, ...onEvents });
	const github = world.githubOf(ALPHA);
	const issue = github.addIssue({
		number: 7,
		labels: ["run:mac"],
		body,
		created_at: minutesAgo(10),
	});
	return { world, github, bare: world.repositories[0]?.bare ?? "", requestedAt: Date.parse(issue.created_at) };
}

const outcomesOf = (github: FakeGitHub) => runMarksOf(github, 7).map((mark) => `${mark.run} ${mark.outcome}`);

test(
	"a claim is the lock of the issue with the run, the machine, the role, sawUpTo and the build, and each renew moves it to now plus the lease",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, requestedAt } = worldWithOneIssue();
		const expiresAtAfterEachTick: (number | undefined)[] = [];
		const clockAfterEachTick: number[] = [];
		world.afterEachTick.push((tick) => {
			expiresAtAfterEachTick.push(lockIn(bare, 7)?.expiresAt);
			clockAfterEachTick.push(world.parts.now());
			if (tick.number === 3) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const { expiresAt, ...claim } = lockIn(bare, 7) ?? { expiresAt: 0 };
			assert.deepEqual(claim, { machine: "studio", run: RUN, role: "builder", sawUpTo: requestedAt, build: "b0b0b0b" });
			const [first = 0, second = 0, third = 0] = expiresAtAfterEachTick;
			assert.ok(first < second && second < third, `each renew moves the lock: ${expiresAtAfterEachTick.join()}`);
			const [, , clockAfterTheThirdTick = 0] = clockAfterEachTick;
			const renewedAt = third - LEASE_MS;
			assert.ok(
				renewedAt <= clockAfterTheThirdTick && renewedAt > clockAfterTheThirdTick - 2 * TICK_OF_THE_TEST_CLOCK_MS,
				"the lock expires one lease after the renew of the last tick",
			);
			assert.ok(world.lines.includes(`${ALPHA}#7: renewed ${RUN}`), world.lines.join("\n"));
			assert.deepEqual(github.comments, [], "a claim and a renew write no comment");
			assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

for (const pushes of ["at a renew", "on events"] as const) {
	const name = `a machine that pushes ${pushes} and whose renew is refused, because another machine took its lock, is fenced in the same tick: the engine is ended, the commit of the run is not pushed, nothing is written to GitHub, and the local run is over`;
	test(name, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, github, bare } = worldWithOneIssue(LIMITS, "Fake engine: sleep", pushes === "on events");
		const code = world.folderOf(RUN).code;
		const asTheRun = ["-c", "user.name=Fenced Run", "-c", "user.email=fenced-run@example.com"];
		const theRunCommits = () =>
			execOf("git")({ argv: [...asTheRun, "commit", "--quiet", "--allow-empty", "-m", "Work of the run"], cwd: code });
		const headOfTheRun = () => execOf("git")({ argv: ["rev-parse", "HEAD"], cwd: code }).stdout.trim();
		const gitOfTheMachine = world.parts.git;
		const takenOver = lockOfAnotherMachine("alpha-7-builder-2", Date.now() + LONGER_THAN_THE_LEASE_MS);
		let taken = false;
		const gitWhoseLockAnotherMachineTakesBeforeTheRenew: Exec = (call) => {
			const fromASha = call.argv.some((each) => A_LEASE_ON_A_SHA.test(each));
			if (!taken && committedAfterARenew && fromASha && A_MOVE_OF_THE_LOCK.test(call.argv.at(-1) ?? "")) {
				taken = true;
				anotherMachineLocks(bare, 7, takenOver);
			}
			return gitOfTheMachine(call);
		};
		Object.assign(world.parts, { git: gitWhoseLockAnotherMachineTakesBeforeTheRenew });
		let ticksAfterTheLockWasTaken = 0;
		let committedAfterARenew = false;
		world.afterEachTick.push(() => {
			if (!committedAfterARenew && world.lines.includes(`${ALPHA}#7: renewed ${RUN}`)) {
				assert.equal(theRunCommits().status, 0);
				committedAfterARenew = true;
			}
			ticksAfterTheLockWasTaken += taken ? 1 : 0;
			if (ticksAfterTheLockWasTaken === 3) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const said = world.lines.join("\n");
			const refused = world.lines.filter((line) => line.startsWith(`${ALPHA}#7: renew ${RUN}: the lock of #7 moved`));
			assert.equal(refused.length, 1, said);
			assert.match(
				refused[0] ?? "",
				/since this tick read it \(it holds [0-9a-f]{7}\), so nothing is written; ended the engine process \d+; .*the local run is over with no push and no write to GitHub, and its folder stays in /,
			);
			assert.deepEqual(lockIn(bare, 7), takenOver, "the lock is as the other machine wrote it");
			assert.doesNotMatch(said, /stopped the process|cleaned alpha-7-builder-1| pushed [0-9a-f]{7}/);
			assert.deepEqual(github.comments, [], "the fenced machine writes no end and no comment");
			assert.deepEqual(localRunsHere(world.runsRoot), [], "the local run is over");
			const onTheRemote = execOf("git")({ argv: ["ls-remote", bare, "refs/heads/run/7"] }).stdout;
			assert.match(headOfTheRun(), /^[0-9a-f]{40}$/, "the folder of the run stays");
			assert.ok(!onTheRemote.includes(headOfTheRun()), "the commit of the fenced run is not pushed");
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	});
}

test(
	"an expired lock whose run has an ended mark is taken over with one move and deleted, and no end is written again; the next attempt starts in the tick after it. A live lock of another machine stays, also when its run has an ended mark",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		for (const lock of ["expired", "live"] as const) {
			const { world, github, bare, requestedAt } = worldWithOneIssue();
			const times = { sawUpTo: requestedAt, lastSeen: requestedAt, endedAt: requestedAt };
			github.addComment(7, markLine({ ...ENDED_BY_ANOTHER_MACHINE, ...times }));
			const expiresAt = Date.now() + (lock === "live" ? LONGER_THAN_THE_LEASE_MS : -LONGER_THAN_THE_LEASE_MS);
			anotherMachineLocks(bare, 7, lockOfAnotherMachine(RUN, expiresAt, requestedAt));
			world.afterEachTick.push((tick) => {
				if (tick.number === 2) {
					world.controller.abort();
				}
			});
			try {
				assert.equal(await world.watch(), 0, world.lines.join("\n"));
				const [released, started, ...more] = world.lines.filter((line) => line.startsWith(`${ALPHA}#7: `));
				if (lock === "live") {
					assert.deepEqual([released, lockIn(bare, 7)?.machine], [undefined, "other"], "nothing is written");
					continue;
				}
				assert.equal(released, `${ALPHA}#7: released the lock of ${RUN}: it ended died, and its lock outlived it`);
				assert.match(started ?? "", /^octo\/alpha#7: claimed attempt 2 of #7 and started alpha-7-builder-2: /);
				assert.deepEqual(more, []);
				const firstTick = world.ticks[0]?.calls.filter((call) => call.argv[0] === "issue") ?? [];
				assert.deepEqual(firstTick, [], "the tick that deletes the lock writes no comment and starts nothing");
				assert.equal(github.comments.length, 1, "no second end");
				assert.equal(lockIn(bare, 7)?.run, "alpha-7-builder-2");
			} finally {
				stopTheLiveEnginesIn(world.runsRoot);
			}
		}
	},
);

test("a run that another machine ends died counts in the budgets of its request, with sawUpTo of its lock: after as many such runs as mostRunsForOneIssue the owner is asked, and no run starts", async () => {
	const { world, github, bare, requestedAt } = worldWithOneIssue({ ...LIMITS, mostRunsForOneIssue: 1 });
	anotherMachineLocks(bare, 7, lockOfAnotherMachine(RUN, Date.now() - LONGER_THAN_THE_LEASE_MS, requestedAt));
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(outcomesOf(github), [`${RUN} died`]);
	assert.equal(runMarksOf(github, 7)[0]?.sawUpTo, requestedAt, "the ended mark holds sawUpTo of the lock");
	const asked = world.lines.filter((line) => line.includes("asked the owner on #7: the newest request had 1 runs"));
	assert.equal(asked.length, 1, world.lines.join("\n"));
	assert.ok(github.issues.get(7)?.labels.includes("needs-owner"));
	assert.equal(lockIn(bare, 7), undefined, "no run started");
	assert.deepEqual(localRunsHere(world.runsRoot), []);
});

test("of two machines that take over the same expired lock from the sha that each read, one wins: the takeover names the machine that took it, and the machine whose move is refused writes no end and no comment", async () => {
	const { world, github, bare, requestedAt } = worldWithOneIssue();
	const expired = lockOfAnotherMachine(RUN, Date.now() - LONGER_THAN_THE_LEASE_MS, requestedAt);
	anotherMachineLocks(bare, 7, expired);
	const expiresAt = Date.now() + LONGER_THAN_THE_LEASE_MS;
	const took = anotherMachineTakesTheLockFirst(world, bare, { ...expired, machine: "laptop", expiresAt });
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.equal(took.write?.lock, "written", "the laptop moved the lock from the sha that the studio read too");
	const [refused, ...more] = world.lines.filter((line) => line.startsWith(`${ALPHA}#7: `));
	assert.match(
		refused ?? "",
		/^octo\/alpha#7: end-run alpha-7-builder-1: the lock of #7 moved since this tick read it \(it holds [0-9a-f]{7}\), so nothing is written$/,
	);
	assert.deepEqual(more, [], "the lock of the laptop is live, so the next tick decides nothing");
	assert.deepEqual(github.comments, [], "the machine that lost wrote no end");
	assert.deepEqual([lockIn(bare, 7)?.machine, lockIn(bare, 7)?.expiresAt], ["laptop", expiresAt]);
});

test("an expired lock is taken over with one move, a push with a lease on the expired sha, which names this machine, before the comment that ends its run died; then the lock is deleted", async () => {
	const { world, github, bare, requestedAt } = worldWithOneIssue({ ...LIMITS, mostRunsForOneIssue: 1 });
	const expired = lockOfAnotherMachine(RUN, Date.now() - LONGER_THAN_THE_LEASE_MS, requestedAt);
	const expiredSha = anotherMachineLocks(bare, 7, expired);
	const gitOfTheMachine = world.parts.git;
	const seenAtEachWriteOfTheLock: string[] = [];
	const leases: string[] = [];
	const git: Exec = (call) => {
		const answer = gitOfTheMachine(call);
		if (call.argv.at(-1)?.endsWith(`:${lockReference(7)}`)) {
			leases.push(...call.argv.filter((each) => each.startsWith("--force-with-lease=")));
			seenAtEachWriteOfTheLock.push(`${lockIn(bare, 7)?.machine ?? "no lock"}, ${github.comments.length} comments`);
		}
		return answer;
	};
	Object.assign(world.parts, { git });
	world.afterEachTick.push(() => world.controller.abort());
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(seenAtEachWriteOfTheLock, ["studio, 0 comments", "no lock, 1 comments"]);
	assert.equal(leases[0], `--force-with-lease=${lockReference(7)}:${expiredSha}`);
	assert.deepEqual(outcomesOf(github), [`${RUN} died`]);
	assert.equal(runMarksOf(github, 7)[0]?.machine, "other", "the mark names the machine of the run");
});

test(
	"a publication whose lock another machine took since the read of the tick is refused and writes nothing: no push of the branch, no pull request and no comment; in the next tick rule 2a cleans the local run, which this machine no longer holds",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const noRenewInThisTest = { ...LIMITS, renewMs: LEASE_MS / 2 };
		const { world, github, bare, requestedAt } = worldWithOneIssue(noRenewInThisTest, "Add the file hello.txt.");
		const expiresAt = Date.now() + LONGER_THAN_THE_LEASE_MS;
		const taken = { machine: "laptop", run: RUN, role: "builder", expiresAt, sawUpTo: requestedAt } as const;
		const aResultWaits = () => localRunsHere(world.runsRoot).some((local) => local.hasResult && !local.processAlive);
		const took = anotherMachineTakesTheLockFirst(world, bare, taken, aResultWaits);
		world.afterEachTick.push(() => {
			if (took.write !== undefined && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const said = world.lines.join("\n");
			assert.match(said, /#7: publish alpha-7-builder-1: the lock of #7 moved since this tick read it \(it holds /);
			assert.match(said, /#7: cleaned alpha-7-builder-1: the local run is over/);
			assert.ok(existsSync(world.folderOf(RUN).work), "a lost lock is not publication");
			assert.deepEqual([github.comments, github.pullRequests], [[], []]);
			assert.equal(execOf("git")({ argv: ["rev-parse", "--verify", "--quiet", "run/7"], cwd: bare }).status, 1);
			assert.equal(lockIn(bare, 7)?.machine, "laptop");
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);
