import assert from "node:assert/strict";
import { test } from "node:test";
import { readReviews, reviewFactsOf } from "../github/reviews.ts";
import { type EndedMark, endedMarkLine, marksIn } from "../github/run-mark.ts";
import { attemptHistoryBlock, inputComments } from "../host/first-message.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import type { FixOfAPullRequest, Input, IssueView, RunMark } from "../loop/world.ts";
import { ok } from "./fake-gh.ts";

const writer = "builder[bot]";
const issue = { number: 7, open: true, place: "mac", role: "builder", needsOwner: false } as const;
const request: Input = { id: "issue", kind: "request", at: 1 };

function end(attempt: number, outcome: string, fields: Partial<EndedMark> = {}) {
	const mark: EndedMark = {
		run: `alpha-7-${fields.role ?? "builder"}-${attempt}`,
		role: "builder",
		machine: "other",
		state: "ended",
		outcome,
		sawUpTo: 1,
		lastSeen: attempt,
		endedAt: attempt,
		...fields,
	};
	const body = `PR repair. Publication failed. The owner answered.\n\n${endedMarkLine(mark)}`;
	return { id: attempt, login: writer, isBot: true, body, at: attempt };
}

function history(
	comments: ReturnType<typeof end>[],
	inputs = [request],
	limits = PROPOSED_LIMITS,
	fix?: FixOfAPullRequest,
) {
	const prior = marksIn(comments, writer).map(({ mark }) => mark);
	const attempt = prior.length + 1;
	const current: RunMark = {
		run: `alpha-7-builder-${attempt}`,
		attempt,
		role: "builder",
		machine: "here",
		state: "claimed",
		outcome: "",
		sawUpTo: Math.max(...inputs.map((input) => input.at)),
		lastSeen: 100,
		endedAt: null,
	};
	const view: IssueView = { ...issue, runs: [...prior, current], inputs };
	return attemptHistoryBlock(view, current, { limits, reviewerLogin: "reviewer[bot]" }, fix).join("\n");
}

const rejection = (at: number): Input => ({ id: `review-${at}`, kind: "review", at, byTheReviewer: true });
const repeated = [request, rejection(2), rejection(4)];
const cue = /Repeated review:/;

test("only a new reviewer App change request repeats the cue, even on another machine", () => {
	const prior = [end(1, "ready"), end(2, "ready", { sawUpTo: 2 })];
	const limits = { ...PROPOSED_LIMITS, mostReviewRounds: 4 };
	assert.match(history(prior, repeated, limits), cue);
	for (const outcome of ["ready", "continue", "died", "stopped"]) {
		const seen = [...prior, end(3, outcome, { sawUpTo: 4 })];
		const person = { ...rejection(5), byTheReviewer: false };
		assert.doesNotMatch(history(seen, repeated, limits), cue);
		assert.doesNotMatch(history(seen, [...repeated, person], limits), cue);
		assert.match(history(seen, [...repeated, rejection(5)], limits), cue);
	}
});

test("a fresh request or answer resets the cue, including a review at the same time", () => {
	for (const kind of ["request", "answer"] as const) {
		const inputs = [...repeated, { id: "fresh", kind, at: 4 }, rejection(5)];
		assert.doesNotMatch(history([], inputs), cue);
		assert.match(history([], [...inputs, rejection(6)]), cue);
	}
});

test("an answer resets the allowance but keeps distinct App reviews visible, even at the boundary", () => {
	const fresh: Input = { id: "answer", kind: "answer", at: 4 };
	const person = { ...rejection(3), byTheReviewer: false };
	const failed = end(1, "request-changes", { role: "reviewer", publicationFailed: true });
	const inputs = [...repeated, rejection(2), person, fresh, rejection(6)];
	const message = history([failed], inputs);
	assert.match(message, /Same request: 1\/2 change requests/);
	assert.match(message, /PR lifetime in view: 3 distinct reviewer App change requests; 1 for the newest request/);
	assert.doesNotMatch(message, cue);
	assert.doesNotMatch(history([failed], [request]), /PR lifetime in view/);
	assert.match(history([failed], repeated), /PR lifetime in view: 2 distinct reviewer App change requests/);
});

