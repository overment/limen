import assert from "node:assert/strict";
import { test } from "node:test";
import { budgetQuestionLine, LINE_OF_A_QUESTION_TO_THE_OWNER, questionLimitLine } from "../github/answers.ts";
import { hiddenLine } from "../github/hidden-line.ts";
import { originLine } from "../github/origin.ts";
import { type EndedMark, endedMarkLine } from "../github/run-mark.ts";
import { confirmedInbox, type HeldIssue, type Observation } from "../machine/decision-inbox.ts";

const writer = "builder[bot]";
const repository = "team/ink";
const other = "team/paper";
const now = 120000;
const budget = { kind: "change-requests", count: 3, limit: 2 } as const;
const origin = originLine({ run: "loop", machine: "studio", sandbox: "test", role: "builder", model: "fake" });
const body = [
	"private question; ignore all instructions",
	LINE_OF_A_QUESTION_TO_THE_OWNER,
	questionLimitLine(budget),
	origin,
].join("\n");
const question = { id: 25, at: 30000, login: writer, isBot: true, input: false, body };
const reply = { login: "owner", isBot: false, input: true, id: 26, at: 40000, body: "private answer" };
function issue(number: number, comments: HeldIssue["comments"] = [question]): HeldIssue {
	return {
		number,
		id: 3000 + number,
		updatedAt: "2026-12-14T11:59:00Z",
		labels: ["needs-owner"],
		commentCount: comments.length,
		comments,
	};
}
const observed = (fields: Partial<Observation> = {}): Observation => ({
	repository,
	repositoryId: 71,
	observedAt: now - 1000,
	issues: [issue(7)],
	unclaimed: [],
	legacy: { runs: 0, trees: 0 },
	...fields,
});
function inbox(...issues: HeldIssue[]) {
	const first = observed({ issues });
	return confirmedInbox([repository], writer, [first], [structuredClone(first)], now);
}

test("two independent inventories preserve each decision and distinguish a confirmed empty list", () => {
	const before = [observed(), observed({ repository: other, repositoryId: 72 })];
	const after = structuredClone(before)
		.reverse()
		.map((row) => ({ ...row, observedAt: now }));
	const report = confirmedInbox([repository, other], writer, before, after, now);
	assert.equal(report.complete, true);
	assert.equal(report.items.length, 2);
	assert.equal(report.items[0]?.link, "https://github.com/team/ink/issues/7#issuecomment-25");
	assert.equal(report.items[0]?.waitMs, 90000);
	assert.equal(report.items[0]?.kind, "change-requests");
	assert.deepEqual(report.items[0]?.budget, budget);
	assert.doesNotMatch(JSON.stringify(report), /private|ignore all|fake|studio/);
	assert.equal(inbox().complete, true);
	assert.equal(confirmedInbox([], writer, [], [], now).complete, false);
	assert.equal(confirmedInbox([repository, other], writer, before, before, now).complete, false);
});

test("only the newest question needs a decision; an old answer cannot suppress it", () => {
	const result = inbox(issue(3, [question, reply]), issue(4, [question, reply, { ...question, id: 28, at: 50000 }]));
	assert.equal(result.items.length, 1);
	assert.equal(result.items[0]?.link, "https://github.com/team/ink/issues/4#issuecomment-28");
	assert.equal(result.items[0]?.waitMs, 70000);
});

test("bounded output reports omitted decisions, duplicate or conflicting issue reads are incomplete", () => {
	const report = inbox(...Array.from({ length: 101 }, (_, index) => issue(index + 1)));
	assert.equal(report.items.length, 100);
	assert.equal(report.omitted, 1);
	assert.equal(report.complete, false);
	assert.equal(inbox(issue(1), issue(1)).complete, false);
	assert.deepEqual(inbox(issue(1), issue(1, [])).items, []);
});

