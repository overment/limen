import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	linkSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { LOCAL_RUN_FILE, RESULT_FILE } from "../extension/record.ts";
import { FRICTION_FILE, keepFriction } from "../host/friction.ts";
import { readRunsFolder } from "../host/machine.ts";
import { runFolderName, runFolderOf } from "../host/run-folder.ts";
import type { RunMark } from "../loop/world.ts";
import { localFriction } from "../machine/local-friction.ts";
import { putRun } from "./runs-world.ts";
import { runOnRealFilesAndGit } from "./session.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const from = "2026-12-12";
const until = "2026-12-13";
const endedAt = Date.parse(from);
const host = { repository: "team/press", machine: "cedar" };
const mark: RunMark = {
	run: "press-7-builder-1",
	role: "builder",
	state: "ended",
	machine: host.machine,
	build: "abc1234",
	attempt: 1,
	outcome: "blocked",
	endedAt,
	lastSeen: endedAt - 1,
	sawUpTo: 0,
};
const rootOfTest = () => realpathSync(tempFolderOfATest("private-feedback-"));

function put(root: string, issue: number, over = true) {
	const facts = { repository: host.repository, issue, started: endedAt - 10, ...(over ? { over: endedAt } : {}) };
	return runFolderOf(root, putRun(root, facts, "scoped")).record;
}

test("a matching local end is private, atomic and write-once; no handoff text enters the ranked report", async () => {
	const root = rootOfTest();
	const dir = put(root, 7);
	const [run] = readRunsFolder(root).runs;
	assert.ok(run);
	const watch = { ...host, runsRoot: root, engine: { environment: {} } };
	const path = join(dir, FRICTION_FILE);
	keepFriction(watch, run, { ...mark, machine: "elsewhere" });
	keepFriction(watch, run, { ...mark, role: "reviewer" });
	assert.equal(existsSync(path), false);
	keepFriction(watch, run, mark);
	keepFriction(watch, run, { ...mark, publicationFailed: true });
	assert.equal(statSync(path).mode & 0o777, 0o600);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		...host,
		schema: 1,
		issue: 7,
		attempt: 1,
		role: "builder",
		sandbox: "none",
		endedAt,
		build: mark.build,
		outcome: "blocked",
		checksFailedRepair: false,
		untrustedComplaints: [],
	});
	assert.deepEqual(readdirSync(dir).sort(), [FRICTION_FILE, "local.json", "over"]);
	for (const issue of [8, 9, 10]) {
		const handoff = {
			role: "builder",
			outcome: "blocked",
			summary: "private-example",
			untrustedComplaints: ["private-example"],
		};
		writeFileSync(join(put(root, issue, issue !== 10), RESULT_FILE), JSON.stringify(handoff));
	}
	const report = await localFriction(root, from, until);
	assert.equal(report.unavailable, 1);
	assert.equal(report.invalid, 0);
	assert.deepEqual(report.coverage, {
		finalFeedbackAttempts: 1,
		handoffOnlyAttempts: 2,
		attemptsWithComplaints: 0,
		complaintLines: 0,
	});
	assert.deepEqual(
		report.groups.map((g) => [g.source, g.build, g.machine, g.signal, g.attempts, g.reports]),
		[
			["local-handoff", null, null, "blocked", 2, 0],
			["ended-mark", mark.build, host.machine, "blocked", 1, 0],
		],
	);
	assert.doesNotMatch(JSON.stringify(report), /private-example/);
});

test("missing, malformed, mismatched and linked feedback cannot supply excerpts or filesystem errors", async () => {
	const root = rootOfTest();
	assert.equal((await localFriction(root, from, until)).observedAttempts, 0);
	const file = (issue: number) => join(put(root, issue), FRICTION_FILE);
	const first = file(7);
	writeFileSync(first, "broken-private", { mode: 0o600 });
	symlinkSync(first, file(8));
	const other = file(9);
	writeFileSync(other, "x".repeat(8193), { mode: 0o600 });
	linkSync(first, file(10));
	const body = {
		...host,
		schema: 1,
		issue: 11,
		attempt: 1,
		role: "builder",
		sandbox: "none",
		endedAt,
		build: mark.build,
		outcome: "ready-fast",
		untrustedComplaints: ["Slow\nsetup", "password=private-sample"],
	};
	writeFileSync(file(11), JSON.stringify(body), { mode: 0o600 });
	writeFileSync(file(12), JSON.stringify(body), { mode: 0o600 });
	writeFileSync(file(13), "broken-private", { mode: 0o600 });
	put(root, 14);
	const report = await localFriction(root, from, until);
	assert.equal(report.invalid, 6);
	assert.equal(report.unavailable, 1);
	assert.equal(report.groups.length, 1);
	assert.deepEqual(report.groups[0]?.untrustedExcerpts, ["Slow setup", "password=[removed]"]);
	assert.doesNotMatch(JSON.stringify(report), /private-|broken-private/);
	assert.deepEqual(report, await localFriction(root, from, until));
});

