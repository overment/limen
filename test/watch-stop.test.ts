import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { OVER_FILE } from "../extension/record.ts";
import { lockReference } from "../github/claim.ts";
import { execOf } from "../host/exec.ts";
import { localRunsHere } from "../host/machine.ts";
import { processAlive } from "../host/process.ts";
import { watchCommand } from "../host/watch.ts";
import { LONGER_THAN_THE_LEASE_MS } from "./crash-world.ts";
import { FAKE_TOKEN, type FakeGitHub, runMarksOf, secondsOnly } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES, until } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const LINE_OF_A_STOP = "<!-- limen-stop ";
const CONFIG = { repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL };

const aPersonEditsTheLabel = (github: FakeGitHub, issue: number, flag: "--add-label" | "--remove-label") =>
	github.exec({
		argv: ["issue", "edit", String(issue), flag, "stop", "--repo", ALPHA],
		environment: { GH_TOKEN: FAKE_TOKEN },
	});
const stopCommentsOf = (github: FakeGitHub, issue: number) =>
	github.comments.filter((comment) => comment.issue === issue && comment.body.includes(LINE_OF_A_STOP));
const marksOf = (github: FakeGitHub, issue: number) =>
	runMarksOf(github, issue).map((mark) => `${mark.run} ${mark.state} ${mark.outcome}`);

const api = await fakeGitHubOfThisFile();

