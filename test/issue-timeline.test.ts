import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { traceOf } from "../host/attempt-trace.ts";
import { issueTimeline } from "../machine/issue-timeline.ts";

const fixture = (name: string) => readFileSync(new URL(`../spec/${name}.jsonl`, import.meta.url), "utf8");
const events = fixture("run-events");
const sample = fixture("issue-timeline");
const input = events + sample;
const lines = input.trimEnd().split("\n");
const positions = {
	claim: 0,
	death: 1,
	publication: 3,
	requestChanges: 4,
	correction: 5,
	approval: 6,
	landing: 8,
	ownerWait: 10,
	anotherWait: 11,
	ownerClear: 12,
	admission: 15,
	infraWait: 16,
	infraClear: 17,
	closure: 20,
	attempt: 21,
	unknown: 23,
};
function row(name: keyof typeof positions, patch: object = {}) {
	const line = lines[positions[name]];
	assert.ok(line);
	return JSON.stringify({ ...JSON.parse(line), ...patch });
}
const replay = (...rows: string[]) => issueTimeline(rows.join("\n"));
const diagnostic = (text: string) =>
	spawnSync(process.execPath, [fileURLToPath(new URL("../bin/issue-timeline.ts", import.meta.url))], {
		input: text,
		encoding: "utf8",
	});

test("the documented replay gives one stable, content-free timeline per issue, even across restarts", () => {
	const run = diagnostic(input);
	assert.equal(run.status, 0, run.stderr);
	const report = issueTimeline(input);
	assert.deepEqual(JSON.parse(run.stdout), report);
	assert.deepEqual(replay(...lines, ...lines.toReversed()), report);
	assert.deepEqual(replay(...lines.toReversed(), row("requestChanges", { machine: "another" })), report);
	assert.doesNotMatch(run.stdout, /demo-|machine|question|head|aaaaaaaa|bbbbbbbb|generation|model|input|output|tool/);
	assert.deepEqual(
		report.issues.map((i) => i.session),
		["github:810001:42", "github:810001:63"],
	);
	const [land, help] = report.issues;
	assert.ok(land && help);
	assert.deepEqual(land.observed, {
		ownerMs: null,
		infraMs: 60000,
		preparationMs: 60000,
		changeRequestRevisions: { changeRequests: 1, distinctRevisions: 1, repeatedRevisions: 0 },
		correctionCycles: { changeRequests: 1, matched: 1, elapsedMs: 480000 },
		reviewProgress: {
			changedHeads: 1,
			repeatedRequests: 0,
			tail: "approved-after-change",
			lastReviewLanding: "same-revision",
		},
		latestMergedHeadVerdict: "approve",
		approvalToMergeMs: 60000,
	});
	assert.equal(help.observed.ownerMs, 24 * 60000);
	assert.equal(help.observed.approvalToMergeMs, null);
	assert.equal(help.observed.reviewProgress, null);
	assert.equal(help.observed.latestMergedHeadVerdict, null);
	assert.equal(help.timeline.length, 5);
	assert.deepEqual(
		land.timeline.map((f) => f.kind),
		[
			"admitted",
			"infra.wait",
			"infra.clear",
			"claimed",
			"failed",
			"claimed",
			"preparing",
			"prepared",
			"published",
			"reviewed",
			"published",
			"reviewed",
			"merged",
		],
	);
	assert.equal(new Set(report.issues.flatMap((i) => i.timeline.map((f) => f.traceId))).size, 18);
	assert.deepEqual(report.coverage, {
		sampledClosures: 3,
		comparable: 2,
		visible: 1,
		notFound: 1,
		unknown: 1,
		attemptsWithoutClosure: 0,
		issueGroups: { sampled: 2, allVisible: 0, someVisible: 1, noneVisible: 0, indeterminate: 1 },
	});
});

