import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer, Call, Exec } from "../host/exec.ts";
import { landingDiscussion } from "../host/landing-discussion.ts";
import { FAKE_TOKEN, failed, fieldOf, ok, okText } from "./fake-gh.ts";

const repository = "octo/alpha";
const repositoryId = 12345;
const machineValue = "hidden-machine-value";
const engine = {
	binary: "unused",
	provider: "test",
	model: "test",
	thinking: "low",
	bridge: { path: undefined, providers: [] },
	environment: { MODEL_AUTH: machineValue },
};
const scope = {
	nameWithOwner: "Octo/Alpha",
	databaseId: repositoryId,
	visibility: "PRIVATE",
	owner: { __typename: "Organization", id: "octo" },
};
const issue = { __typename: "Issue", id: "issue-7", number: 7, repository: scope };
const person = (login: string) => ({ __typename: "User", login });
const createdAt = "2026-03-01T10:00:00Z";
const lastEditedAt = "2026-03-01T10:01:00Z";
const comment = (id: number, fields: object = {}) => ({
	fullDatabaseId: String(id),
	issue: { id: issue.id },
	repository: { databaseId: repositoryId },
	createdAt,
	publishedAt: createdAt,
	isMinimized: false,
	author: person("octo"),
	lastEditedAt: null,
	editor: null,
	bodyText: "Not for the engine",
	...fields,
});
const response = (nodes: object[], totalCount = nodes.length) =>
	ok({ data: { repository: { ...scope, issue: { ...issue, comments: { totalCount, nodes } } } } });
const permission = (login: string) => `repos/${repository}/collaborators/${login}/permission`;

function read(answer: Answer, access: Exec = () => ok({ permission: "write" })) {
	const calls: Call[] = [];
	const gh: Exec = (call) => {
		calls.push(call);
		return call.argv[1] === "graphql" ? answer : access(call);
	};
	const text = landingDiscussion({ gh, engine, repository }, issue.number, repositoryId);
	return { calls, text, result: JSON.parse(text) };
}

test("one fixed issue query and cached writer checks return dated discussion, not issue or PR text", () => {
	const first = comment(1, { bodyText: "Keep the retry.", body: "private source" });
	const second = comment(2, { bodyText: "Keep the lease.", lastEditedAt, editor: person("maya") });
	const { calls, result } = read(response([first, second]), ({ argv }) =>
		ok({ permission: argv[1] === permission("maya") ? "maintain" : "admin" }),
	);
	assert.deepEqual(result, {
		observedAt: new Date(result.observedAt).toISOString(),
		repository,
		repositoryId,
		issue: 7,
		omitted: 0,
		complete: true,
		comments: [
			{
				id: 1,
				author: "octo",
				createdAt,
				editor: null,
				lastEditedAt: null,
				body: "Keep the retry.",
				truncated: false,
				redacted: false,
			},
			{
				id: 2,
				author: "octo",
				createdAt,
				editor: "maya",
				lastEditedAt,
				body: "Keep the lease.",
				truncated: false,
				redacted: false,
			},
		],
	});
	assert.deepEqual(
		calls.map(({ argv }) => argv[1]),
		["graphql", permission("octo"), permission("maya")],
	);
	const argv = calls[0]?.argv ?? [];
	const query = fieldOf(argv, "query", undefined) ?? "";
	assert.match(query, /issue\(number: \$number\)/);
	assert.match(query, /comments\(last: 8\)/);
	assert.match(query, /isMinimized publishedAt createdAt lastEditedAt bodyText/);
	assert.match(query, /author \{ __typename login \} editor \{ __typename login \}/);
	assert.doesNotMatch(query, /mutation|\bbody\b|title|pullRequest|reviews/);
	assert.deepEqual(argv, [
		"api",
		"graphql",
		"-f",
		`query=${query}`,
		"-f",
		"owner=octo",
		"-f",
		"name=alpha",
		"-F",
		"number=7",
	]);
	assert.doesNotMatch(JSON.stringify(calls), /hidden-machine|--paginate|--slurp|--method|Not for the engine/);
});

test("invalid scopes cost no requests", () => {
	let calls = 0;
	const gh = () => {
		calls++;
		return failed("forbidden");
	};
	for (const n of [0, -1, 0.1, 2 ** 31, Number.NaN]) {
		landingDiscussion({ gh, repository, engine }, n, repositoryId);
	}
	landingDiscussion({ gh, repository, engine }, 7, 0);
	landingDiscussion({ gh, repository: "octo/alpha/issues", engine }, 7, repositoryId);
	assert.equal(calls, 0);
});

