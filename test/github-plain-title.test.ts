import assert from "node:assert/strict";
import { test } from "node:test";
import { commitNamed, pullRequestFor, shortTitle, titleThatActsOnNothing } from "../github/documents.ts";
import { loadTemplates } from "../github/templates.ts";

const JOINER = "\u2060";

test("a title that goes into the title of a pull request, and so into the squash commit, cannot close, reference or mention: a word joiner follows each # and @ and the dash of GH-", () => {
	assert.equal(
		titleThatActsOnNothing("Fixes #1 and closes octo/app#22"),
		`Fixes #${JOINER}1 and closes octo/app#${JOINER}22`,
	);
	assert.equal(titleThatActsOnNothing("Ask @rose and GH-7"), `Ask @${JOINER}rose and GH-${JOINER}7`);
	assert.equal(titleThatActsOnNothing("A plain title: C# and a # alone"), "A plain title: C# and a # alone");
});

test("the title of a pull request uses the issue title alone, and acts on nothing", () => {
	const origin = {
		run: "app-12-builder-1",
		machine: "studio",
		sandbox: "none",
		role: "builder",
		model: "m high",
	} as const;
	const text = pullRequestFor(loadTemplates(), { number: 12, title: "Fixes #1: the draft" }, origin, "octo/app");
	assert.equal(text.title, `Fixes #${JOINER}1: the draft`);
});

test("long titles truncate at a word boundary without leaving trailing separators, and commitNamed links full hashes", () => {
	const long =
		"A conversation's preview never shows a hidden helper's words in conversation search or the History list";
	const cut = shortTitle(long, 90);
	assert.equal(cut, "A conversation's preview never shows a hidden helper's words in conversation search or…");
	assert.ok(cut.length <= 90);
	assert.equal(shortTitle("OneWord".repeat(20), 20), `${"OneWord".repeat(20).slice(0, 19)}…`);
	assert.equal(shortTitle("Alpha, beta: gamma delta", 14), "Alpha, beta…");
	const full = "fedcba9876543210fedcba9876543210fedcba98";
	assert.equal(commitNamed("octo/demo", full), `[\`fedcba9\`](https://github.com/octo/demo/commit/${full})`);
	assert.equal(commitNamed("octo/demo", "c0ffee0"), "unconfirmed");
	assert.equal(commitNamed("octo/demo", undefined), "");
});
