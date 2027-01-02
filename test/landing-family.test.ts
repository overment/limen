import assert from "node:assert/strict";
import { test } from "node:test";
import { landingFamily } from "../github/landing-family.ts";
import type { Exec } from "../host/exec.ts";
import { failed, fakeGitHub, fieldOf, ok, okText } from "./fake-gh.ts";

const repository = "octo/alpha";
const repositoryId = 12345;
const family = (gh: Exec, issues = [7]) => landingFamily(gh, repository, issues, repositoryId);
const scope = {
	nameWithOwner: repository,
	databaseId: repositoryId,
	visibility: "PRIVATE",
	owner: { __typename: "User", id: "octo" },
};
const member = { number: 7, id: "issue-7", repository: scope, subIssues: { totalCount: 0, nodes: [] } };

test("empty or invalid inputs make no request", () => {
	const github = fakeGitHub(repository, "");
	family(github.exec, []);
	family(github.exec, [7, -1]);
	landingFamily(github.exec, "https://github.com/octo/alpha", [7], repositoryId);
	landingFamily(github.exec, repository, [7], 0);
	assert.equal(github.calls.length, 0);
});

test("no parent is an observed null, not an issue reference in the description", () => {
	const github = fakeGitHub(repository, "");
	github.addIssue({ number: 7, body: "For #9 see https://github.com/octo/beta/issues/8" });
	const result = family(github.exec);
	assert.equal(result.complete, true);
	assert.equal(new Date(result.observedAt).toISOString(), result.observedAt);
	assert.deepEqual(result.members[0]?.parents, []);
	assert.equal(result.members[0]?.parentChain, "complete");
	assert.deepEqual(result.relatives, []);
	assert.equal(github.calls.length, 1);
	assert.doesNotMatch(JSON.stringify(github.calls), /title|body|http|beta|issue9/);
});

