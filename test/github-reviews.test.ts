import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVED, CHANGES_REQUESTED, type Review, readReviews, reviewFactsOf } from "../github/reviews.ts";
import { ok } from "./fake-gh.ts";

const head = "a".repeat(40);
const who = { reviewer: "reviewer[bot]", author: "builder[bot]", permissionOf: () => "write" as const };
const rejected: Review = {
	id: 12,
	login: who.reviewer,
	isBot: true,
	state: CHANGES_REQUESTED,
	commit: head,
	at: 200,
	body: "Do not repeat this text.",
};

test("only still-valid approvals can follow a clean base merge, without claiming a review on the new commit", () => {
	const commit = "b".repeat(40);
	const app = { ...rejected, id: 11, state: APPROVED, commit, at: 100 };
	const human = { ...app, id: 10, isBot: false, login: "maya" };
	const other = { ...app, id: 9, login: "other[bot]" };
	const author = { ...human, id: 8, login: who.author };
	const facts = reviewFactsOf([app, human, other, author], head, who);
	assert.equal(facts.approvedOnHead, false);
	assert.equal(facts.reviewOnHead, undefined);
	assert.deepEqual(facts.earlierApprovals, [
		{ commit, byReviewer: true },
		{ commit, byReviewer: false },
	]);
	for (const reviews of [
		[app, rejected],
		[rejected, { ...app, at: rejected.at }],
		[{ ...app, conflictingState: true }],
	] as const) {
		assert.deepEqual(reviewFactsOf(reviews, head, who).earlierApprovals, []);
	}
});

test("only the newest reviewer App verdict on this head identifies the blocking review, in either page order", () => {
	const earlier = { ...rejected, id: 14, at: 100 };
	const elsewhere = { ...rejected, id: 15, at: 300, commit: "b".repeat(40) };
	const person = { ...rejected, id: 16, at: 400, login: "maya", isBot: false };
	const otherApp = { ...rejected, id: 17, at: 500, login: "other[bot]" };
	const reviews = [earlier, rejected, elsewhere, person, otherApp];
	for (const rows of [reviews, reviews.toReversed()]) {
		const facts = reviewFactsOf(rows, head, who);
		assert.equal(facts.reviewOnHead, "changes-requested");
		assert.deepEqual(facts.blockingReview, { id: 12, at: 200, commit: head });
		assert.equal(facts.inputs.length, 4);
	}
	const approved = { ...rejected, id: 18, at: 600, state: APPROVED };
	assert.equal(reviewFactsOf([approved, ...reviews], head, who).blockingReview, undefined);
	assert.equal(reviewFactsOf(reviews, head, { ...who, reviewer: undefined }).blockingReview, undefined);
	assert.equal(reviewFactsOf([person, elsewhere, otherApp], head, who).blockingReview, undefined);
});

test("a change request that another page lists as dismissed gives no citation in either order", () => {
	const row = {
		id: 12,
		state: CHANGES_REQUESTED,
		commit_id: head,
		user: { login: who.reviewer, type: "Bot" },
		submitted_at: "2026-12-01T10:00:00Z",
	};
	const pages = [[row], [{ ...row, state: "DISMISSED" }]];
	for (const order of [pages, pages.toReversed()]) {
		const reviews = readReviews(() => ok(order), "octo/demo", 41);
		const facts = reviewFactsOf(reviews, head, who);
		assert.equal(facts.reviewOnHead, "changes-requested");
		assert.equal(facts.inputs.length, 1);
		assert.equal(facts.blockingReview, undefined);
	}
});

test("a tie, duplicate ID or uncertain identity or time gives no citation and never changes the verdict or inputs", () => {
	for (const rows of [
		[rejected, rejected],
		[{ ...rejected, commit: "b".repeat(40), at: 100 }, rejected],
		[{ ...rejected, id: 13 }, rejected],
		[{ ...rejected, id: 13, state: APPROVED }, rejected],
		[{ ...rejected, id: 13, at: Number.NaN }, rejected],
		[{ ...rejected, isBot: false }],
		[{ ...rejected, id: 0 }],
		[{ ...rejected, id: Number.MAX_SAFE_INTEGER + 1 }],
		[{ ...rejected, at: Number.NaN }],
	]) {
		const facts = reviewFactsOf(rows, head, who);
		assert.equal(facts.reviewOnHead, "changes-requested");
		assert.equal(facts.blockingReview, undefined);
		assert.equal(facts.inputs.length, rows.filter(({ state }) => state === CHANGES_REQUESTED).length);
	}
});
