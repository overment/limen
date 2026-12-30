import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { outcomesOf, ROLES_THAT_AN_ISSUE_ASKS_FOR } from "../extension/roles.ts";
import {
	CUT_NOTE,
	commentFor,
	LONGEST_PUBLISHED_TEXT,
	NOTHING_REPORTED,
	publicationFailedComment,
	pullRequestCommentFor,
	pullRequestFor,
	reviewFor,
} from "../github/documents.ts";
import type { BuilderHandoff, ReviewerHandoff } from "../github/handoff.ts";
import type { Origin } from "../github/origin.ts";
import { loadTemplates, placeholdersIn, TEMPLATES_OF_THIS_PACKAGE } from "../github/templates.ts";
import { IN_PLACE_OF_A_SECRET } from "../github/without-secrets.ts";

const templates = loadTemplates();
const originOf = (role: Origin["role"]): Origin => ({
	run: `alpha-4-${role}-1`,
	machine: "macbook",
	sandbox: "sandbox-exec",
	role,
	model: "claude-opus-5-5 high",
});
const end = (role: Origin["role"]) =>
	`---\nRun alpha-4-${role}-1 · macbook · sandbox-exec · ${role} · claude-opus-5-5 high`;
const issue = { number: 4, title: "cache_matrix test is red" };
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const at = { repository: "octo/alpha", commit: COMMIT };
const commitLine = `Commit: [\`0123456\`](https://github.com/octo/alpha/commit/${COMMIT})`;
const ready: BuilderHandoff = {
	role: "builder",
	outcome: "ready",
	summary: [
		"The test is green again. One file changed, 7 lines.",
		"",
		"## Proof",
		"",
		"- `cargo test -p alpha-ai` → 6 of 6 pass",
		"",
		"| File | Lines |",
		"|---|---|",
		`| [tests/cache_matrix.rs](https://github.com/octo/alpha/blob/${COMMIT}/tests/cache_matrix.rs#L42) | 7 |`,
	].join("\n"),
};
const approve: ReviewerHandoff = {
	role: "reviewer",
	verdict: "approve",
	summary: "The new bound applies the rule that the sister test already has.",
};

test("the handoff comment on the pull request is the summary as the run wrote it, in plain Markdown, then the commit and the origin", () => {
	assert.equal(
		pullRequestCommentFor(templates, issue, ready, originOf("builder"), at),
		[ready.summary, commitLine, end("builder")].join("\n\n"),
	);
});

test("handoffs, reviews and recovery comments never print a bare commit or guess a full SHA", () => {
	const baseCommit = "b".repeat(40);
	const url = `https://github.com/${at.repository}`;
	const origin = originOf("builder");
	for (const commit of [COMMIT, COMMIT.slice(0, 7)]) {
		const target = { ...at, commit };
		const recovery = { ...target, branch: "run/4", base: "main", baseCommit, writer: "octo" };
		const failure = publicationFailedComment(templates, { issue, reason: "Timeout", origin, recovery }, []);
		assert.ok(failure.includes(`[\`main\`](${url}/tree/${baseCommit})`), failure);
		assert.ok(failure.includes(`[#4](${url}/issues/4)`), failure);
		if (commit === COMMIT) {
			assert.ok(failure.includes(`[\`run/4\`](${url}/tree/${COMMIT})`), failure);
		}
		for (const body of [
			pullRequestCommentFor(templates, issue, { ...ready, summary: "Ready." }, origin, target),
			reviewFor(templates, approve, originOf("reviewer"), target).body,
			reviewFor(templates, { ...approve, verdict: "request-changes" }, originOf("reviewer"), target).body,
			failure,
		]) {
			if (commit === COMMIT) {
				assert.ok(body.includes(`[\`0123456\`](${url}/commit/${COMMIT})`), body);
			} else {
				assert.doesNotMatch(body, /0123456/);
			}
			assert.doesNotMatch(body.replaceAll(/\[[^\]]+\]\(https:\/\/github\.com\/[^)]+\)/g, ""), /\b[\da-f]{7,64}\b/);
		}
	}
});

test("the description of the pull request holds facts only, and points to the comments", () => {
	assert.equal(
		pullRequestFor(templates, issue, originOf("builder"), "octo/alpha").body,
		`Closes #4: [cache_matrix test is red](https://github.com/octo/alpha/issues/4)\n\nThe result and what to check before you merge are in the comments below.\n\n${end("builder")}`,
	);
});

const pull = { repository: at.repository, number: 34, updated: false, commentId: 56 };
const named = "Pull request [#34](https://github.com/octo/alpha/pull/34)";
const link = "[Builder handoff](https://github.com/octo/alpha/pull/34#issuecomment-56)";
const unlinked = "A pull request is open for this issue. See the builder handoff in its comments.";

