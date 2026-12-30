import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { loadTheWakeScript, WAKE_SCRIPT } from "./repository-wake-script.ts";
import {
	ANN,
	ago,
	BEN,
	comment,
	event,
	finderOf,
	issue,
	LIMEN,
	pull,
	question,
	RUN_ID_OF_THE_WORKFLOW,
} from "./repository-wake-world.ts";

const script = await loadTheWakeScript();
const WAKE_URL = "https://bot.example.org/hooks/limen";
const TOKEN = "s3cr3t-token_value~1+2/3==";
const PERSON_URL = "https://ann.example.net/hook";
const TOKEN_OF_THE_PERSON = "ann-token";
const BODY_OF_AN_ANSWER = "a body that the bot answered";
const TEAM = { LIMEN_WAKE_URL: WAKE_URL, LIMEN_WAKE_AUTH: `Bearer ${TOKEN}` };
const PERSON = { LIMEN_WAKE_PERSON_URL: PERSON_URL, LIMEN_WAKE_PERSON_AUTH: `Bearer ${TOKEN_OF_THE_PERSON}` };
const FOR_ANN = { to: 11, name: "x", key: "-11", body: { event: "issue.mentioned", jobId: "acme/shop#7" } };
const FOR_THE_TEAM = { ...FOR_ANN, to: 0, key: "" };

type Answer = number | "no answer";
type Scene = {
	readonly wake?: object;
	readonly env?: Record<string, string | undefined>;
	readonly bot?: readonly Answer[];
};

async function sent({ wake = FOR_ANN, env = {}, bot = [200] }: Scene) {
	const requests: { url: string; headers: Headers; body: Record<string, unknown>; redirect: string | undefined }[] = [];
	const lines: string[] = [];
	const waits: number[] = [];
	const code = await script.send({
		env: { GITHUB_RUN_ID: RUN_ID_OF_THE_WORKFLOW, LIMEN_WAKE: JSON.stringify(wake), ...TEAM, ...env },
		readEvent: () => assert.fail("the job that sends reads no event"),
		readRule: () => assert.fail("the job that sends reads no rule"),
		now: () => 0,
		fetch: async (url, init) => {
			const answer = bot[Math.min(requests.length, bot.length - 1)] ?? 200;
			requests.push({
				url,
				headers: new Headers(init.headers),
				body: JSON.parse(String(init.body)),
				redirect: init.redirect,
			});
			if (answer === "no answer") {
				throw new TypeError(`fetch failed to ${url}`, { cause: { code: "ENOTFOUND", message: url } });
			}
			return new Response([204, 302].includes(answer) ? null : BODY_OF_AN_ANSWER, { status: answer });
		},
		sleep: async (ms) => {
			waits.push(ms);
		},
		log: (line) => {
			lines.push(line);
		},
		output: () => assert.fail("the job that sends has no output"),
	});
	return { code, requests, waits, text: lines.join("\n") };
}
const receivers = (seen: Awaited<ReturnType<typeof sent>>) =>
	seen.requests.map((each) => [each.url, each.headers.get("authorization")]);

test("the guide shows the POST bodies for a question, an approval reminder and a mention", async () => {
	const guide = readFileSync(new URL("../docs/wake.md", import.meta.url), "utf8");
	const examples = Array.from(guide.matchAll(/^```json\n([\s\S]*?)\n```$/gm), ([, json = ""]) => JSON.parse(json));
	const find = finderOf(script.find);
	const scenes = [
		{
			event: event("issues", { action: "labeled", issue: issue(), label: { name: "needs-owner" }, sender: LIMEN }),
			github: { "issues/7/comments": [question("Should the cart survive sign-out?")] },
		},
		{
			event: event("schedule", {}),
			github: {
				issues: [],
				pulls: [pull()],
				"pulls/8/reviews": [{ user: LIMEN, state: "APPROVED", commit_id: pull().head.sha, submitted_at: ago(5) }],
			},
		},
		{
			event: event("issue_comment", {
				action: "created",
				issue: issue(),
				comment: comment(BEN, "@ann which test covers sign-out?"),
				sender: BEN,
			}),
		},
	];
	const bodies = [];
	for (const [index, scene] of scenes.entries()) {
		const { wakes } = await find(scene);
		assert.equal(wakes.length, 1);
		const [wake] = wakes;
		assert.ok(wake);
		const env = { ...PERSON, GITHUB_RUN_ID: String(4242 + index) };
		const { requests } = await sent({ wake, env });
		assert.equal(requests.length, 1);
		bodies.push(requests[0]?.body);
	}
	assert.deepEqual(examples, bodies);
});

test("the bot of the person gets the wake with its own credential, and a person with no bot has the default bot", async () => {
	const own = await sent({ env: PERSON });
	assert.deepEqual(receivers(own), [[PERSON_URL, `Bearer ${TOKEN_OF_THE_PERSON}`]]);
	assert.match(own.text, /goes to the bot of this person$/m);
	assert.deepEqual(own.requests[0]?.body, { ...FOR_ANN.body, finishEvent: "limen-wake-4242-11" });
	assert.equal(own.requests[0]?.headers.get("idempotency-key"), "limen-wake-4242-11");
	const none = await sent({ env: { LIMEN_WAKE_PERSON_URL: "", LIMEN_WAKE_PERSON_AUTH: "" } });
	assert.deepEqual(receivers(none), [[WAKE_URL, `Bearer ${TOKEN}`]]);
	const team = await sent({ wake: FOR_THE_TEAM });
	assert.equal(team.requests[0]?.headers.get("idempotency-key"), "limen-wake-4242");
});