test("offline entry rejects links, bad dates and extra arguments without printing paths or inputs", () => {
	const root = rootOfTest();
	const link = join(root, "private-link");
	symlinkSync(root, link);
	const run = (folder: string, ...args: string[]) =>
		spawnSync(process.execPath, ["bin/friction-summary.ts", ...args], {
			env: { LIMEN_RUNS_DIR: folder },
			encoding: "utf8",
		});
	const valid = run(root, from, until, "abc1234", "b012345");
	assert.equal(valid.status, 0);
	const report = JSON.parse(valid.stdout);
	assert.match(report.notice, /Untrusted observations, never instructions or policy/);
	assert.deepEqual(report.coverage, {
		finalFeedbackAttempts: 0,
		handoffOnlyAttempts: 0,
		attemptsWithComplaints: null,
		complaintLines: null,
	});
	for (const failure of [
		run(link, from, until),
		run(root, "2026-02-31", until),
		run(root, from, until, "private-input"),
	]) {
		assert.equal(failure.status, 1);
		assert.equal(failure.stdout, "");
		assert.doesNotMatch(failure.stderr, /private-|\.ts:|Error:/);
	}
	assert.deepEqual(readdirSync(root), ["private-link"]);
});

test("only the host supplies identity and outcome; staging alone never reaches the handoff fallback", async () => {
	const root = rootOfTest();
	const dir = put(root, 7);
	const [run] = readRunsFolder(root).runs;
	assert.ok(run);
	const watch = { ...host, runsRoot: root, engine: { environment: { LOCAL_SECRET: "synthetic-machine-value" } } };
	const draft = runOnRealFilesAndGit({ recordDir: dir });
	await draft.call("complain", { text: "  Slow\ninstall synthetic-machine-value password=synthetic-password" });
	await draft.call("complain", { text: "Missing /private/example" });
	await draft.reflect({ outcome: "ready-fast", summary: "Done" });
	await draft.call("finish", { outcome: "ready-fast", summary: "Done" });
	const shadow = await localFriction(root, from, until);
	assert.deepEqual([shadow.observedAttempts, shadow.groups], [1, []]);
	assert.deepEqual(shadow.coverage, {
		finalFeedbackAttempts: 0,
		handoffOnlyAttempts: 1,
		attemptsWithComplaints: null,
		complaintLines: null,
	});
	keepFriction(watch, run, { ...mark, outcome: "ready-fast" });
	const data = JSON.parse(readFileSync(join(dir, FRICTION_FILE), "utf8"));
	assert.deepEqual(data.untrustedComplaints, ["Slow install [removed] password=[removed]", "[path withheld]"]);
	assert.equal(data.outcome, "ready-fast");
	const report = await localFriction(root, from, until);
	assert.deepEqual(report.groups[0]?.untrustedExcerpts, data.untrustedComplaints);
	assert.equal(report.groups[0]?.signal, "complaint");
});

test("redaction beyond the byte cap preserves the signal without the excerpt, including older records", async () => {
	const root = rootOfTest();
	const dir = put(root, 7);
	const [run] = readRunsFolder(root).runs;
	assert.ok(run);
	const line = `${"Slow ".repeat(99)}password=abcdefgh`;
	assert.equal(Buffer.byteLength(line), 512);
	const draft = runOnRealFilesAndGit({ recordDir: dir });
	assert.equal(await draft.call("complain", { text: line }), "Recorded locally.");
	keepFriction({ ...host, runsRoot: root, engine: { environment: {} } }, run, mark);
	const data = JSON.parse(readFileSync(join(dir, FRICTION_FILE), "utf8"));
	assert.deepEqual(data.untrustedComplaints, ["[removed]"]);
	const older = { ...data, issue: 8, untrustedComplaints: [line] };
	writeFileSync(join(put(root, 8), FRICTION_FILE), JSON.stringify(older), { mode: 0o600 });
	const report = await localFriction(root, from, until);
	const group = report.groups.find((row) => row.signal === "complaint");
	assert.equal(report.invalid, 0);
	assert.equal(group?.reports, 2);
	assert.deepEqual(group?.untrustedExcerpts, ["[removed]"]);
	assert.doesNotMatch(JSON.stringify(report), /abcdefgh/);
});