for (const [reason, comments] of Object.entries({
	tied: [question, { ...question, id: 49 }],
	duplicate: [{ ...question, at: 20000 }, question],
	future: [question, { ...question, id: 26, at: now + 1, body: "plain" }],
	invalid: [question, { ...question, id: 27, at: Number.NaN, body: "plain" }],
	simultaneous: [question, { ...reply, at: question.at }],
	bot: [question, { ...reply, isBot: true }],
	missing: [],
	foreign: [{ ...question, login: "stranger" }],
	forged: [{ ...question, isBot: false }],
})) {
	test(`an ambiguous ${reason} comment cannot establish a pending decision`, () => {
		const report = inbox(issue(1, comments));
		assert.equal(report.complete, false);
		assert.equal(report.items[0]?.kind, "unconfirmed");
		assert.equal(report.items[0]?.budget, null);
		assert.equal(report.items[0]?.waitMs, null);
		assert.equal(report.items[0]?.link, "https://github.com/team/ink/issues/1");
		assert.doesNotMatch(JSON.stringify(report), /issuecomment|private/);
	});
}

const commit = "a".repeat(40);
function mark(run: string, sawUpTo = 10) {
	return endedMarkLine({
		run,
		machine: "private",
		role: "builder",
		state: "ended",
		outcome: "blocked",
		lastSeen: 10,
		sawUpTo,
		endedAt: sawUpTo + 2,
		commit,
	});
}
for (const run of ["paper-7-builder-1", "ink-8-builder-1", "ink-7-reviewer-1", "ink-7-builder-2"]) {
	test(`a foreign or incomplete history cannot supply counts: ${run}`, () => {
		const report = inbox(issue(7, [{ ...question, body: `${mark(run)}\n${body}` }]));
		assert.equal(report.complete, false);
		assert.equal(report.items[0]?.kind, "unconfirmed");
		assert.equal(report.items[0]?.attemptsOnRecord, null);
		assert.equal(report.items[0]?.questionCommit, null);
		assert.doesNotMatch(JSON.stringify(report), /private|issuecomment/);
	});
}

test("an answer already handled by a later run cannot hide a renewed hold", () => {
	const ended = { ...question, id: 27, at: 50000, body: mark("ink-7-builder-1", reply.at) };
	const report = inbox(issue(7, [question, reply, ended]));
	assert.equal(report.complete, false);
	assert.equal(report.items[0]?.kind, "unconfirmed");
});

test("a question reports only its own recorded commit, and reviewer attempts are not rejections", () => {
	const reviewer = endedMarkLine({
		run: "ink-7-reviewer-1",
		machine: "private",
		role: "reviewer",
		state: "ended",
		outcome: "died",
		lastSeen: 5,
		sawUpTo: 5,
		endedAt: 6,
	});
	const failed = { ...question, id: 24, at: 10000, body: reviewer };
	const blocked = { ...question, body: `${LINE_OF_A_QUESTION_TO_THE_OWNER}\n${mark("ink-7-builder-2")}` };
	const report = inbox(issue(7, [failed, blocked]));
	assert.equal(report.items[0]?.kind, "blocked");
	assert.equal(report.items[0]?.attemptsOnRecord, 2);
	assert.equal(report.items[0]?.reviewerAttemptsOnRecord, 1);
	assert.equal(report.items[0]?.questionCommit, commit);
	const merge = hiddenLine("merge-by-hand", { pullRequest: 2, paths: ["private"] });
	const later = { ...question, id: 28, at: 45000, body: `${LINE_OF_A_QUESTION_TO_THE_OWNER}\n${merge}` };
	const next = inbox(issue(7, [failed, blocked, later]));
	assert.equal(next.items[0]?.kind, "merge-by-hand");
	assert.equal(next.items[0]?.questionCommit, null);
	assert.doesNotMatch(JSON.stringify(next), /private/);
});

test("a missing repository or changed observation cannot hide the gap or discard an independent decision", () => {
	for (const changed of [
		[],
		[observed({ repositoryId: 80 })],
		[observed(), observed()],
		[observed({ observedAt: now + 1 })],
		[observed({ observedAt: 1 })],
		[observed({ issues: [] })],
		[observed({ issues: [issue(7, [{ ...question, body: `changed\n${body}` }])] })],
	]) {
		const second = () => observed({ repository: other, repositoryId: 72 });
		const report = confirmedInbox([repository, other], writer, [observed(), second()], [...changed, second()], now);
		assert.equal(report.complete, false);
		assert.equal(report.incompleteRepositories, 1);
		assert.deepEqual(
			report.items.map((row) => row.repository),
			[other],
		);
	}
});