test("only a matching sampled attempt is visible; a visible death is not a publication or merge", () => {
	const payload = traceOf(810001, {
		issue: 42,
		attempt: 1,
		role: "builder",
		started: 1,
		endedAt: 2,
		machine: "demo-a",
		model: undefined,
		outcome: "died",
	});
	assert.ok(payload);
	const [attempt] = JSON.parse(payload).resourceSpans[0].scopeSpans[0].spans;
	assert.equal(attempt.traceId, JSON.parse(row("attempt")).traceId);
	const report = replay(
		row("claim"),
		row("death"),
		row("closure"),
		row("attempt"),
		row("closure", { repositoryId: 810002 }),
	);
	assert.equal(report.coverage.issueGroups.allVisible, 1);
	assert.equal(report.coverage.issueGroups.noneVisible, 1);
	assert.equal(report.coverage.visible, 1);
	const [issue] = report.issues;
	assert.ok(issue);
	assert.equal(issue.session, attempt.attributes[0].value.stringValue);
	assert.deepEqual(
		issue.timeline.map((f) => f.kind),
		["claimed", "failed"],
	);
	assert.ok(issue.timeline.every((f) => f.traceId !== attempt.traceId));
	assert.equal(issue.observed.latestMergedHeadVerdict, null);
	assert.equal(replay(row("attempt")).coverage.attemptsWithoutClosure, 1);
	assert.equal(replay(row("attempt")).coverage.comparable, 0);
	assert.equal(issueTimeline(events).coverage.sampledClosures, 0);
	assert.equal(replay(row("unknown")).coverage.unknown, 1);
	assert.equal(replay(row("closure", { readback: "unknown" }), row("attempt")).coverage.visible, 1);
	assert.deepEqual(replay(row("closure"), row("attempt")).issues[0]?.timeline, []);
});

test("elapsed time counts overlap once, not open, reversed, orphaned or contradictory waits", () => {
	const wait = (at: number, interval: number) => row("infraWait", { at, interval });
	const clear = (at: number, interval: number) => row("infraClear", { at, interval });
	const infra = (...rows: string[]) => replay(...rows).issues[0]?.observed.infraMs;
	assert.equal(infra(wait(10, 1), wait(20, 2), clear(30, 1), clear(40, 2)), 30);
	assert.equal(infra(wait(10, 1), clear(10, 1)), 0);
	assert.equal(infra(wait(10, 1)), null);
	assert.equal(infra(wait(20, 1), clear(10, 1)), null);
	assert.equal(infra(wait(10, 1), clear(20, 2)), null);
	assert.equal(infra(row("admission")), null);
	const contradiction = row("anotherWait", { occurredAt: "2030-01-02T11:16:00.000Z" });
	const rows = [row("ownerWait"), row("ownerClear"), contradiction];
	for (const order of [rows, rows.toReversed()]) {
		assert.equal(replay(...order).issues[0]?.observed.ownerMs, null);
	}
});

const cycles = (...rows: string[]) => replay(...rows).issues[0]?.observed.correctionCycles;
const unmatched = { changeRequests: 1, matched: 0, elapsedMs: null };
const progress = (...rows: string[]) => replay(...rows).issues[0]?.observed.reviewProgress;

test("a first-pass approval needs every earlier builder outcome and a review of the preceding publication", () => {
	const approval = row("requestChanges", { verdict: "approve" });
	const publication = row("publication");
	const death = row("death");
	assert.deepEqual(progress(approval, publication, death), {
		changedHeads: null,
		repeatedRequests: null,
		tail: "approved-first-pass",
		lastReviewLanding: null,
	});
	for (const rows of [
		[approval],
		[publication, approval],
		[row("closure"), publication, approval],
		[row("claim"), publication, approval],
		[row("death", { role: "reviewer", id: "github:810001:42:reviewer:1:failed" }), publication, approval],
		[death, row("publication", { pr: 58 }), approval],
		[death, row("publication", { head: "b".repeat(40) }), approval],
		[death, row("publication", { occurredAt: "2030-01-02T10:10:00.000Z" }), approval],
		[death, publication, approval, row("closure", { attempt: 4 })],
		[death, publication, approval, row("claim", { attempt: 4, id: "github:810001:42:builder:4:claimed" })],
	]) {
		assert.equal(progress(...rows)?.tail, "unknown");
	}
});

