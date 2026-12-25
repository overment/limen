import assert from "node:assert/strict";
import { test } from "node:test";
import { ghCommandFor } from "../github/gh.ts";
import { type BuilderHandoff, type Handoff, readHandoff } from "../github/handoff.ts";
import { publishedKnowledge } from "../github/knowledge-record.ts";
import type { Origin } from "../github/origin.ts";
import { originOfDocument } from "../github/origin.ts";
import { actionOf, endsWithAQuestionToTheOwner, type FinishedRun, planPublication } from "../github/publication.ts";
import { runMarkOf } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";

const templates = loadTemplates();
const opened = "Pull request [#34](https://github.com/octo/alpha/pull/34) is open for this issue.";

const LINE = "Run alpha-1712-builder-1 · studio-1 · OrbStack container · builder · opus-5-5 high";
const origin: Origin = {
	run: "alpha-1712-builder-1",
	machine: "studio-1",
	sandbox: "OrbStack container",
	role: "builder",
	model: "opus-5-5 high",
};
const run: FinishedRun = {
	repository: "octo/alpha",
	issue: { number: 1712, title: "Chat keeps the draft" },
	origin,
	code: { repository: "octo/alpha", head: "run/1712", base: "main" },
	baseCommit: "a".repeat(40),
	commit: "c0ffee1",
	mark: {
		run: "alpha-1712-builder-1",
		role: "builder",
		machine: "studio-1",
		state: "ended",
		outcome: "ready",
		sawUpTo: 5,
		lastSeen: 6,
		endedAt: 7,
	},
};
const MARK = `<!-- limen-run ${JSON.stringify(run.mark)} -->`;
const ready: BuilderHandoff = {
	role: "builder",
	outcome: "ready",
	summary: "The draft is saved for each chat.\n\nTry it on Windows.\n\n- `pnpm check` → pass",
};
const runOf = (role: Origin["role"]): FinishedRun => ({ ...run, origin: { ...origin, role } });
const bodiesOf = (handoff: Handoff, finished: FinishedRun) =>
	planPublication(templates, handoff, finished).flatMap((step) => {
		const action = actionOf(step, 34);
		return "body" in action ? [action.body] : [];
	});

test("a ready builder opens a pull request, puts its handoff in a comment on it and comments on the issue; the comment on the issue is the last step and holds the ended mark of the run as a hidden line above the origin, and no other document holds it", () => {
	const [pullRequest, handoff, comment, ...more] = planPublication(templates, ready, run);
	assert.deepEqual(more, []);
	assert.deepEqual(pullRequest, {
		kind: "open-pull-request",
		actor: "builder",
		branch: run.code,
		title: "Chat keeps the draft",
		body: [
			"Closes #1712: [Chat keeps the draft](https://github.com/octo/alpha/issues/1712)",
			"The result and what to check before you merge are in the comments below.",
			`---\n${LINE}`,
		].join("\n\n"),
	});
	assert.ok(handoff?.kind === "comment-on-pull-request");
	assert.deepEqual([handoff.actor, handoff.head], ["builder", "run/1712"]);
	assert.equal(handoff.body, `${ready.summary}\n\nCommit: unconfirmed\n\n---\n${LINE}`);
	assert.ok(comment?.kind === "comment-that-names-the-pull-request");
	assert.deepEqual([comment.actor, comment.issue], ["builder", 1712]);
	assert.equal(runMarkOf(pullRequest.body) ?? runMarkOf(handoff.body), undefined);
	assert.deepEqual(runMarkOf(comment.bodyFor(34)), run.mark);
	const after = `\n\n${MARK}\n\n---\n${LINE}`;
	const link = "[Builder handoff](https://github.com/octo/alpha/pull/34#issuecomment-45)";
	assert.equal(comment.bodyFor(34, 45), `${opened} ${link}${after}`);
	assert.equal(
		comment.bodyFor(undefined),
		`A pull request is open for this issue. See the builder handoff in its comments.${after}`,
	);
});

