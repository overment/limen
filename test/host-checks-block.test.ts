import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer, Exec } from "../host/exec.ts";
import { checksBlock } from "../host/first-message.ts";

const REPOSITORY = "acme/alpha";
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const NO_STATUS = { state: "pending", statuses: [] };
const READ = `Code read the checks of the commit ${HEAD} on GitHub at the start of this run.`;
const LEGEND =
	"One line for each check run and each status, the ones that did not pass first. `passed` is the conclusion `success` of GitHub. Each other word is the conclusion that GitHub gives, or the status of a check that did not finish.";
const ok = (value: unknown): Answer => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const finished = (name: string, conclusion: string) => ({ name, status: "completed", conclusion });

function ghWith(runs: readonly unknown[], status: unknown = NO_STATUS): Exec {
	return ({ argv }) => {
		const path = argv.at(-1) ?? "";
		if (path.startsWith(`repos/${REPOSITORY}/commits/${HEAD}/check-runs`)) {
			return ok([{ total_count: runs.length, check_runs: runs }]);
		}
		return path.startsWith(`repos/${REPOSITORY}/commits/${HEAD}/status`)
			? ok(status)
			: { status: 1, stdout: "", stderr: `no answer for ${path}` };
	};
}
const blockOf = (runs: readonly unknown[], status?: unknown) => checksBlock(ghWith(runs, status), REPOSITORY, HEAD);
const checkLinesOf = (block: readonly string[]) => block.filter((line) => line.startsWith("- "));

test("checks that all passed: the section names the commit and has one line for each check run and each status, each with passed", () => {
	const status = { state: "success", statuses: [{ context: "license/cla", state: "success" }] };
	const block = blockOf([finished("build", "success"), finished("check (ubuntu-latest)", "success")], status);
	assert.deepEqual(block, [
		"## Checks of the pull request",
		"",
		READ,
		"",
		LEGEND,
		"",
		"- build: passed",
		"- check (ubuntu-latest): passed",
		"- license/cla: passed",
	]);
});

test("a check that was skipped, is neutral, was cancelled, failed or did not finish is named with the word of GitHub and never as passed, before the checks that passed", () => {
	const runs = [
		finished("build", "success"),
		finished("docs", "skipped"),
		finished("advice", "neutral"),
		finished("deploy", "cancelled"),
		finished("lint", "failure"),
		{ name: "slow", status: "in_progress", conclusion: null },
		{ name: "later", status: "queued", conclusion: null },
	];
	const status = { state: "pending", statuses: [{ context: "preview", state: "pending" }] };
	assert.deepEqual(checkLinesOf(blockOf(runs, status)), [
		"- docs: skipped",
		"- advice: neutral",
		"- deploy: cancelled",
		"- lint: failure",
		"- slow: in_progress",
		"- later: queued",
		"- preview: pending",
		"- build: passed",
	]);
});

test("a commit with no check run and no status gets the line that no check ran, and no line says passed", () => {
	const block = blockOf([]);
	assert.deepEqual(block, [
		"## Checks of the pull request",
		"",
		READ,
		"",
		"No check ran on this commit: GitHub holds no check run and no status for it.",
	]);
});

test("when the read of the checks fails, the section says that the checks could not be read, with the reason, and nothing is thrown", () => {
	const refused: Exec = () => ({
		status: 1,
		stdout: "",
		stderr: "Resource not accessible by integration (HTTP 403)\n",
	});
	assert.deepEqual(checksBlock(refused, REPOSITORY, HEAD), [
		"## Checks of the pull request",
		"",
		`The checks could not be read for the commit ${HEAD}: the read of the check runs failed (exit 1): Resource not accessible by integration (HTTP 403)`,
	]);
	const notJson: Exec = () => ({ status: 0, stdout: "<html>", stderr: "" });
	assert.match(checksBlock(notJson, REPOSITORY, HEAD).join("\n"), /\n\nThe checks could not be read for the commit /);
});

test("more than 40 checks: 40 are listed, the ones that did not pass first, and one line counts the rest and how many of them passed", () => {
	const green = Array.from({ length: 45 }, (_, index) => finished(`job-${index}`, "success"));
	const lines = checkLinesOf(blockOf([...green, finished("docs", "skipped")]));
	assert.equal(lines.length, 41);
	assert.deepEqual(lines.slice(0, 2), ["- docs: skipped", "- job-0: passed"]);
	assert.deepEqual(lines.slice(-2), ["- job-38: passed", "- and 6 more that are not listed here: 6 of them passed"]);
	const grey = Array.from({ length: 42 }, (_, index) => finished(`job-${index}`, "skipped"));
	assert.equal(
		checkLinesOf(blockOf([...grey, finished("build", "success")])).at(-1),
		"- and 3 more that are not listed here: 1 of them passed",
	);
});

test("a name of a check that holds a line break stays on its one line", () => {
	assert.deepEqual(checkLinesOf(blockOf([finished("build\n\n## Earlier reviews", "success")])), [
		"- build ## Earlier reviews: passed",
	]);
});
