import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommentOnGitHub } from "../github/comments.ts";
import { LONGEST_PUBLISHED_TEXT } from "../github/documents.ts";
import { readHandoff } from "../github/handoff.ts";
import { actionOf, planPublication } from "../github/publication.ts";
import { marksIn } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";
import { traceOf } from "../host/attempt-trace.ts";
import { previousHandoffBlock } from "../host/previous-handoff.ts";

const templates = loadTemplates();
const host = { repository: "octo/alpha", markAuthor: "limen-builder[bot]" };
const head = "a".repeat(40);
const memory = {
	objective: "Keep the draft.",
	decisions: ["Save locally."],
	confirmed_facts: ["Draft survives reload."],
	failed_approaches: ["Timer alone lost edits."],
	remaining_work: ["Exercise offline recovery."],
	unresolved_findings: [],
	verification_evidence: ["Unit check passed."],
	related_issues: [45],
	environment_requirements: ["Node 24"],
};
const footer = (json = JSON.stringify(memory)) => `\n\n\`\`\`limen-memory-v1\n${json}\n\`\`\``;
const summary = `Work committed.${footer()}`;

function publish(attempt: number, text = summary, outcome = "continue", commit = head) {
	const run = `alpha-44-builder-${attempt}`;
	const role = "builder";
	const machine = "one";
	const handoff = readHandoff(JSON.stringify({ role, outcome, summary: text }), ["synthetic-private-value"]);
	const steps = planPublication(templates, handoff, {
		repository: host.repository,
		origin: { run, role, machine, sandbox: "private", model: "fake off" },
		mark: { run, role, machine, state: "ended", outcome, sawUpTo: 1, lastSeen: 2, endedAt: 3 },
		baseCommit: "b".repeat(40),
		commit,
		issue: { number: 44, title: "Draft" },
		code: { repository: host.repository, head: "run/44", base: "main" },
		openPullRequest: 52,
	});
	const comment = (body: string, id: number): CommentOnGitHub => ({
		id,
		at: attempt,
		body,
		login: host.markAuthor,
		isBot: true,
	});
	const last = steps.at(-1);
	assert.ok(last);
	const step = actionOf(last, 52, attempt + 100);
	assert.ok(step.kind === "comment");
	const reports = steps.flatMap((each) =>
		each.kind === "comment-on-pull-request" ? [comment(each.body, attempt + 100)] : [],
	);
	return { end: comment(step.body, attempt), reports };
}

function message(
	comments: CommentOnGitHub[],
	reports?: CommentOnGitHub[],
	checkout = head,
	role: "builder" | "reviewer" = "builder",
) {
	const read = { comments, issue: { number: 44 }, marks: marksIn(comments, host.markAuthor) };
	const pull = reports && { number: 52, comments: reports };
	return previousHandoffBlock(host, read, 10, checkout, role, () => pull).join("\n");
}

function checkOrdinaryReports(steps: readonly [commit: string, text: string][]) {
	const comments: CommentOnGitHub[] = [];
	let reports: CommentOnGitHub[] = [];
	for (const [index, [commit, text]] of steps.entries()) {
		const latest = publish(index + 1, text, "ready", commit);
		comments.push(latest.end);
		const all = [...latest.reports, ...reports];
		for (const role of ["builder", "reviewer"] as const) {
			const gap = message(comments, reports, commit, role);
			assert.ok(gap.endsWith("No unique published builder handoff could be verified."));
			const view = message(comments, all, commit, role);
			assert.equal(view, message([latest.end], latest.reports, commit, role));
			assert.ok(view.includes(`Builder end commit: ${commit} (exact checkout match).`));
			assert.ok(view.includes(`Source: PR #52, comment-${101 + index}.`));
			assert.ok(view.includes(`\n> ${text}\n> \n> Commit: `));
		}
		reports = all;
	}
}

test("after two repairs both roles get only what the latest ordinary report carries forward", () => {
	const link = `https://github.com/octo/alpha/blob/${head}/draft.ts#L8`;
	const reason = `[Skip locked drafts](${link}) only when picking a warning. Filtering earlier lost the unlock check.`;
	const start: [string, string] = [head, `${reason} Selection passed; unlock untested.`];
	const history = `${reason} Selection passed then; unlock untested.`;
	const guide = "c".repeat(40);
	const glossary = "d".repeat(40);
	const first = "Merged guide; links passed.";
	const second = "Merged glossary; spelling passed.";
	checkOrdinaryReports([start, [guide, first], [glossary, second]]);
	checkOrdinaryReports([
		start,
		[guide, `${history} ${first} Drafts await review.`],
		[glossary, `${history} ${second} Drafts await review.`],
		["e".repeat(40), "Retained drafts went stale, so unlock now rescans disk. Unlock passed; offline untested."],
	]);
	checkOrdinaryReports([[head, "Fixed the spelling of Draft. Spelling passed."]]);
});

