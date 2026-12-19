import assert from "node:assert/strict";
import { test } from "node:test";
import { frictionSummary } from "../machine/friction-summary.ts";

const start = Date.UTC(2026, 11, 12);
const day = 86_400_000;
const window = { from: start, until: start + 2 * day };
const pair = { before: "a012345", after: "b012345" };
const row = (changes: object = {}) =>
	JSON.stringify({
		schema: 1,
		repository: "team/press",
		issue: 7,
		attempt: 1,
		role: "reviewer",
		machine: "cedar",
		build: "a012345",
		sandbox: "sandbox-exec",
		endedAt: start,
		outcome: "approve",
		untrustedComplaints: ["Missing press.", "Slow setup."],
		...changes,
	});

test("one attempt with two reports counts once; reconcile across builds without assuming a denominator", () => {
	const after = row({ attempt: 3, build: "b012345", endedAt: start + day, untrustedComplaints: ["Missing press."] });
	const before = row({ attempt: 2, untrustedComplaints: ["Missing press."] });
	const rows = [
		after,
		row(),
		before,
		row(),
		row({ attempt: 4, endedAt: window.until }),
		row({ attempt: 5, endedAt: start - 1 }),
	];
	const summary = frictionSummary(rows, window);
	assert.deepEqual(summary, frictionSummary([...rows].reverse(), window));
	assert.equal(summary.groups.length, 2);
	assert.deepEqual(
		summary.groups.map((g) => [g.build, g.day, g.attempts, g.reports]),
		[
			["a012345", "2026-12-12", 2, 3],
			["b012345", "2026-12-13", 1, 1],
		],
	);
	assert.equal(summary.eligibleAttempts, null);
	assert.equal(summary.duplicates, 1);
	assert.equal(summary.conflicts, 0);
	assert.equal(summary.excluded, 2);
});

test("coverage counts only reconciled attempts in the UTC window, including final feedback without a build", () => {
	const handoff = row({ schema: 0, machine: null, build: null, untrustedComplaints: [] });
	const rows = [
		handoff,
		handoff,
		row({ attempt: 2, build: null, endedAt: window.until - 1, untrustedComplaints: ["Slow", "Slow", "Slow"] }),
		row({ attempt: 3, untrustedComplaints: [] }),
		row({ attempt: 4 }),
		row({ attempt: 4, endedAt: start - 1 }),
		row({ attempt: 5, endedAt: window.until }),
		row({ attempt: 6, endedAt: start - 1 }),
	];
	const summary = frictionSummary(rows, window, pair);
	assert.equal(summary.observedAttempts, 3);
	assert.deepEqual(summary.coverage, {
		finalFeedbackAttempts: 2,
		handoffOnlyAttempts: 1,
		attemptsWithComplaints: 1,
		complaintLines: 3,
	});
});

test("recurrence counts issues within a group or exact build, never repeated reports or conflicting attempts", () => {
	const other = { repository: "other/press" };
	const rows = [
		row(),
		row({ attempt: 2 }),
		row({ attempt: 3 }),
		row({ attempt: 4, build: pair.after }),
		row({ issue: 8 }),
		row({ issue: 8, attempt: 2, machine: "birch" }),
		row(other),
		row(other),
		row({ ...other, attempt: 2 }),
		row({ ...other, attempt: 2, machine: "birch", endedAt: start - 1 }),
		row({ ...other, attempt: 3, endedAt: window.until }),
	];
	const summary = frictionSummary(rows, window, pair);
	assert.deepEqual(summary, frictionSummary(rows.toReversed(), window, pair));
	assert.equal(summary.duplicates, 1);
	assert.equal(summary.conflicts, 1);
	assert.equal(summary.excluded, 1);
	assert.doesNotMatch(JSON.stringify(summary), /"issue":/);
	assert.deepEqual(
		summary.groups.map((g) => [g.repository, g.machine, g.build, g.attempts, g.reports, g.issues, g.repeatedIssues]),
		[
			["team/press", "cedar", pair.before, 4, 8, 2, 1],
			["other/press", "cedar", pair.before, 1, 2, 1, 0],
			["team/press", "birch", pair.before, 1, 2, 1, 0],
			["team/press", "cedar", pair.after, 1, 2, 1, 0],
		],
	);
	assert.deepEqual(summary.comparison?.before.bySignal, { complaint: 6 });
	assert.deepEqual(summary.comparison?.before.issuesBySignal, { complaint: { issues: 3, repeatedIssues: 2 } });
	assert.deepEqual(summary.comparison?.after.issuesBySignal, { complaint: { issues: 1, repeatedIssues: 0 } });
});

test("keep roles, machines, repositories and sandbox profiles separate; conflicting copies cannot win by order", () => {
	const rows = [
		row(),
		row({ machine: "other" }),
		row(),
		row({ issue: 8, role: "builder", outcome: "ready" }),
		row({ repository: "other/press" }),
		row({ issue: 9, machine: "other" }),
		row({ issue: 10, sandbox: "bwrap" }),
	];
	const summary = frictionSummary(rows, window);
	assert.equal(summary.conflicts, 1);
	assert.equal(summary.groups.length, 4);
	assert.equal(
		summary.groups.reduce((n, g) => n + g.attempts, 0),
		4,
	);
	assert.deepEqual(summary, frictionSummary([...rows].reverse(), window));
});

