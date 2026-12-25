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