test("one family read and one detail read share nested parents across the batch; only ancestors supply bodies", () => {
	const github = fakeGitHub(repository, "");
	const acceptance = `${"Both roles can reuse the workspace. ".repeat(280)}Leave startup alone.`;
	github.addIssue({ number: 4, title: "Outcome", body: acceptance, state: "closed" });
	github.addIssue({ number: 5, parent: 4, title: "Goal", body: "Check the private copy." });
	github.addIssue({ number: 6, parent: 5, title: "Earlier work", state: "closed", body: "not a task" });
	github.addIssue({ number: 7, parent: 5 });
	github.addIssue({ number: 8, parent: 5 });
	github.addIssue({ number: 9, parent: 7, title: "Check", body: "not a task" });
	const result = family(github.exec, [7, 8, 7]);
	assert.equal(result.complete, true);
	assert.deepEqual(
		result.members.map((m) => m.parents),
		[
			[5, 4],
			[5, 4],
		],
	);
	assert.deepEqual(
		result.members.map((m) => m.siblings),
		[
			[6, 8],
			[6, 7],
		],
	);
	assert.deepEqual(
		result.members.map((m) => m.children),
		[[9], []],
	);
	assert.deepEqual(
		result.relatives.map((r) => r.number),
		[5, 4, 6, 8, 9, 7],
	);
	assert.deepEqual(result.relatives[1], {
		number: 4,
		title: "Outcome",
		body: acceptance,
		state: "CLOSED",
		truncated: false,
	});
	assert.deepEqual(result.relatives[2], { number: 6, title: "Earlier work", state: "CLOSED", truncated: false });
	assert.deepEqual(result.relatives[4], { number: 9, title: "Check", state: "OPEN", truncated: false });
	assert.equal(github.calls.length, 3);
	assert.deepEqual(github.calls[2]?.argv, ["api", "repos/octo/alpha/collaborators/octo/permission"]);
	for (const { timeoutMs } of github.calls) {
		assert.ok(timeoutMs && timeoutMs <= 10_000);
	}
	const [links, details] = github.calls.map(({ argv }) => fieldOf(argv, "query", undefined) ?? "");
	assert.doesNotMatch(links ?? "", /title|body|mutation/);
	assert.equal(details?.match(/\bbody\b/g)?.length, 2);
	assert.equal(details?.match(/lastEditedAt editor \{ __typename login \}/g)?.length, 2);
	assert.match(details ?? "", /timelineItems\(last: 1, itemTypes: \[RENAMED_TITLE_EVENT TRANSFERRED_EVENT/);
	assert.doesNotMatch(details ?? "", /mutation|subIssues|parent/);
});

test("batch siblings outside the first page still see each other through their shared parent", () => {
	const github = fakeGitHub(repository, "");
	github.addIssue({ number: 1 });
	for (let number = 2; number <= 8; number++) {
		github.addIssue({ number, parent: 1 });
	}
	const result = family(github.exec, [7, 8, 1]);
	assert.equal(result.complete, false);
	assert.ok(result.members[0]?.siblings.includes(8));
	assert.ok(result.members[1]?.siblings.includes(7));
	assert.ok(result.members[2]?.children.includes(7));
	assert.ok(result.members[2]?.children.includes(8));
	assert.equal(result.members[0]?.siblingsComplete, false);
});

test("a refusal, partial response, missing parent field or a different repository never establishes no parent", () => {
	const issue7 = { ...member, parent: null };
	const data = { repository: { ...scope, issue7 } };
	for (const answer of [
		failed("denied"),
		okText("not JSON"),
		ok({ data, errors: [{ message: "denied" }] }),
		ok({ data: { repository: { ...scope, issue7: member } } }),
		ok({ data: { repository: { ...scope, issue7, databaseId: 456 } } }),
		ok({ data: { repository: { ...scope, issue7, nameWithOwner: "octo/beta" } } }),
		ok({ data: { repository: { ...scope, issue7, visibility: "PUBLIC" } } }),
	]) {
		const result = family(() => answer);
		assert.equal(result.complete, false);
		assert.equal(result.members[0]?.parentChain, "unknown");
		assert.doesNotMatch(JSON.stringify(result), /denied|beta/);
	}
});

test("foreign parents and children are not read by number, even if they name local issues or URLs", () => {
	const foreign = {
		id: "other",
		number: 5,
		repository: { databaseId: 456 },
		title: "private",
		url: "https://example.com",
	};
	const issue7 = { ...member, parent: foreign, subIssues: { totalCount: 1, nodes: [foreign] } };
	let calls = 0;
	const result = family(() => {
		calls++;
		return ok({ data: { repository: { ...scope, issue7 } } });
	});
	assert.equal(calls, 1);
	assert.equal(result.complete, false);
	assert.equal(result.members[0]?.parentChain, "unknown");
	assert.equal(result.members[0]?.childrenComplete, false);
	assert.deepEqual(result.relatives, []);
	assert.doesNotMatch(JSON.stringify(result), /private|example|other/);
});

test("a changed issue identity or repository between reads withholds the text", () => {
	for (const change of ["issue", "repository"]) {
		const github = fakeGitHub(repository, "");
		github.addIssue({ number: 7, parent: 5 });
		github.addIssue({ number: 5, body: "private" });
		const result = family((call) => {
			const answer = github.exec(call);
			if (github.calls.length === 1) {
				return answer;
			}
			const stdout =
				change === "issue" ? answer.stdout.replace("issue-5", "other") : answer.stdout.replace("12345", "456");
			return okText(stdout);
		});
		assert.equal(result.complete, false);
		assert.deepEqual(result.relatives, []);
	}
});

test("a denied author or failed permission lookup hides only their prose, with one lookup per person", () => {
	for (const denied of [true, false]) {
		const github = fakeGitHub(repository, "");
		const user = { login: "ray", type: "User" } as const;
		github.addIssue({ number: 7, parent: 5 });
		github.addIssue({ number: 5, title: "Hidden parent", body: "Hidden body", user });
		github.addIssue({ number: 6, parent: 5, title: "Hidden sibling", user });
		github.addIssue({ number: 9, parent: 7, title: "Visible child" });
		github.permissions.set(user.login, "triage");
		const path = "repos/octo/alpha/collaborators/ray/permission";
		github.failWhen = (argv) => (!denied && argv.includes(path) ? "Forbidden" : undefined);
		const result = family(github.exec);
		assert.equal(result.complete, false);
		assert.deepEqual(result.members[0]?.parents, [5]);
		assert.deepEqual(result.members[0]?.siblings, [6]);
		assert.equal(result.relatives[0]?.withheld, denied ? "author has no write access" : "access check failed");
		assert.doesNotMatch(JSON.stringify(result), /Hidden|Forbidden/);
		assert.equal(result.relatives[2]?.title, "Visible child");
		assert.equal(github.calls.filter(({ argv }) => argv.includes(path)).length, 1);
	}
});

const person = (login: string) => ({ __typename: "User", login });

function parentWith(fields: object, errors?: object[]) {
	const github = fakeGitHub(repository, "");
	github.addIssue({ number: 7, parent: 5 });
	github.addIssue({ number: 5 });
	github.permissions.set("wes", "write");
	const issue5 = {
		number: 5,
		id: "issue-5",
		repository: scope,
		title: "Parent name",
		body: "Acceptance",
		state: "OPEN",
		author: person("octo"),
		timelineItems: { nodes: [] },
		lastEditedAt: null,
		...fields,
	};
	const result = family((call) => {
		if (github.calls.length === 1 && call.argv[1] === "graphql") {
			return ok({ data: { repository: { ...scope, issue5 } }, errors });
		}
		return github.exec(call);
	});
	assert.deepEqual(result.members[0]?.parents, [5]);
	return result;
}

test("a partial detail read, a non-person or an unverified last title editor conveys no parent prose", () => {
	for (const result of [
		parentWith({}, [{ message: "Partial" }]),
		parentWith({ author: { __typename: "Bot", login: "octo" } }),
		parentWith({ timelineItems: { nodes: [{ actor: person("ray") }] } }),
		parentWith({ timelineItems: { nodes: [{}] } }),
	]) {
		assert.equal(result.complete, false);
		assert.doesNotMatch(JSON.stringify(result), /Parent name|Acceptance|Partial/);
	}
});

test("an edited parent body requires its own current writer even when a writer last changed the title", () => {
	const edits = { lastEditedAt: "2026-03-01T10:00:00Z", timelineItems: { nodes: [{ actor: person("wes") }] } };
	for (const editor of [null, undefined, person("ray"), { __typename: "Bot", login: "wes" }]) {
		const result = parentWith({ ...edits, editor });
		assert.equal(result.complete, false);
		assert.equal(result.relatives[0]?.title, "Parent name");
		assert.match(result.relatives[0]?.withheld ?? "", /body editor/);
		assert.doesNotMatch(JSON.stringify(result), /Acceptance/);
	}
	const result = parentWith({ ...edits, editor: person("wes") });
	assert.equal(result.complete, true);
	assert.equal(result.relatives[0]?.body, "Acceptance");
});

test("family queries and permission checks share ten seconds", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const github = fakeGitHub(repository, "");
	github.addIssue({ number: 7, parent: 5 });
	github.addIssue({ number: 5, body: "Hidden" });
	const result = family((call) => {
		now += 5000;
		return github.exec(call);
	});
	assert.deepEqual(
		github.calls.map((call) => call.timeoutMs),
		[10_000, 5000],
	);
	assert.equal(result.complete, false);
	assert.equal(result.relatives[0]?.withheld, "access check timed out");
	assert.doesNotMatch(JSON.stringify(result), /Hidden/);
});

test("short descriptions leave room for acceptance at the end of a long one", () => {
	const github = fakeGitHub(repository, "");
	const body = `${"An example. ".repeat(1300)} Verify the result.`;
	github.addIssue({ number: 7, parent: 6 });
	const parent = github.addIssue({ number: 6, parent: 5, body });
	github.addIssue({ number: 5, parent: 4, body: "Check the evidence." });
	github.addIssue({ number: 4, body: "Repair the fault." });
	assert.equal(family(github.exec).relatives[0]?.body, body);
	parent.body = body.repeat(2);
	const clipped = family(github.exec).relatives[0];
	assert.ok(clipped?.body && clipped.truncated);
	assert.ok(Buffer.byteLength(clipped.body) <= 16 * 1024);
	assert.match(clipped.body, /^An example\..*Verify the result\.$/s);
});

test("the first pages, parent depth and UTF-8 head and tail excerpts report truncation", () => {
	const github = fakeGitHub(repository, "");
	const body = `Goal: ${"🌳".repeat(5000)} Acceptance example.`;
	for (let number = 2; number <= 7; number++) {
		github.addIssue({ number, parent: number - 1, body });
	}
	for (let number = 8; number <= 14; number++) {
		github.addIssue({ number, parent: 7, title: "x".repeat(200) });
	}
	const result = family(github.exec);
	assert.equal(result.complete, false);
	assert.equal(result.members[0]?.parentChain, "truncated");
	assert.deepEqual(result.members[0]?.parents, [6, 5, 4, 3]);
	assert.equal(result.members[0]?.childrenComplete, false);
	assert.deepEqual(result.members[0]?.children, [8, 9, 10, 11, 12]);
	assert.ok(result.relatives.every((row) => row.truncated && row.title.length <= 160));
	const bodies = result.relatives.flatMap((row) => row.body ?? []);
	assert.equal(bodies.length, 4);
	assert.ok(Buffer.byteLength(bodies.join("")) <= 32 * 1024);
	for (const text of bodies) {
		assert.match(text, /^Goal: 🌳+\n\[…\]\n🌳+ Acceptance example\.$/u);
	}
});

test("a cycle never makes the candidate its own parent, and a large batch stops at the member bound", () => {
	const github = fakeGitHub(repository, "");
	const numbers = Array.from({ length: 10 }, (_, index) => index + 10);
	for (const number of numbers) {
		github.addIssue({ number });
	}
	github.addIssue({ number: 7, parent: 5 });
	github.addIssue({ number: 5, parent: 7 });
	const result = family(github.exec, [7, ...numbers]);
	assert.equal(result.complete, false);
	assert.equal(result.members.length, 8);
	assert.deepEqual(result.omitted, [17, 18, 19]);
	assert.equal(result.members[0]?.parentChain, "unknown");
	assert.deepEqual(result.members[0]?.parents, [5]);
	assert.equal(github.calls.filter(({ argv }) => argv[1] === "graphql").length, 2);
	assert.doesNotMatch(JSON.stringify(github.calls), /issue17:/);
});