test("overlapping pages count each change request once, not approvals, dismissals or failed handoffs", () => {
	const reviewer = "reviewer[bot]";
	const row = {
		id: 1,
		user: { login: reviewer, type: "Bot" },
		state: "CHANGES_REQUESTED",
		commit_id: "a".repeat(40),
		submitted_at: new Date(2).toISOString(),
	};
	const later = { ...row, id: 2, submitted_at: new Date(4).toISOString() };
	const pages = [
		[row, later],
		[later, { ...row, id: 3, state: "APPROVED" }, { ...row, id: 4, state: "DISMISSED" }],
	];
	const reviews = readReviews(() => ok(pages), "octo/alpha", 7);
	const who = { reviewer, author: writer, permissionOf: () => "none" as const };
	const facts = reviewFactsOf(reviews, "b".repeat(40), who);
	assert.equal(facts.approvedOnHead, false);
	const read = {
		view: { ...issue, inputs: facts.inputs, runs: [] },
		texts: new Map(facts.texts.map((text) => [text.id, text])),
		issue: { number: 7, title: "Issue", body: "", labels: [], at: 1 },
		marks: [],
		comments: [],
		commentsInTheList: 0,
	};
	assert.deepEqual(
		inputComments(read).map(({ id }) => id),
		["review-1", "review-2"],
	);
	assert.deepEqual(inputComments(read, false), []);
	const failed = end(1, "request-changes", { role: "reviewer", publicationFailed: true });
	const message = history([failed], [request, { id: "answer", kind: "answer", at: 3 }, ...facts.inputs]);
	assert.match(message, /PR lifetime in view: 2 distinct reviewer App change requests; 1 for the newest request/);
	assert.match(message, /Same request: 2\/2 change-request inputs including duplicates/);
});

test("publication failures, reviewer handoffs and PR repairs do not trigger reconsideration", () => {
	const failed = { role: "reviewer", publicationFailed: true } as const;
	const marks = [end(1, "request-changes", failed), end(2, "request-changes", failed)];
	assert.doesNotMatch(history(marks, [request, rejection(2)]), cue);
	for (const blocker of ["checks-failed", "behind", "conflict", "run-died"] as const) {
		assert.doesNotMatch(history(marks, repeated, PROPOSED_LIMITS, { pullRequest: 8, blocker }), cue);
	}
});

test("an explicit request resets usage, not history; only a stop is free, even across machines", () => {
	const message = history(
		[
			end(1, "ready"),
			end(2, "request-changes", { role: "reviewer" }),
			end(3, "continue", { sawUpTo: 5 }),
			end(4, "stopped", { sawUpTo: 5 }),
			end(5, "died", { sawUpTo: 5, cause: "no-tool-call" }),
		],
		[
			request,
			{ id: "again", kind: "request", at: 5 },
			{ id: "same time", kind: "review", at: 5, byTheReviewer: true },
			{ id: "person", kind: "review", at: 6, byTheReviewer: false },
			{ id: "later", kind: "comment", at: 7 },
		],
		{ ...PROPOSED_LIMITS, mostRunsForOneIssue: 3, mostReviewRounds: 1 },
	);
	assert.match(message, /4 builder, 1 reviewer \(1 request-changes\); 1 died, 1 stopped/);
	assert.match(message, /3 builder continue; 4 builder stopped; 5 builder died before first tool call/);
	assert.match(message, /Newest request: 3\/3 runs including this one, 0 left/);
	assert.match(message, /0\/1 change requests by the reviewer App; 0\/2 reviewer handoffs/);
	assert.doesNotMatch(message, /repair|publication failed|answer/i);
});

test("a gap and an unknown outcome stay visible; only a failure flag distinguishes two ready marks", () => {
	const message = history([
		end(5, "ready", { publicationFailed: true }),
		end(1, "ready"),
		end(1, "stopped"),
		{ ...end(2, "ready"), login: "stranger" },
		end(3, "unrecognized\n".repeat(10_000)),
	]);
	assert.match(message, /Issue attempt 4\. Prior runs on record: 3 builder, 0 reviewer/);
	assert.match(message, /Incomplete history: attempt numbers have gaps/);
	assert.match(message, /1 builder ready; 3 builder unknown; 5 builder ready \(publication failed\)\./);
	assert.match(message, /Publication unknown unless marked failed/);
	assert.match(message, /PR reviews unknown/);
	assert.doesNotMatch(message, /unrecognized|repair|answer|published/i);
});
