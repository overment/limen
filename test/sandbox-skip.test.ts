import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { commandEnvironment } from "../extension/sandbox-plan.ts";
import { whereTheSandboxRuns } from "./sandbox-runs.ts";
import { insideTheSandboxOfARun, skipMessageOf, skippedInsideTheSandbox } from "./sandbox-skip.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SKIPPED_INSIDE = 15;
const START_REAL_SANDBOX = 14;
const contract = join(root, "spec/contract.md");
const HELPER = skippedInsideTheSandbox.name;
const HELPER_OF_THE_REAL_SANDBOX = whereTheSandboxRuns.name;

type Use = { readonly file: string; readonly reason: string | undefined; readonly optionsOfOneTest: boolean };

function stringsOfConstants(source: ts.SourceFile): Map<string, string> {
	const found = new Map<string, string>();
	const visit = (node: ts.Node) => {
		const value = ts.isVariableDeclaration(node) ? node.initializer : undefined;
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && value && ts.isStringLiteral(value)) {
			found.set(node.name.text, value.text);
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return found;
}

const isACallOf = (node: ts.Node, name: string): node is ts.CallExpression =>
	ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name;

function optionsOfOneTest(node: ts.Node): boolean {
	const parent = node.parent;
	if (isACallOf(parent, HELPER) && parent.arguments[1] === node) {
		return optionsOfOneTest(parent);
	}
	return isACallOf(parent, "test") && parent.arguments[1] === node;
}

function usesIn(file: string, helper = HELPER): Use[] {
	const text = readFileSync(join(root, "test", file), "utf8");
	const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const constants = stringsOfConstants(source);
	const uses: Use[] = [];
	const visit = (node: ts.Node) => {
		if (isACallOf(node, helper)) {
			const [first] = node.arguments;
			const literal = first && ts.isStringLiteral(first) ? first.text : undefined;
			const named = first && ts.isIdentifier(first) ? constants.get(first.text) : undefined;
			uses.push({ file, reason: literal ?? named, optionsOfOneTest: optionsOfOneTest(node) });
		}
		ts.forEachChild(node, visit);
	};
	visit(source);
	return uses;
}

if (existsSync(contract)) {
	test("the run contract agrees with both sandbox counts", () => {
		const spec = readFileSync(contract, "utf8");
		assert.ok(spec.includes(`Inside the sandbox of a run, ${SKIPPED_INSIDE} tests of Limen are skipped`));
		assert.ok(spec.includes(`\n${START_REAL_SANDBOX} tests of Limen start the real sandbox of their platform`));
	});
}

test("each sandbox skip applies to one test and gives a reason", () => {
	const uses = readdirSync(join(root, "test"))
		.filter((name) => name.endsWith(".test.ts"))
		.flatMap((file) => usesIn(file));
	const wrong = uses.filter(({ reason, optionsOfOneTest }) => !reason?.trim() || !optionsOfOneTest);
	assert.deepEqual(wrong, [], `each ${HELPER} is the second argument of test(), with a reason that is a string`);
	assert.equal(uses.length, SKIPPED_INSIDE);
});

test("each real sandbox start applies to one test and gives a reason", () => {
	const uses = readdirSync(join(root, "test"))
		.filter((name) => name.endsWith(".test.ts"))
		.flatMap((file) => usesIn(file, HELPER_OF_THE_REAL_SANDBOX));
	const wrong = uses.filter(({ reason, optionsOfOneTest }) => !reason?.trim() || !optionsOfOneTest);
	assert.deepEqual(wrong, [], `each ${HELPER_OF_THE_REAL_SANDBOX} is the options of one test, with a reason`);
	assert.equal(uses.length, START_REAL_SANDBOX);
});

test("a command of a run in the sandbox carries the mark, and an environment without the exact mark is outside", () => {
	const plan = { path: "/usr/bin:/bin", home: "/runs/r1/work/home", temp: "/runs/r1/work/tmp" };
	assert.equal(insideTheSandboxOfARun(commandEnvironment(plan, {}, "sandbox-exec", {})), true);
	assert.equal(insideTheSandboxOfARun(commandEnvironment(plan, {}, "bwrap", {})), true);
	assert.equal(insideTheSandboxOfARun(commandEnvironment(plan, { LIMEN_INSIDE_THE_SANDBOX: "" }, "bwrap", {})), true);
	for (const value of [undefined, "", "1", "none", "yes"]) {
		assert.equal(insideTheSandboxOfARun({ LIMEN_INSIDE_THE_SANDBOX: value }), false, String(value));
	}
	assert.equal(skipMessageOf("a reason"), "inside the sandbox of a run: a reason");
});