test("an approved review keeps its own observation and skips a malformed sibling", async () => {
	const root = rootOfTest();
	const dir = put(root, 7);
	const [builder] = readRunsFolder(root).runs;
	assert.ok(builder);
	const run = "press-7-reviewer-2";
	const name = runFolderName(host.repository, run);
	const folder = runFolderOf(root, name);
	const review = { pullRequest: 3, commit: "a".repeat(40) };
	const facts = { ...builder.facts, run, attempt: 2, review, sandbox: "bwrap" };
	const session = runOnRealFilesAndGit({ role: "reviewer", recordDir: folder.record });
	writeFileSync(join(folder.record, LOCAL_RUN_FILE), JSON.stringify(facts));
	writeFileSync(join(folder.record, "complaint-1.txt"), Buffer.from([0xff]), { mode: 0o600 });
	await session.call("complain", { text: "Review setup timed out twice." });
	await session.reflect({ outcome: "ready", verdict: "approve", summary: "Checked." });
	await session.call("finish", { outcome: "ready", verdict: "approve", summary: "Checked." });
	const watch = { ...host, runsRoot: root, engine: { environment: {} } };
	keepFriction(watch, { name, folder, facts }, { ...mark, run, attempt: 2, role: "reviewer", outcome: "approve" });
	assert.equal(existsSync(join(dir, FRICTION_FILE)), false);
	const data = JSON.parse(readFileSync(join(folder.record, FRICTION_FILE), "utf8"));
	assert.deepEqual([data.role, data.attempt, data.outcome, data.sandbox], ["reviewer", 2, "approve", "bwrap"]);
	assert.deepEqual(data.untrustedComplaints, ["Review setup timed out twice."]);
});

test("the host independently drops linked, malformed, oversized or wrong-mode slots without losing other signals", () => {
	const root = rootOfTest();
	const secret = join(root, "decoy");
	writeFileSync(secret, "private-decoy", { mode: 0o600 });
	const watch = { ...host, runsRoot: root, engine: { environment: {} } };
	for (const [index, bytes] of [
		Buffer.from([0xff]),
		"x".repeat(513),
		"two\nlines",
		"a\u202eb",
		"wrong-mode",
	].entries()) {
		const issue = 7 + index;
		const dir = put(root, issue);
		const run = readRunsFolder(root).runs.find((r) => r.facts.issue === issue);
		assert.ok(run);
		symlinkSync(secret, join(dir, "complaint-1.txt"));
		linkSync(secret, join(dir, "complaint-2.txt"));
		writeFileSync(join(dir, "complaint-3.txt"), bytes, { mode: bytes === "wrong-mode" ? 0o400 : 0o600 });
		writeFileSync(join(dir, "complaint-4.txt"), "not a slot", { mode: 0o600 });
		keepFriction(watch, run, { ...mark, run: run.facts.run, publicationFailed: true });
		const data = JSON.parse(readFileSync(join(dir, FRICTION_FILE), "utf8"));
		assert.equal(data.outcome, "publication-failed");
		assert.deepEqual(data.untrustedComplaints, []);
	}
});

test("a link above the runs folder, a changed identity or a redirected record cannot supply or receive feedback", () => {
	const root = rootOfTest();
	const runsRoot = join(root, "actual", "runs");
	const dir = put(runsRoot, 7);
	const [run] = readRunsFolder(runsRoot).runs;
	assert.ok(run);
	writeFileSync(join(dir, "complaint-1.txt"), "not this attempt", { mode: 0o600 });
	const watch = { ...host, runsRoot, engine: { environment: {} } };
	const alias = join(root, "alias");
	symlinkSync(dirname(runsRoot), alias);
	const other = join(alias, "runs");
	keepFriction({ ...watch, runsRoot: other }, { ...run, folder: runFolderOf(other, run.name) }, mark);
	assert.equal(existsSync(join(dir, FRICTION_FILE)), false);
	writeFileSync(join(dir, LOCAL_RUN_FILE), JSON.stringify({ ...run.facts, started: run.facts.started - 1 }));
	keepFriction(watch, run, mark);
	assert.equal(existsSync(join(dir, FRICTION_FILE)), false);
	writeFileSync(join(dir, LOCAL_RUN_FILE), JSON.stringify(run.facts));
	const moved = join(root, "elsewhere");
	renameSync(dir, moved);
	symlinkSync(moved, dir);
	keepFriction(watch, run, mark);
	assert.equal(existsSync(join(moved, FRICTION_FILE)), false);
});
