import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_RULE, readRepositoryRule, ruleOfFile } from "../github/repository-rule.ts";
import type { Answer, Call, Exec } from "../host/exec.ts";
import { failed, ok } from "./fake-gh.ts";

const OWNER_RULE = { review: "label", merge: "owner", method: "squash" };
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
const contentsAnswer = (text: string) => ok({ type: "file", encoding: "base64", content: base64(text) });
const answering = (answer: Answer): { exec: Exec; calls: Call[] } => {
	const calls: Call[] = [];
	return {
		calls,
		exec: (call) => {
			calls.push(call);
			return answer;
		},
	};
};

test("with no rule file the defaults hold: a review only with the label review, code merges after an approval, by squash", () => {
	assert.deepEqual(ruleOfFile(undefined), { rule: DEFAULT_RULE, context: [], problem: undefined, found: false });
	assert.deepEqual(DEFAULT_RULE, { review: "label", merge: "approved", method: "squash" });
	assert.deepEqual(ruleOfFile("{}"), { rule: DEFAULT_RULE, context: [], problem: undefined, found: true });
});

test("each field of the rule file takes each of its values, and a field that is not named keeps its default", () => {
	const all = ruleOfFile('{ "review": "always", "merge": "ready", "method": "rebase" }');
	assert.deepEqual(all, {
		rule: { review: "always", merge: "ready", method: "rebase" },
		context: [],
		problem: undefined,
		found: true,
	});
	assert.deepEqual(ruleOfFile('{ "merge": "owner" }').rule, OWNER_RULE);
	assert.deepEqual(ruleOfFile('{ "review": "never", "method": "merge" }').rule, {
		review: "never",
		merge: "approved",
		method: "merge",
	});
});

test("a project requests extensions by distinct names, never by path or package source", () => {
	const names = ["audit", "notes.v2", "art-tools"];
	const request = (extensions: unknown) => ruleOfFile(JSON.stringify({ extensions }));
	assert.deepEqual(request(names).extensions, names);
	assert.deepEqual(request([]).extensions, []);
	for (const value of [
		"audit",
		null,
		[3],
		[{}],
		["audit", "Audit"],
		...["", ".", "..", "./a", "/a", "a/b", "a\\b", "npm:a", "-e"].map((name) => [name]),
	]) {
		const read = request(value);
		assert.match(read.problem ?? "", /extensions/);
		assert.deepEqual(read.rule, OWNER_RULE);
		assert.equal(read.extensions, undefined);
	}
	assert.match(ruleOfFile('{"extensions":[],"extensions":["audit"]}').problem ?? "", /duplicate/);
});

test("a file that does not parse, is not one object, has an unknown field or an unknown value gives merge: owner, with the reason", () => {
	const cases: [string, string][] = [
		["{ merge: ready", "is not JSON"],
		['["ready"]', "does not hold one JSON object"],
		["null", "does not hold one JSON object"],
		[
			'{ "merge": "ready", "auto": true }',
			'has the field "auto", which is not known; the known fields are review, merge, method, context, knowledge, maintainer, extensions',
		],
		[
			'{ "merge": "ready", "busy": ["contract/index.json"] }',
			'has the field "busy", which is not known; the known fields are review, merge, method, context, knowledge, maintainer, extensions',
		],
		['{ "merge": "always" }', 'has "always" in the field "merge", which is not one of owner, approved, ready'],
		['{ "review": true }', 'has true in the field "review", which is not one of label, always, never'],
		['{ "method": "Squash" }', 'has "Squash" in the field "method", which is not one of squash, merge, rebase'],
	];
	for (const [text, problem] of cases) {
		assert.deepEqual(ruleOfFile(text), { rule: OWNER_RULE, context: [], problem, found: true }, text);
	}
});

