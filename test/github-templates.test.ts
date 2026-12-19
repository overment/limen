import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { commentFor, pullRequestCommentFor, pullRequestFor, renderDocument } from "../github/documents.ts";
import type { BuilderHandoff } from "../github/handoff.ts";
import type { Origin } from "../github/origin.ts";
import { placeholdersIn, readTemplateFiles, render, TEMPLATES_OF_THIS_PACKAGE } from "../github/templates.ts";

const LINE = "Run alpha-1712-builder-1 · studio-1 · OrbStack container · builder · opus-5-5 high";
const origin: Origin = {
	run: "alpha-1712-builder-1",
	machine: "studio-1",
	sandbox: "OrbStack container",
	role: "builder",
	model: "opus-5-5 high",
};
const issue = { number: 1712, title: "Chat keeps the draft" };
const at = { repository: "octo/alpha", commit: "c0ffee1" };
const ready: BuilderHandoff = { role: "builder", outcome: "ready", summary: "The draft is saved for each chat." };

function changedTemplates(files: Readonly<Record<string, string>>) {
	const folder = mkdtempSync(join(tmpdir(), "limen-templates-"));
	cpSync(TEMPLATES_OF_THIS_PACKAGE, folder, { recursive: true });
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(folder, path, ".."), { recursive: true });
		writeFileSync(join(folder, `${path}.md`), text);
	}
	return readTemplateFiles(folder);
}

test("a template has two places: a fact with a dot, which code gives, and the summary of the run", () => {
	const template = "Issue {{issue.number}}: {{ summary }}";
	assert.deepEqual(placeholdersIn(template), ["issue.number", "summary"]);
	assert.equal(render(template, { facts: { "issue.number": "7" }, summary: "Thanks." }), "Issue 7: Thanks.");
});

test("a fact with no value, a fact of two lines and a summary that the document does not have stop the render", () => {
	assert.throws(() => render("{{issue.number}}", { facts: {} }), /The fact "issue\.number" has no value/);
	assert.throws(() => render("{{issue.title}}", { facts: { "issue.title": "a\nb" } }), /The fact "issue\.title"/);
	assert.throws(() => render("{{summary}}", { facts: {} }), /The fact "summary" has no value/);
	assert.throws(() => render("{{> why}} {{why}}", { facts: {} }), /The fact "why" has no value/);
	const templates = changedTemplates({});
	assert.throws(() => renderDocument(templates, "release-notes", { facts: {} }), /No template exists for the document/);
});

test("a changed template changes its document, and the lines that code owns stay", () => {
	const templates = changedTemplates({
		"documents/pull-request": "",
		"documents/pull-request.title": "[{{issue.number}}] {{issue.title}}",
		"documents/pull-request-comment": "## Handoff\n\n{{summary}}",
		"documents/comment.builder.blocked": "The work is stuck.\n\n{{summary}}",
	});
	const pullRequest = pullRequestFor(templates, issue, origin, "octo/alpha");
	assert.equal(pullRequest.title, "[1712] Chat keeps the draft");
	assert.equal(
		pullRequest.body,
		`Closes #1712: [Chat keeps the draft](https://github.com/octo/alpha/issues/1712)\n\n---\n${LINE}`,
	);
	assert.equal(
		pullRequestCommentFor(templates, issue, ready, origin, at),
		`## Handoff\n\nThe draft is saved for each chat.\n\n---\n${LINE}`,
	);
	assert.match(commentFor(templates, { ...ready, outcome: "blocked" }, issue, origin), /^The work is stuck\.\n\nThe /);
});
