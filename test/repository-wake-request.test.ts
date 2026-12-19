import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { loadTheWakeScript, WAKE_SCRIPT } from "./repository-wake-script.ts";
import {
	BODY_OF_AN_ANSWER_OF_THE_BOT,
	type BotAnswer,
	mergeEvent,
	type Scene,
	type Seen,
	WAKE_TOKEN,
	WAKE_URL,
	worldOf,
} from "./repository-wake-world.ts";

const script = await loadTheWakeScript();
const run = worldOf(script.wake);
const landed: Scene = { event: mergeEvent() };
const answered = (bot: readonly BotAnswer[]) => run({ ...landed, bot });

test("a wrong address sends nothing and ends with 1", async () => {
	const addresses = [
		"http://bot.example.org/hook",
		"https://user:pass@bot.example.org/hook",
		"https://bot.example.org/hook#part",
		"https://bot.example.org/hook#",
		"bot.example.org/hook",
		"",
	];
	for (const address of addresses) {
		const seen = await run({ ...landed, env: { LIMEN_WAKE_URL: address } });
		assert.deepEqual([seen.code, seen.sent.length], [1, 0], address);
		assert.match(seen.lines.join("\n"), /LIMEN_WAKE_URL .*nothing was sent/);
	}
});

test("a wrong credential sends nothing and ends with 1", async () => {
	const credentials = [
		"",
		WAKE_TOKEN,
		`bearer ${WAKE_TOKEN}`,
		"Bearer a b",
		"Bearer a=b",
		"Bearer ",
		`Bearer ${WAKE_TOKEN}\n`,
	];
	for (const credential of credentials) {
		const seen = await run({ ...landed, env: { LIMEN_WAKE_AUTH: credential } });
		assert.deepEqual([seen.code, seen.sent.length], [1, 0], credential);
		assert.match(seen.lines.join("\n"), /LIMEN_WAKE_AUTH .*nothing was sent/);
	}
});

test("with no secret set, the script says not configured in one line and ends with 0", async () => {
	const seen = await run({ ...landed, env: { LIMEN_WAKE_URL: undefined, LIMEN_WAKE_AUTH: undefined } });
	assert.deepEqual([seen.code, seen.sent.length, seen.commentReads], [0, 0, 0]);
	assert.equal(seen.lines.length, 1);
	assert.match(seen.lines[0] ?? "", /not configured/);
});

test("no answer, 408, 429 and 5xx are tried again, 3 tries in all, with a wait that grows", async () => {
	const failed = await answered([429, 503, "no answer"]);
	assert.deepEqual([failed.code, failed.sent.length], [1, 3]);
	assert.deepEqual(failed.waits, [2000, 4000]);
	assert.match(
		failed.lines.join("\n"),
		/HTTP 429, try 1 of 3[\s\S]*HTTP 503, try 2 of 3[\s\S]*no answer \(ENOTFOUND\), try 3 of 3/,
	);
	const late = await answered([408, 500, 204]);
	assert.deepEqual([late.code, late.sent.length], [0, 3]);
});

test("each other answer is final, and no redirect is followed", async () => {
	for (const status of [400, 401, 404, 302, 301]) {
		const seen = await answered([status]);
		assert.deepEqual([seen.code, seen.sent.length, seen.waits], [1, 1, []], String(status));
		assert.equal(seen.sent[0]?.redirect, "manual");
	}
});

test("an accepted wake ends with 0, and says that it does not prove that a bot woke", async () => {
	const seen = await answered([202]);
	assert.equal(seen.code, 0);
	assert.match(seen.lines.join("\n"), /pull-request\.landed for acme\/shop#7, limen-wake-4242: HTTP 202, try 1 of 3/);
	assert.match(seen.lines.join("\n"), /does not prove that a bot woke/);
});

test("the header Idempotency-Key is the finishEvent: the same on a re-run, other for a later event", async () => {
	const first = await run(landed);
	const again = await run(landed);
	const later = await run({ ...landed, env: { GITHUB_RUN_ID: "4300" } });
	const keyOf = (seen: Seen) => seen.sent[0]?.headers.get("idempotency-key");
	assert.equal(keyOf(first), "limen-wake-4242");
	assert.equal(keyOf(again), keyOf(first));
	assert.equal(keyOf(later), "limen-wake-4300");
	const noRunId = await run({ ...landed, env: { GITHUB_RUN_ID: undefined } });
	assert.deepEqual([noRunId.code, noRunId.sent.length], [1, 0]);
});

test("a read of GitHub that fails sends nothing and ends with 1", async () => {
	const seen = await run({ ...landed, env: { GITHUB_API_URL: "https://api.github.com/elsewhere/" } });
	assert.deepEqual([seen.code, seen.sent.length], [1, 0]);
	assert.match(
		seen.lines.join("\n"),
		/a read failed, so nothing was sent: GitHub answered HTTP 404 to the read of issues\/7$/,
	);
});

test("no output holds the address, the credential or a body of an answer", async () => {
	const scenes: Scene[] = [
		{ ...landed, env: { LIMEN_WAKE_URL: `${WAKE_URL}#part` } },
		{ ...landed, env: { LIMEN_WAKE_AUTH: `Token ${WAKE_TOKEN}` } },
		{ ...landed, bot: ["no answer", 503, 400] },
		{ ...landed, bot: [302] },
		{ ...landed, bot: [200] },
		{ ...landed, env: { GITHUB_API_URL: "https://api.github.com/elsewhere/" } },
	];
	const everyLine = (await Promise.all(scenes.map(run))).flatMap((seen) => seen.lines);
	assert.ok(everyLine.length >= 10);
	const output = everyLine.join("\n");
	for (const secret of [WAKE_URL, new URL(WAKE_URL).host, WAKE_TOKEN, BODY_OF_AN_ANSWER_OF_THE_BOT]) {
		assert.ok(!output.includes(secret), `the output holds ${secret}`);
	}
});

test("the script as a program, with no secret set, says not configured and ends with 0", async () => {
	const { stdout } = await promisify(execFile)(process.execPath, [WAKE_SCRIPT], {
		env: { PATH: process.env.PATH ?? "", GITHUB_EVENT_NAME: "issues" },
	});
	assert.match(stdout, /^limen-wake: not configured: .*\n$/);
});