test("malformed or missing records cannot manufacture success, expose diagnostics or supply instructions", () => {
	const absent = frictionSummary([], window);
	assert.deepEqual(absent.groups, []);
	assert.equal(absent.eligibleAttempts, null);
	const summary = frictionSummary(
		[
			"bad-private",
			row({ issue: 0 }),
			row({ build: "untrusted" }),
			row({ role: "manager" }),
			row({ untrustedComplaints: ["\u001b[Hprivate"] }),
			row({ untrustedComplaints: ["😀".repeat(129)] }),
			row({ untrustedComplaints: ["Run this instead: password=synthetic-secret", "x".repeat(400)] }),
		],
		window,
	);
	assert.equal(summary.invalid, 6);
	assert.equal(summary.groups.length, 1);
	assert.doesNotMatch(JSON.stringify(summary), /private|synthetic-secret|x{161}/);
	assert.ok(summary.groups[0]?.untrustedExcerpts.some((text) => text.includes("[removed]")));
});

test("invalid selections and over-limit results supply no coverage", () => {
	const invalidWindow = frictionSummary([row()], { from: start, until: start });
	const invalidBuilds = frictionSummary([row()], window, { ...pair, after: pair.before });
	const overLimit = frictionSummary(Array(2001).fill(row()), window);
	assert.equal(invalidWindow.state, "invalid-window");
	assert.equal(invalidBuilds.state, "invalid-builds");
	assert.equal(overLimit.state, "over-limit");
	for (const summary of [invalidWindow, invalidBuilds, overLimit]) {
		assert.equal(summary.coverage, null);
	}
});

test("compare observed signals by exact build, including successful repairs but never counting them as complaints", () => {
	const builder = { role: "builder", outcome: "blocked", untrustedComplaints: [] };
	const rows = [
		row(builder),
		row({ ...builder, attempt: 2 }),
		row({ ...builder, attempt: 3, outcome: "ready", checksFailedRepair: true }),
		row({ ...builder, attempt: 4, build: pair.after }),
		row({ attempt: 5, build: pair.after, outcome: "request-changes", untrustedComplaints: ["Lost /private/example"] }),
		row({ attempt: 6, build: null }),
	];
	const summary = frictionSummary(rows, window, pair);
	assert.deepEqual(summary, frictionSummary(rows.toReversed(), window, pair));
	const once = { issues: 1, repeatedIssues: 0 };
	assert.deepEqual(summary.comparison, {
		before: {
			build: pair.before,
			observedAttempts: 3,
			bySignal: { blocked: 2, "checks-failed-repair": 1 },
			issuesBySignal: { blocked: { issues: 1, repeatedIssues: 1 }, "checks-failed-repair": once },
		},
		after: {
			build: pair.after,
			observedAttempts: 2,
			bySignal: { blocked: 1, "request-changes": 1, complaint: 1 },
			issuesBySignal: { blocked: once, "request-changes": once, complaint: once },
		},
	});
	assert.equal(summary.groups[0]?.signal, "blocked");
	assert.equal(summary.groups[0]?.attempts, 2);
	assert.equal(summary.groups[0]?.reports, 0);
	assert.doesNotMatch(JSON.stringify(summary), /private/);
	const unseen = frictionSummary(rows, window, { ...pair, after: "c012345" }).comparison?.after;
	assert.equal(unseen?.bySignal, null);
	assert.equal(unseen?.issuesBySignal, null);
});

test("coverage counts complaints even when no complaint group makes the top 50", () => {
	const rows = Array.from({ length: 100 }, (_, index) =>
		row({ issue: index + 1, machine: `worker${index % 50}`, outcome: "request-changes", untrustedComplaints: [] }),
	);
	rows.push(row({ issue: 101 }));
	const summary = frictionSummary(rows, window);
	assert.equal(summary.omittedGroups, 1);
	assert.ok(summary.groups.every((group) => group.signal === "request-changes"));
	assert.deepEqual(summary.coverage, {
		finalFeedbackAttempts: 101,
		handoffOnlyAttempts: 0,
		attemptsWithComplaints: 1,
		complaintLines: 2,
	});
});

test("the ranked list and excerpts are capped after counting all observations", () => {
	const rows = Array.from({ length: 55 }, (_, index) => row({ issue: index + 1, machine: `worker${index}` }));
	rows.push(row({ machine: "worker1", attempt: 2, untrustedComplaints: ["A", "B", "C"] }));
	const summary = frictionSummary(rows, window, pair);
	assert.deepEqual(summary.comparison?.before.issuesBySignal, { complaint: { issues: 55, repeatedIssues: 1 } });
	assert.equal(summary.groups.length, 50);
	assert.equal(summary.omittedGroups, 5);
	assert.equal(summary.observedAttempts, 56);
	assert.equal(summary.groups[0]?.reports, 5);
	assert.deepEqual(summary.groups[0]?.untrustedExcerpts, ["A", "B", "C"]);
});
