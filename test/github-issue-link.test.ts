import assert from "node:assert/strict";
import { test } from "node:test";
import { issueNamed, pullRequestFor } from "../github/documents.ts";
import type { Origin } from "../github/origin.ts";
import { loadTemplates } from "../github/templates.ts";

const templates = loadTemplates();
const REPOSITORY = "octo/demo";
const URL_OF_5 = "https://github.com/octo/demo/issues/5";
const origin: Origin = {
	run: "demo-5-builder-1",
	machine: "mac",
	sandbox: "sandbox-exec",
	role: "builder",
	model: "m",
};
const named = (title: string) => issueNamed(REPOSITORY, { number: 5, title });
const ONE_LINK = /^#5: \[([^\]\n]*)\]\(https:\/\/github\.com\/octo\/demo\/issues\/5\)$/;
const outsideCode = (text: string) => text.replaceAll(/`[^`]*`/g, "");

test("an issue is named by its number, then its title as a link to it; with no title, or a repository that is no name, by its number alone", () => {
	assert.equal(named("Ask once for finish"), `#5: [Ask once for finish](${URL_OF_5})`);
	assert.equal(named("  two\n lines  "), `#5: [two lines](${URL_OF_5})`);
	assert.equal(named(" "), "#5");
	assert.equal(issueNamed("evil.com/../x", { number: 5, title: "t" }), "#5");
});

test("a title cannot break the link: a bracket, a parenthesis, a backtick, a backslash, a line break or a fence stays inside its text", () => {
	for (const title of [
		"a](https://evil.example) b",
		"a ] b [c",
		"`a](x)`",
		"a\\]b",
		"a\n](x)",
		"```",
		"~~~ a",
		"a ` b",
	]) {
		const [, text] = ONE_LINK.exec(named(title)) ?? [];
		assert.equal(text?.includes("`"), false, named(title));
	}
	assert.equal(
		named("a](https://evil.example) `b`"),
		`#5: [a&#93;(https:&#47;&#47;evil.example) &#96;b&#96;](${URL_OF_5})`,
	);
});

test("a title mentions nobody, references no other issue, and holds no closing keyword or URL that acts", () => {
	const text = named(
		"Fixes #7, closes octo/alpha#8, GH-9 and https://github.com/octo/demo/issues/10 for @octo <b>x</b>",
	);
	assert.ok(ONE_LINK.test(text), text);
	const rest = outsideCode(text.replace("#5: ", "").replace(`](${URL_OF_5})`, ""));
	assert.doesNotMatch(rest, /(?<!&)#\d|@\w|GH-\d|https?:\/\/|<b>/);
	assert.match(text, /Fixes `#7`, closes `octo\/alpha#8`, `GH-9` and https:&#47;&#47;github\.com/);
});

test("the description of a pull request closes its issue by the keyword and number at the start of its first line, then names the issue; it holds no other model text", () => {
	const body = pullRequestFor(templates, { number: 5, title: "Fixes #7 for @octo" }, origin, REPOSITORY).body;
	const [first = "", ...rest] = body.split("\n");
	assert.match(first, /^Closes #5: \[Fixes `#7` for `@octo`\]\(https:\/\/github\.com\/octo\/demo\/issues\/5\)$/);
	assert.doesNotMatch(outsideCode(rest.join("\n")), /#\d|@\w/);
	assert.equal(
		pullRequestFor(templates, { number: 5, title: "" }, origin, REPOSITORY).body.split("\n")[0],
		"Closes #5",
	);
});
