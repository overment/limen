import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FIRST_LINE_OF_A_NOTE, lineOfANote } from "../extension/notes.ts";
import { ISSUE_TEXT_FILE, NOTES_FILE, NOTES_GOT_FILE, openRunRecord } from "../extension/record.ts";
import type { IssueRead } from "../github/read.ts";
import { timeWithZone } from "../host/clock.ts";
import type { LocalRunHere } from "../host/machine.ts";
import { noteWhatIsNew, sawUpToWithTheNotes, writeTheIssueTextOfTheRun } from "../host/notes.ts";
import { PROMPTS_OF_THIS_PACKAGE } from "../host/run-folder.ts";
import type { InputKind } from "../loop/world.ts";
import { runOnRealFilesAndGit } from "./session.ts";

const REPOSITORY = "o/alpha";
const RUN = "alpha-7-builder-1";
const AT_THE_CLAIM = Date.parse("2026-12-11T10:00:00Z");
const READ_AT = Date.parse("2026-12-11T10:30:00Z");
const TITLE = "Add hello.txt";
const BODY = "Add the file hello.txt.\n";
const BUILDER_HANDOFF = { outcome: "ready", summary: "Added the file." };
const ASK_FOR_FINISH = {
	type: "custom_message",
	customType: "limen",
	content:
		"You ended your turn without calling finish. Keep working if the task is not done; call finish only when the work is done or you are blocked.",
	display: false,
};
const FACTS = {
	repository: REPOSITORY,
	issue: 7,
	run: RUN,
	attempt: 1,
	pid: process.pid,
	branch: "run/7",
	defaultBranch: "main",
	base: "b",
	pushed: "b",
	branchOnRemote: false,
	started: AT_THE_CLAIM,
	model: "m",
	sandbox: "none",
};
const host = { repository: REPOSITORY, machine: "studio", now: () => READ_AT };

type Comment = { readonly id: number; readonly minutes: number; readonly body: string; readonly kind?: InputKind };
type IssueNow = {
	readonly title?: string;
	readonly body?: string;
	readonly comments?: readonly Comment[];
	readonly lockOf?: string;
	readonly withTheReviews?: boolean;
	readonly missesACountedComment?: true;
};

const timeOf = (comment: Comment) => AT_THE_CLAIM + comment.minutes * 60_000;

const LANDING_WITH_NO_PULL_REQUEST = {
	rule: { review: "label", merge: "owner", method: "squash" },
	projectText: [],
	pullRequest: undefined,
	reviewerRuns: true,
} as const;

function readOfTheIssue(now: IssueNow): IssueRead {
	const { title = TITLE, body = BODY, comments = [], lockOf = "studio", withTheReviews = false } = now;
	const { missesACountedComment } = now;
	const inputs = comments.map((comment) => ({
		id: `comment-${comment.id}`,
		kind: comment.kind ?? "comment",
		at: timeOf(comment),
	}));
	const texts = comments.map((comment) => ({
		id: `comment-${comment.id}`,
		author: "octo",
		at: timeOf(comment),
		body: comment.body,
	}));
	const data = { machine: lockOf, run: RUN, role: "builder", expiresAt: READ_AT, sawUpTo: AT_THE_CLAIM } as const;
	return {
		view: {
			number: 7,
			open: true,
			place: "mac",
			role: "builder",
			needsOwner: false,
			inputs,
			runs: [],
			...(withTheReviews ? { landing: LANDING_WITH_NO_PULL_REQUEST } : {}),
			...(missesACountedComment ? { missesACountedComment } : {}),
		},
		issue: { number: 7, title, body, labels: ["run:mac"], at: AT_THE_CLAIM },
		texts: new Map(texts.map((text) => [text.id, text])),
		marks: [],
		comments: [],
		commentsInTheList: 0,
		lock: { issue: 7, sha: "a".repeat(40), data },
	};
}