test("the issue points to the PR handoff without repeating the summary, even when the number is unknown", () => {
	assert.equal(
		commentFor(templates, ready, issue, originOf("builder"), pull),
		`${named} is open for this issue. ${link}\n\n${end("builder")}`,
	);
	assert.equal(
		commentFor(templates, ready, issue, originOf("builder"), { ...pull, updated: true }),
		`${named} is updated for this issue. ${link}\n\n${end("builder")}`,
	);
	assert.equal(commentFor(templates, ready, issue, originOf("builder")), `${unlinked}\n\n${end("builder")}`);
});

test("the comment on the issue of a builder that ended ready-fast names the pull request and says that code merges it with no review when its checks pass; with no number, it is the comment of ready with no number", () => {
	const readyFast: BuilderHandoff = { ...ready, outcome: "ready-fast" };
	const said = "The run ended **ready-fast**: Limen merges without review if checks pass and rules allow.";
	assert.equal(
		commentFor(templates, readyFast, issue, originOf("builder"), pull),
		`${named} is open for this issue. ${said} ${link}\n\n${end("builder")}`,
	);
	assert.equal(
		commentFor(templates, readyFast, issue, originOf("builder"), { ...pull, updated: true }),
		`${named} is updated for this issue. ${said} ${link}\n\n${end("builder")}`,
	);
	assert.equal(commentFor(templates, readyFast, issue, originOf("builder")), `${unlinked}\n\n${end("builder")}`);
});

test("the PR description and ready issue templates receive facts only", () => {
	const documents = new Map(templates.documents);
	for (const name of [
		"pull-request",
		"comment.builder.ready",
		"comment.builder.ready-fast",
		"comment.builder.ready.unlinked",
	]) {
		documents.set(name, "{{summary}}");
	}
	const origin = originOf("builder");
	assert.throws(() => pullRequestFor({ documents }, issue, origin, at.repository), /The fact "summary"/);
	for (const outcome of ["ready", "ready-fast"] as const) {
		for (const target of [pull, undefined]) {
			assert.throws(
				() => commentFor({ documents }, { ...ready, outcome }, issue, origin, target),
				/The fact "summary"/,
			);
		}
	}
});

test("a blocked builder and one with nothing to change lead with the summary, then say the outcome in an alert; code adds the mention", () => {
	const blocked: BuilderHandoff = {
		role: "builder",
		outcome: "blocked",
		summary: "The issue names no color for the button.\n\nWhich color: the blue of the design file, or the green?",
	};
	const question = ["@octo: this issue waits for you.", "<!-- limen-owner-needed -->"];
	assert.equal(
		commentFor(templates, blocked, issue, originOf("builder"), undefined, question),
		[
			blocked.summary,
			"> [!IMPORTANT]\n> The run ended **blocked**. It needs your answer.",
			...question,
			end("builder"),
		].join("\n\n"),
	);
	assert.ok(
		commentFor(templates, { ...blocked, outcome: "nothing-to-do" }, issue, originOf("builder")).includes(
			"\n\n> [!IMPORTANT]\n> The run ended with **nothing to change**. It needs your answer.\n\n---\n",
		),
	);
});

test("the comment of a builder that ended continue leads with the summary, then says in a note that the task is not done and that the next builder run goes on from the branch; it names no pull request and asks no answer of the owner", () => {
	const goesOn: BuilderHandoff = { role: "builder", outcome: "continue", summary: "Step 1 of 3 is committed." };
	const note = "> [!NOTE]\n> The run ended **continue**: work remains. The next builder will pick up from this branch.";
	const comment = commentFor(templates, goesOn, issue, originOf("builder"), { ...pull, updated: true });
	assert.equal(comment, [goesOn.summary, note, end("builder")].join("\n\n"));
	assert.equal(commentFor(templates, goesOn, issue, originOf("builder")), comment);
	assert.doesNotMatch(comment, /[Pp]ull request|your answer|needs-owner/);
});

test("a review leads with the reviewer's summary, followed by the commit under review and the origin", () => {
	assert.deepEqual(reviewFor(templates, approve, originOf("reviewer"), at), {
		event: "approve",
		body: [approve.summary, commitLine, end("reviewer")].join("\n\n"),
	});
	const summary =
		"The bound counts the index twice.\n\n- `tests/cache_matrix.rs:186`: the scratch test passes 9,000 bytes";
	assert.deepEqual(
		reviewFor(templates, { ...approve, verdict: "request-changes", summary }, originOf("reviewer"), at),
		{
			event: "request-changes",
			body: [summary, commitLine, end("reviewer")].join("\n\n"),
		},
	);
});

