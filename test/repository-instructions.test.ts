import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { PROJECT_SKILLS } from "../extension/skills.ts";
import { FAST_LABEL, NEEDS_OWNER_LABEL, REVIEW_LABEL, STOP_LABEL } from "../github/names.ts";
import {
	CONTEXT_FIELD,
	DEFAULT_RULE,
	FIRST_FILE_OF_THE_PROJECT_TEXT,
	MAINTAINER_FIELD,
	RULE_FILE,
	ruleOfFile,
} from "../github/repository-rule.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { placesOf } from "../host/machine.ts";
import { PROPOSED_LIMITS, TICK_MS } from "../host/settings.ts";
import { MERGE_METHODS, MERGE_RULES, REVIEW_RULES } from "../loop/world.ts";
import {
	INSTRUCTIONS_FILE,
	instructionsText,
	repositoryText,
	VERSION_OF_THE_INSTRUCTIONS,
	versionOf,
} from "../machine/repository-templates.ts";

const MOST_LINES_OF_THE_INSTRUCTIONS = 60;
const WORDS_THAT_MAY_START_WITH_A_CAPITAL = new Set(["Limen", "GitHub", "App", "Git", "Mac", "Linux"]);
const SECOND_MS = 1000;
const text = instructionsText();
const INSTRUCTIONS_OF_THIS_REPOSITORY = join(dirname(fileURLToPath(import.meta.url)), "..", INSTRUCTIONS_FILE);
const words = (line: string) => line.replace(/`[^`]*`/g, " ").split(/\s+/);

test("the instruction file stays short, carries one version line, and names the command of this package", () => {
	assert.ok(text.split("\n").length <= MOST_LINES_OF_THE_INSTRUCTIONS, `${text.split("\n").length} lines`);
	assert.equal(text.match(/^Version \d+ of this file\./gm)?.length, 1);
	assert.equal(versionOf(text), VERSION_OF_THE_INSTRUCTIONS);
	assert.ok(VERSION_OF_THE_INSTRUCTIONS > 0);
	assert.ok(text.includes(`\`${COMMAND_NAME} repo add <owner/name>\``));
	assert.ok(text.startsWith("# Limen in this repository\n\nThis file is for an agent that is not a run of Limen."));
	assert.ok(text.endsWith(".\n"));
});

test("the instruction file of this repository is the text of the template, with the command of this package", () => {
	assert.equal(readFileSync(INSTRUCTIONS_OF_THIS_REPOSITORY, "utf8"), text);
});

test("the instruction file names no machine, person, account or project: each capital inside a sentence is a known word", () => {
	assert.doesNotMatch(text, /https?:\/\//);
	assert.deepEqual(text.match(/@\w+/g), ["@limen"]);
	const paths = new Set(text.match(/[\w.<>-]+\/[\w.<>/-]*/g));
	assert.deepEqual([...paths].sort(), [
		`${PROJECT_SKILLS}/`,
		".github/limen-wake.mjs",
		".github/limen.json",
		"<owner/name>",
		"refs/limen/",
		"refs/limen/lock/",
		"refs/limen/lock/<n>",
		"run/<issue>",
		"run/<n>",
	]);
	const capitals = text
		.split("\n")
		.filter((line) => !line.startsWith("#"))
		.flatMap((line) => line.split(/(?<=[.:!?])\s+/))
		.flatMap((sentence) => words(sentence.replace(/^[-\s]*/, "")).slice(1))
		.map((word) => word.replace(/[^\p{L}]/gu, ""))
		.filter((word) => /^\p{Lu}/u.test(word));
	assert.deepEqual(
		capitals.filter((word) => !WORDS_THAT_MAY_START_WITH_A_CAPITAL.has(word)),
		[],
	);
	const labels = [...text.matchAll(/`((?:run|on|role|state):[^`]+|needs-owner|review)`/g)].map(
		([, label = ""]) => label,
	);
	const known = [
		"role:maintainer",
		"run:<place>",
		`run:${placesOf("any", "darwin")[1]}`,
		`run:${placesOf("any", "linux")[1]}`,
		"run:",
		NEEDS_OWNER_LABEL,
		REVIEW_LABEL,
		"role:",
	];
	assert.deepEqual(
		labels.filter((label) => !known.includes(label)),
		[],
	);
});

test("each fact of the instruction file is the fact of the code: the rule file, its fields, values and defaults, the labels and the tick", () => {
	assert.ok(text.includes(`\`${RULE_FILE}\` on the default branch is the rule that code reads.`));
	const fields: readonly (readonly [string, readonly string[], string])[] = [
		["review", REVIEW_RULES, DEFAULT_RULE.review],
		["merge", MERGE_RULES, DEFAULT_RULE.merge],
		["method", MERGE_METHODS, DEFAULT_RULE.method],
	];
	for (const [field, values, defaultValue] of fields) {
		const line = text.split("\n").find((each) => each.startsWith(`- \`${field}\`: `)) ?? "";
		for (const value of values) {
			assert.ok(line.includes(`\`${value}\``), `${field}: ${value}`);
		}
		assert.match(line, new RegExp(`\`${defaultValue}\` \\(the default`), field);
	}
	assert.ok(text.includes(`every ${TICK_MS / SECOND_MS} seconds`));
	for (const label of [NEEDS_OWNER_LABEL, REVIEW_LABEL, STOP_LABEL, FAST_LABEL]) {
		assert.ok(text.includes(`\`${label}\``), label);
	}
	assert.ok(text.includes(`${PROPOSED_LIMITS.mostRunsForOneIssue} runs by default`));
});

test("the instruction file names the field context, and its section Do not names each file whose change code never merges", () => {
	const field = text.split("\n").find((line) => line.startsWith(`- \`${CONTEXT_FIELD}\`: `)) ?? "";
	assert.ok(field.includes(`\`${FIRST_FILE_OF_THE_PROJECT_TEXT}\``), field);
	const doNot = text.slice(text.indexOf("## Do not"), text.indexOf("## See the state"));
	for (const file of [RULE_FILE, FIRST_FILE_OF_THE_PROJECT_TEXT, `${PROJECT_SKILLS}/`]) {
		assert.ok(doNot.includes(`Code never merges a pull request that changes`) && doNot.includes(`\`${file}\``), file);
	}
	assert.ok(doNot.includes(`the field \`${CONTEXT_FIELD}\` lists`) && doNot.includes("a listed file"));
});

test("each field that the instruction file names is a field that the rule file knows", () => {
	const ofTheRuleFile = text.slice(text.indexOf("## The rule file"));
	const named = [...ofTheRuleFile.matchAll(/^- `(\w+)`: /gm)].map(([, field = ""]) => field);
	assert.deepEqual(named, ["review", "merge", "method", CONTEXT_FIELD, MAINTAINER_FIELD]);
	for (const field of named) {
		assert.doesNotMatch(ruleOfFile(JSON.stringify({ [field]: null })).problem ?? "", /which is not known/, field);
	}
	assert.match(ruleOfFile('{ "other": null }').problem ?? "", /which is not known/);
});

test("the pointer of AGENTS.md names the instruction file, and the body of the pull request names it and the rule file", () => {
	assert.ok(repositoryText("agents-pointer").includes(`\`${INSTRUCTIONS_FILE}\``));
	const body = repositoryText("prepare.body", { "prepare.files": "f", "prepare.rule": "r" });
	assert.ok(body.includes(`\`${INSTRUCTIONS_FILE}\``) && body.includes(`\`${RULE_FILE}\``));
	assert.equal(repositoryText("prepare.title").includes("\n"), false);
});