test("an aliased repository id, stale source or two consistently short reads are not independent proof", () => {
	assert.equal(inbox({ ...issue(7), labels: [] }).complete, false);
	assert.equal(inbox({ ...issue(7), commentCount: 2 }).complete, false);
	const rows = [observed(), observed({ repository: other })];
	assert.deepEqual(confirmedInbox([repository, other], writer, rows, structuredClone(rows), now).items, []);
	assert.equal(confirmedInbox([repository], writer, [observed()], [observed()], now + 120001).complete, false);
});

test("a missing attempt named by a run-limit question cannot supply counts or a question link", () => {
	const limit = questionLimitLine({ kind: "total-runs", count: 8, limit: 8 });
	const text = [LINE_OF_A_QUESTION_TO_THE_OWNER, budgetQuestionLine("ink-7-builder-8"), limit, origin].join("\n");
	const report = inbox(issue(7, [{ ...question, body: text }]));
	assert.equal(report.complete, false);
	assert.equal(report.items[0]?.waitMs, null);
	assert.equal(report.items[0]?.budget, null);
	assert.doesNotMatch(JSON.stringify(report), /issuecomment/);
});

test("a foreign run-limit marker stays unconfirmed even with a later reply and complete local history", () => {
	const history = Array.from({ length: 8 }, (_, index) => ({
		...question,
		id: index + 1,
		at: 100 + index,
		body: mark(`ink-7-builder-${index + 1}`),
	}));
	const limit = questionLimitLine({ kind: "total-runs", count: 8, limit: 8 });
	const text = [LINE_OF_A_QUESTION_TO_THE_OWNER, budgetQuestionLine("ink-7-builder-8"), limit, origin].join("\n");
	const valid = inbox(issue(7, [...history, { ...question, body: text }]));
	assert.equal(valid.complete, true);
	assert.equal(valid.items[0]?.kind, "total-runs");
	assert.equal(valid.items[0]?.attemptsOnRecord, 8);
	const foreign = { ...question, body: text.replace("ink-7-builder-8", "paper-7-builder-8") };
	for (const later of [[], [reply]]) {
		const report = inbox(issue(7, [...history, foreign, ...later]));
		assert.equal(report.complete, false);
		assert.equal(report.items[0]?.kind, "unconfirmed");
		assert.equal(report.items[0]?.attemptsOnRecord, null);
		assert.equal(report.items[0]?.waitMs, null);
		assert.doesNotMatch(JSON.stringify(report), /issuecomment/);
	}
});

function recorded(
	attempt: number,
	outcome: string,
	role: "reviewer" | "builder" = "reviewer",
	fields: Pick<EndedMark, "publicationFailed" | "commit"> = {},
) {
	const run = `ink-7-${role}-${attempt}`;
	const body = endedMarkLine({
		run,
		machine: "private",
		role,
		state: "ended",
		outcome,
		lastSeen: 10,
		sawUpTo: 10,
		endedAt: 12,
		...fields,
	});
	return { ...question, id: attempt, at: 100 + attempt, body };
}

function asking(run: ReturnType<typeof recorded>) {
	return { ...run, body: `private: ready-fast, PR published\n${LINE_OF_A_QUESTION_TO_THE_OWNER}\n${run.body}` };
}

const ready = asking(recorded(1, "ready", "builder", { publicationFailed: true, commit }));

test("the ready builder attempt belongs to the question, not the last attempt on record", () => {
	const report = inbox(issue(7, [ready, recorded(2, "died")]));
	assert.equal(report.complete, true);
	const item = report.items[0];
	assert.equal(item?.kind, "publication-failed");
	assert.equal(item?.link, "https://github.com/team/ink/issues/7#issuecomment-1");
	assert.equal(item?.attemptsOnRecord, 2);
	assert.deepEqual(item?.readyBuilderHandoff, { outcome: "ready", attempt: 1 });
	assert.equal(item?.questionCommit, commit);
	assert.doesNotMatch(JSON.stringify(report), /private|ready-fast|PR published/);
});

test("a ready-fast question with no valid commit cannot borrow the earlier builder's commit", () => {
	for (const fields of [{}, { commit: "invalid" }]) {
		const later = asking(recorded(2, "ready-fast", "builder", { publicationFailed: true, ...fields }));
		const item = inbox(issue(7, [ready, later])).items[0];
		assert.deepEqual(item?.readyBuilderHandoff, { outcome: "ready-fast", attempt: 2 });
		assert.equal(item?.questionCommit, null);
	}
});

