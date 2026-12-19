import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TASK_FILE } from "../extension/record.ts";
import { asksTheOwner } from "../github/answers.ts";
import { lockReference } from "../github/claim.ts";
import { type Exec, execOf } from "../host/exec.ts";
import { localRunsHere } from "../host/machine.ts";
import { PAUSE_IS_OVER } from "../host/outage.ts";
import { processAlive, stopProcessTree } from "../host/process.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { markLine, runMarksOf } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const MOST_TICKS = 600;
const TICK_OF_THE_WATCH_MS = 15_000;
const [FIRST_RETRY_MS = 0, SECOND_RETRY_MS = 0] = PROPOSED_LIMITS.retryBackoffMs;
const [FIRST_PAUSE_MS = 0] = PROPOSED_LIMITS.outageBackoffMs;
const git = execOf("git");

function worldOf(body: string) {
	const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: 7, labels: ["run:mac"], body, created_at: minutesAgo(10) });
	const tickOfTheLine = new Map<string, number>();
	const tickOf = (start: string) =>
		[...tickOfTheLine].find(
			([line]) => line === start || (line.startsWith(`${ALPHA}#`) && line.includes(start)),
		)?.[1] ?? 0;
	world.afterEachTick.push((tick) => {
		for (const line of world.lines.filter((each) => !tickOfTheLine.has(each))) {
			tickOfTheLine.set(line, tick.number);
		}
		if (tick.number >= MOST_TICKS) {
			world.controller.abort();
		}
	});
	const clockOf = (start: string) => world.ticks[tickOf(start) - 1]?.clockMs ?? 0;
	return { world, github, bare: world.repositories[0]?.bare ?? "", tickOf, clockOf };
}

