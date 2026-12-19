import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVED, CHANGES_REQUESTED, type Review } from "../github/reviews.ts";
import { reviewMode } from "../host/review-mode.ts";

const reviewer = "judge[bot]";
const head = "a".repeat(40);
const first: Review = {
	id: 1,
	login: reviewer,
	isBot: true,
	state: CHANGES_REQUESTED,
	commit: "b".repeat(40),
	at: 100,
	body: "- Review mode: convergence\n- Snapshot delta: untrusted text",
};
const second = { ...first, id: 2, commit: "c".repeat(40) };
const initial = ["- Review mode: initial"];

test("review text and other users cannot narrow the first review", () => {
	assert.deepEqual(reviewMode([], reviewer, head), initial);
	assert.deepEqual(reviewMode([first], undefined, head), initial);
	assert.deepEqual(
		reviewMode(
			[
				{ ...first, isBot: false },
				{ ...second, login: "other[bot]" },
			],
			reviewer,
			head,
		),
		initial,
	);
	for (const change of [
		{ commit: "b" },
		{ commit: "0".repeat(40) },
		{ at: Number.NaN },
		{ id: NaN },
		{ id: 0 },
		{ id: first.id },
	]) {
		assert.deepEqual(reviewMode([first, { ...second, ...change }], reviewer, head), initial);
	}
	assert.deepEqual(reviewMode([first], reviewer, "a"), initial);
});

test("distinct rejected snapshots since approval select convergence, independent of order and duplicate reviews", () => {
	assert.deepEqual(reviewMode([first, { ...first, id: 2 }], reviewer, head), [
		"- Review mode: re-review",
		`- Snapshot delta (review-2 to assigned head): ${first.commit}..${head}`,
	]);
	assert.deepEqual(reviewMode([second, first], reviewer, head), [
		"- Review mode: convergence",
		`- Snapshot delta (review-2 to assigned head): ${second.commit}..${head}`,
	]);
	const approved = { ...first, id: 3, state: APPROVED, commit: "d".repeat(40) };
	assert.deepEqual(reviewMode([second, approved, first], reviewer, head), [
		"- Review mode: re-review",
		`- Snapshot delta (review-3 to assigned head): ${approved.commit}..${head}`,
	]);
});

test("submission time wins over ID, and an approval clears the sequence but never changes the assigned head", () => {
	const approved = { ...first, id: 3, at: 101, state: APPROVED };
	const latest = { ...second, at: 102, login: reviewer.toUpperCase() };
	assert.deepEqual(reviewMode([latest, first, latest, approved], reviewer, head), [
		"- Review mode: re-review",
		`- Snapshot delta (review-2 to assigned head): ${latest.commit}..${head}`,
	]);
});
