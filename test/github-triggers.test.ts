import assert from "node:assert/strict";
import { test } from "node:test";
import { withOrigin } from "../github/documents.ts";
import { ghCommandFor } from "../github/gh.ts";
import { originOfDocument } from "../github/origin.ts";
import { type EndedMark, endedMarkLine, runMarkOf } from "../github/run-mark.ts";
import { type Author, mayWrite, type Permission, triggerOfComment } from "../github/triggers.ts";

const octo: Author = { login: "octo", permission: "admin" };
const guest: Author = { login: "guest", permission: "read" };

test("only a person with write access triggers", () => {
	assert.equal(triggerOfComment("@limen do it", octo).kind, "start");
	assert.equal(triggerOfComment("@limen do it", { ...octo, permission: "triage" }).kind, "none");
	assert.deepEqual(triggerOfComment("@limen do it", guest), {
		kind: "none",
		reason: "guest has no write access",
	});
});

test("write access is the permission admin, maintain or write; triage, read and none are not", () => {
	const permissions: Permission[] = ["admin", "maintain", "write", "triage", "read", "none"];
	assert.deepEqual(
		permissions.filter((permission) => mayWrite(permission)),
		["admin", "maintain", "write"],
	);
});

test("a comment with @limen at the start of a line starts a run, and any other comment of a person is a comment with its text", () => {
	assert.deepEqual(triggerOfComment("Hello\n@limen fix the draft bug\nthanks", octo), {
		kind: "start",
		request: "fix the draft bug",
	});
	assert.deepEqual(triggerOfComment("@limen", octo), { kind: "start", request: "" });
	assert.deepEqual(triggerOfComment(" Keep one draft for each chat.\n", octo), {
		kind: "comment",
		text: "Keep one draft for each chat.",
	});
	assert.deepEqual(triggerOfComment("I asked @limen yesterday", octo), {
		kind: "comment",
		text: "I asked @limen yesterday",
	});
});

const origin = {
	run: "alpha-1712-builder-1",
	machine: "studio-1",
	sandbox: "OrbStack container",
	role: "builder",
	model: "opus-5-5 high",
} as const;
const mark: EndedMark = {
	run: "alpha-1712-builder-1",
	role: "builder",
	machine: "studio-1",
	state: "ended",
	outcome: "ready",
	sawUpTo: 41,
	lastSeen: 1_700_000_000_000,
	endedAt: 1_700_000_060_000,
	build: "b012345",
};

const commentThatEnds = (ended: EndedMark) =>
	withOrigin(["The run ended.", "<!-- limen-owner-needed -->", endedMarkLine(ended)], origin);

test("the ended mark is one hidden line of the comment that ends a run, above the origin line, and it reads back", () => {
	const comment = commentThatEnds(mark);
	assert.equal(
		comment,
		[
			"The run ended.",
			"",
			"<!-- limen-owner-needed -->",
			"",
			`<!-- limen-run ${JSON.stringify(mark)} -->`,
			"",
			"---",
			"Run alpha-1712-builder-1 · studio-1 · OrbStack container · builder · opus-5-5 high",
		].join("\n"),
	);
	assert.deepEqual(runMarkOf(comment), mark);
	assert.deepEqual(originOfDocument(comment), origin);
});

test("the run mark is read from its data line and never from the rendered text", () => {
	const withoutTheDataLine = commentThatEnds(mark)
		.split("\n")
		.filter((line) => !line.startsWith("<!-- limen-run"))
		.join("\n");
	assert.equal(runMarkOf(withoutTheDataLine), undefined);
	const projectLayout = `Some other layout\n\n<!-- limen-run ${JSON.stringify(mark)} -->`;
	assert.deepEqual(runMarkOf(projectLayout), mark);
});

