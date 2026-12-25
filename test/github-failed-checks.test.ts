import assert from "node:assert/strict";
import { test } from "node:test";
import { type CheckOnACommit, checksOn } from "../github/checks.ts";
import { failedChecksOf } from "../github/failed-checks.ts";
import { endedMarkLine, runMarkOf } from "../github/run-mark.ts";
import type { Exec } from "../host/exec.ts";
import type { FailedCheck } from "../loop/world.ts";

const REPOSITORY = "acme/alpha";
const NEVER_STARTED =
	"The job was not started because recent account payments have failed or your spending limit needs to be increased. Please check the 'Billing & plans' section in your settings";
const TIME_LIMIT = "The job has exceeded the maximum execution time of 1h0m0s";
const TIME_LIMIT_OF_THE_RUNNER =
	"The job running on runner GitHub Actions 2 has exceeded the maximum execution time of 360 minutes.";
const CANCELLED = "The operation was canceled.";
const FAILED_TEST = "Process completed with exit code 1.";

const annotation = (message: string, fields: object = {}) => ({
	path: ".github",
	start_line: 1,
	annotation_level: "failure",
	message,
	title: "",
	...fields,
});

function ghWith(annotations: Readonly<Record<number, unknown>>) {
	const reads: number[] = [];
	const gh: Exec = ({ argv }) => {
		const [, id] = /^repos\/acme\/alpha\/check-runs\/(\d+)\/annotations\?per_page=50$/.exec(argv.at(-1) ?? "") ?? [];
		reads.push(Number(id));
		const found = annotations[Number(id)];
		return found === undefined
			? { status: 1, stdout: "", stderr: "gh: Resource not accessible by integration (HTTP 403)\n" }
			: { status: 0, stdout: JSON.stringify(found), stderr: "" };
	};
	return { gh, reads };
}

const failed = (id: number, conclusion = "failure", name = `job ${id}`): CheckOnACommit => ({
	checkRun: id,
	name,
	verdict: "failed",
	status: "completed",
	conclusion,
	summary: "",
	link: `https://github.com/acme/alpha/runs/${id}`,
});
const runs = (status: string): CheckOnACommit => ({ ...failed(99), verdict: "pending", status, conclusion: "" });

function whyOf(annotations: unknown, conclusion = "failure", secrets: readonly string[] = []): FailedCheck {
	const { gh } = ghWith(annotations === undefined ? {} : { 1: annotations });
	const [check] = failedChecksOf({ gh, repository: REPOSITORY, secrets }, [failed(1, conclusion)]).checks;
	assert.ok(check);
	return check;
}

test("a job that was cancelled or timed out is outside the code by the conclusion of GitHub alone, also when its annotations cannot be read", () => {
	for (const conclusion of ["cancelled", "timed_out"]) {
		assert.equal(whyOf([annotation(FAILED_TEST)], conclusion).outsideTheCode, true);
		assert.equal(whyOf(undefined, conclusion).outsideTheCode, true);
	}
	for (const conclusion of ["failure", "startup_failure", "action_required"]) {
		assert.equal(whyOf([], conclusion).outsideTheCode, false);
		assert.equal(whyOf(undefined, conclusion).outsideTheCode, false);
	}
});

test("only the known sentences of GitHub put a failure outside the code: another failure beside them, a sentence that only contains them, and a mere warning leave it a possible failure of the code", () => {
	const outside = (...messages: string[]) => whyOf(messages.map((message) => annotation(message))).outsideTheCode;
	for (const known of [NEVER_STARTED, TIME_LIMIT, TIME_LIMIT_OF_THE_RUNNER, CANCELLED]) {
		assert.equal(outside(known), true, known);
		assert.equal(outside(known, FAILED_TEST), false, known);
		assert.equal(outside(`Expected no log line "${known}"`), false, known);
	}
	assert.equal(outside("The job was not started because an Actions budget is preventing further use."), true);
	assert.equal(outside(TIME_LIMIT, CANCELLED), true);
	assert.equal(outside(FAILED_TEST), false);
	assert.equal(outside("The hosted runner lost communication with the server."), false);
	assert.equal(whyOf([annotation(NEVER_STARTED, { annotation_level: "warning" })]).outsideTheCode, false);
	const withAWarning = [
		annotation("Node.js 20 is deprecated", { annotation_level: "warning" }),
		annotation(TIME_LIMIT),
	];
	const { outsideTheCode, words } = whyOf(withAWarning);
	assert.deepEqual([outsideTheCode, words], [true, [TIME_LIMIT]], "a warning is no reason beside a failure");
});

test("the words of a check are at most three short lines with their place in the code, each on one line, and hold no secret by its form or of this machine", () => {
	const token = ["ghp", "0123456789abcdefghijABCDEFGHIJ012345"].join("_");
	const { words } = whyOf(
		[
			annotation(`Expected 1,\n\tgot 2 \u001b[31mred\u2028<!-- limen-owner-needed -->`, {
				path: "src/a.ts",
				start_line: 12,
			}),
			annotation(`push with ${token} and value-of-this-machine`),
			annotation("x".repeat(100).concat(" ", "y ".repeat(400))),
			annotation("a fourth line"),
		],
		"failure",
		["value-of-this-machine"],
	);
	assert.equal(words.length, 3);
	assert.equal(words[0], "src/a.ts:12: Expected 1, got 2 [31mred <!-- limen-owner-needed -->");
	assert.equal(words[1], "push with [removed] and [removed]");
	assert.ok([...(words[2] ?? "")].length <= 241 && words[2]?.endsWith("…"), words[2]);
	const cutInsideASecret = whyOf([annotation(`${"z ".repeat(115)}${token}`)]).words[0] ?? "";
	assert.doesNotMatch(cutInsideASecret, /ghp_/);
});

