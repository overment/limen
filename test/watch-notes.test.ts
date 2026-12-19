import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FIRST_LINE_OF_A_NOTE, notesInTheRecord } from "../extension/notes.ts";
import { NOTES_GOT_FILE } from "../extension/record.ts";
import { readIssue } from "../github/read.ts";
import { withTokens } from "../host/github-token.ts";
import { processAlive, stopProcessTree } from "../host/process.ts";
import { BUILDER } from "./app-command-world.ts";
import { FAKE_TOKEN, type FakeGitHub } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA } from "./watch-world.ts";

const FIRST = "alpha-7-builder-1";
const SECOND = "alpha-7-builder-2";
const COMMENT = "Please also keep the file short.";
const TICKS_IN_WHICH_A_SECOND_RUN_WOULD_START = 3;
const A_RENEW_IN_EACH_TICK = { renewMs: 15_000 };

const api = await fakeGitHubOfThisFile();

type World = ReturnType<typeof reviewWorld>;

const recordOf = (world: World, run: string) => world.world.folderOf(run).record;
const claimed = (world: World, attempt: number) =>
	world.actionLines().some((line) => line.startsWith(`${ALPHA}#7: claimed attempt ${attempt} of #7`));
const said = (world: World, text: string) => world.actionLines().some((line) => line.includes(text));
const sawUpToOf = (github: FakeGitHub) =>
	readIssue(
		withTokens(github.exec, () => FAKE_TOKEN),
		ALPHA,
		ISSUE,
		BUILDER.login,
	).view.runs.map((mark) => mark.sawUpTo);
const createdAt = (github: FakeGitHub) => Date.parse(github.issues.get(ISSUE)?.created_at ?? "");
const commentOf = (github: FakeGitHub) => github.comments.find((comment) => comment.body === COMMENT);
const commentedAt = (github: FakeGitHub) => Date.parse(commentOf(github)?.created_at ?? "");
const notedCommentsOf = (world: World, run: string) =>
	notesInTheRecord(recordOf(world, run)).flatMap((note) => (note?.input ? [note.text] : []));

function aPersonCommentsOnceTheRunIsClaimed(world: World): void {
	world.world.afterEachTick.push(() => {
		if (!commentOf(world.github) && claimed(world, 1)) {
			world.github.addComment(ISSUE, COMMENT);
		}
	});
}

function endTheWatchSomeTicksAfter(world: World, reached: () => boolean): void {
	let reachedInTick = 0;
	world.world.afterEachTick.push((tick) => {
		reachedInTick ||= reached() ? tick.number : 0;
		if (reachedInTick > 0 && tick.number >= reachedInTick + TICKS_IN_WHICH_A_SECOND_RUN_WOULD_START) {
			world.world.controller.abort();
		}
	});
}

test(
	"a comment and a new title during a builder run reach its notes file and the run; the end of the run writes sawUpTo as the time of the comment, so no second run starts",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = reviewWorld(api, "Fake engine: finish-after-a-note", { labels: ["run:mac"] });
		const { github } = world;
		world.world.afterEachTick.push(() => {
			if (!commentOf(github) && claimed(world, 1)) {
				github.addComment(ISSUE, "A pull request is open.\n\n---\nRun alpha-7-builder-9 · studio · none · builder · m");
				github.addComment(ISSUE, COMMENT);
				Object.assign(github.issues.get(ISSUE) ?? {}, { title: "Add hello.txt, and keep it short" });
			}
		});
		endTheWatchSomeTicksAfter(world, () => said(world, `published ${FIRST}: ready`));
		try {
			assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
			assert.ok(said(world, `wrote 2 note(s) for ${FIRST}`), world.actionLines().join("\n"));
			assert.deepEqual(notedCommentsOf(world, FIRST), [COMMENT], "a comment that code wrote is no note");
			const handoff = JSON.parse(readFileSync(join(recordOf(world, FIRST), "result.json"), "utf8")).summary;
			const blocks: string[] = handoff.split(`${FIRST_LINE_OF_A_NOTE}\n`).slice(1);
			assert.match(blocks[0] ?? "", /^Comment by octo on the issue, at .+\n\nPlease also keep the file short\./);
			assert.match(
				blocks[1] ?? "",
				/^The issue has a new title\. Code read it at .+\n\nAdd hello\.txt, and keep it short$/,
			);
			assert.deepEqual(world.marks(), [`${FIRST} ready`], "the comment that the run got starts no second run");
			assert.deepEqual(sawUpToOf(github), [commentedAt(github)]);
			assert.ok(commentedAt(github) > createdAt(github));
			assert.equal(claimed(world, 2), false, world.actionLines().join("\n"));
		} finally {
			world.stopTheEngines();
		}
	},
);