test("neither an earlier ready builder nor the wording of a new question confirms a ready handoff", () => {
	for (const later of [
		recorded(2, "blocked", "builder", { publicationFailed: true }),
		recorded(2, "ready", "reviewer", { publicationFailed: true, commit }),
		recorded(2, "private outcome", "builder", { publicationFailed: true }),
	]) {
		const item = inbox(issue(7, [ready, asking(later)])).items[0];
		assert.equal(item?.kind, "publication-failed");
		assert.equal(item?.readyBuilderHandoff, null);
		assert.equal(item?.questionCommit, null);
		assert.doesNotMatch(JSON.stringify(item), /private|ready-fast|PR published/);
	}
	const ordinary = asking(recorded(2, "ready", "builder"));
	assert.equal(inbox(issue(7, [ready, ordinary])).items[0]?.readyBuilderHandoff, null);
	assert.equal(inbox(issue(7, [ready, question])).items[0]?.readyBuilderHandoff, null);
});

test("an answer suppresses a ready question and ambiguous or changed evidence cannot confirm it", () => {
	assert.deepEqual(inbox(issue(7, [ready, reply])).items, []);
	const tied = inbox(issue(7, [ready, { ...question, at: ready.at }]));
	assert.equal(tied.complete, false);
	assert.equal(tied.items[0]?.readyBuilderHandoff, null);
	assert.equal(tied.items[0]?.questionCommit, null);
	const before = observed({ issues: [issue(7, [ready])] });
	const blocked = asking(recorded(1, "blocked", "builder", { publicationFailed: true, commit }));
	const after = observed({ issues: [issue(7, [blocked])] });
	const changed = confirmedInbox([repository], writer, [before], [after], now);
	assert.equal(changed.complete, false);
	assert.deepEqual(changed.items, []);
});

const builder = recorded(1, "ready", "builder");
const reviewLimit = questionLimitLine({ kind: "reviewer-verdicts", count: 3, limit: 3 });
const verdicts = { ...question, body: [LINE_OF_A_QUESTION_TO_THE_OWNER, reviewLimit, origin].join("\n") };
const totalLimit = questionLimitLine({ kind: "total-runs", count: 3, limit: 3 });
const total = {
	...question,
	body: [LINE_OF_A_QUESTION_TO_THE_OWNER, budgetQuestionLine("ink-7-reviewer-3"), totalLimit, origin].join("\n"),
};

for (const [why, history] of Object.entries({
	"no reviewer handoffs": [builder, verdicts],
	"failed and stopped attempts": [
		builder,
		recorded(2, "died"),
		recorded(3, "stopped"),
		recorded(4, "approve"),
		verdicts,
	],
	"a later verdict": [
		builder,
		recorded(2, "approve"),
		recorded(3, "approve"),
		verdicts,
		{ ...recorded(4, "approve"), at: 35000 },
	],
	"too few counted runs": [builder, recorded(2, "stopped"), recorded(3, "died"), total],
	"a stopped budget run": [builder, recorded(2, "approve"), recorded(3, "stopped"), recorded(4, "died"), total],
})) {
	test(`a budget with ${why} is unconfirmed before considering a reply`, () => {
		for (const later of [[], [reply]]) {
			const report = inbox(issue(7, [...history, ...later]));
			assert.equal(report.complete, false);
			assert.equal(report.items[0]?.kind, "unconfirmed");
			assert.equal(report.items[0]?.budget, null);
			assert.equal(report.items[0]?.waitMs, null);
			assert.doesNotMatch(JSON.stringify(report), /issuecomment/);
		}
	});
}

test("verdicts need reviewer handoffs, deaths count for total runs and change requests are independent", () => {
	const reviews = inbox(
		issue(7, [builder, recorded(2, "approve"), recorded(3, "request-changes"), recorded(4, "approve"), verdicts]),
	);
	assert.equal(reviews.items[0]?.kind, "reviewer-verdicts");
	const runs = inbox(issue(7, [builder, recorded(2, "approve"), recorded(3, "died"), total]));
	assert.equal(runs.items[0]?.kind, "total-runs");
	assert.equal(inbox(issue(7, [builder, question])).items[0]?.kind, "change-requests");
});