test("a builder that ends ready-fast publishes the same documents as one that ends ready: the pull request, the handoff on it, and the comment on the issue, which says that the run ended ready-fast", () => {
	const kindsOf = (handoff: Handoff) => planPublication(templates, handoff, run).map((action) => action.kind);
	assert.deepEqual(kindsOf({ ...ready, outcome: "ready-fast" }), kindsOf(ready));
	const [, , comment] = bodiesOf({ ...ready, outcome: "ready-fast" }, run);
	assert.ok(comment?.startsWith(`${opened} The run ended **ready-fast**: `));
});

test("a blocked builder and a builder with nothing to change open no pull request and ask for the owner", () => {
	for (const outcome of ["blocked", "nothing-to-do"] as const) {
		const plan = planPublication(templates, { ...ready, outcome }, run);
		assert.deepEqual(
			plan.map((action) => action.kind),
			["comment"],
		);
	}
	assert.match(
		bodiesOf({ ...ready, outcome: "blocked" }, run)[0] ?? "",
		/^The draft is saved for each chat\.\n\n[\s\S]*\n\n> \[!IMPORTANT\]\n> The run ended \*\*blocked\*\*\. /,
	);
	assert.match(
		bodiesOf({ ...ready, outcome: "nothing-to-do" }, run)[0] ?? "",
		/\n\n> \[!IMPORTANT\]\n> The run ended with \*\*nothing to change\*\*\. /,
	);
	assert.deepEqual(runMarkOf(bodiesOf({ ...ready, outcome: "blocked" }, run)[0] ?? ""), run.mark);
});

test("a builder that ends continue opens no pull request and asks nobody: its one document is the comment on the issue, with the summary, the note that the next run goes on, and the ended mark; a question to the owner that the run holds is not written, also when a pull request is open", () => {
	const goesOn = { ...ready, outcome: "continue" } as const;
	const question = ["@octo: this issue waits for you.", "<!-- limen-owner-needed -->"];
	for (const finished of [run, { ...run, openPullRequest: 34, questionToTheOwner: question }]) {
		const plan = planPublication(templates, goesOn, finished);
		assert.deepEqual(
			plan.map((action) => action.kind),
			["comment"],
		);
		const [comment = ""] = bodiesOf(goesOn, finished);
		assert.ok(comment.startsWith(`${ready.summary}\n\n> [!NOTE]\n> The run ended **continue**: `), comment);
		assert.ok(comment.endsWith(`\n\n${MARK}\n\n---\n${LINE}`), comment);
		assert.doesNotMatch(comment, /limen-owner-needed|@octo|[Pp]ull request/);
	}
	assert.equal(endsWithAQuestionToTheOwner(goesOn), false);
});

test("a reviewer posts a review as the reviewer App, on the pull request under review, and then one comment on the issue as the builder App, which holds the ended mark of the run", () => {
	const review = {
		role: "reviewer",
		verdict: "request-changes",
		summary: "The draft is lost on a switch.\n\n- `src/chat.rs:10` drops the draft; a switch in the test loses it",
	} as const;
	const reviewed = { pullRequest: 1731, commit: "c0ffee0".padEnd(40, "1") };
	const [posted, ended, ...more] = planPublication(templates, review, { ...runOf("reviewer"), review: reviewed });
	assert.deepEqual(more, []);
	assert.deepEqual(ended, {
		kind: "comment",
		actor: "builder",
		issue: 1712,
		body: [
			"**Changes requested** on pull request [#1731](https://github.com/octo/alpha/pull/1731). See the review there.",
			MARK,
			"---\nRun alpha-1712-builder-1 · studio-1 · OrbStack container · reviewer · opus-5-5 high",
		].join("\n\n"),
	});
	assert.deepEqual(posted, {
		kind: "review",
		actor: "reviewer",
		pullRequest: 1731,
		commit: reviewed.commit,
		event: "request-changes",
		body: [
			"The draft is lost on a switch.",
			"- `src/chat.rs:10` drops the draft; a switch in the test loses it",
			`Commit: [\`c0ffee0\`](https://github.com/octo/alpha/commit/${reviewed.commit})`,
			"---\nRun alpha-1712-builder-1 · studio-1 · OrbStack container · reviewer · opus-5-5 high",
		].join("\n\n"),
	});
	assert.throws(() => planPublication(templates, review, runOf("reviewer")), /names no pull request under review/);
});