function liveBuilderRunWithItsHost() {
	const run = runOnRealFilesAndGit();
	const folder = { root: run.dir, work: run.dir, code: run.code, record: run.dir };
	const local: LocalRunHere = {
		folder,
		facts: FACTS,
		processAlive: true,
		hasResult: false,
		lastOutputAt: READ_AT,
		notesGot: 0,
	};
	writeTheIssueTextOfTheRun(openRunRecord(run.dir), { title: TITLE, body: BODY });
	const lines: string[] = [];
	const tickThatReads = (issue: IssueNow, here: Partial<LocalRunHere> = {}) =>
		noteWhatIsNew(host, [{ ...local, ...here }], new Map([[7, readOfTheIssue(issue)]]), (line) => lines.push(line));
	const notesFile = () =>
		existsSync(join(run.dir, NOTES_FILE)) ? readFileSync(join(run.dir, NOTES_FILE), "utf8") : "";
	const got = () =>
		existsSync(join(run.dir, NOTES_GOT_FILE))
			? JSON.parse(readFileSync(join(run.dir, NOTES_GOT_FILE), "utf8"))
			: "none";
	const sawUpToAfter = (issue: IssueNow, here: Partial<LocalRunHere> = {}) =>
		sawUpToWithTheNotes(readOfTheIssue(issue), { ...local, ...here }, AT_THE_CLAIM);
	return { run, lines, tickThatReads, notesFile, got, sawUpToAfter };
}

const blockOf = (heading: string, text: string) => ({
	type: "text",
	text: `${FIRST_LINE_OF_A_NOTE}\n${heading}\n\n${text}`,
});
const commentBy = (comment: Comment) => `Comment by octo on the issue, at ${timeWithZone(timeOf(comment))}`;
const NEW_TEXT = `Code read it at ${timeWithZone(READ_AT)}, and it does not know who changed it.`;

test("a new comment of a person reaches a working run as one block at the end of the next tool result, under the fixed first line; a request, a comment from before the claim and a second tick add no note; the time of the newest note is written when the model answers", () => {
	const { run, lines, tickThatReads, got } = liveBuilderRunWithItsHost();
	const old = { id: 1, minutes: -5, body: "It was in the first message." };
	const request: Comment = { id: 2, minutes: 2, body: "@limen start again", kind: "request" };
	const comment = { id: 3, minutes: 3, body: "Please keep the file short.\n" };
	tickThatReads({ comments: [old, request, comment] });
	tickThatReads({ comments: [old, request, comment] });
	assert.deepEqual(lines, [`${REPOSITORY}#7: wrote 1 note(s) for ${RUN}`]);
	assert.deepEqual(run.toolResult("the output of the tool"), {
		content: [
			{ type: "text", text: "the output of the tool" },
			blockOf(commentBy(comment), "Please keep the file short."),
		],
	});
	assert.equal(run.toolResult("the output of the next tool"), undefined, "a note is given once");
	assert.equal(got(), "none", "a note in a tool result is not yet a note that the model got");
	run.session.on.message_start?.({ message: { role: "toolResult" } });
	assert.equal(got(), "none");
	run.theModelAnswers();
	assert.deepEqual(got(), { notes: 1, newest: timeOf(comment) });
	assert.match(run.log(), /gave 1 note\(s\)/);
});

test("a new title and a new body of the issue reach the run as notes; the host compares the plain texts and keeps no hash; an issue that stays as the run has it adds no note", () => {
	const { run, lines, tickThatReads, notesFile, got } = liveBuilderRunWithItsHost();
	tickThatReads({});
	assert.deepEqual([lines, notesFile()], [[], ""]);
	tickThatReads({ title: "Add hello.txt and bye.txt" });
	assert.deepEqual(run.toolResult("output")?.content?.slice(1), [
		blockOf(`The issue has a new title. ${NEW_TEXT}`, "Add hello.txt and bye.txt"),
	]);
	tickThatReads({ title: "Add hello.txt and bye.txt", body: "Add both files.\n" });
	tickThatReads({ title: "Add hello.txt and bye.txt", body: "Add both files.\n" });
	assert.deepEqual(run.toolResult("output")?.content?.slice(1), [
		blockOf(`The issue has a new body. ${NEW_TEXT}`, "Add both files."),
	]);
	assert.deepEqual(JSON.parse(readFileSync(join(run.dir, ISSUE_TEXT_FILE), "utf8")), {
		title: "Add hello.txt and bye.txt",
		body: "Add both files.\n",
	});
	tickThatReads({ title: TITLE, body: "" });
	assert.deepEqual(run.toolResult("output")?.content?.slice(1), [
		blockOf(`The issue has a new title. ${NEW_TEXT}`, TITLE),
		blockOf(`The issue has a new body. ${NEW_TEXT}`, "The issue has no text now."),
	]);
	run.theModelAnswers();
	assert.deepEqual(got(), { notes: 4 }, "an edit has no time of an input");
	assert.equal(lines.length, 3);
});

