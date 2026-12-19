import assert from "node:assert/strict";
import { test } from "node:test";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { commentFor } from "../github/documents.ts";
import { branchName, NEEDS_OWNER_LABEL } from "../github/names.ts";
import { loadTemplates } from "../github/templates.ts";
import { loadTheWakeScript } from "./repository-wake-script.ts";

const script = await loadTheWakeScript();
const { NAMES } = script;

test("the names in the wake script are the names of this repository", () => {
	assert.equal(NAMES.needsOwnerLabel, NEEDS_OWNER_LABEL);
	assert.equal(`${NAMES.branchPrefix}12`, branchName(12));
	assert.equal(NAMES.questionLine, LINE_OF_A_QUESTION_TO_THE_OWNER);
});

test("the first text line of a comment has no Markdown marks and at most 200 characters", () => {
	assert.equal(script.firstTextLine("\n<!-- x -->\n> [!IMPORTANT]\n> **Needed:** `a` [b](c)\n"), "Needed: a b");
	assert.equal(script.firstTextLine("---\n### Why it _matters_\n"), "Why it _matters_");
	assert.equal(script.firstTextLine(`- ${"é".repeat(300)}`), "é".repeat(200));
	assert.equal(script.firstTextLine(""), "");
});

test("the reason of a wake for a blocked run is the first line of its summary, because the comment of the run leads with the summary", () => {
	const origin = {
		run: "alpha-4-builder-1",
		machine: "mac",
		sandbox: "sandbox-exec",
		role: "builder",
		model: "m",
	} as const;
	const summary = "The `cart` table has no index.\n\nWhich column gets it?";
	const comment = commentFor(
		loadTemplates(),
		{ role: "builder", outcome: "blocked", summary },
		{ number: 4, title: "Add an index" },
		origin,
	);
	assert.equal(script.firstTextLine(comment), "The cart table has no index.");
});
