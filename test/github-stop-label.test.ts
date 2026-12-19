import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommentOnGitHub } from "../github/comments.ts";
import { readStopLabel, stopComment } from "../github/label-events.ts";
import { originOfDocument } from "../github/origin.ts";
import { loadTemplates } from "../github/templates.ts";
import type { Exec } from "../host/exec.ts";

const ORIGIN = { run: "loop", machine: "studio", sandbox: "sandbox-exec", role: "builder", model: "fake off" } as const;
const WRITER = "limen-builder[bot]";
const templates = loadTemplates();
const at = (seconds: number) => Date.parse("2026-12-10T04:00:00Z") + seconds * 1000;
const labelEvent = (event: string, name: string, seconds: number, login: string | null) => ({
	event,
	label: { name },
	created_at: new Date(at(seconds)).toISOString(),
	actor: login === null ? null : { login },
});
const ghWithEvents =
	(events: readonly unknown[]): Exec =>
	({ argv }) => {
		assert.deepEqual(argv, ["api", "--paginate", "--slurp", "repos/octo/alpha/issues/7/events?per_page=100"]);
		return { status: 0, stdout: JSON.stringify([events.slice(0, 1), events.slice(1)]), stderr: "" };
	};
const comment = (body: string, seconds: number, login = WRITER): CommentOnGitHub => ({
	id: seconds,
	body,
	at: at(seconds),
	login,
	isBot: true,
});
const said = stopComment(templates, { by: "octo", at: "a time", run: "alpha-7-builder-1" }, ORIGIN);

test("the comment of a stop names who added the label and when, and the run that it stopped or that no run was live; it ends with the origin line, so the read side takes it for no input", () => {
	assert.match(said, /^Limen stopped alpha-7-builder-1\./);
	assert.ok(said.includes("octo added `stop` at a time."), said);
	assert.ok(said.includes("Remove `stop` to resume."), said);
	assert.ok(said.includes('\n<!-- limen-stop {"run":"alpha-7-builder-1"} -->\n'), said);
	assert.deepEqual(originOfDocument(said), ORIGIN);
	const withNoRun = stopComment(templates, { by: "unknown", at: "unknown", run: undefined }, ORIGIN);
	assert.match(withNoRun, /^Work is paused\. No run was active when Limen saw `stop`\./);
	assert.ok(withNoRun.includes("unknown added `stop` at unknown."), withNoRun);
	assert.ok(withNoRun.includes("\n<!-- limen-stop {} -->\n"), withNoRun);
});

test("the read of the label stop takes the newest event that added it, on any page and in any case of its letters, and a stop is said only by a comment of the writer that is not older than that event: so a label that a person adds again gets its own comment", () => {
	const events = [
		labelEvent("labeled", "stop", 10, "octo"),
		labelEvent("labeled", "needs-owner", 20, "limen-builder[bot]"),
		labelEvent("unlabeled", "stop", 30, "octo"),
		labelEvent("labeled", "Stop", 40, "eva"),
		labelEvent("unlabeled", "run:mac", 50, "octo"),
	];
	const read = (comments: readonly CommentOnGitHub[], listed: readonly unknown[] = events) =>
		readStopLabel(ghWithEvents(listed), "octo/alpha", 7, comments, WRITER);
	assert.deepEqual(read([]), { by: "eva", at: at(40), said: false });
	assert.equal(read([comment(said, 15)]).said, false, "the comment of the first stop is not the comment of this one");
	assert.equal(read([comment(said, 40)]).said, true, "a comment in the second of the event counts");
	assert.equal(read([comment(said, 45, "a-person")]).said, false, "a person who copies the line says nothing");
	assert.equal(read([comment("A comment.", 45)]).said, false);
	assert.deepEqual(read([], events.slice(0, 3)), { by: "octo", at: at(10), said: false });
});

test("a label event with no actor, and a label with no event, give a person and a time that are unknown and not a guess; any comment of a stop then counts as said", () => {
	const read = (comments: readonly CommentOnGitHub[], listed: readonly unknown[]) =>
		readStopLabel(ghWithEvents(listed), "octo/alpha", 7, comments, WRITER);
	assert.deepEqual(read([], [labelEvent("labeled", "stop", 10, null)]), { by: undefined, at: at(10), said: false });
	assert.deepEqual(read([], []), { by: undefined, at: undefined, said: false });
	assert.deepEqual(read([comment(said, 5)], []), { by: undefined, at: undefined, said: true });
});
