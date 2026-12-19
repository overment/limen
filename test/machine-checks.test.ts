import assert from "node:assert/strict";
import { test } from "node:test";
import { type Answer, type Call, timeOutOf } from "../host/exec.ts";
import { type Check, type CheckResult, requiredPassed, runChecks } from "../machine/check.ts";
import { nodeCheck, piCheck } from "../machine/check-machine.ts";

const PASS: CheckResult = { status: "pass", detail: "fine" };
const FAIL: CheckResult = { status: "fail", detail: "broken", fix: "mend it" };

function checkOf(id: string, result: CheckResult, more: Partial<Check> = {}): Check & { readonly ran: string[] } {
	const ran: string[] = [];
	return {
		id,
		title: id.toUpperCase(),
		required: true,
		run: () => {
			ran.push(id);
			return result;
		},
		...more,
		ran,
	};
}

const programAnswering =
	(answer: Answer, calls: Call[] = []) =>
	(call: Call) => {
		calls.push(call);
		return answer;
	};

test("checks run in order, and a check whose needed check failed or was skipped is skipped with that reason and never runs", async () => {
	const later = checkOf("bridge", PASS, { needs: "pi" });
	const last = checkOf("login", PASS, { needs: "bridge" });
	const findings = await runChecks([checkOf("node", PASS), checkOf("pi", FAIL), later, last]);
	assert.deepEqual(
		findings.map(({ id, status, detail }) => `${id} ${status}: ${detail}`),
		[
			"node pass: fine",
			"pi fail: broken",
			"bridge skipped: It needs PI, which failed.",
			"login skipped: It needs BRIDGE, which was skipped.",
		],
	);
	assert.deepEqual([...later.ran, ...last.ran], []);
	const unknown = await runChecks([checkOf("bridge", PASS, { needs: "pi" })]);
	assert.equal(unknown[0]?.detail, "It needs the check pi, which did not run before it.");
});

test("the required checks pass only when each is a pass or a warning; a check that is not required never fails the run", async () => {
	const warning: CheckResult = { status: "warning", detail: "odd", fix: "look" };
	assert.equal(requiredPassed(await runChecks([checkOf("a", PASS), checkOf("b", warning)])), true);
	assert.equal(requiredPassed(await runChecks([checkOf("a", PASS), checkOf("b", FAIL, { required: false })])), true);
	assert.equal(requiredPassed(await runChecks([checkOf("a", FAIL), checkOf("b", PASS)])), false);
	assert.equal(requiredPassed(await runChecks([checkOf("b", PASS, { needs: "a" })])), false);
});

test("a check that throws or rejects is a failure that says so, and the next check still runs", async () => {
	const throwing: Check = {
		id: "x",
		title: "X",
		required: true,
		run: () => {
			throw new Error("no such file");
		},
	};
	const rejecting: Check = { ...throwing, id: "z", run: () => Promise.reject(new Error("timed out")) };
	const findings = await runChecks([throwing, rejecting, checkOf("y", PASS)]);
	assert.deepEqual(
		findings.map(({ status, detail }) => `${status}: ${detail}`),
		["fail: The check itself failed: no such file", "fail: The check itself failed: timed out", "pass: fine"],
	);
});

test("a check whose call timed out fails with the line of the call, and its fix does not name a fault of the check", async () => {
	const timedOut: Check = {
		id: "x",
		title: "X",
		required: true,
		run: () => {
			throw timeOutOf("gh", ["api", "user"], 60_000);
		},
	};
	const [finding, next] = await runChecks([timedOut, checkOf("y", PASS)]);
	assert.equal(finding?.status, "fail");
	assert.equal(finding?.detail, "gh api user timed out: it did not end within 60 s, so Limen ended it.");
	assert.match(finding && "fix" in finding ? finding.fix : "", /^Run the command again\./);
	assert.equal(next?.status, "pass");
});

test("the node check compares the running Node with the engines range of package.json", async () => {
	const resultFor = async (nodeVersion: string, engines: string) => await nodeCheck({ nodeVersion, engines }).run();
	assert.deepEqual(await resultFor("24.1.0", ">=24"), { status: "pass", detail: "Node 24.1.0; Limen needs >=24." });
	assert.equal((await resultFor("v25.0.0", ">=24.2")).status, "pass");
	assert.equal((await resultFor("24.1.0", ">=24.1.0")).status, "pass");
	assert.deepEqual(await resultFor("22.9.0", ">=24"), {
		status: "fail",
		detail: "Node 22.9.0 runs this command; Limen needs >=24.",
		fix: "Install Node 24 or later (for example: nvm install 24), then run limen doctor again.",
	});
	assert.equal((await resultFor("24.1.9", ">=24.2")).status, "fail");
	assert.equal((await resultFor("24.1.0", "^24")).status, "fail");
});

test("the pi check runs pi --version and tells a missing program, a failing one and one with no version apart", async () => {
	const calls: Call[] = [];
	const passed = await piCheck(programAnswering({ status: 0, stdout: "1.5.0\n", stderr: "" }, calls)).run();
	assert.deepEqual(passed, { status: "pass", detail: "pi 1.5.0" });
	assert.deepEqual(
		calls.map(({ argv }) => argv),
		[["--version"]],
	);
	const missing = await piCheck(programAnswering({ status: 127, stdout: "", stderr: "spawnSync pi ENOENT" })).run();
	assert.deepEqual(missing, {
		status: "fail",
		detail: "pi is not on PATH.",
		fix: "Install Pi: npm install -g @earendil-works/pi-coding-agent, then run limen doctor again.",
	});
	const failing = await piCheck(programAnswering({ status: 1, stdout: "", stderr: "\nError: bad config\n" })).run();
	assert.equal(failing.detail, "pi --version ended with exit code 1: Error: bad config");
	const noVersion = await piCheck(programAnswering({ status: 0, stdout: "hello\n", stderr: "" })).run();
	assert.equal(noVersion.status, "fail");
	assert.equal(noVersion.detail, "pi --version printed no version: hello");
});