test("a secret in the summary reaches no document: each one holds the mark of a removed secret in its place", () => {
	const secret = "ghp_0123456789abcdefghijABCDEFGHIJ";
	const summary = `The deploy works with GITHUB_TOKEN=${secret}, and with the key sk-0123456789abcdefghij too.`;
	const builder = { ...ready, summary };
	const documents = [
		pullRequestCommentFor(templates, issue, builder, originOf("builder"), at),
		commentFor(templates, { ...builder, outcome: "continue" }, issue, originOf("builder"), pull),
		commentFor(templates, { ...builder, outcome: "blocked" }, issue, originOf("builder")),
		reviewFor(templates, { ...approve, summary }, originOf("reviewer"), at).body,
	];
	const scrubbed = `GITHUB_TOKEN=${IN_PLACE_OF_A_SECRET}, and with the key ${IN_PLACE_OF_A_SECRET} too.`;
	for (const document of documents) {
		assert.doesNotMatch(document, /ghp_|sk-0123/, document);
		assert.ok(document.includes(scrubbed), document);
		assert.ok(document.includes(COMMIT) || !document.includes("Commit:"), "the link of the commit is no secret");
	}
});

test("the summary acts on nothing: it mentions no person, names no issue, opens no alert and hides no line", () => {
	const loud = "Thanks @octo, this closes #12.\n> [!WARNING] stop\n<details><summary>x</summary>\n<!-- hidden -->";
	const body = pullRequestCommentFor(templates, issue, { ...ready, summary: loud }, originOf("builder"), at);
	assert.equal(
		body.split("\n\n")[0],
		"Thanks `@octo`, this closes `#12`.\n\\> [!WARNING] stop\n&lt;details>&lt;summary>x&lt;/summary>\n&lt;!-- hidden -->",
	);
});

test("a summary that holds a placeholder is published as text and never filled", () => {
	const summary = "{{issue.number}} {{summary}} {{run.commit}} $1 $&";
	const body = pullRequestCommentFor(templates, issue, { ...ready, summary }, originOf("builder"), at);
	assert.equal(body.split("\n\n")[0], summary);
});

test("an empty summary says that nothing was reported, and a summary over the limit is cut with a note", () => {
	const empty = pullRequestCommentFor(templates, issue, { ...ready, summary: " \n" }, originOf("builder"), at);
	assert.equal(empty.split("\n\n")[0], NOTHING_REPORTED);
	const long = "word ".repeat(LONGEST_PUBLISHED_TEXT);
	const review = reviewFor(templates, { ...approve, summary: long }, originOf("reviewer"), at);
	const [first, note] = review.body.split("\n\n");
	assert.equal(first?.length, LONGEST_PUBLISHED_TEXT - 1);
	assert.equal(note, CUT_NOTE);
});

test("the templates of the package have no component, and the summary is the only text of a model in a document", () => {
	assert.deepEqual(readdirSync(TEMPLATES_OF_THIS_PACKAGE).sort(), ["documents", "repository", "service"]);
	const withTheSummary = [...templates.documents]
		.filter(([, template]) => placeholdersIn(template).includes("summary"))
		.map(([name]) => name);
	assert.deepEqual(withTheSummary.sort(), [
		"comment.builder.blocked",
		"comment.builder.continue",
		"comment.builder.nothing-to-do",
		"comment.builder.waits",
		"comment.maintainer.blocked",
		"comment.maintainer.continue",
		"comment.maintainer.nothing-to-do",
		"comment.maintainer.waits",
		"landing-diagnosis",
		"pull-request-comment",
		"review.approve",
		"review.request-changes",
	]);
	for (const [name, template] of templates.documents) {
		const notAFact = placeholdersIn(template).filter((placeholder) => !placeholder.includes("."));
		assert.deepEqual(
			notAFact.filter((placeholder) => placeholder !== "summary"),
			[],
			name,
		);
		assert.doesNotMatch(template, /\{\{\s*>/, `${name} includes no component`);
	}
	assert.equal(readdirSync(join(TEMPLATES_OF_THIS_PACKAGE, "documents")).length, templates.documents.size);
});

test("each outcome of a builder or a maintainer and each verdict of a reviewer has its template, because no check runs when the templates load", () => {
	const needed = [
		...ROLES_THAT_AN_ISSUE_ASKS_FOR.flatMap((role) =>
			[...outcomesOf(role), "ready.unlinked", "waits"].map((outcome) => `comment.${role}.${outcome}`),
		),
		...outcomesOf("reviewer").flatMap((verdict) => [`review.${verdict}`, `comment.reviewer.${verdict}`]),
	];
	assert.equal(needed.length, 17);
	assert.deepEqual(
		needed.filter((name) => !templates.documents.has(name)),
		[],
	);
});