test("a note that waits when a turn with no tool ends is a message before the turn settles, and the run goes on; then comes the one ask for finish; a failed turn gets no note", () => {
	const { run, tickThatReads, got } = liveBuilderRunWithItsHost();
	const comment = { id: 3, minutes: 3, body: "Please keep the file short." };
	tickThatReads({ comments: [comment] });
	assert.equal(run.session.on.agent_before_settle?.({ outcome: "error" }), undefined);
	const message = {
		type: "custom_message",
		customType: "limen",
		content: blockOf(commentBy(comment), comment.body).text,
		display: false,
	};
	assert.deepEqual(run.session.on.agent_before_settle?.({ outcome: "completed", entries: [{ kept: true }] }), {
		entries: [{ kept: true }, message],
		continue: true,
	});
	run.theModelAnswers();
	assert.deepEqual(got(), { notes: 1, newest: timeOf(comment) });
	assert.deepEqual(run.session.on.agent_before_settle?.({ outcome: "completed" }), {
		entries: [ASK_FOR_FINISH],
		continue: true,
	});
	assert.equal(run.session.on.agent_before_settle?.({ outcome: "completed" }), undefined);
});

test("a last line of the notes file that has no line end yet is not given; it is given when its line end is written; a line that holds no note is passed over", () => {
	const { run } = liveBuilderRunWithItsHost();
	const whole = lineOfANote({ heading: "Comment by octo", text: "The first." });
	const late = lineOfANote({ heading: "Comment by octo", text: "The second." });
	appendFileSync(join(run.dir, NOTES_FILE), `${whole}not a note\n${late.slice(0, -1)}`);
	assert.deepEqual(run.toolResult("output")?.content?.slice(1), [blockOf("Comment by octo", "The first.")]);
	assert.match(run.log(), /gave 1 note\(s\); 1 line\(s\) hold no note/);
	assert.equal(run.toolResult("output"), undefined);
	appendFileSync(join(run.dir, NOTES_FILE), "\n");
	assert.deepEqual(run.toolResult("output")?.content?.slice(1), [blockOf("Comment by octo", "The second.")]);
});

test("a note can reach the builder with a refused finish and counts only on the next answer", async () => {
	const { run, tickThatReads, got } = liveBuilderRunWithItsHost();
	const comment = { id: 3, minutes: 3, body: "Keep the older draft too." };
	tickThatReads({ comments: [comment] });
	const scratch = join(run.code, "scratch.txt");
	writeFileSync(scratch, "temporary");
	const refusal = await run.call("finish", BUILDER_HANDOFF);
	assert.match(refusal, /scratch.txt/);
	assert.deepEqual(run.toolResult(refusal)?.content, [
		{ type: "text", text: refusal },
		blockOf(commentBy(comment), comment.body),
	]);
	assert.equal(got(), "none");
	run.theModelAnswers();
	assert.deepEqual(got(), { notes: 1, newest: timeOf(comment) });
	rmSync(scratch);
	await run.reflect(BUILDER_HANDOFF);
	assert.equal(await run.call("finish", BUILDER_HANDOFF), "done");
});

test("a late note rides with reflection and can change the final handoff only after the next answer", async () => {
	const { run, tickThatReads, got } = liveBuilderRunWithItsHost();
	const comment = { id: 3, minutes: 3, body: "Check the older draft too." };
	const reminder = await run.call("finish", BUILDER_HANDOFF);
	tickThatReads({ comments: [comment] });
	assert.deepEqual(run.toolResult(reminder)?.content, [
		{ type: "text", text: reminder },
		blockOf(commentBy(comment), comment.body),
	]);
	assert.equal(got(), "none");
	run.theModelAnswers();
	assert.deepEqual(got(), { notes: 1, newest: timeOf(comment) });
	assert.equal(await run.call("finish", { ...BUILDER_HANDOFF, summary: "Both drafts survive." }), "done");
	assert.equal(JSON.parse(readFileSync(join(run.dir, "result.json"), "utf8")).summary, "Both drafts survive.");
});