test("a request and a republication without another verdict are observed tails, not approval or failure", () => {
	const request = row("requestChanges");
	const publication = row("correction");
	assert.equal(progress(request)?.tail, "changes-requested");
	assert.equal(progress(request, publication)?.tail, "republished");
	assert.equal(progress(request, row("correction", { pr: 58 }))?.tail, "unknown");
	assert.equal(progress(request, publication, row("closure", { role: "reviewer", attempt: 5 }))?.tail, "unknown");
	assert.equal(progress(request, row("approval"))?.tail, "unknown");
});

test("landing compares the last reviewed revision with one later merge, not a verdict on an older revision", () => {
	const reviews = [row("requestChanges"), row("correction"), row("approval")];
	const older = row("landing", { head: "a".repeat(40) });
	const other = row("landing", { pr: 58, id: "github:810001:42:pr:58:merged" });
	assert.equal(progress(...reviews, older)?.lastReviewLanding, "different-revision");
	assert.equal(replay(...reviews, older).issues[0]?.observed.latestMergedHeadVerdict, "request-changes");
	for (const rows of [
		[],
		[other],
		[other, row("landing")],
		[row("landing", { occurredAt: "2030-01-02T10:18:00.000Z" })],
		[row("landing", { occurredAt: "2030-01-02T10:17:59.999Z" })],
	]) {
		assert.equal(progress(...reviews, ...rows)?.lastReviewLanding, null);
	}
	for (const minute of ["18", "17"]) {
		const extra = row("approval", {
			attempt: 6,
			id: "github:810001:42:reviewer:6:reviewed",
			occurredAt: `2030-01-02T10:${minute}:00.000Z`,
		});
		const ambiguous = replay(...reviews, extra, row("landing")).issues[0]?.observed;
		assert.equal(ambiguous?.reviewProgress?.lastReviewLanding, null);
		assert.equal(ambiguous?.reviewProgress?.tail, "unknown");
		assert.equal(ambiguous?.latestMergedHeadVerdict, null);
	}
});

test("change requests group by issue, PR and full reviewed SHA without requiring a correction cycle", () => {
	const request = (issue: number, attempt: number, head: string, pr = 57) =>
		row("requestChanges", {
			issue,
			attempt,
			id: `github:810001:${issue}:reviewer:${attempt}:reviewed`,
			occurredAt: `2030-01-02T10:0${attempt}:00.000Z`,
			head,
			pr,
		});
	const head = "a".repeat(40);
	const rows = [
		request(42, 1, head),
		request(42, 3, head),
		request(42, 5, head),
		request(63, 1, head),
		request(63, 3, `${"a".repeat(39)}b`),
		request(63, 5, `${"a".repeat(39)}c`),
		request(64, 1, head),
		request(64, 3, head, 58),
		request(64, 5, head),
		request(64, 7, head, 58),
	];
	const report = replay(...rows);
	assert.deepEqual(replay(...rows.toReversed(), ...rows), report);
	assert.deepEqual(
		report.issues.map((issue) => issue.observed.changeRequestRevisions),
		[
			{ changeRequests: 3, distinctRevisions: 1, repeatedRevisions: 1 },
			{ changeRequests: 3, distinctRevisions: 3, repeatedRevisions: 0 },
			{ changeRequests: 4, distinctRevisions: 2, repeatedRevisions: 2 },
		],
	);
	assert.deepEqual(report.issues[0]?.observed.correctionCycles, { changeRequests: 3, matched: 0, elapsedMs: null });
});

function failedReview(attempt: 3 | 5) {
	return row("death", {
		attempt,
		role: "reviewer",
		id: `github:810001:42:reviewer:${attempt}:failed`,
		occurredAt: attempt === 3 ? "2030-01-02T10:10:01.000Z" : "2030-01-02T10:18:01.000Z",
		cause: "publication-failed",
	});
}