test("a verified preview names the reviewed commit and source only on the ending issue comment", () => {
	const review = { pullRequest: 1731, commit: "c0ffee0".padEnd(40, "1") };
	const preview = {
		url: "https://1234abcd-demo.testaccount.workers.dev",
		source: "https://github.com/octo/alpha/pull/1731#issuecomment-567",
	};
	const finished = { ...runOf("reviewer"), review };
	for (const verdict of ["approve", "request-changes"] as const) {
		const handoff = { role: "reviewer", verdict, summary: "Review notes" } as const;
		const [posted, ended] = planPublication(templates, handoff, { ...finished, preview });
		const [originalReview, originalEnd] = planPublication(templates, handoff, finished);
		assert.deepEqual(posted, originalReview);
		assert.ok(ended?.kind === "comment" && originalEnd?.kind === "comment");
		const commit = `[\`c0ffee0\`](https://github.com/octo/alpha/commit/${review.commit})`;
		const line = `Preview for ${commit}: <${preview.url}> · [Cloudflare comment](${preview.source})`;
		assert.equal(ended.body, originalEnd.body.replace(MARK, `${line}\n\n${MARK}`));
	}
});

test("the close of an issue as completed is one command", () => {
	assert.deepEqual(ghCommandFor({ kind: "close-as-completed", actor: "builder", issue: 1712 }, "octo/alpha").argv, [
		"issue",
		"close",
		"1712",
		"--repo",
		"octo/alpha",
		"--reason",
		"completed",
	]);
});

test("each document that a run writes ends with its origin line", () => {
	const bodies = [
		...bodiesOf(ready, run),
		...bodiesOf({ ...ready, outcome: "blocked" }, run),
		...bodiesOf(
			{ role: "reviewer", verdict: "approve", summary: "r" },
			{ ...runOf("reviewer"), review: { pullRequest: 1, commit: "c0ffee0" } },
		),
	];
	assert.equal(bodies.length, 6);
	for (const body of bodies) {
		assert.ok(originOfDocument(body), body);
	}
});