test("a bot that is half set sends nothing, also not to the default bot, and the log names the secret", async () => {
	const halves = [
		[{ ...PERSON, LIMEN_WAKE_PERSON_AUTH: "" }, "LIMEN_WAKE_AUTH_11"],
		[{ ...PERSON, LIMEN_WAKE_PERSON_URL: "" }, "LIMEN_WAKE_URL_11"],
		[{ LIMEN_WAKE_AUTH: "" }, "LIMEN_WAKE_AUTH"],
		[{ LIMEN_WAKE_URL: "" }, "LIMEN_WAKE_URL"],
	] as const;
	for (const [env, name] of halves) {
		const seen = await sent({ env });
		assert.deepEqual([seen.code, seen.requests.length], [1, 0], name);
		assert.match(seen.text, new RegExp(`the secret ${name} .*nothing was sent`));
	}
});

test("a wrong address or credential sends nothing", async () => {
	const addresses = [
		"http://bot.example.org/hook",
		"https://user:pass@bot.example.org/hook",
		`${WAKE_URL}#`,
		"bot.example.org/hook",
	];
	const credentials = [TOKEN, `bearer ${TOKEN}`, "Bearer a b", "Bearer a=b", "Bearer ", `Bearer ${TOKEN}\n`];
	const wrong = [
		...addresses.map((url) => ({ LIMEN_WAKE_URL: url })),
		...credentials.map((auth) => ({ LIMEN_WAKE_AUTH: auth })),
	];
	for (const env of [...wrong, { GITHUB_RUN_ID: undefined }]) {
		const seen = await sent({ env });
		assert.deepEqual([seen.code, seen.requests.length], [1, 0], JSON.stringify(env));
	}
});

test("with no bot at all the job says not configured and is green", async () => {
	const seen = await sent({ env: { LIMEN_WAKE_URL: undefined, LIMEN_WAKE_AUTH: undefined } });
	assert.deepEqual([seen.code, seen.requests.length], [0, 0]);
	assert.match(seen.text, /^limen-wake: not configured: .*$/);
});

test("no answer, 408, 429 and 5xx are tried again, 3 tries in all; each other answer is final and no redirect is followed", async () => {
	const failed = await sent({ bot: [429, 503, "no answer"] });
	assert.deepEqual([failed.code, failed.requests.length, failed.waits], [1, 3, [2000, 4000]]);
	assert.match(
		failed.text,
		/HTTP 429, try 1 of 3[\s\S]*HTTP 503, try 2 of 3[\s\S]*no answer \(ENOTFOUND\), try 3 of 3/,
	);
	const late = await sent({ bot: [408, 500, 204] });
	assert.deepEqual([late.code, late.requests.length], [0, 3]);
	assert.match(late.text, /does not prove that a bot woke/);
	for (const status of [400, 401, 404, 302]) {
		const seen = await sent({ bot: [status] });
		assert.deepEqual([seen.code, seen.requests.length, seen.requests[0]?.redirect], [1, 1, "manual"], String(status));
	}
});

test("no output holds an address, a credential or a body of an answer", async () => {
	const scenes: Scene[] = [
		{ env: { LIMEN_WAKE_URL: `${WAKE_URL}#part` } },
		{ env: { LIMEN_WAKE_AUTH: `Token ${TOKEN}` } },
		{ bot: ["no answer", 503, 400] },
		{ bot: [302] },
		{},
		{ env: PERSON },
	];
	const output = (await Promise.all(scenes.map(sent))).map((seen) => seen.text).join("\n");
	for (const secret of [
		WAKE_URL,
		"bot.example.org",
		"ann.example.net",
		TOKEN,
		TOKEN_OF_THE_PERSON,
		BODY_OF_AN_ANSWER,
	]) {
		assert.ok(!output.includes(secret), `the output holds ${secret}`);
	}
});

test("the script as a program writes one line of JSON for the next job, also for a text with many lines", async () => {
	const folder = mkdtempSync(join(tmpdir(), "limen-wake-"));
	const [file, output] = [join(folder, "event.json"), join(folder, "output")];
	const assigned = event("issues", {
		action: "assigned",
		issue: issue({ title: "One\nwakes=[]" }),
		assignee: BEN,
		sender: ANN,
	});
	writeFileSync(file, JSON.stringify({ ...assigned.payload, comment: comment(ANN, "x") }));
	writeFileSync(output, "");
	const env = {
		PATH: process.env.PATH ?? "",
		GITHUB_EVENT_NAME: "issues",
		GITHUB_EVENT_PATH: file,
		GITHUB_OUTPUT: output,
	};
	await promisify(execFile)(process.execPath, [WAKE_SCRIPT, "find"], { env });
	const written = readFileSync(output, "utf8");
	assert.match(written, /^wakes=\[\{"to":22,.*\}\]\n$/);
	await assert.rejects(promisify(execFile)(process.execPath, [WAKE_SCRIPT], { env }), { code: 2 });
});
