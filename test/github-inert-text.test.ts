import assert from "node:assert/strict";
import { test } from "node:test";
import { inertText } from "../github/inert-text.ts";

test("a mention and a reference to an issue become code, so that an issue body notifies nobody and links no issue", () => {
	assert.equal(
		inertText("Closes #1 and fixes octo/alpha#22, see GH-7. Ask @someone and @org/team."),
		"Closes `#1` and fixes `octo/alpha#22`, see `GH-7`. Ask `@someone` and `@org/team`.",
	);
	assert.equal(inertText("@limen start"), "`@limen` start");
});

test("code, an address, a language name and an entity stay as they are", () => {
	const kept = [
		"mail a@b.com; keep `@code` and `#3`.",
		"```\n@inside #4\n```",
		"~~~ts\nconst a = '@x #5';\n~~~",
		"C# and F# are languages; &#39; is an entity; issue#5 stays; #heading",
		"path src/#1 and url https://example.com/#2",
	];
	for (const text of kept) {
		assert.equal(inertText(text), text);
	}
	assert.equal(inertText("```\n@in\n```\nafter @out"), "```\n@in\n```\nafter `@out`");
});

test("a tag outside code is text, a fence left open is closed, and a fold tag is text even inside code", () => {
	assert.equal(inertText("Vec<u8> and `Vec<u8>`"), "Vec&lt;u8> and `Vec<u8>`");
	assert.equal(inertText("a\n  ```sh\nmake"), "a\n  ```sh\nmake\n  ```");
	assert.equal(inertText("`</details>` and ```\n<!--\n```"), "`&lt;/details>` and ```\n&lt;!--\n```\n```");
	assert.equal(inertText("`a``</details>"), "`a``&lt;/details>");
});