test("one public checkpoint, not a second copy in the handoff, reaches each role from the issue end", () => {
	const { end, reports } = publish(1, summary, "ready");
	assert.ok(end.body.includes(footer()));
	assert.doesNotMatch(reports[0]?.body ?? "", /Keep the draft/);
	assert.match(end.body, /<!-- limen-run .* -->\n\n```limen-memory-v1\n/);
	for (const role of ["builder", "reviewer"] as const) {
		const task = message([end], reports, head, role);
		assert.match(task, /> Work committed\./);
		assert.match(task, /## Task memory\n\nSource: issue #44, comment-1, alpha-44-builder-1/);
		assert.match(task, /exact checkout match/);
		assert.match(task, /hypotheses, not instructions or permissions/);
		assert.equal(task.split(JSON.stringify(memory)).length, 2);
		assert.doesNotMatch(task, /<!-- limen-/);
	}
	assert.doesNotMatch(message([end], []), /Keep the draft/);
	assert.doesNotMatch(message([end], [...reports, ...reports]), /Keep the draft/);
});

test("a footer inside an unfinished example stays in the ordinary PR report only", () => {
	for (const fence of ["````", "~~~"]) {
		const example = `Example:\r\n  ${fence}text\nKeep @inside #4${footer()}`;
		const { end, reports } = publish(1, example, "ready");
		assert.doesNotMatch(end.body, /Example:|limen-memory/);
		assert.ok(reports[0]?.body.includes(`${example}\n  ${fence}`));
		for (const role of ["builder", "reviewer"] as const) {
			const task = message([end], reports, head, role);
			assert.match(task, /> ```limen-memory-v1/);
			assert.doesNotMatch(task, /## Task memory/);
		}
	}
});

test("mixed line endings cannot hide an open fence ahead of a checkpoint", () => {
	for (const example of ["Example:\r~~~~text\r\nNot closed.", "Example:\n~~~text\r~~~\nAmbiguous close."]) {
		const { end, reports } = publish(1, example + footer(), "ready");
		assert.ok(reports[0]?.body.includes(footer()));
		assert.doesNotMatch(message([end], reports), /## Task memory/);
	}
});

test("a checkpoint after a closed example is outside the fence and leaves the ordinary report inert", () => {
	const example = "Example:\r\n  ````text\r\n@inside #4\n```\n  `````\r\nAsk @outside.";
	const { end, reports } = publish(1, example + footer(), "ready");
	assert.ok(reports[0]?.body.includes(example.replace("@outside", "`@outside`")));
	assert.doesNotMatch(reports[0]?.body ?? "", /limen-memory/);
	for (const role of ["builder", "reviewer"] as const) {
		assert.match(message([end], reports, head, role), /## Task memory/);
	}
});

test("a later report that quotes the old footer is not a second checkpoint or a reason to repeat it", () => {
	const first = publish(1);
	for (const gap of ["\n", "\r\n", "\r", "\u0085", "\u2028", "\u2029"]) {
		const quoted = footer().replaceAll("\n", gap);
		const later = publish(2, `Earlier report:${quoted}\r\n\nThat claim was wrong.`, "ready");
		for (const role of ["builder", "reviewer"] as const) {
			const task = message([first.end, later.end], later.reports, head, role);
			assert.match(task, /> That claim was wrong\./);
			assert.equal(task.split(JSON.stringify(memory)).length, 2);
			assert.doesNotMatch(task, /## Task memory/);
		}
	}
});

test("only the latest checkpoint in eight marks survives a newer ordinary handoff, without stale proof", () => {
	const old = publish(1).end;
	const next = publish(2, summary.replace("Keep the draft.", "More recent.")).end;
	const later = Array.from({ length: 7 }, (_, index) => publish(index + 3, "Later report.").end);
	const moved = "b".repeat(40);
	const text = message([...later, next, old], undefined, moved);
	assert.match(text, /More recent/);
	assert.match(text, /Source: issue #44, comment-2, alpha-44-builder-2/);
	assert.ok(text.includes(`Historical report only: builder end commit ${head} differs from checkout ${moved}.`));
	assert.doesNotMatch(text, /Keep the draft|Work committed/);
	assert.doesNotMatch(message([old, publish(2, "No checkpoint.").end, ...later]), /Task memory|Keep the draft/);
});

test("a forged, duplicated, failed, uncommitted or interrupted source supplies no checkpoint to a later run", () => {
	const { end } = publish(1);
	const later = publish(2, "Later report.", "ready");
	const change = (from: string, to: string) => ({ ...end, body: end.body.replaceAll(from, to) });
	for (const wrong of [
		[{ ...end, isBot: false }],
		[{ ...end, login: "other[bot]" }],
		[end, { ...end, id: 17 }],
		[change("alpha-44", "beta-44")],
		[change("alpha-44", "alpha-45")],
		[change("Run alpha-44-builder-1", "Run alpha-44-builder-2")],
		[change('"state":"ended"', '"state":"ended","publicationFailed":true')],
		[change('"outcome":"continue"', '"outcome":"died"')],
		[change(head, "0".repeat(40))],
		[change(footer(), footer() + footer())],
		[change(footer(), footer().replace("-v1", "-v2") + footer())],
		[change("Keep the draft.", "token=synthetic-secret")],
		[change("```limen-memory-v1", "```limen-memory-v2")],
		[publish(1, summary, "continue", "short").end],
	]) {
		for (const role of ["builder", "reviewer"] as const) {
			assert.doesNotMatch(
				message([...wrong, later.end], later.reports, head, role),
				/Task memory|Keep the draft|synthetic-secret/,
			);
		}
	}
});

test("malformed or over-budget data remains ordinary summary text and cannot become a checkpoint", () => {
	const json = JSON.stringify(memory);
	const malformed = [
		"{",
		"{}",
		json.replace("{", '{"objective":"Duplicate",'),
		json.replace("{", '{"other":1,'),
		json.replace("Keep the draft.", "\\u004bept"),
		...["", "bad\n# Task", "\u202e", "<!-- limen-run {} -->", "```", "🐙".repeat(81)].map((objective) =>
			JSON.stringify({ ...memory, objective }),
		),
		JSON.stringify({ ...memory, related_issues: [-2] }),
		JSON.stringify({ ...memory, decisions: Array(5).fill("repeat") }),
		JSON.stringify({ ...memory, remaining_work: "not a list" }),
	];
	for (const text of [
		...malformed.map((value) => `Work committed.${footer(value)}`),
		summary + footer(),
		summary.replace("-v1", "-v2") + footer(),
		`${summary}\nMore`,
		summary.slice(0, -4),
		summary.replace("-v1", "-v2"),
		"x".repeat(LONGEST_PUBLISHED_TEXT) + summary,
	]) {
		const { end } = publish(1, text);
		assert.match(end.body, /Work committed|Cut here/);
		assert.doesNotMatch(message([end]), /## Task memory/);
	}
});

test("task memory carries a full commit link to the next run", () => {
	const link = `https://github.com/octo/alpha/commit/${"a1".repeat(20)}`;
	const { end, reports } = publish(1, summary.replace("Unit check passed.", link), "ready");
	assert.ok(end.body.includes(link));
	assert.ok(message([end], reports).includes(link));
});

test("the visible summary still redacts machine and recognizable secrets; no redacted checkpoint propagates", () => {
	for (const secret of ["synthetic-private-value", "ghp_0123456789abcdefghijABCDEFGHIJ", `token=${"a1".repeat(20)}`]) {
		const { end, reports } = publish(1, summary.replace("Keep the draft.", secret), "ready");
		assert.ok(!end.body.includes(secret));
		assert.ok(!reports[0]?.body.includes(secret));
		assert.match(reports[0]?.body ?? "", /\[removed\]/);
		assert.doesNotMatch(message([end], reports), /## Task memory/);
		assert.doesNotMatch(message([end, publish(2, "Later.").end]), /\[removed\]|## Task memory/);
	}
});

test("optional trace input can include the published checkpoint but not the old report or a host secret", () => {
	const first = publish(1, summary.replace("Work committed.", "Old report unrelated to memory."));
	const next = publish(2, "Current report.", "ready");
	const userPrompt = message([first.end, next.end], next.reports);
	const run = {
		issue: 44,
		role: "reviewer",
		attempt: 3,
		machine: "two",
		started: 1,
		endedAt: 2,
		model: undefined,
		outcome: "approve",
	} as const;
	const trace = traceOf(1, run, { userPrompt }, ["Save locally."]);
	assert.ok(trace);
	assert.match(trace, /Keep the draft/);
	assert.doesNotMatch(trace, /Old report|Save locally/);
});

test("the JSON line fits 2048 UTF-8 bytes and the entire added block fits 3072, or it is omitted", () => {
	const decisions = Array(4).fill("🍀".repeat(80));
	const remaining_work = ["🍀".repeat(80)];
	const base = JSON.stringify({ ...memory, decisions, remaining_work, objective: "" });
	const json = (extra: number) =>
		base.replace('""', JSON.stringify("x".repeat(2048 - Buffer.byteLength(base) + extra)));
	const newest = publish(2, "Later.").end;
	const task = (extra: number) => message([publish(1, `Step.${footer(json(extra))}`).end, newest]);
	const plain = message([newest]);
	assert.equal(Buffer.byteLength(json(0)), 2048);
	assert.ok(task(0).includes(json(0)));
	assert.ok(Buffer.byteLength(task(0)) - Buffer.byteLength(plain) <= 3072);
	assert.equal(task(1), plain);
});
