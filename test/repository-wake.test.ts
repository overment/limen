import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import { loadTheWakeScript } from "./repository-wake-script.ts";
import {
	AUTHOR,
	bodySent,
	byAPerson,
	byTheApp,
	ISSUE_URL,
	labelEvent,
	markComment,
	mergeEvent,
	PULL_URL,
	questionOfARun,
	REPOSITORY,
	RUN_ID_OF_THE_WORKFLOW,
	WAKE_AUTH,
	worldOf,
} from "./repository-wake-world.ts";

const RUNNING_LABEL_OF_AN_OLDER_LIMEN = "state:running";

const script = await loadTheWakeScript();
const run = worldOf(script.wake);
const FINISH_EVENT = `limen-wake-${RUN_ID_OF_THE_WORKFLOW}`;

test("a public or unknown repository cannot send a wake", async () => {
	const wakes = [run];
	const installed = new URL("../.github/limen-wake.mjs", import.meta.url);
	const workflow = new URL("../.github/workflows/limen-wake.yml", import.meta.url);
	if (existsSync(installed) || existsSync(workflow)) {
		const script = await loadTheWakeScript(fileURLToPath(installed));
		wakes.push(worldOf(script.wake));
	}
	for (const wake of wakes) {
		for (const event of [mergeEvent(), labelEvent("labeled", NEEDS_OWNER_LABEL)]) {
			for (const repository of [undefined, { private: true }, { visibility: "public", private: false }]) {
				const seen = await wake({ event: { ...event, payload: { ...event.payload, repository } } });
				assert.deepEqual([seen.sent, seen.commentReads, seen.code], [[], 0, 0]);
			}
		}
	}
});

test("the label needs-owner wakes the bot with the first text line of the question of Limen", async () => {
	const question = byTheApp(questionOfARun(1, "**Blocked:** The `cart` table has no [index](https://x.test/i)."));
	const seen = await run({
		event: labelEvent("labeled", NEEDS_OWNER_LABEL),
		github: { comments: () => [byTheApp(markComment("builder", 1, "ended", "blocked")), question] },
	});
	assert.equal(seen.code, 0);
	assert.deepEqual(seen.sent[0]?.body, {
		event: "issue.needs-owner",
		status: "blocked",
		job: "The cart keeps its items",
		title: "The cart keeps its items",
		jobId: `${REPOSITORY}#7`,
		plant: REPOSITORY,
		branch: "run/7",
		author: AUTHOR.login,
		reason: "Blocked: The cart table has no index.",
		handoff: "Read the last comment on the issue, then answer on the issue.",
		url: ISSUE_URL,
		finishEvent: FINISH_EVENT,
	});
	assert.equal(seen.sent[0]?.headers.get("idempotency-key"), FINISH_EVENT);
	assert.equal(seen.sent[0]?.headers.get("authorization"), WAKE_AUTH);
	assert.equal(seen.sent[0]?.headers.get("content-type"), "application/json");
	assert.equal(seen.sent.length, 1);
});

test("a question that the loop writes after the label is read again for a short time", async () => {
	const question = byTheApp(questionOfARun(1, "The last 2 runs died."), "2026-12-06T10:00:04Z");
	const old = byTheApp(questionOfARun(1, "An old question."), "2026-12-01T10:00:00Z");
	const seen = await run({
		event: labelEvent("labeled", NEEDS_OWNER_LABEL),
		github: { comments: (read) => (read < 3 ? [old] : [old, question]) },
	});
	assert.equal(seen.commentReads, 3);
	assert.deepEqual(seen.waits, [5000, 5000]);
	assert.equal(bodySent(seen).reason, "The last 2 runs died.");
});

test("with no question of Limen in 30 seconds, the wake says so, and a person's comment is not a reason", async () => {
	const seen = await run({
		event: labelEvent("labeled", NEEDS_OWNER_LABEL),
		github: { comments: () => [byAPerson(`Stop.\n\n<!-- limen-owner-needed -->`)] },
	});
	assert.equal(seen.commentReads, 7);
	assert.equal(
		seen.waits.reduce((sum, wait) => sum + wait, 0),
		30_000,
	);
	const body = bodySent(seen);
	assert.equal(body.event, "issue.needs-owner");
	assert.equal(body.reason, "The label needs-owner was added, and no comment of Limen says why.");
});

test("a merged pull request of a branch of a run wakes the bot with landed", async () => {
	const seen = await run({ event: mergeEvent() });
	const body = bodySent(seen);
	assert.deepEqual([body.event, body.status, body.url], ["pull-request.landed", "landed", PULL_URL]);
	assert.deepEqual(
		[body.title, body.reason, body.jobId],
		["The cart keeps its items", "The cart keeps its items", `${REPOSITORY}#7`],
	);
	assert.equal(body.handoff, "Nothing is left for this issue.");
});

test("a pull request that closed with no merge, of another branch or of a fork, and other events send nothing: needs-owner is the only label that wakes", async () => {
	const events = [
		mergeEvent({ merged: false }),
		mergeEvent({ ref: "feature/cart" }),
		mergeEvent({ ref: "run/7-old" }),
		mergeEvent({ from: "stranger/shop" }),
		labelEvent("labeled", "bug"),
		labelEvent("unlabeled", NEEDS_OWNER_LABEL),
		labelEvent("labeled", "state:answered"),
		labelEvent("labeled", "state:approved"),
		labelEvent("labeled", "review"),
		labelEvent("labeled", RUNNING_LABEL_OF_AN_OLDER_LIMEN),
		labelEvent("unlabeled", RUNNING_LABEL_OF_AN_OLDER_LIMEN),
	];
	for (const event of events) {
		const seen = await run({ event });
		assert.deepEqual([seen.code, seen.sent.length], [0, 0], seen.lines.join("\n"));
	}
});