test(
	"a person adds the label stop to an issue with a live run whose engine does not end by itself: in the tick after it the mark ends stopped, the engine process gets its signal and is gone, one comment names the person, the time and the run, and the issue stays open; while the label is on no run starts and no second comment comes; the tick after the label goes starts a new run",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 20 });
		world.writeConfig(CONFIG);
		const github = world.githubOf(ALPHA);
		github.labels.set("stop", "b60205");
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: sleep", created_at: minutesAgo(10) });
		const afterTheLabelWent = new AbortController();
		const TICK_THAT_ENDS_THE_RUN = 2;
		const TICK_AFTER_WHICH_THE_LABEL_GOES = 5;
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				assert.equal(aPersonEditsTheLabel(github, 7, "--add-label").status, 0);
			}
			if (tick.number === TICK_THAT_ENDS_THE_RUN) {
				world.controller.abort();
			}
			if (tick.number === TICK_AFTER_WHICH_THE_LABEL_GOES) {
				assert.deepEqual(marksOf(github, 7), ["alpha-7-builder-1 ended stopped"], "nothing starts under the label");
				assert.equal(stopCommentsOf(github, 7).length, 1, "one comment for one stop, not one for each tick");
				assert.equal(aPersonEditsTheLabel(github, 7, "--remove-label").status, 0);
			}
			if (tick.number === TICK_AFTER_WHICH_THE_LABEL_GOES + 1) {
				afterTheLabelWent.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0);
			const { pid } = world.localRun("alpha-7-builder-1");
			assert.deepEqual(marksOf(github, 7), ["alpha-7-builder-1 ended stopped"]);
			const ended = `${ALPHA}#7: ended alpha-7-builder-1: stopped, because the label stop is on, added by octo at `;
			const killed = `; the engine process ${pid} ended on SIGTERM; the local run is over with no push, and its folder`;
			assert.ok(
				world.lines.some((line) => line.startsWith(ended) && line.includes(killed)),
				world.lines.join("\n"),
			);
			await until(() => !processAlive(pid), "the engine process is gone after the one tick that saw the label");
			const [comment] = stopCommentsOf(github, 7);
			assert.equal(stopCommentsOf(github, 7).length, 1);
			assert.match(comment?.body ?? "", /^Limen stopped alpha-7-builder-1\./);
			assert.match(comment?.body ?? "", /^octo added `stop` at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d \(.+\)\.$/m);
			assert.match(comment?.body ?? "", /automatically and waits for a ready result before merging/);
			assert.match(comment?.body ?? "", /^<!-- limen-stop \{"run":"alpha-7-builder-1"\} -->$/m);
			assert.equal(github.issues.get(7)?.state, "open");
			assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "stop"]);
			assert.equal(await watchCommand([], world.parts, afterTheLabelWent.signal), 0);
			assert.deepEqual(marksOf(github, 7).slice(1), [], "a live run has no mark");
			assert.equal(lockIn(world.repositories[0]?.bare ?? "", 7)?.run, "alpha-7-builder-2");
			assert.equal(stopCommentsOf(github, 7).length, 1);
			assert.ok(processAlive(world.localRun("alpha-7-builder-2").pid), "the new run has its engine");
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"the label stop on an issue whose engine made a commit and ignores SIGTERM: the one tick that reads the label writes the mark stopped, sends SIGTERM and then SIGKILL, writes over in the record before it deletes the lock, and pushes no commit; the run keeps no slot, and no later tick names it",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 20 });
		world.writeConfig(CONFIG);
		const github = world.githubOf(ALPHA);
		const { bare } = world.repositories[0] ?? { bare: "" };
		github.labels.set("stop", "b60205");
		const body = "Fake engine: commit-then-ignore-sigterm";
		github.addIssue({ number: 7, labels: ["run:mac"], body, created_at: minutesAgo(10) });
		const run = "alpha-7-builder-1";
		const record = world.folderOf(run).record;
		const overAtTheDeleteOfTheLock: boolean[] = [];
		const gitOfTheMachine = world.parts.git;
		Object.assign(world.parts, {
			git: (call: Parameters<typeof gitOfTheMachine>[0]) => {
				if (call.argv.at(-1) === `:${lockReference(7)}`) {
					overAtTheDeleteOfTheLock.push(existsSync(join(record, OVER_FILE)));
				}
				return gitOfTheMachine(call);
			},
		});
		const TICKS_AFTER_THE_STOP = 3;
		let lastTick = 0;
		world.afterEachTick.push((tick) => {
			const labelIsOn = github.issues.get(7)?.labels.includes("stop");
			if (!labelIsOn && existsSync(join(record, "ignores-sigterm-now"))) {
				assert.equal(aPersonEditsTheLabel(github, 7, "--add-label").status, 0);
			}
			if (lastTick === 0 && world.lines.some((line) => line.includes(`ended ${run}: stopped`))) {
				lastTick = tick.number + TICKS_AFTER_THE_STOP;
			}
			if (tick.number === lastTick) {
				world.controller.abort();
			}
		});
		const { pid, base } = await (async () => {
			try {
				assert.equal(await world.watch(), 0);
				return world.localRun(run);
			} finally {
				stopTheLiveEnginesIn(world.runsRoot);
			}
		})();
		const all = world.lines.join("\n");
		assert.deepEqual(marksOf(github, 7), [`${run} ended stopped`]);
		const killed = `; sent SIGKILL to the engine process ${pid}: it still ran 2000 ms after SIGTERM; the local run is over with no push`;
		assert.ok(
			world.lines.some((line) => line.includes(`ended ${run}: stopped`) && line.includes(killed)),
			all,
		);
		assert.ok(existsSync(join(record, "got-sigterm")), "the engine got SIGTERM first");
		await until(() => !processAlive(pid), "the engine that ignored SIGTERM is gone");
		assert.deepEqual(overAtTheDeleteOfTheLock, [true], "over is in the record when the lock is deleted");
		assert.equal(lockIn(bare, 7), undefined);
		assert.deepEqual(localRunsHere(world.runsRoot), [], "the run keeps no slot of the machine");
		const git = execOf("git");
		const headOfTheRun = git({ argv: ["rev-parse", "HEAD"], cwd: world.folderOf(run).code });
		assert.notEqual(headOfTheRun.stdout.trim(), base, "the engine made a commit before the stop");
		const onTheRemote = git({ argv: ["for-each-ref", "--format=%(refname)", "refs/heads/"], cwd: bare });
		assert.deepEqual(onTheRemote.stdout.trim().split("\n"), ["refs/heads/main"], "a stop pushes no commit");
		const lineOfTheStop = world.lines.findIndex((line) => line.includes(`ended ${run}: stopped`));
		const afterTheStop = world.lines.slice(lineOfTheStop + 1).filter((line) => line.includes(run));
		assert.deepEqual(
			afterTheStop,
			[`${ALPHA}#7: stop-local ${run}: an action before this one ended the local run in this tick`],
			all,
		);
	},
);