test("a data line with broken JSON, a missing field or a wrong value gives no run mark", () => {
	const line = (fields: object) => `text\n\n<!-- limen-run ${JSON.stringify(fields)} -->`;
	assert.equal(runMarkOf("text\n\n<!-- limen-run {half -->"), undefined);
	assert.equal(runMarkOf("text\n\n<!-- limen-run [1] -->"), undefined);
	assert.equal(runMarkOf('text\n\n<!-- limen-run {"run": } -->'), undefined);
	const { sawUpTo: _left, ...withoutSawUpTo } = mark;
	assert.equal(runMarkOf(line(withoutSawUpTo)), undefined);
	assert.equal(runMarkOf(line({ ...mark, state: "running" })), undefined);
	assert.equal(
		runMarkOf(line({ ...mark, state: "claimed", outcome: "", endedAt: null })),
		undefined,
		"of an older Limen",
	);
	assert.equal(runMarkOf(line({ ...mark, role: "coordinator" })), undefined);
	assert.equal(runMarkOf(line({ ...mark, lastSeen: "now" })), undefined);
	assert.equal(runMarkOf(line({ ...mark, endedAt: "later" })), undefined);
	assert.equal(runMarkOf(line({ ...mark, endedAt: null })), undefined);
	assert.equal(runMarkOf(line({ ...mark, outcome: undefined })), undefined);
});

test("a mark of an older build that holds the reason of a fix run reads as a mark with no such field", () => {
	const line = (fields: object) => `text\n\n<!-- limen-run ${JSON.stringify(fields)} -->`;
	assert.deepEqual(runMarkOf(line({ ...mark, fix: "checks-failed" })), mark);
});

test("a value that holds the end of an HTML comment cannot end the data line early", () => {
	const strange = { ...mark, outcome: "a --> b" };
	const line = endedMarkLine(strange);
	assert.equal(line.indexOf("-->"), line.lastIndexOf("-->"));
	assert.deepEqual(runMarkOf(commentThatEnds(strange)), strange);
});

test("each action is one gh command, with the body on standard input and never in the arguments", () => {
	const branch = { repository: "octo/alpha", head: "run/1712-chat", base: "main" };
	assert.deepEqual(
		ghCommandFor({ kind: "open-pull-request", actor: "builder", branch, title: "T (#1712)", body: "B" }, "octo/alpha"),
		{
			actor: "builder",
			argv: [
				"pr",
				"create",
				"--repo",
				"octo/alpha",
				"--head",
				"run/1712-chat",
				"--base",
				"main",
				"--title",
				"T (#1712)",
				"--body-file",
				"-",
			],
			stdin: "B",
		},
	);
	assert.deepEqual(
		ghCommandFor({ kind: "comment-on-pull-request", actor: "builder", head: "run/1712", body: "B" }, "octo/alpha"),
		{
			actor: "builder",
			argv: ["pr", "comment", "run/1712", "--repo", "octo/alpha", "--body-file", "-"],
			stdin: "B",
		},
	);
	assert.deepEqual(ghCommandFor({ kind: "comment", actor: "builder", issue: 1712, body: "B" }, "octo/alpha"), {
		actor: "builder",
		argv: ["issue", "comment", "1712", "--repo", "octo/alpha", "--body-file", "-"],
		stdin: "B",
	});
	const review = { kind: "review", actor: "reviewer", pullRequest: 1731, commit: "c0ffee0", body: "B" } as const;
	assert.deepEqual(ghCommandFor({ ...review, event: "request-changes" }, "octo/alpha"), {
		actor: "reviewer",
		argv: [
			"api",
			"--method",
			"POST",
			"repos/octo/alpha/pulls/1731/reviews",
			"-f",
			"commit_id=c0ffee0",
			"-f",
			"event=REQUEST_CHANGES",
			"--field",
			"body=@-",
		],
		stdin: "B",
	});
	assert.equal(ghCommandFor({ ...review, event: "approve" }, "octo/alpha").argv[7], "event=APPROVE");
	assert.deepEqual(
		ghCommandFor(
			{ kind: "labels", actor: "builder", issue: 1712, add: ["needs-owner"], remove: ["review", "bug"] },
			"octo/alpha",
		),
		{
			actor: "builder",
			argv: [
				"issue",
				"edit",
				"1712",
				"--repo",
				"octo/alpha",
				"--add-label",
				"needs-owner",
				"--remove-label",
				"review",
				"--remove-label",
				"bug",
			],
		},
	);
});
