import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import { loadTheWakeScript, WAKE_SCRIPT } from "./repository-wake-script.ts";
import { AUTHOR, bodySent, labelEvent, mergeEvent, WAKE_AUTH, WAKE_URL, worldOf } from "./repository-wake-world.ts";

const script = await loadTheWakeScript();
const run = worldOf(script.wake);
const author = worldOf(script.nameTheAuthor);
const EVENTS = [mergeEvent(), labelEvent("labeled", NEEDS_OWNER_LABEL)];
const TOKEN_OF_THE_FRIEND = "friend-token";
const FRIEND = {
	LIMEN_WAKE_AUTHOR: String(AUTHOR.id),
	LIMEN_WAKE_AUTHOR_URL: "https://friend.example.net/hook",
	LIMEN_WAKE_AUTHOR_AUTH: `Bearer ${TOKEN_OF_THE_FRIEND}`,
};

test("the wake of an issue goes to the bot of its author, once and to nobody else, for a question and for a merge", async () => {
	for (const event of EVENTS) {
		const seen = await run({ event, env: FRIEND });
		assert.equal(seen.code, 0);
		assert.deepEqual(
			seen.sent.map((each) => [each.url, each.headers.get("authorization")]),
			[[FRIEND.LIMEN_WAKE_AUTHOR_URL, FRIEND.LIMEN_WAKE_AUTHOR_AUTH]],
		);
		assert.equal(bodySent(seen).author, AUTHOR.login);
		assert.match(seen.lines.join("\n"), / goes to the bot of the author of the issue$/m);
		assert.ok(!seen.lines.join("\n").includes("friend.example.net"));
	}
});

test("an author with no bot wakes the default bot, as in a repository with one bot", async () => {
	for (const event of EVENTS) {
		const env = { LIMEN_WAKE_AUTHOR: String(AUTHOR.id), LIMEN_WAKE_AUTHOR_URL: "", LIMEN_WAKE_AUTHOR_AUTH: "" };
		const seen = await run({ event, env });
		assert.deepEqual(
			seen.sent.map((each) => [each.url, each.headers.get("authorization")]),
			[[WAKE_URL, WAKE_AUTH]],
		);
		assert.match(seen.lines.join("\n"), / goes to the default bot$/m);
	}
});

test("a bot of an author that is half set sends nothing, also not to the default bot, and the log names the secret", async () => {
	const halves = [
		[{ ...FRIEND, LIMEN_WAKE_AUTHOR_AUTH: "" }, "LIMEN_WAKE_AUTH_4711"],
		[{ ...FRIEND, LIMEN_WAKE_AUTHOR_URL: "" }, "LIMEN_WAKE_URL_4711"],
	] as const;
	for (const [env, name] of halves) {
		const seen = await run({ event: mergeEvent(), env });
		assert.deepEqual([seen.code, seen.sent.length], [1, 0]);
		assert.match(seen.lines.join("\n"), new RegExp(`the secret ${name} .*nothing was sent`));
	}
});

test("a repository can have bots of persons and no default bot", async () => {
	const none = { LIMEN_WAKE_URL: undefined, LIMEN_WAKE_AUTH: undefined };
	const own = await run({ event: mergeEvent(), env: { ...none, ...FRIEND } });
	assert.deepEqual([own.code, own.sent.length], [0, 1]);
	const other = await run({ event: mergeEvent(), env: none });
	assert.deepEqual([other.code, other.sent.length], [0, 0]);
});

test("the first step names the id of a person who opened the issue, and nobody for an App or an event that wakes nobody", async () => {
	for (const event of EVENTS) {
		const seen = await author({ event });
		assert.deepEqual([seen.code, seen.outputs, seen.sent.length], [0, ["id=4711"], 0]);
	}
	const opened = labelEvent("labeled", NEEDS_OWNER_LABEL);
	const byUser = (user: object | null) => ({
		...opened,
		payload: { ...opened.payload, issue: { ...opened.payload.issue, user } },
	});
	const nobody = [
		byUser({ login: "limen-builder[bot]", id: 12, type: "Bot" }),
		byUser({ login: "octo", id: "4711\nid=1", type: "User" }),
		byUser(null),
		labelEvent("labeled", "bug"),
		mergeEvent({ merged: false }),
		{ ...opened, payload: { ...opened.payload, repository: { visibility: "public", private: false } } },
	];
	for (const event of nobody) {
		const seen = await author({ event });
		assert.deepEqual([seen.code, seen.outputs], [0, []]);
	}
	const unread = await author({ event: mergeEvent(), env: { GITHUB_API_URL: "https://api.github.com/elsewhere" } });
	assert.deepEqual([unread.code, unread.outputs], [1, []]);
});

test("the script as a program writes the author for the next step of the workflow", async () => {
	const folder = mkdtempSync(join(tmpdir(), "limen-wake-author-"));
	const [event, output] = [join(folder, "event.json"), join(folder, "output")];
	writeFileSync(event, JSON.stringify(labelEvent("labeled", NEEDS_OWNER_LABEL).payload));
	writeFileSync(output, "");
	await promisify(execFile)(process.execPath, [WAKE_SCRIPT, "author"], {
		env: {
			PATH: process.env.PATH ?? "",
			GITHUB_EVENT_NAME: "issues",
			GITHUB_EVENT_PATH: event,
			GITHUB_OUTPUT: output,
		},
	});
	assert.equal(readFileSync(output, "utf8"), "id=4711\n");
});