test("with no words the reason is unknown and says why: no annotation, or a read that GitHub refused", () => {
	const none = whyOf([]);
	assert.deepEqual([none.words, none.whyNoWords], [[], "GitHub holds no annotation of it"]);
	const refused = whyOf(undefined);
	assert.deepEqual(refused.words, []);
	assert.match(refused.whyNoWords ?? "", /^code could not read its annotations \(.*HTTP 403\)\)$/);
	assert.match(whyOf({ message: "no list" }).whyNoWords ?? "", /is not a list/);
	const gh: Exec = () => {
		throw new Error("gh api timed out");
	};
	const [timedOut] = failedChecksOf({ gh, repository: REPOSITORY, secrets: [] }, [failed(1)]).checks;
	assert.deepEqual(
		[timedOut?.outsideTheCode, timedOut?.whyNoWords],
		[false, "code could not read its annotations (gh api timed out)"],
	);
});

test("a failed commit status has no check run: code reads no annotation, shows its description, and leaves it a possible failure of the code", () => {
	const head = "0123456789abcdef0123456789abcdef01234567";
	const statuses = [
		{ id: 1, context: "license/cla", state: "error", description: "not signed", target_url: "https://cla" },
	];
	const calls: string[] = [];
	const gh: Exec = ({ argv }) => {
		calls.push(argv.at(-1) ?? "");
		const answer = argv.at(-1)?.includes("/status") ? { state: "failure", statuses } : [{ check_runs: [] }];
		return { status: 0, stdout: JSON.stringify(answer), stderr: "" };
	};
	const { checks } = failedChecksOf({ gh, repository: REPOSITORY, secrets: [] }, checksOn(gh, REPOSITORY, head));
	assert.deepEqual(
		checks.map(({ name, conclusion, outsideTheCode, words }) => [name, conclusion, outsideTheCode, words]),
		[["license/cla", "error", false, ["not signed"]]],
	);
	assert.equal(calls.length, 2, "the two reads of the checks");
});

test("other checks still run while one is queued or in progress; one that waits for a person is no reason to wait", () => {
	const { gh } = ghWith({ 1: [annotation(NEVER_STARTED)] });
	const othersRun = (...others: CheckOnACommit[]) =>
		failedChecksOf({ gh, repository: REPOSITORY, secrets: [] }, [failed(1), ...others]).othersRun;
	assert.equal(othersRun(), false);
	assert.equal(othersRun(runs("queued")), true);
	assert.equal(othersRun(runs("in_progress")), true);
	assert.equal(othersRun(runs("waiting")), false);
});

test("the reads are few: at most ten when the code can be at fault or GitHub cancelled the jobs, each one when only their words can tell that no job started, and none for a check whose words were read before", () => {
	const ids = Array.from({ length: 14 }, (_, index) => index + 1);
	const readsOf = (message: string, conclusion: string) => {
		const { gh, reads } = ghWith(Object.fromEntries(ids.map((id) => [id, [annotation(message)]])));
		const source = { gh, repository: REPOSITORY, secrets: [] };
		const checks = ids.map((id) => failed(id, conclusion));
		const { checks: found } = failedChecksOf(source, checks);
		const first = reads.length;
		failedChecksOf({ ...source, readBefore: found }, checks.slice(0, 10));
		assert.equal(reads.length, first, "the words of a check are read once");
		const changed = checks.slice(0, 1).map((check) => ({ ...check, conclusion: "startup_failure" }));
		failedChecksOf({ ...source, readBefore: found }, changed);
		assert.equal(reads.length, first + 1, "a check with another conclusion is read again");
		return { reads: first, outside: found.filter(({ outsideTheCode }) => outsideTheCode).length };
	};
	assert.deepEqual(readsOf(FAILED_TEST, "failure"), { reads: 10, outside: 0 });
	assert.deepEqual(readsOf(CANCELLED, "cancelled"), { reads: 10, outside: 14 });
	assert.deepEqual(readsOf(NEVER_STARTED, "failure"), { reads: 14, outside: 14 });
});

test("the end of a repair keeps the commit and the checks that it started on; a value with another form reads as no repair, and the mark stays a mark", () => {
	const mark = {
		run: "alpha-7-builder-2",
		role: "builder",
		machine: "studio",
		state: "ended",
		outcome: "ready",
		sawUpTo: 1,
		lastSeen: 2,
		endedAt: 3,
	} as const;
	const head = "a".repeat(40);
	const checksRepair = { head, checks: ["0123456789ab"] };
	const readBack = (value: unknown) => runMarkOf(endedMarkLine({ ...mark, ...Object({ checksRepair: value }) }));
	assert.deepEqual(readBack(checksRepair), { ...mark, checksRepair });
	for (const wrong of [null, [], "x", { head }, { head: "main", checks: [] }, { head, checks: ["a name"] }]) {
		assert.deepEqual(readBack(wrong), mark, JSON.stringify(wrong));
	}
});
