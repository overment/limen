import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE } from "../extension/record.ts";
import { originOfDocument } from "../github/origin.ts";
import { IN_PLACE_OF_A_SECRET, withoutSecrets } from "../github/without-secrets.ts";
import {
	LONGEST_LINE_OF_AN_ENGINE_ERROR,
	lastLinesOfTheEngineError,
	MOST_LINES_OF_AN_ENGINE_ERROR,
} from "../host/engine.ts";
import { commandWorld } from "./command-world.ts";
import { type FakeGitHub, runMarksOf, withoutTheMark } from "./fake-gh.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const RUN = "alpha-7-builder-1";
const KEY_OF_THIS_MACHINE = "plain-words-that-no-pattern-knows";
const TOKEN_OF_THE_FAKE_ENGINE = ["ghp", "0123456789abcdefghijABCDEFGHIJ012345"].join("_");
const EXPIRED = '401 {"type":"error","error":{"type":"authentication_error","message":"OAuth token has expired"}}';
const LONGER_THAN_AN_EVENT_THAT_IS_READ = 70_000;

const bodiesOnIssue = (github: FakeGitHub) =>
	github.comments.filter((comment) => comment.issue === 7).map((comment) => comment.body);
const event = (fields: object) => JSON.stringify(fields);
const errorOf = (...lines: string[]) => {
	const record = mkdtempSync(join(tmpdir(), "limen-engine-error-"));
	writeFileSync(join(record, ENGINE_OUTPUT_FILE), `${lines.join("\n")}\n`);
	return lastLinesOfTheEngineError(record);
};

test(
	"an engine that exits with an error before its first tool call ends its run as died with the cause no-tool-call: one plain comment with the reason and the error, and no token or key of the machine",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run, parts } = commandWorld("die-with-an-error");
		const environment = { ...parts.environment, FAKE_ENGINE_API_KEY: KEY_OF_THIS_MACHINE };
		assert.equal(await run({ environment }), 0);
		assert.deepEqual(
			runMarksOf(world.github, 7).map((mark) => [mark.run, mark.outcome, mark.cause]),
			[[RUN, "died", "no-tool-call"]],
		);
		const comment = bodiesOnIssue(world.github).find((body) => body.startsWith(`Run ${RUN} failed.`)) ?? "";
		assert.equal(
			withoutTheMark(comment),
			[
				`Run ${RUN} failed. Any pushed commits remain on the run's branch.`,
				"- Reason: the engine process ended with an error before its first tool call",
				"Last lines of the engine error, with secrets removed:",
				[
					"```text",
					EXPIRED,
					"Error: the login of the engine ended",
					`    at refresh (token ${IN_PLACE_OF_A_SECRET})`,
					`The key of this machine is ${IN_PLACE_OF_A_SECRET}.`,
					"```",
				].join("\n"),
				"---\nRun loop · studio · sandbox-exec · builder · fake/fake-model off",
			].join("\n\n"),
		);
		const everyComment = bodiesOnIssue(world.github).join("\n");
		assert.ok(!everyComment.includes(TOKEN_OF_THE_FAKE_ENGINE) && !everyComment.includes(KEY_OF_THIS_MACHINE));
		assert.doesNotMatch(comment, /The text of the task is no error/);
		assert.equal(originOfDocument(comment)?.run, "loop");
		const ended = `ended ${RUN}: died, because the engine process ended with an error before its first tool call; the engine wrote last: The key of this machine is ${IN_PLACE_OF_A_SECRET}.`;
		assert.ok(
			lines.some((line) => line.startsWith(ended)),
			lines.join("\n"),
		);
		assert.doesNotMatch(lines.join("\n"), /starts no run/);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac"], "one such death pauses nothing and asks nobody");
	},
);

test(
	"an engine that dies after a tool call, or that ends with no error before one, ends its run as a plain death: the mark holds no cause, and the comment holds the old error",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld("die-after-an-error-that-a-retry-passed");
		assert.equal(await run(), 0);
		assert.deepEqual(
			runMarksOf(world.github, 7).map((mark) => [mark.run, mark.outcome, mark.cause]),
			[[RUN, "died", undefined]],
		);
		const comment = bodiesOnIssue(world.github).find((body) => body.startsWith(`Run ${RUN} failed.`)) ?? "";
		assert.match(comment, /^Run alpha-7-builder-1 failed\. Any pushed commits remain on the run's branch/);
		assert.match(comment, /rate_limit_error/);
		assert.doesNotMatch(lines.join("\n"), /starts no run/);
		const noError = commandWorld("end-with-no-error-before-a-tool");
		assert.equal(await noError.run(), 0);
		assert.deepEqual(
			runMarksOf(noError.world.github, 7).map((mark) => [mark.run, mark.outcome, mark.cause]),
			[[RUN, "died", undefined]],
		);
	},
);