const MERGE_WHEN_A_BUILDER_RUN_ENDED_READY = '{ "review": "never", "merge": "ready" }';
const MOST_TICKS_FROM_THE_LABEL_GOING_TO_THE_NEW_RUN = 2;
const RUN_OF_THE_GATE = "alpha-7-builder-2";
const RUN_AFTER_THE_STOP = "alpha-7-builder-3";

function aRunOfTheGateThatTheLabelStopsAndThatIsCleanWhenTheLabelGoes() {
	const rule = MERGE_WHEN_A_BUILDER_RUN_ENDED_READY;
	const gate = reviewWorld(api, "Fake engine: commit-and-finish", { labels: ["run:mac"], rule });
	const { world, github } = gate;
	github.labels.set("stop", "b60205");
	const pull = () => github.pullRequests[0];
	const engineOfTheNextRun = (behavior: string) =>
		Object.assign(gate.issue() ?? {}, { body: `Fake engine: ${behavior}`, updated_at: secondsOnly(github.now()) });
	const livesHere = (run: string) =>
		localRunsHere(world.runsRoot).some((local) => local.facts.run === run && local.processAlive);
	const merges = () => world.calls.filter((call) => call.argv.includes("PUT")).length;
	const seen = { headOfTheFirstRun: "", labelWentInTick: 0, mergesWhenTheLabelWent: -1, mergesAtTheNewClaim: -1 };
	const ticksToTheNewRun = { count: -1 };
	let step = 0;
	world.afterEachTick.push((tick) => {
		const opened = pull();
		if (step === 0 && opened) {
			Object.assign(opened, { mergeableState: "dirty", computesTo: "dirty" });
			seen.headOfTheFirstRun = gate.headOfTheBranch() ?? "";
			engineOfTheNextRun("sleep");
			step = 1;
		} else if (step === 1 && livesHere(RUN_OF_THE_GATE)) {
			assert.equal(aPersonEditsTheLabel(github, 7, "--add-label").status, 0);
			step = 2;
		} else if (step === 2 && opened && gate.marks().includes(`${RUN_OF_THE_GATE} stopped`)) {
			Object.assign(opened, { mergeableState: "clean", computesTo: "clean" });
			engineOfTheNextRun("commit-and-finish");
			assert.equal(aPersonEditsTheLabel(github, 7, "--remove-label").status, 0);
			Object.assign(seen, { labelWentInTick: tick.number, mergesWhenTheLabelWent: merges() });
			step = 3;
		} else if (step === 3 && world.lines.some((line) => line.includes(`started ${RUN_AFTER_THE_STOP}`))) {
			seen.mergesAtTheNewClaim = merges();
			ticksToTheNewRun.count = tick.number - seen.labelWentInTick;
			step = 4;
		}
	});
	gate.stopWhen(() => pull()?.mergedHead !== undefined || gate.issue()?.labels.includes("needs-owner") === true);
	return { gate, pull, merges, seen, ticksToTheNewRun };
}