test(
	"a local run whose engine crashes after a commit: the tick of the end pushes the commit to run/7, writes the ended mark died and deletes the lock; the next attempt starts 1 minute after the death and not before, and after a second death 3 minutes after it, with no needs-owner",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, tickOf, clockOf } = worldOf("Fake engine: wait-for-the-test");
		const codeOf = (run: string) => world.folderOf(run).code;
		const headOf = (run: string) => git({ argv: ["rev-parse", "HEAD"], cwd: codeOf(run) }).stdout.trim();
		const crashed = new Map<string, string>();
		world.afterEachTick.push(() => {
			for (const local of localRunsHere(world.runsRoot)) {
				const { run, pid, pushed } = local.facts;
				const committed = existsSync(codeOf(run)) && ![pushed, ""].includes(headOf(run));
				if (!crashed.has(run) && processAlive(pid) && committed) {
					crashed.set(run, headOf(run));
					stopProcessTree(pid, "SIGKILL");
				}
			}
			if (tickOf("claimed attempt 3 of #7") > 0) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const said = world.lines.join("\n");
			const [first = "", second = ""] = [crashed.get("alpha-7-builder-1"), crashed.get("alpha-7-builder-2")];
			assert.match(first, /^[0-9a-f]{40}$/, said);
			const ended = world.lines.find((line) => line.includes("ended alpha-7-builder-1: died")) ?? "";
			assert.match(ended, /because the engine process ended with no handoff/);
			assert.ok(ended.includes(`; pushed ${first.slice(0, 7)}, the new commits of its branch`), ended);
			const onTheRemote = git({ argv: ["rev-parse", "refs/heads/run/7"], cwd: bare }).stdout.trim();
			assert.equal(onTheRemote, second, "the branch on the remote holds the commits of both dead runs");
			assert.ok(second !== first && /^[0-9a-f]{40}$/.test(second), said);
			const marks = runMarksOf(github, 7);
			assert.deepEqual(
				marks.map((mark) => `${mark.run} ${mark.outcome} ${mark.cause ?? "no cause"}`),
				["alpha-7-builder-1 died no cause", "alpha-7-builder-2 died no cause"],
			);
			assert.ok(
				marks.every((mark) => typeof mark.endedAt === "number"),
				"each mark holds the time of the death",
			);
			const [firstEnd, secondStart] = [clockOf("ended alpha-7-builder-1: died"), clockOf("claimed attempt 2 of #7")];
			assert.equal(secondStart - firstEnd, FIRST_RETRY_MS, `${firstEnd} ${secondStart}\n${said}`);
			const [secondEnd, thirdStart] = [clockOf("ended alpha-7-builder-2: died"), clockOf("claimed attempt 3 of #7")];
			assert.equal(thirdStart - secondEnd, SECOND_RETRY_MS, `${secondEnd} ${thirdStart}\n${said}`);
			const sleepsBeforeAndAfterTheSecondStart = [-1, 0].map(
				(fromIt) => world.ticks[tickOf("claimed attempt 2 of #7") - 1 + fromIt]?.sleepMs,
			);
			assert.deepEqual(
				sleepsBeforeAndAfterTheSecondStart,
				[2 * TICK_OF_THE_WATCH_MS, TICK_OF_THE_WATCH_MS],
				"the tick before the start was idle, and a start is an action, so the tick of the start sleeps 1 time",
			);
			assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"], "no death asks the owner");
			assert.equal(lockIn(bare, 7)?.run, "alpha-7-builder-3", "each end deleted its lock, so the next claim won");
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

function afterEarlyDeaths(deaths: number) {
	const world = watchWorld([ALPHA]);
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	const created = minutesAgo(400);
	const issue = github.addIssue({ number: 7, labels: ["run:mac"], created_at: created });
	for (let attempt = 1; attempt <= deaths; attempt++) {
		const at = minutesAgo((deaths + 1 - attempt) * 30);
		const endedAt = Date.parse(at);
		const body = markLine({
			run: `alpha-7-builder-${attempt}`,
			role: "builder",
			machine: attempt <= 6 ? "laptop" : "server",
			state: "ended",
			outcome: "died",
			cause: "no-tool-call",
			sawUpTo: Date.parse(created),
			lastSeen: endedAt,
			endedAt,
		});
		github.addComment(7, body, { created_at: at });
	}
	return { world, github, issue };
}

test("a fresh watch reads twelve deaths before a tool call from other machines and asks once instead of starting attempt 13 after backoff", async () => {
	const { world, github, issue } = afterEarlyDeaths(12);
	world.afterEachTick.push((tick) => {
		if (tick.number === 4) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.doesNotMatch(world.lines.join("\n"), /claimed attempt 13/);
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	const questions = github.comments.filter((comment) => asksTheOwner(comment.body));
	assert.equal(questions.length, 1);
	assert.match(
		questions[0]?.body ?? "",
		/- Reason: the newest request had 12 runs \(limit: 8; 12 died before the first tool call; see the comment for alpha-7-builder-12\)/,
	);
});

const NEW_REQUEST = "@limen try again now";

async function assertAttemptNineStarts({ world, github, issue }: ReturnType<typeof afterEarlyDeaths>) {
	const run = "alpha-7-builder-9";
	const started = () => world.lines.some((line) => line.includes(`started ${run}:`));
	world.afterEachTick.push((tick) => {
		if (tick.number >= 4 || started()) {
			world.controller.abort();
		}
	});
	try {
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(issue.labels, ["run:mac"], world.lines.join("\n"));
		assert.ok(!github.calls.some(({ argv }) => argv.includes("--add-label")));
		assert.ok(started(), world.lines.join("\n"));
		const task = join(world.folderOf(run).record, TASK_FILE);
		assert.ok(readFileSync(task, "utf8").includes(NEW_REQUEST));
	} finally {
		stopTheLiveEnginesIn(world.runsRoot);
	}
}

test("a new request during the budget mention lookup starts attempt nine without another reply", async () => {
	const setup = afterEarlyDeaths(8);
	const { github, issue } = setup;
	github.failWhen = (argv) => {
		if (argv.includes(`repos/${ALPHA}/collaborators/${issue.user.login}/permission`)) {
			github.failWhen = () => undefined;
			github.addComment(7, NEW_REQUEST);
		}
		return undefined;
	};
	await assertAttemptNineStarts(setup);
	assert.ok(!github.comments.some((comment) => asksTheOwner(comment.body)));
});

test("a new request during git ls-remote before the budget question starts attempt nine without another reply", async () => {
	const setup = afterEarlyDeaths(8);
	const { world, github } = setup;
	const runGit = world.parts.git;
	let requestedAt = "";
	const git: Exec = (call) => {
		if (!requestedAt && call.argv.includes("ls-remote") && call.argv.includes(lockReference(7))) {
			requestedAt = github.addComment(7, NEW_REQUEST).created_at;
			github.now = () => world.parts.now() + 3_000;
		}
		return runGit(call);
	};
	Object.assign(world.parts, { git });
	await assertAttemptNineStarts(setup);
	const questions = github.comments.filter((comment) => asksTheOwner(comment.body));
	assert.equal(questions.length, 1);
	assert.ok(requestedAt < (questions[0]?.created_at ?? ""));
});

test(
	"two local deaths before a tool call pause the machine for five minutes, then the third attempt succeeds without needs-owner",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, tickOf, clockOf } = worldOf("Add the file hello.txt.");
		const outage = join(world.runsRoot, "..", "the-provider-is-down");
		writeFileSync(outage, "");
		Object.assign(world.parts, { environment: { ...world.parts.environment, LIMEN_FAKE_OUTAGE: outage } });
		const paused = () => world.lines.filter((line) => line.includes("this machine starts no run for"));
		world.afterEachTick.push(() => {
			if (paused().length > 0 && existsSync(outage)) {
				rmSync(outage);
				github.addIssue({ number: 8, labels: ["run:mac"], body: "Add hello.", created_at: minutesAgo(1) });
			}
			const bothLanded = github.pullRequests.length === 2 && localRunsHere(world.runsRoot).length === 0;
			if (bothLanded) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const said = world.lines.join("\n");
			assert.equal(paused().length, 1, said);
			assert.match(
				paused()[0] ?? "",
				/ended alpha-7-builder-2: died, because the engine process ended with an error before its first tool call.*; this machine starts no run for 5 minutes, until .*: 2 runs in a row here ended with an error before their first tool call, the last of them alpha-7-builder-2\./,
			);
			assert.equal(world.lines.filter((line) => line === PAUSE_IS_OVER).length, 1, said);
			assert.deepEqual(
				runMarksOf(github, 7).map((mark) => `${mark.run} ${mark.outcome} ${mark.cause ?? "no cause"}`),
				[
					"alpha-7-builder-1 died no-tool-call",
					"alpha-7-builder-2 died no-tool-call",
					"alpha-7-builder-3 ready no cause",
				],
			);
			const pausedAt = clockOf("ended alpha-7-builder-2: died");
			const resumedAt = clockOf(PAUSE_IS_OVER);
			const startsAfterThePause = [clockOf("claimed attempt 3 of #7"), clockOf("claimed attempt 1 of #8")];
			assert.ok(tickOf("ended alpha-7-builder-2: died") > 0, said);
			assert.equal(resumedAt - pausedAt, FIRST_PAUSE_MS, `${pausedAt} ${resumedAt}\n${said}`);
			for (const startedAt of startsAfterThePause) {
				assert.equal(startedAt - pausedAt, FIRST_PAUSE_MS, `${pausedAt} ${startedAt}\n${said}`);
			}
			assert.ok(said.indexOf(PAUSE_IS_OVER) < said.indexOf("claimed attempt 3 of #7"), said);
			assert.ok(said.indexOf(PAUSE_IS_OVER) < said.indexOf("claimed attempt 1 of #8"), said);
			for (const issue of [7, 8]) {
				assert.deepEqual(github.issues.get(issue)?.labels, ["run:mac"], "the outage ended before the request limit");
			}
			assert.ok(!existsSync(join(world.runsRoot, ".engine-account.json")), "the pause is no file");
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);
