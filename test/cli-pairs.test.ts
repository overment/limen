import assert from "node:assert/strict";
import { test } from "node:test";
import { showPairs } from "../cli/results.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

test("a list of pairs aligns each value after the widest label, and wraps a long value under its column", () => {
	const script = scriptedTerminal({ columns: 40 });
	showPairs(script.terminal, [
		{ label: "Copy", value: "/home/a/.local/share/limen/app" },
		{ label: "Follows", value: "main of origin (https://github.com/octo/limen.git)" },
	]);
	assert.deepEqual(script.lines(), [
		"  Copy     /home/a/.local/share/limen/app",
		"  Follows  main of origin",
		"           (https://github.com/octo/limen.git)",
		"",
	]);
});

test("the labels of pairs are dim in color and plain with no color", () => {
	const colored = scriptedTerminal({ columns: 40, colorDepthOfATerminal: 8 });
	showPairs(colored.terminal, [{ label: "New", value: "a012345" }]);
	assert.equal(colored.raw(), "  \u001b[2mNew\u001b[22m  a012345\n");
	const plain = scriptedTerminal({ columns: 40, colorDepthOfATerminal: 1 });
	showPairs(plain.terminal, [{ label: "New", value: "a012345" }]);
	assert.equal(plain.raw(), "  New  a012345\n");
});