test(
	"a builder run ends ready, and the label stop ends the builder run of the gate after it as stopped; after the label goes and GitHub reports the pull request clean, the next ticks start a builder run on the branch of the issue with no comment of a person and no blocker in its first message; code does not merge the head while the stopped run is the newest builder run, and merges after the new run ended ready",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { gate, pull, merges, seen, ticksToTheNewRun } =
			aRunOfTheGateThatTheLabelStopsAndThatIsCleanWhenTheLabelGoes();
		const { world, github } = gate;
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const all = world.lines.join("\n");
			const marks = ["alpha-7-builder-1 ready", `${RUN_OF_THE_GATE} stopped`, `${RUN_AFTER_THE_STOP} ready`];
			assert.deepEqual(gate.marks(), marks, all);
			const claims = world.lines.filter((line) => line.includes("claimed attempt"));
			assert.deepEqual(
				claims.map((line) => line.replace(/: engine process \d+$/, "")),
				[1, 2, 3].map(
					(attempt) => `${ALPHA}#7: claimed attempt ${attempt} of #7 and started alpha-7-builder-${attempt}`,
				),
			);
			const untilTheNewRun = ticksToTheNewRun.count;
			assert.ok(untilTheNewRun >= 1 && untilTheNewRun <= MOST_TICKS_FROM_THE_LABEL_GOING_TO_THE_NEW_RUN, all);
			assert.match(gate.task(RUN_OF_THE_GATE), /^# Blockers$/m, "the stopped run was a run of the gate");
			const task = gate.task(RUN_AFTER_THE_STOP);
			assert.doesNotMatch(task, /^# Blockers$/m);
			assert.doesNotMatch(task, /^## Comment by /m);
			assert.match(task, /^- Branch: run\/7\. .*The branch existed before this run/m);
			const byAPerson = github.comments.filter((comment) => comment.user?.type === "User");
			assert.deepEqual(byAPerson, [], "no comment of a person started the run");
			assert.deepEqual(
				[seen.mergesWhenTheLabelWent, seen.mergesAtTheNewClaim, merges()],
				[0, 0, 1],
				"no merge while the stopped run is the newest builder run, and one merge after the ready",
			);
			assert.notEqual(pull()?.mergedHead, seen.headOfTheFirstRun, "the head of the first run did not merge");
			const lineOfTheReady = world.lines.findIndex((line) => line.includes(`published ${RUN_AFTER_THE_STOP}`));
			const lineOfTheMerge = world.lines.findIndex((line) => line.includes("merged the pull request #"));
			assert.ok(lineOfTheReady >= 0 && lineOfTheMerge > lineOfTheReady, all);
			assert.equal(github.issues.get(7)?.state, "closed");
			assert.equal(stopCommentsOf(github, 7).length, 1);
		} finally {
			gate.stopTheEngines();
		}
	},
);

test("the label stop on an issue whose run another machine held and lost: this machine ends the mark died after the lease, then one comment says that the label is on; an issue with the label and no run gets the same one comment; no run starts on either in any tick, and both stay open with their labels", async () => {
	const world = watchWorld([ALPHA]);
	world.writeConfig(CONFIG);
	const github = world.githubOf(ALPHA);
	github.addIssue({ number: 4, labels: ["run:mac", "stop"], created_at: minutesAgo(300) });
	github.addIssue({ number: 5, labels: ["run:mac", "needs-owner", "stop"], created_at: minutesAgo(200) });
	github.addIssue({ number: 6, labels: ["run:mac", "stop"], created_at: minutesAgo(100) });
	const expired = lockOfAnotherMachine("alpha-4-builder-1", Date.now() - LONGER_THAN_THE_LEASE_MS);
	anotherMachineLocks(world.repositories[0]?.bare ?? "", 4, expired);
	const TICKS = 5;
	world.afterEachTick.push((tick) => {
		if (tick.number === TICKS) {
			world.controller.abort();
		}
	});
	assert.equal(await world.watch(), 0);
	const died = `${ALPHA}#4: ended alpha-4-builder-1: died, because the lock of the run, which the machine other holds, expired at `;
	assert.ok(
		world.lines.some((line) => line.startsWith(died)),
		world.lines.join("\n"),
	);
	assert.deepEqual(marksOf(github, 4), ["alpha-4-builder-1 ended died"]);
	assert.deepEqual(github.issues.get(4)?.labels, ["run:mac", "stop"]);
	assert.deepEqual(github.issues.get(5)?.labels, ["run:mac", "needs-owner", "stop"]);
	for (const issue of [4, 5, 6]) {
		const comments = stopCommentsOf(github, issue);
		assert.equal(comments.length, 1, `#${issue}: ${world.lines.join("\n")}`);
		assert.match(comments[0]?.body ?? "", /^Work is paused\. No run was active/);
		assert.match(comments[0]?.body ?? "", /^octo added `stop` at /m);
		assert.equal(github.issues.get(issue)?.state, "open");
	}
	assert.deepEqual([marksOf(github, 5), marksOf(github, 6)], [[], []]);
	const said = world.lines.filter((line) =>
		line.includes("starts no run on #6: the label stop is on, added by octo at "),
	);
	assert.equal(said.length, 1, world.lines.join("\n"));
	assert.equal(localRunsHere(world.runsRoot).length, 0);
});
