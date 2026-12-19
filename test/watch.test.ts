import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { WATCH_LOCK_FILE } from "../extension/watch-lock.ts";
import { labelsOfAMachine } from "../github/names.ts";
import { localRunsHere } from "../host/machine.ts";
import { processAlive, stopProcessTree } from "../host/process.ts";
import { type FakeGitHub, pollOf, requestOf, runMarksOf, valuesAfter } from "./fake-gh.ts";
import { closeIssue } from "./fake-gh-issues.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, minutesAgo, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const TICKS_UNTIL_THE_PULL_REQUEST_IS_READ_TWICE = 2;
const TICKS_THAT_A_LIVE_RUN_HAS_A_NEW_COMMENT = 3;
const FILES_OF_THE_RECORD_OF_A_LIVE_RUN = [
	"engine-call.json",
	"engine.jsonl",
	"issue.json",
	"local.json",
	"notes.jsonl",
	"sandbox.json",
	"status.json",
	"task.md",
	"work-index.json",
];
const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const FILE_THAT_EACH_ISSUE_NAMES = "contract/capability-index.json";
const ACTION_LINE_OR_THE_LINE_THAT_SAYS_THAT_IT_STOPPED =
	/^(Not in this tick, after \d+ ticks in a row: )?(octo\/alpha|rook\/beta)#\d+: /;

const marksOf = (github: FakeGitHub, issue: number) =>
	runMarksOf(github, issue).map((mark) => [mark.run, mark.state, mark.outcome]);