test("a note that the model cannot answer is not a note that the run got: none rides on the result of an accepted finish, and one in a tool result of the turn that calls finish is not counted", async () => {
	const { run, tickThatReads, got } = liveBuilderRunWithItsHost();
	await run.reflect(BUILDER_HANDOFF);
	tickThatReads({ comments: [{ id: 3, minutes: 3, body: "The first." }] });
	assert.equal(run.toolResult("output")?.content?.length, 2);
	tickThatReads({ comments: [{ id: 4, minutes: 4, body: "The second." }] });
	assert.equal(await run.call("finish", BUILDER_HANDOFF), "done");
	assert.equal(run.toolResult("done"), undefined);
	run.theModelAnswers();
	assert.equal(got(), "none");
	assert.equal(run.session.on.agent_before_settle?.({ outcome: "completed" }), undefined);
});

test("a run that is no live builder run with its lock gets no note: a run with a result, a run whose process is gone, a reviewer run, and a run whose lock another machine holds", () => {
	const { lines, tickThatReads, notesFile } = liveBuilderRunWithItsHost();
	const issue = { title: "A new title", comments: [{ id: 3, minutes: 3, body: "Please keep the file short." }] };
	tickThatReads(issue, { hasResult: true });
	tickThatReads(issue, { processAlive: false });
	tickThatReads(issue, { facts: { ...FACTS, review: { pullRequest: 12, commit: "c" } } });
	tickThatReads({ ...issue, lockOf: "another-machine" });
	assert.deepEqual([lines, notesFile()], [[], ""]);
	tickThatReads(issue);
	assert.deepEqual(lines, [`${REPOSITORY}#7: wrote 2 note(s) for ${RUN}`]);
});

test("sawUpTo of a run rises to the newest comment that the run got as a note, and over no input that it did not get: a comment that it did not get yet, a request, a review, an input in the same second, or a view that holds no reviews or misses a comment that the poll counted", () => {
	const { tickThatReads, sawUpToAfter } = liveBuilderRunWithItsHost();
	const third = { id: 3, minutes: 3, body: "The first." };
	const fifth = { id: 5, minutes: 5, body: "The second." };
	const comments = [third, fifth];
	tickThatReads({ comments });
	const read = { comments, withTheReviews: true };
	assert.equal(sawUpToAfter(read, { notesGot: 2 }), timeOf(fifth));
	assert.equal(
		sawUpToAfter(read, { notesGot: 1 }),
		timeOf(third),
		"the second note is in the file, and the run did not get it",
	);
	assert.equal(sawUpToAfter(read, { notesGot: 0 }), AT_THE_CLAIM);
	assert.equal(
		sawUpToAfter({ comments }, { notesGot: 2 }),
		AT_THE_CLAIM,
		"the watch did not read the reviews in this tick",
	);
	assert.equal(
		sawUpToAfter({ ...read, missesACountedComment: true }, { notesGot: 2 }),
		AT_THE_CLAIM,
		"the list is shorter than the count of the poll",
	);
	const between = (kind: InputKind, minutes: number): IssueNow => ({
		comments: [...comments, { id: 9, minutes, body: "Not a note.", kind }],
		withTheReviews: true,
	});
	assert.equal(sawUpToAfter(between("request", 4), { notesGot: 2 }), timeOf(third));
	assert.equal(sawUpToAfter(between("review", 2), { notesGot: 2 }), AT_THE_CLAIM);
	assert.equal(sawUpToAfter(between("answer", 5), { notesGot: 2 }), timeOf(third), "an input of the same second");
	assert.equal(
		sawUpToAfter(between("request", 6), { notesGot: 2 }),
		timeOf(fifth),
		"a later request starts the next run",
	);
	const reviewerRun = { ...FACTS, review: { pullRequest: 12, commit: "c" } };
	assert.equal(sawUpToAfter(read, { notesGot: 2, facts: reviewerRun }), AT_THE_CLAIM);
	assert.equal(sawUpToWithTheNotes(readOfTheIssue(read), undefined, AT_THE_CLAIM), AT_THE_CLAIM, "no local run here");
});

test("the builder prompt names the fixed first line of a note, and the reviewer prompt does not: a reviewer run gets no note", () => {
	const promptOf = (role: string) => readFileSync(join(PROMPTS_OF_THIS_PACKAGE, "roles", `${role}.md`), "utf8");
	assert.ok(promptOf("builder").includes(`"${FIRST_LINE_OF_A_NOTE}"`));
	assert.equal(promptOf("reviewer").includes("Note from Limen"), false);
});