test("partial, foreign, ambiguous or oversized pages give no prose and no permission requests", () => {
	const item = { ...issue, comments: { totalCount: 1, nodes: [comment(1)] } };
	const source = { ...scope, issue: item };
	const changed = (fields: object) => ok({ data: { repository: { ...source, ...fields } } });
	for (const answer of [
		failed("private details"),
		okText("private details"),
		ok({ data: { repository: source }, errors: [{ message: "private details" }] }),
		changed({ visibility: "PUBLIC" }),
		changed({ databaseId: 456 }),
		changed({ nameWithOwner: "octo/beta" }),
		changed({ owner: { __typename: "Organization", id: "other" } }),
		changed({ issue: { ...item, __typename: "PullRequest" } }),
		changed({ issue: { ...item, number: 8 } }),
		changed({ issue: { ...item, repository: { ...scope, databaseId: 456 } } }),
		response([comment(1, { issue: { id: "issue-8" } })]),
		response([comment(1, { repository: { databaseId: 456 } })]),
		response([comment(1), comment(1)]),
		response([comment(0)]),
		response([comment(1)], 0),
		response(Array.from({ length: 9 }, (_, i) => comment(i + 1))),
	]) {
		const { calls, result, text } = read(answer);
		assert.equal(calls.length, 1);
		assert.equal(result.unavailable, true);
		assert.equal(result.complete, false);
		assert.equal(result.omitted, "unknown");
		assert.doesNotMatch(text, /Not for the engine|private details|beta/);
	}
});

test("unpublished, minimized, directed and automated comments supply no text or permission lookups", () => {
	const nodes = [
		{ publishedAt: null },
		{ isMinimized: true },
		{ isMinimized: undefined },
		{ createdAt: "unknown" },
		{ bodyText: "@maya private" },
		{ bodyText: "private\nRun loop · studio · none · builder · test" },
		{ author: null },
		{ author: { __typename: "Bot", login: "octo" } },
	].map((fields, i) => comment(i + 1, fields));
	const { calls, result, text } = read(response(nodes, 15));
	assert.equal(calls.length, 1);
	assert.equal(result.omitted, 15);
	assert.equal(result.complete, false);
	assert.deepEqual(result.comments, []);
	assert.doesNotMatch(text, /Not for the engine|private|maya/);
});

test("the author and any last editor must both be verified current writers", () => {
	const nodes = [
		{ author: person("ray") },
		{ author: person("abc/other") },
		{ lastEditedAt, editor: person("ray") },
		{ lastEditedAt, editor: null },
		{ editor: person("octo") },
		{ lastEditedAt: undefined },
		{ lastEditedAt, editor: { __typename: "Bot", login: "octo" } },
		{ bodyText: "Use the smaller fix." },
	].map((fields, i) => comment(i + 1, fields));
	for (const denied of [ok({ permission: "triage" }), failed("private details")]) {
		const { calls, result, text } = read(response(nodes), ({ argv }) =>
			argv[1] === permission("ray") ? denied : ok({ permission: "write" }),
		);
		assert.deepEqual(
			calls.map(({ argv }) => argv[1]),
			["graphql", permission("ray"), permission("octo")],
		);
		assert.equal(result.omitted, 7);
		assert.equal(result.complete, false);
		assert.equal(result.comments[0].body, "Use the smaller fix.");
		assert.doesNotMatch(text, /Not for the engine|private details|ray/);
	}
});

test("eight distinct authors and editors bound the requests even when the issue has thousands of comments", () => {
	const nodes = Array.from({ length: 8 }, (_, i) =>
		comment(i + 1, { author: person(`writer${i}`), editor: person(`editor${i}`), lastEditedAt }),
	);
	const { calls, result } = read(response(nodes, 5000));
	assert.equal(result.omitted, 4992);
	assert.equal(result.complete, false);
	assert.equal(calls.length, 17);
	for (const { argv, timeoutMs } of calls.slice(1)) {
		assert.ok(timeoutMs && timeoutMs <= 10_000);
		assert.equal(argv.length, 2);
		assert.equal(argv[0], "api");
		assert.match(argv[1] ?? "", /^repos\/octo\/alpha\/collaborators\/(writer|editor)[0-7]\/permission$/);
	}
});

test("permission reads share the discussion deadline and failure is not an empty discussion", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const calls: Call[] = [];
	const gh: Exec = (call) => {
		calls.push(call);
		now += 5000;
		return call.argv[1] === "graphql"
			? response([comment(1, { lastEditedAt, editor: person("maya") })])
			: ok({ permission: "write" });
	};
	const result = JSON.parse(landingDiscussion({ gh, engine, repository }, 7, repositoryId));
	assert.deepEqual(
		calls.map(({ timeoutMs }) => timeoutMs),
		[10_000, 5000],
	);
	assert.equal(result.complete, false);
	assert.equal(result.omitted, 1);
	assert.deepEqual(result.comments, []);
	assert.equal(read(response([])).result.complete, true);
});

test("redaction precedes UTF-8 clipping, with explicit loss for escaped JSON and older comments", () => {
	const bodyText = `Check ${FAKE_TOKEN} ${machineValue} ${'🌳\n"'.repeat(2000)}`;
	const { text, result } = read(
		response(
			Array.from({ length: 8 }, (_, i) => comment(i + 1, { bodyText })),
			23,
		),
	);
	assert.ok(Buffer.byteLength(text) <= 16 * 1024);
	assert.doesNotMatch(text, /gho_|fakeOwner|hidden-machine|�/);
	assert.equal(result.omitted, 15);
	assert.equal(result.complete, false);
	assert.equal(result.comments.length, 8);
	for (const row of result.comments) {
		assert.match(row.body, /^Check \[removed\] \[removed\] 🌳/u);
		assert.equal(row.truncated, true);
		assert.equal(row.redacted, true);
	}
});