test("model text reaches a comment, inert, and never a pull request description, where a closing keyword would close an issue at the merge", () => {
	const loud = { ...ready, summary: "fixes #5, thanks @octo" };
	const [description, handoffComment, issueComment] = bodiesOf(loud, run);
	assert.equal(
		description,
		`Closes #1712: [Chat keeps the draft](https://github.com/octo/alpha/issues/1712)\n\nThe result and what to check before you merge are in the comments below.\n\n---\n${LINE}`,
	);
	assert.match(handoffComment ?? "", /^fixes `#5`, thanks `@octo`\n/);
	assert.doesNotMatch(issueComment ?? "", /fixes|#5|@octo/);
});

test("a secret in the summary of finish is removed before the publication: no command of gh holds it, for a builder and for a reviewer", () => {
	const secret = "ghp_0123456789abcdefghijABCDEFGHIJ";
	const summary = `It works with GITHUB_TOKEN=${secret} and with https://octo:hunter2hunter2@example.com/x.`;
	const written = { role: "builder", outcome: "ready", summary };
	const review = { role: "reviewer", outcome: "ready", verdict: "approve", summary };
	const reviewed = { ...runOf("reviewer"), review: { pullRequest: 1731, commit: "c0ffee0" } };
	const steps = [
		...planPublication(templates, readHandoff(JSON.stringify(written)), run),
		...planPublication(templates, { ...ready, summary }, run),
		...planPublication(templates, readHandoff(JSON.stringify(review)), reviewed),
		...planPublication(templates, { role: "reviewer", verdict: "approve", summary }, reviewed),
	];
	const commands = steps.map((step) => ghCommandFor(actionOf(step, 34), "octo/alpha"));
	assert.equal(commands.length, 10);
	const withTheSummary = commands.filter((command) => command.stdin?.includes("It works with"));
	assert.equal(withTheSummary.length, 4, "only the PR handoffs and reviews hold the summary");
	for (const command of commands) {
		const sent = [...command.argv, command.stdin ?? ""].join("\n");
		assert.doesNotMatch(sent, /ghp_|hunter2/, sent);
	}
	for (const command of withTheSummary) {
		assert.match(command.stdin ?? "", /GITHUB_TOKEN=\[removed\] and with https:\/\/octo:\[removed\]/);
	}
	assert.equal(
		readHandoff(JSON.stringify({ ...written, summary: "key-of-this-machine-1" }), ["key-of-this-machine-1"]).summary,
		"[removed]",
	);
});

test("a lesson in plain text is published as untrusted free text, with no secret in it and inert, for a builder and for a reviewer", () => {
	const known = 'quote"of\\this-machine';
	const aws = ["AKIA", "0123456789ABCDEF"].join("");
	const lesson = `Drafts: thanks @octo, fixes #5 <!-- limen-owner-needed -->\nEvidence: password=${"hunter2".repeat(2)} ${known}`;
	const safe =
		"Drafts: thanks `@octo`, fixes `#5` &lt;!-- limen-owner-needed -->\nEvidence: password=[removed] [removed]";
	const inAnObject = { lesson, log: `first\n${aws}` };
	const cases = [
		[lesson, safe],
		[inAnObject, `lesson: ${safe}\nlog: first\n[removed]`],
		[JSON.stringify(inAnObject), `lesson: ${safe}\nlog: first\n[removed]`],
	] as const;
	const commit = "b".repeat(40);
	const reviewer = { ...runOf("reviewer"), review: { pullRequest: 34, commit } };
	const mark = { ...run.mark, run: "alpha-1712-reviewer-1", role: "reviewer", outcome: "approve" } as const;
	const ends = [
		[
			{ role: "builder", outcome: "ready" },
			{ ...run, commit },
		],
		[
			{ role: "reviewer", outcome: "ready", verdict: "approve" },
			{ ...reviewer, mark, origin: { ...reviewer.origin, run: mark.run } },
		],
	] as const;
	for (const [given, published] of cases) {
		for (const [end, finished] of ends) {
			const raw = JSON.stringify({ ...end, summary: "It works.", proposal: given });
			const commands = planPublication(templates, readHandoff(raw, [known]), finished).map((step) =>
				ghCommandFor(actionOf(step, 34), "octo/alpha"),
			);
			for (const { stdin } of commands) {
				assert.doesNotMatch(stdin ?? "", /@octo|limen-owner-needed|hunter2|AKIA|of.this-machine/);
			}
			const body = bodiesOf(readHandoff(raw, [known]), finished).at(-1) ?? "";
			const comment = { body, login: "builder[bot]", at: 1, id: 2, isBot: true };
			const source = { repository: "octo/alpha", issue: 1712, markAuthor: "builder[bot]" };
			assert.deepEqual(publishedKnowledge(comment, source)?.untrustedProposal, { freeText: published });
		}
	}
});

test("a handoff from another role than the run stops the publication", () => {
	assert.throws(
		() => planPublication(templates, ready, runOf("reviewer")),
		/The handoff is from a builder, but the run is a reviewer run/,
	);
});

test("a long issue title is cut at a word boundary in the pull request title", () => {
	const [pullRequest] = planPublication(templates, ready, {
		...run,
		issue: { number: 1712, title: `Chat ${"keeps ".repeat(40)}the draft` },
	});
	const title = pullRequest?.kind === "open-pull-request" ? pullRequest.title : "";
	assert.ok(title.length <= 90, title);
	assert.ok(title.endsWith("keeps…"), title);
});