test(
	"a builder run that got a comment as a note and ended continue: its mark holds sawUpTo as the time of the comment, so the comment waits for no run; the continue starts the next builder run, and its first message holds the comment, as each run reads all comments of the issue, and the comment of the continue run in the block Previous run",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = reviewWorld(api, "Fake engine: continue-after-a-note", { labels: ["run:mac"] });
		const { github } = world;
		aPersonCommentsOnceTheRunIsClaimed(world);
		world.stopWhen(() => github.pullRequests.length === 1);
		try {
			assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
			assert.deepEqual(world.marks(), [`${FIRST} continue`, `${SECOND} ready`], world.actionLines().join("\n"));
			assert.deepEqual(notedCommentsOf(world, FIRST), [COMMENT]);
			const [ofTheContinue] = sawUpToOf(github);
			assert.equal(ofTheContinue, commentedAt(github), "the continue run got the comment, so no input waits");
			const task = world.task(SECOND);
			assert.match(task, /\n## Comment by octo at .+\n\nPlease also keep the file short\.\n/);
			assert.match(task, /^# Previous run$/m);
			assert.ok(task.includes(`(${FIRST}, outcome: continue).`), task);
			assert.deepEqual(github.issues.get(ISSUE)?.labels, ["run:mac"]);
		} finally {
			world.stopTheEngines();
		}
	},
);

for (const outcome of ["died", "ready"]) {
	test(
		`when the first run ends ${outcome} before reading a comment in its notes file, the next run starts with that comment and ends ready`,
		TEST_THAT_STARTS_PROCESSES,
		async () => {
			const world = reviewWorld(api, "Fake engine: wait-for-the-test", { labels: ["run:mac"] });
			const { github } = world;
			aPersonCommentsOnceTheRunIsClaimed(world);
			let endedFirst = false;
			world.world.afterEachTick.push(() => {
				if (!endedFirst && notedCommentsOf(world, FIRST).length > 0) {
					if (outcome === "died") {
						stopProcessTree(world.world.localRun(FIRST).pid, "SIGKILL");
					} else {
						writeFileSync(join(recordOf(world, FIRST), "go-on"), "");
					}
					endedFirst = true;
				}
				if (existsSync(recordOf(world, SECOND))) {
					writeFileSync(join(recordOf(world, SECOND), "go-on"), "");
				}
			});
			endTheWatchSomeTicksAfter(world, () => said(world, `published ${SECOND}: ready`));
			try {
				assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
				assert.deepEqual(notedCommentsOf(world, FIRST), [COMMENT]);
				assert.equal(existsSync(join(recordOf(world, FIRST), NOTES_GOT_FILE)), false, "the run got no note");
				assert.deepEqual(world.marks(), [`${FIRST} ${outcome}`, `${SECOND} ready`]);
				assert.deepEqual(sawUpToOf(github), [createdAt(github), commentedAt(github)]);
				assert.equal(github.pullRequests.length, 1);
				assert.match(world.task(SECOND), /\n## Comment by octo at .+\n\nPlease also keep the file short\.\n/);
				assert.equal(claimed(world, 3), false);
			} finally {
				world.stopTheEngines();
			}
		},
	);
}

test(
	"a builder run that got a comment as a note and is then stopped handled no input: its renew and its end write sawUpTo as the time of the comment, and when the label goes the next run starts with the comment in its first message",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = reviewWorld(api, "Fake engine: wait-after-a-note", {
			labels: ["run:mac"],
			limits: A_RENEW_IN_EACH_TICK,
		});
		const { github } = world;
		github.labels.set("stop", "b60205");
		const label = (flag: "--add-label" | "--remove-label") =>
			github.exec({
				argv: ["issue", "edit", String(ISSUE), flag, "stop", "--repo", ALPHA],
				environment: { GH_TOKEN: FAKE_TOKEN },
			});
		aPersonCommentsOnceTheRunIsClaimed(world);
		let sawUpToOfTheLockBeforeTheStop = 0;
		let stopped = false;
		world.world.afterEachTick.push(() => {
			const theRenewWroteTheNote = lockIn(world.bare, ISSUE)?.sawUpTo === commentedAt(github);
			if (!stopped && lockIn(world.bare, ISSUE)?.run === FIRST && theRenewWroteTheNote) {
				sawUpToOfTheLockBeforeTheStop = lockIn(world.bare, ISSUE)?.sawUpTo ?? 0;
				assert.equal(label("--add-label").status, 0);
				stopped = true;
			}
			if (said(world, `ended ${FIRST}: stopped`) && github.issues.get(ISSUE)?.labels.includes("stop")) {
				assert.equal(label("--remove-label").status, 0);
			}
			if (claimed(world, 2)) {
				world.world.controller.abort();
			}
		});
		try {
			assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
			assert.equal(sawUpToOfTheLockBeforeTheStop, commentedAt(github));
			assert.deepEqual(world.marks(), [`${FIRST} stopped`]);
			assert.deepEqual(sawUpToOf(github).slice(0, 1), [commentedAt(github)]);
			assert.match(world.task(SECOND), /\n## Comment by octo at .+\n\nPlease also keep the file short\.\n/);
			assert.ok(processAlive(world.world.localRun(SECOND).pid));
		} finally {
			world.stopTheEngines();
		}
	},
);

test(
	"a comment that a builder run got as a note before it ended blocked is no answer to its question: the issue waits for the owner, and no run starts",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = reviewWorld(api, "Fake engine: ask-the-owner-after-a-note", { labels: ["run:mac"] });
		const { github } = world;
		aPersonCommentsOnceTheRunIsClaimed(world);
		endTheWatchSomeTicksAfter(world, () => world.issue()?.labels.includes("needs-owner") === true);
		try {
			assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
			assert.deepEqual(notedCommentsOf(world, FIRST), [COMMENT]);
			assert.deepEqual(world.marks(), [`${FIRST} blocked`]);
			assert.deepEqual(sawUpToOf(github), [commentedAt(github)]);
			assert.deepEqual(world.issue()?.labels, ["run:mac", "needs-owner"]);
			assert.equal(claimed(world, 2), false, world.actionLines().join("\n"));
			assert.equal(said(world, "removed needs-owner"), false);
		} finally {
			world.stopTheEngines();
		}
	},
);