test(
	"two repositories and three labelled issues with one slot: the oldest input starts first, the others wait, and each ends with a pull request",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		const limits = { mostRunsAtOneTime: 1, ...TIMES_LONGER_THAN_A_TEST };
		world.writeConfig({ repositories: [ALPHA, BETA], places: ["mac"], limits, engine: FAKE_MODEL });
		const [alpha, beta] = [world.githubOf(ALPHA), world.githubOf(BETA)];
		alpha.addIssue({ number: 3, labels: ["run:mac"], created_at: minutesAgo(1) });
		beta.addIssue({ number: 2, labels: ["run:mac"], created_at: minutesAgo(2) });
		alpha.addIssue({ number: 1, labels: ["run:mac"], created_at: minutesAgo(3) });
		world.afterEachTick.push(() => {
			const pullRequests = alpha.pullRequests.length + beta.pullRequests.length;
			if (pullRequests === 3 && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0);
		const { lines } = world;
		const claimed = lines.filter((line) => / claimed attempt 1 of #\d+ /.test(line));
		assert.deepEqual(
			claimed.map((line) => line.split(":")[0]),
			[`${ALPHA}#1`, `${BETA}#2`, `${ALPHA}#3`],
			lines.join("\n"),
		);
		const runs = ["alpha-1-builder-1", "beta-2-builder-1", "alpha-3-builder-1"];
		runs.slice(1).forEach((run, index) => {
			const before = lines.findIndex((line) => line.endsWith(`: published ${runs[index]}: ready`));
			const started = lines.findIndex((line) => line.includes(`started ${run}:`));
			assert.ok(before >= 0 && before < started, `${runs[index]} was published before ${run} started`);
		});
		assert.deepEqual(
			[alpha, beta].map((github) => github.pullRequests.map((pull) => pull.title)),
			[["Issue 1", "Issue 3"], ["Issue 2"]],
		);
		assert.deepEqual(marksOf(beta, 2), [["beta-2-builder-1", "ended", "ready"]]);
		const others = lines.filter((line) => !ACTION_LINE_OR_THE_LINE_THAT_SAYS_THAT_IT_STOPPED.test(line));
		const ofTheLocalCopies = others.filter((line) => line.startsWith("The local copy "));
		assert.deepEqual(
			ofTheLocalCopies.map((line) => /\/repositories\/(\S+)\.git gave the project to (.*)$/.exec(line)?.slice(1)),
			[
				[ALPHA, `${world.folderOf("alpha-1-builder-1").code} after a build of the copy with git clone --bare.`],
				[BETA, `${world.folderOf("beta-2-builder-1", BETA).code} after a build of the copy with git clone --bare.`],
				[ALPHA, `${world.folderOf("alpha-3-builder-1").code} after git fetch.`],
			],
			others.join("\n"),
		);
		const created = "created the labels of this machine that were missing: run:mac, needs-owner, review, stop, fast.";
		assert.deepEqual(
			others.filter((line) => line.includes("the labels of this machine")),
			[`${ALPHA}: ${created}`, `${BETA}: ${created}`],
		);
		const costOfAPoll = "one poll of the open issues and pull requests costs 1 GraphQL point(s) in 1 request(s).";
		assert.deepEqual(
			others.filter((line) => line.includes("one poll of")),
			[`${ALPHA}: ${costOfAPoll}`, `${BETA}: ${costOfAPoll}`],
			"the cost of a poll is said once for each repository, and again only when it changes",
		);
		assert.equal(others.length, 8 + ofTheLocalCopies.length, others.join("\n"));
		assert.match(others[0] ?? "", /^limen watch on studio: octo\/alpha, rook\/beta; places mac; at most 1 runs/);
		assert.equal(
			others.at(-1),
			"limen watch stopped after its tick. 0 live run(s) go on. The next watch serves only configured repositories.",
		);
	},
);

test(
	"three issues that name the same file in a line Touches:, one of them a sub-issue of another on GitHub, each start alone, side by side up to the most runs at one time: two start in the first tick, the third when there is room, no issue is told to wait, and the watch makes no separate request for a sub-issue, parent or tree slot",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		const limits = { mostRunsAtOneTime: 2, ...TIMES_LONGER_THAN_A_TEST };
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits, engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		for (const number of [1, 2, 3]) {
			const body = `Add a row.\n\nTouches: ${FILE_THAT_EACH_ISSUE_NAMES}`;
			github.addIssue({ number, labels: ["run:mac"], body, created_at: minutesAgo(4 - number) });
		}
		Object.assign(github.issues.get(2) ?? {}, { parent: 1 });
		let linesOfTheFirstTick = 0;
		world.afterEachTick.push((tick) => {
			if (tick.number === 1) {
				linesOfTheFirstTick = world.lines.length;
			}
			if (github.pullRequests.length === 3 && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const said = world.lines.join("\n");
		const claimedAt = (issue: number) =>
			world.lines.findIndex((line) => line.startsWith(`${ALPHA}#${issue}: claimed attempt 1 of #${issue} `));
		const firstEnd = world.lines.findIndex((line) => / published alpha-\d-builder-1: ready$/.test(line));
		assert.ok(claimedAt(1) >= 0 && claimedAt(1) < claimedAt(2) && claimedAt(2) < linesOfTheFirstTick, said);
		assert.ok(firstEnd >= linesOfTheFirstTick && claimedAt(3) > firstEnd, said);
		assert.deepEqual(github.pullRequests.map((pull) => pull.title).sort(), ["Issue 1", "Issue 2", "Issue 3"]);
		assert.deepEqual(
			github.comments.filter((comment) => /wait/i.test(comment.body)).map((comment) => comment.body),
			[],
		);
		assert.doesNotMatch(said, /starts no run yet|busy/);
		const asked = github.calls.map((call) => requestOf(call) ?? call.argv.join(" "));
		assert.deepEqual(
			asked.filter((path) => /sub_issues|\/parent$|limen\/trees/.test(path)),
			[],
		);
		assert.deepEqual(
			[1, 2, 3].map((number) => github.issues.get(number)?.labels.includes("run:mac")),
			[true, true, true],
		);
	},
);

test(
	"a claim and an end that asks nobody change no label of the issue: the lock holds the run, the end deletes it, and the watch creates and writes no label state:running, on:<machine>, state:approved or state:answered",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 1, labels: ["run:mac"], created_at: minutesAgo(1) });
		world.afterEachTick.push(() => {
			if (github.pullRequests.length === 1 && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(marksOf(github, 1), [["alpha-1-builder-1", "ended", "ready"]]);
		const labelChanges = github.calls
			.filter((call) => call.argv[0] === "issue" && call.argv[1] === "edit")
			.map((call) => ({
				add: valuesAfter(call.argv, "--add-label"),
				remove: valuesAfter(call.argv, "--remove-label"),
			}));
		assert.deepEqual(labelChanges, [], "a claim and an end that asks nobody change no label");
		assert.deepEqual(
			github.calls.filter((call) => call.argv[0] === "label").map((call) => call.argv[2]),
			labelsOfAMachine(["mac"]),
		);
		assert.deepEqual(
			github.issues.get(1)?.events.map((event) => [event.event, event.label.name]),
			[["labeled", "run:mac"]],
		);
		assert.equal(lockIn(world.repositories[0]?.bare ?? "", 1), undefined, "the end deleted the lock of the run");
		assert.deepEqual(github.issues.get(1)?.labels, ["run:mac"]);
	},
);

function assertTheCommentStartedASecondRunOnTheBranch(
	alpha: FakeGitHub,
	lines: readonly string[],
	taskOfTheSecondRun: string,
	commentedAt: number,
): void {
	const said = lines.join("\n");
	assert.ok(!lines.some((line) => line.includes("steer")), said);
	assert.deepEqual(marksOf(alpha, 2), [
		["alpha-2-builder-1", "ended", "ready"],
		["alpha-2-builder-2", "ended", "ready"],
	]);
	const [first, second] = runMarksOf(alpha, 2);
	assert.ok(first && first.sawUpTo < commentedAt, "the first run did not see the comment");
	assert.equal(second?.sawUpTo, commentedAt);
	const published = lines.findIndex((line) => line.endsWith("published alpha-2-builder-1: ready"));
	const startedAgain = lines.findIndex((line) => line.includes("started alpha-2-builder-2:"));
	assert.ok(published >= 0 && published < startedAgain, said);
	assert.match(taskOfTheSecondRun, /\n## Comment by octo at .+\n\nPlease also keep the file short\.\n/);
	assert.match(taskOfTheSecondRun, /^- Branch: run\/2\./m);
	assert.deepEqual(
		alpha.pullRequests.map((pull) => pull.head),
		["run/2"],
	);
}

test(
	"a closed issue stops its run; a comment of a person during a live run reaches its notes file and no other file of the run, and when a run that did not get the note ended, a second run starts on the same branch with the comment in its first message; a busy tick reads only the poll of each repository and the issue of its live run, also while a pull request waits for its merge; and a signal ends the watch while the engine lives on",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		world.writeConfig({ repositories: [ALPHA, BETA], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
		const [alpha, beta] = [world.githubOf(ALPHA), world.githubOf(BETA)];
		alpha.addIssue({ number: 1, labels: ["run:mac"], body: "Fake engine: sleep" });
		alpha.addIssue({ number: 2, labels: ["run:mac"], body: "Fake engine: wait-for-the-test" });
		const recordOf = (run: string) => world.folderOf(run).record;
		const sayGoOnTo = (run: string) => existsSync(recordOf(run)) && writeFileSync(join(recordOf(run), "go-on"), "");
		const comment = () => alpha.comments.find((each) => each.body.startsWith("Please"));
		const theEngineWorks = (run: string) => existsSync(join(recordOf(run), "status.json"));
		let commentedInTick = 0;
		let recordWhileTheCommentWaited: string[] | undefined;
		beta.addIssue({ number: 3, labels: ["run:mac"], body: "Fake engine: sleep", created_at: minutesAgo(5) });
		const seen = (text: string) => world.lines.some((line) => line.includes(text));
		let lastTick = 0;
		world.afterEachTick.push((tick) => {
			if (alpha.issues.get(1)?.state === "open" && seen(`${ALPHA}#1: claimed attempt 1`)) {
				closeIssue(alpha, 1, "completed", undefined);
			}
			if (!comment() && seen(`${ALPHA}#2: claimed attempt 1`)) {
				alpha.addComment(2, "Please also keep the file short.");
				commentedInTick = tick.number;
			}
			const theRunLivedThroughTicksWithTheComment =
				commentedInTick > 0 && tick.number >= commentedInTick + TICKS_THAT_A_LIVE_RUN_HAS_A_NEW_COMMENT;
			const theWorkingRunWasNotLookedAtYet =
				recordWhileTheCommentWaited === undefined && theEngineWorks("alpha-2-builder-1");
			if (theRunLivedThroughTicksWithTheComment && theWorkingRunWasNotLookedAtYet) {
				const record = recordOf("alpha-2-builder-1");
				recordWhileTheCommentWaited = readdirSync(record).sort();
				assert.doesNotMatch(readFileSync(join(record, "work-index.json"), "utf8"), /Please also keep/);
				sayGoOnTo("alpha-2-builder-1");
			}
			sayGoOnTo("alpha-2-builder-2");
			const bothCleaned = seen("ended alpha-1-builder-1: stopped") && seen("cleaned alpha-2-builder-2");
			lastTick = lastTick === 0 && bothCleaned ? tick.number + TICKS_UNTIL_THE_PULL_REQUEST_IS_READ_TWICE : lastTick;
			if (tick.number === lastTick) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const beta3 = world.localRun("beta-3-builder-1", BETA);
		try {
			assert.deepEqual(marksOf(alpha, 1), [["alpha-1-builder-1", "ended", "stopped"]]);
			assert.equal(processAlive(world.localRun("alpha-1-builder-1").pid), false);
			assert.deepEqual(
				recordWhileTheCommentWaited,
				FILES_OF_THE_RECORD_OF_A_LIVE_RUN,
				"the notes file, and no message folder",
			);
			const task = readFileSync(join(recordOf("alpha-2-builder-2"), "task.md"), "utf8");
			assertTheCommentStartedASecondRunOnTheBranch(alpha, world.lines, task, Date.parse(comment()?.created_at ?? ""));
			const busy = world.ticks.at(-1)?.calls.map((call) => requestOf(call)) ?? [];
			assert.deepEqual(busy, [
				pollOf(ALPHA),
				pollOf(BETA),
				`repos/${BETA}/issues/3`,
				`repos/${BETA}/issues/3/comments`,
			]);
			assert.equal(
				world.lines.at(-1),
				"limen watch stopped after its tick. 1 live run(s) go on. The next watch serves only configured repositories.",
			);
			assert.ok(processAlive(beta3.pid), "the engine of a live run lives on after the watch ends");
			assert.deepEqual(marksOf(beta, 3), [], "a live run has no mark on its issue");
			const lockOfTheLiveRun = lockIn(world.repositories[1]?.bare ?? "", 3);
			assert.deepEqual([lockOfTheLiveRun?.run, lockOfTheLiveRun?.machine], ["beta-3-builder-1", "studio"]);
			assert.equal(existsSync(join(world.runsRoot, WATCH_LOCK_FILE)), false);
		} finally {
			stopProcessTree(beta3.pid, "SIGKILL");
		}
	},
);