test("only reviews without a recorded publication failure establish revision counts, including zero", () => {
	const revisions = (...rows: string[]) => replay(...rows).issues[0]?.observed.changeRequestRevisions;
	const traceId = createHash("sha256").update("github:810001:42:reviewer:3").digest("hex").slice(0, 32);
	const attempt = row("attempt", { role: "reviewer", attempt: 3, traceId });
	const request = row("requestChanges");
	const failed = failedReview(3);
	const zero = { changeRequests: 0, distinctRevisions: 0, repeatedRevisions: 0 };
	assert.equal(revisions(attempt), null);
	assert.equal(revisions(request, failed), null);
	assert.equal(revisions(row("requestChanges", { verdict: "approve" }), failed), null);
	assert.deepEqual(revisions(row("approval")), zero);
	assert.deepEqual(revisions(failed, row("approval"), request), zero);
	const another = row("approval", { verdict: "request-changes", head: "a".repeat(40) });
	assert.deepEqual(revisions(request, failed, another), {
		changeRequests: 1,
		distinctRevisions: 1,
		repeatedRevisions: 0,
	});
	assert.deepEqual(cycles(request, failed, another), { changeRequests: 2, matched: 0, elapsedMs: null });
});

test("a repeated rejection ends one correction cycle and starts the next, even on replay", () => {
	const rows = [
		row("requestChanges"),
		row("correction"),
		row("approval", { verdict: "request-changes" }),
		row("correction", {
			attempt: 6,
			id: "github:810001:42:builder:6:published",
			occurredAt: "2030-01-02T10:19:00.000Z",
			outcome: "ready-fast",
		}),
		row("approval", {
			attempt: 7,
			id: "github:810001:42:reviewer:7:reviewed",
			occurredAt: "2030-01-02T10:19:30.001Z",
		}),
	];
	assert.deepEqual(cycles(...rows.slice(0, 3)), { changeRequests: 2, matched: 1, elapsedMs: 480000 });
	assert.deepEqual(cycles(...rows.toReversed(), ...rows), { changeRequests: 2, matched: 2, elapsedMs: 570001 });
	assert.deepEqual(progress(...rows.slice(0, 3)), {
		changedHeads: 1,
		repeatedRequests: 1,
		tail: "changes-requested",
		lastReviewLanding: null,
	});
	assert.deepEqual(progress(...rows.toReversed(), ...rows), {
		changedHeads: 1,
		repeatedRequests: 1,
		tail: "approved-on-same-revision",
		lastReviewLanding: null,
	});
});

test("correction cycles require one PR, the exact published head and strictly increasing times", () => {
	const request = row("requestChanges");
	const publication = row("correction");
	const review = row("approval");
	for (const rows of [
		[row("requestChanges", { pr: 58 }), publication, review],
		[request, row("correction", { pr: 58 }), review],
		[request, publication, row("approval", { pr: 58 })],
		[request, publication, row("approval", { head: `${"b".repeat(39)}c` })],
		[request, row("correction", { occurredAt: "2030-01-02T10:10:00.000Z" }), review],
		[request, publication, row("approval", { occurredAt: "2030-01-02T10:15:00.000Z" })],
		[request, row("correction", { occurredAt: "2030-01-02T10:09:00.000Z" }), review],
		[request, publication, row("approval", { occurredAt: "2030-01-02T10:14:00.000Z" })],
	]) {
		assert.deepEqual(cycles(...rows), unmatched);
	}
});