test("the field context gives its paths in their order, beside the other fields; with no field the list is empty", () => {
	const read = ruleOfFile('{ "merge": "ready", "context": ["spec/vision.md", ".agents/styleguide.md", "a b/Ä.md"] }');
	assert.deepEqual(read, {
		rule: { ...DEFAULT_RULE, merge: "ready" },
		context: ["spec/vision.md", ".agents/styleguide.md", "a b/Ä.md"],
		problem: undefined,
		found: true,
	});
	assert.deepEqual(ruleOfFile('{ "context": [] }').context, []);
	assert.deepEqual(ruleOfFile('{ "merge": "ready" }').context, []);
	assert.deepEqual(ruleOfFile('{ "context": ["docs/AGENTS.md", "agents.md"] }').context, [
		"docs/AGENTS.md",
		"agents.md",
	]);
});

test("each rule of a path refuses it with one sentence that names it, and the file then gives merge: owner and no list", () => {
	const inTheField = (shown: string, fault: string) => `has ${shown} in the field "context", which ${fault}`;
	const cases: [string, string][] = [
		['"spec/vision.md"', inTheField('"spec/vision.md"', "is not a list of paths")],
		["[3]", inTheField("3", "is not a string")],
		['[["a.md"]]', inTheField('["a.md"]', "is not a string")],
		["[null]", inTheField("null", "is not a string")],
		['[""]', inTheField('""', "is empty")],
		[
			'["/spec/vision.md"]',
			inTheField('"/spec/vision.md"', "starts with /, and a path is written from the root of the repository"),
		],
		['["spec//vision.md"]', inTheField('"spec//vision.md"', "has an empty part")],
		['["spec/"]', inTheField('"spec/"', "has an empty part")],
		['["./vision.md"]', inTheField('"./vision.md"', 'has the part "."')],
		['["spec/../vision.md"]', inTheField('"spec/../vision.md"', 'has the part ".."')],
		['[".."]', inTheField('".."', 'has the part ".."')],
		[
			'["spec\\\\vision.md"]',
			inTheField('"spec\\\\vision.md"', "holds a backslash, and the parts of a path are joined by /"),
		],
		['["spec/vision\\n.md"]', inTheField('"spec/vision\\n.md"', "holds a control character")],
		['["spec/vision\\u007f.md"]', inTheField('"spec/vision\\u007f.md"', "holds a control character")],
		['["spec/vision\\u0085.md"]', inTheField('"spec/vision\\u0085.md"', "holds a control character")],
		['["a.md", "b.md", "a.md"]', inTheField('"a.md"', "is named two times")],
		['["AGENTS.md"]', inTheField('"AGENTS.md"', "is AGENTS.md, which is always the first file of the project text")],
	];
	for (const [list, problem] of cases) {
		const text = `{ "merge": "ready", "context": ${list} }`;
		assert.deepEqual(ruleOfFile(text), { rule: OWNER_RULE, context: [], problem, found: true }, text);
	}
});

test("the rule is read from the default branch with one request, through the contents API; a 404 is the defaults, and any other failure stops the read", () => {
	const found = answering(contentsAnswer('{ "merge": "ready" }'));
	assert.deepEqual(readRepositoryRule(found.exec, "octo/alpha").rule, { ...DEFAULT_RULE, merge: "ready" });
	assert.deepEqual(
		found.calls.map((call) => call.argv),
		[["api", "repos/octo/alpha/contents/.github/limen.json"]],
	);
	assert.deepEqual(readRepositoryRule(answering(failed("Not Found", 404)).exec, "octo/alpha"), {
		rule: DEFAULT_RULE,
		context: [],
		problem: undefined,
		found: false,
	});
	assert.throws(() => readRepositoryRule(answering(failed("Server Error", 502)).exec, "octo/alpha"), /HTTP 502/);
	const notAFile = answering(ok({ type: "file", encoding: "none", content: "" }));
	assert.equal(readRepositoryRule(notAFile.exec, "octo/alpha").rule.merge, "owner");
});
