import assert from "node:assert/strict";
import { test } from "node:test";
import { execOf, isATimeOut, MOST_MS_OF_A_CALL_THAT_NAMES_NO_LIMIT, succeeded, timeOutOf } from "../host/exec.ts";
import { readLogin } from "../machine/read-identity.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const SLEEP = "sleep";
const SECONDS_THAT_NO_TEST_WAITS = "30";
const SHORT_LIMIT_MS = 200;
const LIMIT_THAT_A_SHORT_SLEEP_ENDS_INSIDE_MS = 20_000;
const MS_THAT_THE_SLEEP_WOULD_TAKE = 30_000;

function errorOf(call: () => unknown): unknown {
	try {
		call();
		return undefined;
	} catch (error) {
		return error;
	}
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : "");

test(
	"a sleeping child process that is over the limit of its call ends as timed out: the runner ends it and throws an error that names the call and says that it timed out",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		const startedAt = Date.now();
		const error = errorOf(() =>
			succeeded(execOf(SLEEP)({ argv: [SECONDS_THAT_NO_TEST_WAITS], timeoutMs: SHORT_LIMIT_MS }), "the sleep"),
		);
		assert.equal(messageOf(error), "sleep 30 timed out: it did not end within 0.2 s, so Limen ended it.");
		assert.equal(isATimeOut(error), true);
		assert.ok(Date.now() - startedAt < MS_THAT_THE_SLEEP_WOULD_TAKE, "the child did not run to its end");
	},
);

test(
	"a call that names no limit gets the limit of the runner, which is 60 seconds, and a call that names its own limit keeps it",
	TEST_THAT_STARTS_PROCESSES,
	() => {
		assert.equal(MOST_MS_OF_A_CALL_THAT_NAMES_NO_LIMIT, 60_000);
		const sleep = execOf(SLEEP, SHORT_LIMIT_MS);
		const withNoLimitOfItsOwn = errorOf(() => sleep({ argv: [SECONDS_THAT_NO_TEST_WAITS] }));
		assert.equal(messageOf(withNoLimitOfItsOwn), "sleep 30 timed out: it did not end within 0.2 s, so Limen ended it.");
		const withItsOwnLimit = sleep({ argv: ["0.5"], timeoutMs: LIMIT_THAT_A_SHORT_SLEEP_ENDS_INSIDE_MS });
		assert.equal(withItsOwnLimit.status, 0, "the limit of the runner, which is shorter than the sleep, did not end it");
	},
);

test("a child with an explicit environment receives only the named variables, not the operator's PATH", () => {
	const node = execOf(process.execPath);
	const argv = ["-e", "console.log(process.env.MODE, process.env.PATH === undefined)"];
	const answer = node({ argv, environment: { MODE: "isolated" }, inheritEnvironment: false });
	assert.equal(succeeded(answer, "isolated call"), "isolated true\n");
});

test("a call that ends inside its limit, a call that fails and a program that is not there do not read as timed out", () => {
	assert.equal(execOf("git")({ argv: ["--version"] }).status, 0);
	const failed = errorOf(() => succeeded(execOf("git")({ argv: ["no-such-verb"] }), "git no-such-verb"));
	assert.match(messageOf(failed), /^git no-such-verb failed \(exit 1\): /);
	assert.equal(isATimeOut(failed), false);
	assert.equal(execOf("limen-no-such-program")({ argv: [] }).status, 127);
});

test("the error of a timed-out call names a long call by its first 120 letters, on one line", () => {
	const query = `query=${"x".repeat(200)}`;
	const long = timeOutOf("gh", ["api", "graphql", "-f", query], 60_000).message;
	assert.equal(
		long,
		`${`gh api graphql -f ${query}`.slice(0, 120)}... timed out: it did not end within 60 s, so Limen ended it.`,
	);
	const manyLines = timeOutOf("gh", ["issue", "comment", "--body", "first line\nsecond line"], 60_000).message;
	assert.equal(
		manyLines,
		"gh issue comment --body first line... timed out: it did not end within 60 s, so Limen ended it.",
	);
});

test("a gh that times out gives the doctor a login problem with the line of the call, and no error", () => {
	const stalled = () => {
		throw timeOutOf("gh", ["--version"], 60_000);
	};
	assert.deepEqual(readLogin(stalled, {}), {
		problem: "gh --version timed out: it did not end within 60 s, so Limen ended it.",
		installed: true,
		tokenGiven: false,
	});
});
