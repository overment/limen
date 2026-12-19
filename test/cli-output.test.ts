import assert from "node:assert/strict";
import { test } from "node:test";
import { showResults, showSummary, showWritten, summaryLine } from "../cli/results.ts";
import { heading, nextSteps, say, wrapText } from "../cli/terminal.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const ROWS = [
	{ status: "pass", title: "Node", detail: "Node 24.1.0; Limen needs >=24." },
	{ status: "fail", title: "Pi", detail: "pi is not on PATH.", fix: "Install Pi, then run limen doctor again." },
	{ status: "skipped", title: "Bridge", detail: "It needs Pi, which failed." },
	{ status: "warning", title: "Secrets", detail: "octo/alpha has 1 repository secret." },
] as const;

test("a list of results is aligned, each mark is a symbol and a word, and the fix sits under its line at the detail column", () => {
	const script = scriptedTerminal({ columns: 80 });
	showResults(script.terminal, ROWS);
	assert.deepEqual(script.lines(), [
		"  ✓ pass     Node     Node 24.1.0; Limen needs >=24.",
		"  ✗ fail     Pi       pi is not on PATH.",
		"                      fix: Install Pi, then run limen doctor again.",
		"  - skipped  Bridge   It needs Pi, which failed.",
		"  ! warning  Secrets  octo/alpha has 1 repository secret.",
		"",
	]);
});

test("a long detail wraps to the width of the terminal under its own column", () => {
	const script = scriptedTerminal({ columns: 48 });
	showResults(script.terminal, [{ status: "pass", title: "Pi", detail: "pi 1.5.0 at a long path that does not fit" }]);
	assert.deepEqual(script.lines(), [
		"  ✓ pass     Pi  pi 1.5.0 at a long path that",
		"                 does not fit",
		"",
	]);
	assert.deepEqual(wrapText("a https://example.com/a/very/long/link b", 24), [
		"a",
		"https://example.com/a/very/long/link",
		"b",
	]);
});

test("the summary counts each kind of result, and plain text holds no escape codes", () => {
	assert.equal(summaryLine(ROWS), "1 of 4 checks passed; 1 failed, 1 warning, 1 skipped.");
	assert.equal(summaryLine([ROWS[0]]), "1 of 1 check passed.");
	const script = scriptedTerminal();
	heading(script.terminal, "Limen doctor", "Checks that this machine can run Limen.");
	say(script.terminal, "Two checks follow.");
	showSummary(script.terminal, ROWS);
	nextSteps(script.terminal, [
		{ command: "limen doctor", why: "Run it again after the fix." },
		{ command: "limen watch", why: "Start the loop of this machine." },
	]);
	assert.equal(
		script.shown(),
		[
			"Limen doctor",
			"Checks that this machine can run Limen.",
			"",
			"Two checks follow.",
			"",
			"1 of 4 checks passed; 1 failed, 1 warning, 1 skipped.",
			"",
			"Next:",
			"  limen doctor  Run it again after the fix.",
			"  limen watch   Start the loop of this machine.",
			"",
		].join("\n"),
	);
});

test("color is on only when the output is a terminal with colors, which NO_COLOR and TERM=dumb turn off", () => {
	const colored = scriptedTerminal({ colorDepthOfATerminal: 8 });
	showResults(colored.terminal, [ROWS[0]]);
	assert.ok(colored.raw().includes("\u001b[32m✓ pass   \u001b[39m"), JSON.stringify(colored.raw()));
	const colorDepthWithNoColorOrADumbTerminal = 1;
	for (const plain of [
		scriptedTerminal({ colorDepthOfATerminal: colorDepthWithNoColorOrADumbTerminal }),
		scriptedTerminal(),
	]) {
		showResults(plain.terminal, [ROWS[0]]);
		assert.equal(plain.raw(), plain.shown());
	}
});

test("the rows of the writes show a mark and a word that read with no color, the title aligned, and the line wrapped under it", () => {
	const script = scriptedTerminal({ columns: 60 });
	showWritten(script.terminal, [
		{ mark: "done", title: "Configuration", line: "Wrote ~/.config/limen/config.json." },
		{ mark: "same", title: "Labels", line: "The labels of this machine exist on octo/alpha." },
		{ mark: "refused", title: "Command", line: "~/.local/bin/limen exists and Limen did not write it." },
		{ mark: "not-run", title: "Service", line: "Not written, because a write above failed." },
	]);
	assert.deepEqual(script.lines(), [
		"  ✓ done     Configuration  Wrote",
		"                            ~/.config/limen/config.json.",
		"  = same     Labels         The labels of this machine exist",
		"                            on octo/alpha.",
		"  ✗ refused  Command        ~/.local/bin/limen exists and",
		"                            Limen did not write it.",
		"  - not run  Service        Not written, because a write",
		"                            above failed.",
		"",
	]);
});