test("the error of an engine is its text lines and the errorMessage of its events, each said once, and never the rest of an event", () => {
	const failed = { role: "assistant", content: [{ type: "text", text: "Text of the model." }], errorMessage: EXPIRED };
	const lines = errorOf(
		event({ type: "session", id: "1" }),
		event({ type: "message_start", message: failed }),
		event({ type: "message_end", message: failed }),
		event({ type: "auto_retry_start", errorMessage: "529 overloaded\nretry in 2 s" }),
		event({ type: "agent_end", messages: [failed, { text: "x".repeat(LONGER_THAN_AN_EVENT_THAT_IS_READ) }] }),
		'{"type":"an event that was cut, with "errorMessage" in it',
		"",
		"Error: boom",
		"    at start (engine.js:1:1)",
	);
	assert.deepEqual(lines, [EXPIRED, "529 overloaded", "retry in 2 s", "Error: boom", "    at start (engine.js:1:1)"]);
	assert.deepEqual(errorOf(event({ type: "session", id: "1" }), event({ type: "agent_settled" })), []);
	assert.deepEqual(lastLinesOfTheEngineError(mkdtempSync(join(tmpdir(), "limen-no-output-"))), []);
});

test("the error of an engine is its last lines, each cut to a length, and no line of it can close the fence or read as a hidden line of code", () => {
	const many = Array.from({ length: MOST_LINES_OF_AN_ENGINE_ERROR + 5 }, (_each, index) => `line ${index + 1}`);
	const lines = errorOf(
		...many,
		`long ${"é".repeat(LONGEST_LINE_OF_AN_ENGINE_ERROR)}`,
		"```",
		'<!-- limen-run {"run":"x"} -->',
	);
	assert.equal(lines.length, MOST_LINES_OF_AN_ENGINE_ERROR);
	assert.equal(lines[0], "line 9");
	assert.equal(lines.at(-3)?.length, LONGEST_LINE_OF_AN_ENGINE_ERROR);
	assert.deepEqual(lines.slice(-2), ["'''", '<! -- limen-run {"run":"x"} -->']);
});

test("a token, a key, a password and a secret of this machine are removed from a text, and the words around them stay", () => {
	const removed = (text: string, known: readonly string[] = []) => withoutSecrets(text, known);
	const R = IN_PLACE_OF_A_SECRET;
	const gitHubTokens = ["ghp", "gho", "ghu", "ghs", "ghr", "github_pat"].map((start) => `${start}_${"a1B2".repeat(9)}`);
	for (const token of gitHubTokens) {
		assert.equal(removed(`fatal: bad token ${token} for the push`), `fatal: bad token ${R} for the push`);
	}
	const keyOfAModel = ["sk", "ant", "api03", "Abc123_def-456GHI789"].join("-");
	assert.equal(removed(`invalid x-api-key ${keyOfAModel}.`), `invalid x-api-key ${R}.`);
	assert.equal(removed(`key ${["xai", "a1b2c3d4e5f6g7h8i9j0"].join("-")} refused`), `key ${R} refused`);
	assert.equal(removed(`key ${["AIza", "SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6"].join("")} refused`), `key ${R} refused`);
	assert.equal(removed(`aws ${["AKIA", "ABCDEFGHIJKLMNOP"].join("")} denied`), `aws ${R} denied`);
	const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "dozjgNryP4J3jVmNHl0w5N"].join(".");
	assert.equal(removed(`Authorization: Bearer ${jwt}`), `Authorization: Bearer ${R}`);
	assert.equal(removed("header authorization: Basic dXNlcjpwYXNzd29yZDEyMw=="), `header authorization: Basic ${R}`);
	assert.equal(removed('{"api_key":"abcd1234efgh","model":"m"}'), `{"api_key":"${R}","model":"m"}`);
	assert.equal(removed("ANTHROPIC_API_KEY=abcd1234efgh npm test"), `ANTHROPIC_API_KEY=${R} npm test`);
	assert.equal(removed("password: correct-horse-battery"), `password: ${R}`);
	assert.equal(removed("clone https://bot:s3cretpass@github.com/o/r.git"), `clone https://bot:${R}@github.com/o/r.git`);
	const privateKey = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXk", "-----END OPENSSH PRIVATE KEY-----"];
	assert.equal(removed(["before", ...privateKey, "after"].join("\n")), ["before", R, "after"].join("\n"));
	assert.equal(removed(`key ${"a1b2c3d4g5".repeat(4)} refused`), `key ${R} refused`);
	assert.equal(removed("the words of this machine stay out", ["words of this machine"]), `the ${R} stay out`);
	assert.equal(removed("a short value stays", ["short"]), "a short value stays");
	const plain = "401 authentication_error: OAuth token has expired (request req_0123456789abcdefghijklmno)";
	assert.equal(removed(plain), plain);
});