test("correction cycles never bridge missing, interrupted or failed attempts", () => {
	const request = row("requestChanges");
	const publication = row("correction");
	const review = row("approval");
	const interrupted = { attempt: 4, occurredAt: "2030-01-02T10:12:00.000Z" };
	for (const rows of [
		[request],
		[request, publication],
		[request, review],
		[row("requestChanges", { attempt: 1, id: "github:810001:42:reviewer:1:reviewed" }), publication, review],
		[request, publication, row("approval", { attempt: 7, id: "github:810001:42:reviewer:7:reviewed" })],
		[request, row("death", { ...interrupted, id: "github:810001:42:builder:4:failed" }), review],
		[request, row("claim", { ...interrupted, id: "github:810001:42:builder:4:claimed" }), review],
		[request, row("correction", { outcome: "continue", pr: undefined, head: undefined }), review],
		[request, failedReview(3), publication, review],
		[request, publication, review, failedReview(5)],
	]) {
		assert.deepEqual(cycles(...rows), unmatched);
	}
});

test("correction evidence stays within one repository and issue even for identical PR and attempt numbers", () => {
	const report = replay(
		row("requestChanges"),
		row("correction"),
		row("approval", { issue: 63, id: "github:810001:63:reviewer:5:reviewed" }),
		row("approval", { repositoryId: 810002, id: "github:810002:42:reviewer:5:reviewed" }),
	);
	const absent = { changeRequests: 0, matched: 0, elapsedMs: null };
	assert.deepEqual(
		report.issues.map((issue) => issue.observed.correctionCycles),
		[unmatched, absent, absent],
	);
	assert.deepEqual(cycles(row("unknown")), absent);
});

test("only an unambiguous verdict on the exact PR and merged head before landing counts", () => {
	const verdict = (...rows: string[]) => replay(...rows).issues[0]?.observed.latestMergedHeadVerdict;
	const merge = row("landing");
	const approve = row("approval");
	assert.equal(verdict(approve, merge), "approve");
	assert.equal(verdict(row("requestChanges"), merge), null);
	assert.equal(verdict(row("approval", { pr: 58 }), merge), null);
	assert.equal(verdict(approve), null);
	assert.equal(verdict(approve, merge, row("landing", { pr: 58, id: "github:810001:42:pr:58:merged" })), null);
	const changes = (minute: string) =>
		row("requestChanges", { head: "b".repeat(40), occurredAt: `2030-01-02T10:${minute}:00.000Z` });
	assert.equal(verdict(changes("20"), merge), null);
	assert.equal(verdict(changes("17"), approve, merge), "approve");
	assert.equal(verdict(approve, changes("19"), merge), null);
	assert.equal(verdict(approve, changes("18"), merge), null);
	const earlierApproval = row("approval", { occurredAt: "2030-01-02T10:17:00.000Z" });
	assert.equal(verdict(earlierApproval, changes("18"), merge), null);
	assert.equal(verdict(changes("18"), merge), "request-changes");
});

test("approval to merge starts at the last review of the landing PR, not the last matching approval", () => {
	const elapsed = (...rows: string[]) => replay(...rows).issues[0]?.observed.approvalToMergeMs;
	const merge = row("landing");
	const approve = row("approval");
	const earlier = row("requestChanges", { verdict: "approve", head: "b".repeat(40) });
	const otherHead = row("approval", { head: "a".repeat(40) });
	const otherPr = row("approval", { pr: 58 });
	assert.equal(elapsed(merge, approve, earlier, approve, merge), 60000);
	assert.equal(elapsed(earlier, otherPr, merge), 9 * 60000);
	const afterMerge = row("approval", { occurredAt: "2030-01-02T10:20:00.000Z" });
	assert.equal(elapsed(earlier, merge, afterMerge), 9 * 60000);
	assert.equal(replay(earlier, otherHead, merge).issues[0]?.observed.latestMergedHeadVerdict, "approve");
	for (const rows of [
		[approve],
		[merge],
		[otherPr, merge],
		[approve, merge, row("landing", { pr: 58, id: "github:810001:42:pr:58:merged" })],
		[earlier, otherHead, merge],
		[earlier, row("approval", { verdict: "request-changes" }), merge],
		[earlier, row("approval", { occurredAt: "2030-01-02T10:19:00.000Z" }), merge],
		[afterMerge, merge],
		[earlier, row("approval", { occurredAt: "2030-01-02T10:10:00.000Z" }), merge],
		[earlier, row("approval", { occurredAt: "2030-01-02T10:09:00.000Z" }), merge],
	]) {
		assert.equal(elapsed(...rows), null);
	}
});

