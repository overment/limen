import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { LINE_OF_A_QUESTION_TO_THE_OWNER } from "../github/answers.ts";
import { commentFor } from "../github/documents.ts";
import { branchName, NEEDS_OWNER_LABEL } from "../github/names.ts";
import { RULE_FILE, ruleOfFile } from "../github/repository-rule.ts";
import { endedMarkLine } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";
import { loadTheWakeScript, WAKE_WORKFLOW } from "./repository-wake-script.ts";

const script = await loadTheWakeScript();
const { NAMES } = script;

test("the names in the wake script are the names of this repository", () => {
	assert.equal(NAMES.needsOwnerLabel, NEEDS_OWNER_LABEL);
	assert.equal(`${NAMES.branchPrefix}12`, branchName(12));
	assert.equal(NAMES.questionLine, LINE_OF_A_QUESTION_TO_THE_OWNER);
	assert.match(JSON.stringify(ruleOfFile(JSON.stringify({ merge: NAMES.mergeByAPerson }))), /"merge":"owner"/);
	assert.equal(NAMES.ruleFile, RULE_FILE);
});

test("the workflow and the script recognize the mark of an approval that Limen writes", () => {
	const line = endedMarkLine({
		run: "shop-7-reviewer-2",
		role: "reviewer",
		machine: "m",
		state: "ended",
		outcome: "approve",
		sawUpTo: 1,
		lastSeen: 1,
		endedAt: 2,
	});
	assert.ok(line.startsWith(NAMES.markStart) && line.endsWith(" -->"), line);
	const mark = JSON.parse(line.slice(NAMES.markStart.length, -" -->".length));
	assert.deepEqual([mark.role, mark.outcome], [NAMES.reviewer, NAMES.approve]);
	assert.ok(line.includes(`"outcome":"${NAMES.approve}"`), "the condition of the job looks for these characters");
	assert.ok(readFileSync(WAKE_WORKFLOW, "utf8").includes(`'"outcome":"${NAMES.approve}"'`));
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