test("conflicting evidence is rejected in either order, even when the projected fields agree", () => {
	for (const conflict of [
		row("claim", { role: "reviewer", id: "github:810001:42:reviewer:1:claimed" }),
		row("death", { attempt: 2, id: "github:810001:42:builder:2:failed" }),
		row("publication", { head: "c".repeat(40) }),
		row("approval", { verdict: "request-changes" }),
		row("approval", { occurredAt: "2030-01-02T10:17:00.000Z" }),
		row("ownerClear", { attempt: null, role: null }),
		row("admission", { at: 1 }),
		row("closure", { readback: "unknown" }),
	]) {
		assert.throws(() => replay(conflict, ...lines));
		assert.throws(() => replay(...lines, conflict));
	}
});

test("a review may precede a failed publication but not an attempt marked dead", () => {
	const failure = {
		attempt: 5,
		role: "reviewer",
		id: "github:810001:42:reviewer:5:failed",
		occurredAt: "2030-01-02T10:18:01.000Z",
	};
	const failed = row("death", { ...failure, cause: "publication-failed" });
	const publishedReview = replay(row("approval"), failed, row("landing"));
	assert.equal(publishedReview.issues[0]?.observed.latestMergedHeadVerdict, "approve");
	assert.equal(publishedReview.issues[0]?.observed.approvalToMergeMs, null);
	assert.equal(publishedReview.issues[0]?.observed.reviewProgress?.lastReviewLanding, "same-revision");
	assert.equal(publishedReview.issues[0]?.observed.reviewProgress?.tail, "unknown");
	const earlier = row("requestChanges", { verdict: "approve", head: "b".repeat(40) });
	const report = replay(earlier, row("approval"), failed, row("landing"));
	assert.equal(report.issues[0]?.observed.approvalToMergeMs, null);
	assert.equal(progress(row("requestChanges"), row("correction"), row("approval"), failed)?.tail, "unknown");
	assert.throws(() => replay(row("approval"), row("death", failure)));
});

test("only bounded closed shapes, positive IDs and UTC times enter a report", () => {
	for (const bad of [
		"",
		"{",
		" ".repeat(1025),
		row("claim").replace('{"v":1', '{"v":2,"v":1'),
		row("claim", { v: 2 }),
		row("claim", { machine: "private prose" }),
		row("claim", { role: "other" }),
		row("claim", { occurredAt: "2030-02-31T10:00:00.000Z" }),
		row("claim", { issue: 43 }),
		row("death", { cause: "timeout" }),
		row("publication", { pr: undefined }),
		row("publication", { outcome: "blocked" }),
		row("approval", { verdict: "comment" }),
		row("approval", { head: "0".repeat(40) }),
		row("landing", { role: "builder" }),
		row("landing", { complaint: "do not transmit" }),
		row("admission", { at: 1.1 }),
		row("admission", { interval: 0 }),
		row("infraWait", { args: [] }),
		row("closure", { attempt: Number.MAX_SAFE_INTEGER + 1 }),
		row("closure", { readback: "visible" }),
		row("attempt", { traceId: "f".repeat(32) }),
		row("attempt", { issue: 63 }),
		row("attempt", { model: "private" }),
	]) {
		assert.throws(() => issueTimeline(bad));
	}
	assert.throws(() => replay(...Array(129).fill(row("claim"))));
	assert.throws(() => replay(...Array.from({ length: 1025 }, (_, i) => row("admission", { issue: i + 1 }))));
});

test("one private field rejects the entire diagnostic without echoing any source or parser error", () => {
	const result = diagnostic(input + row("closure", { credential: "private-canary" }));
	assert.equal(result.status, 1);
	assert.equal(result.stdout, "");
	assert.match(result.stderr, /^Timeline unavailable\./);
	assert.doesNotMatch(result.stderr, /private-canary|credential|github:|demo-a/);
});
