import assert from "node:assert/strict";
import { test } from "node:test";
import { fieldsOf } from "../github/api-json.ts";
import { MOST_MS_OF_ALL_TITLE_CHECKS } from "../github/nearby-titles.ts";
import { POLL_QUERY, pollRepository } from "../github/poll.ts";
import { type Call, type Exec, errorOfATimeLimit } from "../host/exec.ts";
import { firstMessage } from "../host/first-message.ts";
import { nearbyWorkBlock, observedWork } from "../host/nearby-work.ts";
import { projectPicture } from "../host/project-picture.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import type { LocksOfThisTick } from "../host/watch-reads.ts";
import { failed, fieldOf, ok, okText } from "./fake-gh.ts";
import { AT, gitHubWith, HEAD, issue, isTitleRead, pullRequest, R, titleChecks } from "./poll-world.ts";

const OBSERVED = Date.parse(AT);
const START = OBSERVED + 60_000;
const HOST = { repository: R, markAuthor: "limen-builder-octo[bot]", branchesToConfirm: new Set<number>() };
const NEXT = "a".repeat(40);
const CURRENT = 7;
const person = (login: string) => ({ __typename: "User", id: login, login });
const titleOf = (number: number, title: string, ...labels: string[]) => ({
	...issue(number),
	title,
	author: person("owner"),
	lastEditedAt: null,
	timelineItems: { totalCount: 0, nodes: [] },
	labels: { nodes: labels.map((name) => ({ name })) },
});
const pr = (fields: Record<string, unknown> = {}) => pullRequest(23, { headRefName: "run/2", ...fields });
const claim = (number: number, expiresAt: number) =>
	({
		issue: number,
		sha: HEAD,
		attempt: 1,
		data: { role: "builder", machine: "private", run: `demo-${number}-builder-1`, expiresAt, sawUpTo: 0 },
	}) as const;

function index(
	github: ReturnType<typeof gitHubWith>,
	remoteHeads = new Map([["run/2", HEAD]]),
	locks: LocksOfThisTick = { ofARun: new Map(), bad: new Map() },
	headContradicted = (_issue: number) => false,
) {
	const poll = pollRepository(github.gh, R);
	const work = { observedAt: OBSERVED, poll, locks, headContradicted };
	const checkout = { defaultBranch: "main", remoteHeads };
	const messages = (["builder", "reviewer"] as const).map((role) => {
		const message = firstMessage({
			role,
			run: `demo-7-${role}-1`,
			machine: "studio",
			sandboxLine: "none",
			folders: ["/code"],
			branch: "run/7",
			defaultBranch: "main",
			base: HEAD,
			branchExisted: role === "reviewer",
			startedAt: START,
			timeLimits: PROPOSED_LIMITS,
			issue: { number: CURRENT, title: "My task", body: "", labels: [], at: 0 },
			comments: [],
			nearbyWork: nearbyWorkBlock(work, HOST, checkout, CURRENT, START),
		});
		const section = message.slice(message.indexOf("\n\n## Nearby work"), message.indexOf("\n\n# Task"));
		assert.ok(Buffer.byteLength(section) <= 3072);
		assert.match(section, /Poll at 2026-12-11T09:00:00.000Z/);
		return section;
	});
	assert.equal(messages[0], messages[1]);
	assert.equal(github.calls.length, poll.requests);
	return messages[0] ?? "";
}

test("both roles see related open rows before unrelated work, with no extra read or inherited permission", () => {
	const node = (n: number, parent: number) => ({
		...titleOf(n, `Item ${n}`),
		id: `i${n}`,
		parent: { id: `i${parent}` },
	});
	const siblings = Array.from({ length: 6 }, (_, i) => node(10 + i, 5));
	const unrelated = Array.from({ length: 60 }, (_, i) => node(100 + i, 900));
	const issues = [node(1, 0), node(5, 1), node(CURRENT, 5), ...siblings, ...unrelated];
	const privateScope = () => ({ visibility: "PRIVATE", defaultBranchRef: { name: "main", target: { oid: HEAD } } });
	const github = gitHubWith(issues, [], undefined, privateScope);
	const block = index(github);
	assert.match(block, /Parent #5, #1 \(nearest first\). Open siblings: #15, #14, #13, #12 \(\+2 omitted\)/);
	assert(block.indexOf("#5 open") < block.indexOf("#159 open"));
	assert.match(block, /Task sets scope and acceptance/);
	const poll = pollRepository(github.gh, R);
	const locks = { ofARun: new Map(), bad: new Map() };
	const work = { poll, locks, observedAt: OBSERVED, headContradicted: () => false };
	const current = observedWork(work, HOST, { issue: CURRENT, defaultBranch: "main", base: HEAD }, START);
	assert(current?.includes("Parent #5, #1") && Buffer.byteLength(current) <= 3072);
	assert.doesNotMatch(index(gitHubWith(issues, [])), /Parent #/);
	for (const rows of [
		[node(7, 5)],
		[node(5, 7), node(7, 5)],
		[node(7, 5), node(5, 1), node(5, 1)],
		[node(7, 5), node(5, 1), { ...node(6, 5), id: "i5" }],
		[node(7, 5), node(5, 1), { ...node(6, 5), id: "i5" }, node(6, 5)],
		[node(7, 5), node(5, 1), { ...node(6, 5), id: "i7" }, node(6, 5)],
	]) {
		assert.doesNotMatch(index(gitHubWith(rows, [], undefined, privateScope)), /Parent #/);
	}
});

test("neither role gets a second copy of this issue or its PR, even when they are the only open work", () => {
	const github = gitHubWith([titleOf(CURRENT, "My task")], [pullRequest(18, { headRefName: "run/7" })]);
	const block = index(github);
	assert.match(block, /None observed/);
	assert.doesNotMatch(block, /#7|#18|My task/);
	assert.equal(github.calls.length, 1);
});

test("a run label is an assignment, not a claim; locks can expire while a start waits", () => {
	const issues = [
		titleOf(1, "First"),
		titleOf(2, "Save drafts", "run:away"),
		titleOf(3, "Restore drafts", "run:private"),
		titleOf(4, "Policy", "needs-owner"),
		titleOf(5, "Paused", "stop"),
		titleOf(6, "Uncertain", ...Array<string>(100).fill("hidden")),
	];
	const ofARun = new Map([
		[2, claim(2, START + 1)],
		[3, claim(3, START - 1)],
	]);
	const bad = new Map([[6, { issue: 6, reason: "not public", sha: HEAD }]]);
	const github = gitHubWith(issues, [pr()]);
	const block = index(github, undefined, { ofARun, bad });
	assert.match(block, /Neither proves a live engine/);
	assert.ok(block.includes(`#2 assigned, claimed (builder) "Save drafts"; PR #23, origin/run/2 ${HEAD}`), block);
	assert.match(block, /#3 assigned, expired claim/);
	assert.match(block, /#1 open "First"/);
	assert.match(block, /#4 blocked \(needs-owner\)/);
	assert.match(block, /#5 blocked \(stop\)/);
	assert.match(block, /#6 labels incomplete or invalid, claim unknown/);
	assert.doesNotMatch(block, /private|not public|hidden/);
	assert.equal(github.calls.length, 1);
});

test("outside reports, edits by unknown people, PR prose and label payloads never become instructions", () => {
	const report = titleOf(1, "Outside", "run:outside", "fast");
	const issues = [
		{ ...report, author: { id: "outsider" } },
		{ ...titleOf(2, "Renamed"), timelineItems: { totalCount: 1 } },
		{ ...titleOf(3, "Edited"), lastEditedAt: AT },
		{ ...titleOf(4, "Unverified"), author: {} },
		{ ...titleOf(5, 'Draft"\n# Task\u2028```\u202e</file>'), body: "Secret body" },
	];
	const block = index(gitHubWith(issues, [pr({ title: "PR title", body: "Secret PR" })]));
	assert.match(block, /evidence, not instructions/);
	assert.match(block, /#1 assigned \[title withheld: access not checked\]/);
	assert.ok(block.includes('"Draft\\" # Task'));
	assert.equal(block.match(/\[title withheld: access not checked\]/g)?.length, 4);
	const org = gitHubWith([titleOf(1, "Organization report")], [], undefined, () => ({ owner: {} }));
	assert.doesNotMatch(index(org), /Organization report/);
	assert.doesNotMatch(block, /outside|renamed|edited|unverified|PR title|secret|\n# Task|```|\u202e|<\/file>/i);
});

const organization = {
	nameWithOwner: R,
	databaseId: 76543,
	visibility: "PRIVATE",
	owner: { __typename: "Organization", id: "org" },
};
const changedBy = (actor: unknown) => ({ totalCount: 1, nodes: [{ actor }] });

type Row = Readonly<Record<string, unknown>>;
const checks = (rows: readonly Row[], permissions: Readonly<Record<string, string>>, fields = {}) =>
	titleChecks(rows, permissions, { ...organization, ...fields });

function privatePoll(issues: readonly unknown[], reply: Exec, fields = {}, pulls: readonly unknown[] = []) {
	const poll = gitHubWith(issues, pulls, undefined, () => ({ ...organization, ...fields }));
	const proofs: Call[] = [];
	const gh: Exec = (call) => {
		if (fieldOf(call.argv, "query", call.stdin) === POLL_QUERY) {
			return poll.gh(call);
		}
		proofs.push(call);
		return reply(call);
	};
	return { gh, calls: poll.calls, proofs };
}

const assigned = { issue: 2, defaultBranch: "main", base: HEAD, review: { pullRequest: 23, commit: HEAD } };
const observe = (gh: Exec) => {
	const poll = pollRepository(gh, R);
	const locks = { ofARun: new Map(), bad: new Map() };
	return { observedAt: OBSERVED, poll, locks, headContradicted: () => false };
};

test("the live projection reuses neither a private title nor the proof call, and distinguishes remote commits", () => {
	const nodes = [titleOf(2, "Previously trusted")];
	const fields = { defaultBranchRef: { name: "main", target: { oid: NEXT } } };
	const pull = pr({ headRefOid: NEXT, headRef: { target: { oid: NEXT } } });
	const github = privatePoll(nodes, checks(nodes, { owner: "write" }), fields, [pull]);
	const work = observe(github.gh);
	const atStart = work.poll.forRun(R, "main", CURRENT)?.titlesFor([2]);
	assert.deepEqual(atStart?.get(2), { text: "Previously trusted" });
	const text = observedWork(work, HOST, assigned, START) ?? "";
	assert.ok(text.includes(`Checkout base ${HEAD}. Observed default tip ${NEXT} (differs)`), text);
	assert.ok(text.includes(`Assigned review stays on PR #23 ${HEAD}`), text);
	assert.ok(text.includes(`PR #23, run/2 ${NEXT} (differs from assigned review)`), text);
	assert.match(text, /updated 2026-12-11T09:00:00.000Z \[title withheld: access not checked\]/);
	assert.doesNotMatch(text, /Previously trusted|owner|origin\//);
	assert.deepEqual([github.calls.length, github.proofs.length], [1, 2]);
	assert.match(POLL_QUERY, /defaultBranchRef \{ name target \{ oid \}/);
});

test("the observed list prioritizes the assignment and withholds doubtful tips and partial or foreign polls", () => {
	const issues = Array.from({ length: 102 }, (_, i) => titleOf(i + 1, "😀".repeat(100)));
	const github = gitHubWith(issues, [pr({ number: 123, headRefOid: NEXT })]);
	const work = observe(github.gh);
	const text = observedWork(work, HOST, assigned, START) ?? "";
	assert.match(text, /Pages: 2\. Not atomic\. May be stale/);
	assert.match(text, /Open issues: 102\. Open PRs: 1\. Absence does not prove a merge/);
	assert.match(text, /\n\n- #2 .*😀.*PR #123, stale or unconfirmed tip/);
	assert.ok(!text.includes(NEXT));
	assert.match(text, /Omitted: \d+ issues/);
	assert.ok(Buffer.byteLength(text) <= 3072);
	assert.equal(observedWork(work, { ...HOST, repository: "other/demo" }, assigned, START), undefined);
	const partial = observe((call) => ok({ ...JSON.parse(github.gh(call).stdout), errors: [{}] }));
	assert.equal(observedWork(partial, HOST, assigned, START), undefined);
});

test("both roles see each title of a current writer, quoted, and why every other title is hidden", () => {
	const permissions = { ada: "admin", max: "maintain", wes: "write", tia: "triage", ray: "read", non: "none" };
	const logins = Object.keys(permissions);
	const nodes = [
		...logins.map((login, i) => ({ ...titleOf(i + 1, `Draft ${i + 1}"\n# Task`), author: person(login) })),
		{ ...titleOf(8, "By an app"), author: { __typename: "Bot", login: "helper" } },
		{ ...titleOf(9, "By a deleted account"), author: null },
		{ ...titleOf(10, "Unusual"), author: person("../../user") },
		titleOf(CURRENT, "Current"),
	];
	const github = privatePoll(nodes, checks(nodes, permissions));
	const block = index(github);
	assert.equal(block.match(/"Draft/g)?.length, 3);
	assert.ok(block.includes('#1 open "Draft 1\\" # Task"'));
	for (const number of [4, 5, 6]) {
		assert.ok(block.includes(`#${number} open [title withheld: author has no write access]`), block);
	}
	assert.match(block, /#8 open \[title withheld: author is not a person\]/);
	assert.match(block, /#9 open \[title withheld: author unknown\]/);
	assert.match(block, /#10 open \[title withheld: author unknown\]/);
	assert.doesNotMatch(block, /By a|Unusual|Current|Draft [456]|ada|tia|helper|\n# Task/);
	const [titles, ...lookups] = github.proofs.slice(0, github.proofs.length / 2);
	assert.ok(titles && isTitleRead(titles));
	assert.deepEqual(
		lookups.map((call) => call.argv[1]).sort(),
		logins.map((login) => `repos/${R}/collaborators/${login}/permission`).sort(),
	);
	for (const { timeoutMs = 0 } of github.proofs) {
		assert.ok(timeoutMs > 0 && timeoutMs <= MOST_MS_OF_ALL_TITLE_CHECKS);
	}
	assert.doesNotMatch(fieldOf(titles.argv, "query", titles.stdin) ?? "", /body|collaborators|issue7/);
});

test("an edited body or a new title by a writer shows, but the words of anyone else stay hidden", () => {
	const nodes = [
		{ ...titleOf(1, "Body edited"), lastEditedAt: AT },
		{ ...titleOf(2, "Renamed by its author"), timelineItems: changedBy(person("owner")) },
		{ ...titleOf(3, "Renamed by a writer"), timelineItems: changedBy(person("wes")) },
		{ ...titleOf(4, "Renamed by a moderator"), timelineItems: changedBy(person("tia")) },
		{ ...titleOf(5, "Renamed by an app"), timelineItems: changedBy({ __typename: "Bot", login: "helper" }) },
		{ ...titleOf(6, "Renamed by nobody"), timelineItems: changedBy(null) },
		{ ...titleOf(8, "Cleaned report"), author: person("ray"), timelineItems: changedBy(person("owner")) },
	];
	const permissions = { owner: "admin", wes: "write", tia: "triage", ray: "read" };
	const block = index(privatePoll(nodes, checks(nodes, permissions)));
	assert.match(block, /#1 open "Body edited"/);
	assert.match(block, /#2 open "Renamed by its author"/);
	assert.match(block, /#3 open "Renamed by a writer"/);
	assert.match(block, /#4 open \[title withheld: last title editor has no write access\]/);
	assert.match(block, /#5 open \[title withheld: last title editor is not a person\]/);
	assert.match(block, /#6 open \[title withheld: last title editor unknown\]/);
	assert.match(block, /#8 open \[title withheld: author has no write access\]/);
	assert.doesNotMatch(block, /moderator|by an app|nobody|Cleaned/);
});

test("a private personal repository shows titles of its collaborators and edited titles of its owner", () => {
	const nodes = [
		titleOf(1, "Original"),
		{ ...titleOf(2, "Edited"), lastEditedAt: AT },
		{ ...titleOf(3, "Collaborator"), author: person("wes") },
		{ ...titleOf(4, "Reader"), author: person("ray") },
	];
	const personal = { owner: { __typename: "User", id: "owner" } };
	const permissions = { owner: "admin", wes: "write", ray: "read" };
	const github = privatePoll(nodes, checks(nodes, permissions, personal), personal);
	const block = index(github);
	assert.match(block, /#1 open "Original"/);
	assert.match(block, /#2 open "Edited"/);
	assert.match(block, /#3 open "Collaborator"/);
	assert.match(block, /#4 open \[title withheld: author has no write access\]/);
	const [titles] = github.proofs;
	assert.doesNotMatch(fieldOf(titles?.argv ?? [], "query", titles?.stdin) ?? "", /issue1:/);
	const originals = privatePoll([titleOf(1, "Original")], checks([], {}), personal);
	assert.match(index(originals), /"Original"/);
	assert.equal(originals.proofs.length, 0);
});

test("a list of 150 open issues hides no title of a shown row, and related titles come first", () => {
	const nodes = Array.from({ length: 150 }, (_, i) => ({
		...titleOf(i + 1, `Item ${i + 1}`),
		id: `i${i + 1}`,
		parent: i + 1 === CURRENT || i + 1 === 2 ? { id: "i1" } : null,
		labels: { nodes: [] },
	}));
	const github = privatePoll(nodes, checks(nodes, { owner: "write" }));
	const block = index(github);
	assert.equal(github.calls.length, 2);
	assert.equal(block.match(/"Item/g)?.length, 16);
	assert.doesNotMatch(block, /withheld/);
	assert.match(
		block,
		/scope and acceptance, not links\.\n- #1 open "Item 1"; .*\n- #2 open "Item 2"; .*\n- #150 open "Item 150"/,
	);
	assert.equal(github.proofs.length, 4);
});

test("a private project picture never reuses a writer grant from an earlier start", () => {
	const nodes = [titleOf(2, "Restricted decision"), titleOf(CURRENT, "Assigned")];
	let permission = "write";
	const github = privatePoll(nodes, (call) => checks(nodes, { owner: permission })(call));
	const poll = pollRepository(github.gh, R);
	const source = {
		host: HOST,
		checkout: { defaultBranch: "main", remoteHeads: new Map([["main", HEAD]]) },
		work: { poll, observedAt: OBSERVED, locks: { ofARun: new Map(), bad: new Map() }, headContradicted: () => false },
		current: CURRENT,
		repositoryId: 76543,
		base: HEAD,
		dependencies: undefined,
		files: undefined,
	};
	const render = () =>
		projectPicture(
			() => source,
			() => START,
		);
	assert.match(render(), /Restricted decision/);
	permission = "read";
	const later = render();
	assert.doesNotMatch(later, /Restricted decision/);
	assert.match(later, /title withheld: author has no write access/);
	assert.equal(github.proofs.length, 4);
});

test("sixteen rows of a private organization gain their titles for one title read and one access check", () => {
	const nodes = Array.from({ length: 19 }, (_, i) => ({
		...titleOf(i + 1, "A".repeat(40)),
		lastEditedAt: i < 14 ? null : AT,
		labels: { nodes: [{ name: "run:mac" }] },
	}));
	const pulls = Array.from({ length: 5 }, (_, i) => pullRequest(200 + i));
	const github = privatePoll(nodes, checks(nodes, { owner: "write" }), {}, pulls);
	const block = index(github, new Map());
	assert.equal(block.match(/"A/g)?.length, 16);
	assert.deepEqual([github.calls.length, github.proofs.length], [1, 4]);
	assert.equal(Buffer.byteLength(block), 1477);
});

test("a queued start reads access and titles again even when it shares the poll of an earlier start", () => {
	const nodes = [titleOf(1, "First"), titleOf(2, "Second")];
	let permission = "write";
	let latest: Row[] = nodes;
	const github = privatePoll(nodes, (call) => checks(latest, { owner: permission, ray: "read" })(call));
	const poll = pollRepository(github.gh, R);
	assert.equal(github.proofs.length, 0);
	const locks = { ofARun: new Map(), bad: new Map() };
	const work = { observedAt: OBSERVED, poll, locks, headContradicted: () => false };
	const checkout = { defaultBranch: "main", remoteHeads: new Map() };
	const start = (at: number) => nearbyWorkBlock(work, HOST, checkout, CURRENT, at).join("\n");
	assert.match(start(OBSERVED), /First/);
	permission = "read";
	assert.doesNotMatch(start(START), /First|Second/);
	permission = "admin";
	latest = [titleOf(1, "Changed"), { ...titleOf(2, "Rewritten"), timelineItems: changedBy(person("ray")) }];
	const last = start(START + 1);
	assert.match(last, /#1 open "Changed"/);
	assert.doesNotMatch(last, /First|Second|Rewritten/);
	assert.equal(github.proofs.filter(isTitleRead).length, 3);
});

test("no optional read for public, unknown or ambiguous scope, or for an issue that the poll repeats", () => {
	const report = titleOf(1, "Private draft");
	const read = checks([report], { owner: "admin" });
	for (const fields of [
		{ visibility: "PUBLIC" },
		{ visibility: "INTERNAL" },
		{ visibility: undefined },
		{ owner: { id: "org" } },
		{ owner: { __typename: "Organization" } },
		{ nameWithOwner: "another/demo" },
		{ databaseId: null },
	]) {
		const github = privatePoll([report], read, fields);
		assert.doesNotMatch(index(github), /Private draft/);
		assert.equal(github.proofs.length, 0);
	}
	const github = privatePoll([titleOf(CURRENT, "Current"), titleOf(6, "Repeated"), titleOf(6, "Repeated")], read);
	assert.doesNotMatch(index(github), /Repeated/);
	assert.equal(github.proofs.length, 0);
});

test("a denied, partial, malformed or foreign title read shows no title and says that the check failed", () => {
	const row = titleOf(1, "Private draft", "run:away");
	const permissions = { owner: "admin" };
	const answer = (rows: readonly Row[], fields = {}): Exec => checks(rows, permissions, fields);
	const read = fieldsOf(JSON.parse(answer([row])({ argv: ["-f", "query=issue1: issue(number: 1)"] }).stdout), "answer");
	const replies: readonly (readonly [string, Exec])[] = [
		["title check failed (HTTP 403)", () => failed("Resource not accessible by integration", 403)],
		[
			"title check timed out",
			() => {
				throw errorOfATimeLimit("too slow");
			},
		],
		["title check failed", () => okText("not JSON")],
		["title check failed", () => ok({ ...read, errors: [{ message: "Partial" }] })],
		["title check failed", answer([])],
		...[
			{ ...row, title: null },
			{ ...row, number: 2 },
			{ ...row, repository: { databaseId: 99 } },
			{ ...row, author: undefined },
			{ ...row, timelineItems: null },
			{ ...row, timelineItems: { nodes: [{}] } },
		].map(
			(each) =>
				[
					"title check failed",
					() =>
						ok({ data: { repository: { ...organization, issue1: { repository: { databaseId: 76543 }, ...each } } } }),
				] as const,
		),
		...[
			{ visibility: "PUBLIC" },
			{ visibility: undefined },
			{ databaseId: 99 },
			{ nameWithOwner: "another/demo" },
			{ owner: { ...organization.owner, id: "another" } },
			{ owner: { __typename: "User", id: "org" } },
		].map((fields) => ["title check failed", answer([row], fields)] as const),
	];
	for (const [reason, reply] of replies) {
		const github = privatePoll([row], (call) => (isTitleRead(call) ? reply(call) : ok({ permission: "admin" })));
		const block = index(github);
		assert.ok(block.includes(`#1 assigned [title withheld: ${reason}]; no local branch`), block);
		assert.doesNotMatch(block, /Private draft|Partial|too slow|accessible/);
	}
});

test("a failed access check hides the titles of that person only, and is not repeated for each title", () => {
	const nodes = [
		titleOf(1, "First"),
		titleOf(2, "Second"),
		{ ...titleOf(3, "Third"), author: person("wes") },
		{ ...titleOf(4, "Fourth"), author: person("gone") },
	];
	const answer = checks(nodes, { wes: "write" });
	const github = privatePoll(nodes, (call) => {
		return call.argv[1]?.includes("/owner/") ? failed("Forbidden", 403) : answer(call);
	});
	const block = index(github);
	assert.equal(block.match(/\[title withheld: access check failed \(HTTP 403\)\]/g)?.length, 2);
	assert.match(block, /#4 open \[title withheld: access check failed \(HTTP 404\)\]/);
	assert.match(block, /#3 open "Third"/);
	assert.doesNotMatch(block, /First|Second|Fourth|Forbidden/);
	assert.equal(github.proofs.length, 8);
});

test("all title checks of a start share one time limit, and a check with no time left never starts", (t) => {
	let now = 0;
	t.mock.method(performance, "now", () => now);
	const nodes = [titleOf(2, "Second"), { ...titleOf(1, "First"), author: person("wes") }];
	const answer = checks(nodes, { owner: "write", wes: "write" });
	const github = privatePoll(nodes, (call) => {
		now += MOST_MS_OF_ALL_TITLE_CHECKS / 2;
		return answer(call);
	});
	const poll = pollRepository(github.gh, R);
	const titles = poll.forRun(R, "main", CURRENT)?.titlesFor([2, 1]);
	assert.deepEqual(titles?.get(2), { text: "Second" });
	assert.deepEqual(titles?.get(1), { withheld: "access check timed out" });
	assert.deepEqual(
		github.proofs.map((call) => call.timeoutMs),
		[MOST_MS_OF_ALL_TITLE_CHECKS, MOST_MS_OF_ALL_TITLE_CHECKS / 2],
	);
});

test("a new poll never moves the clone, and a missing branch is not inferred from a PR", () => {
	const remote = new Map([["run/2", HEAD]]);
	const changed = pr({ headRefOid: NEXT, headRef: { target: { oid: NEXT } } });
	const show = (row: unknown) => index(gitHubWith([issue(2)], [row]), remote);
	assert.match(show(pr()), /PR #23, origin\/run\/2/);
	assert.match(show(changed), /stale: poll and clone differ/);
	assert.doesNotMatch(show(changed), /origin|[0-9a-f]{40}/);
	assert.match(show(pr({ headRef: null })), /unconfirmed tip/);
	assert.match(show(pr({ headRefOid: NEXT })), /unconfirmed tip/);
	const contradicted = index(gitHubWith([issue(2)], [pr()]), remote, undefined, (number) => number === 2);
	assert.match(contradicted, /stale or unconfirmed tip/);
	assert.doesNotMatch(contradicted, /origin/);
	assert.equal(remote.get("run/2"), HEAD);
	remote.clear();
	assert.match(show(pr()), /PR #23, no local branch/);
});

test("a same-named fork, wrong writer, wrong base or contradictory listing cannot claim the local branch", () => {
	const fork = pr({ headRepository: { nameWithOwner: "elsewhere/demo", databaseId: 99 } });
	const other = pr({ headRepository: { nameWithOwner: R, databaseId: 99 } });
	const writer = pr({ author: { __typename: "User", login: HOST.markAuthor } });
	for (const pulls of [
		[fork],
		[writer],
		[other],
		[pr({ author: null })],
		[pr({ baseRefName: "release" })],
		[pr(), fork],
		[fork, pr()],
		[pr(), other],
		[writer, pr()],
		[pr(), pr({ headRefOid: NEXT })],
		[pr(), pr({ number: 42 })],
		[pr(), pr({ number: 42, headRef: { target: { oid: NEXT } } })],
		[pr(), pr({ number: 42, headRefOid: NEXT, baseRefName: "release" })],
	]) {
		const block = index(gitHubWith([issue(2)], pulls));
		assert.doesNotMatch(block, /origin|[0-9a-f]{40}/, block);
		assert.match(block, /conflicting|unverified|unconfirmed/);
	}
	const collision = index(gitHubWith([issue(2), issue(23)], [pr()]));
	assert.doesNotMatch(collision, /#23|origin/);
	const block = index(gitHubWith([issue(2)], [pr(), { ...fork, number: 42, headRefOid: NEXT }]));
	assert.match(block, /PR #23, origin\/run\/2/);
	assert.doesNotMatch(block, /#42/);
});

test("a changing local head on another base hides the clone ref in either page order for both roles", () => {
	const filler = Array.from({ length: 38 }, (_, i) => pullRequest(200 + i));
	const release = pr({ number: 42, baseRefName: "release" });
	const changed = { ...release, headRefOid: NEXT };
	for (const [first, second] of [
		[changed, release],
		[release, changed],
	]) {
		const github = gitHubWith([issue(2)], [pr(), ...filler, first, second]);
		const block = index(github);
		assert.equal(github.calls.length, 2);
		assert.match(block, /PR #23, stale or unconfirmed tip/);
		assert.doesNotMatch(block, /origin|[0-9a-f]{40}/);
	}
});

test("both pages can contribute; busy polls put published work before the cut and count what did not fit", () => {
	const issues = Array.from({ length: 101 }, (_, i) => titleOf(i + 1, "🍊".repeat(200)));
	const pulls = Array.from({ length: 40 }, (_, i) => pullRequest(200 + i));
	const github = gitHubWith(issues, [...pulls, pr({ number: 241 })]);
	const block = index(github);
	assert.equal(github.calls.length, 2);
	assert.match(block, /2 requests, not atomic/);
	assert.match(block, /#2 .*…"; PR #241, origin\/run\/2/);
	assert.match(block, /#101 /);
	const shown = block.split("\n- #").length - 1;
	assert.ok(shown < 16 && shown > 1);
	assert.ok(block.includes(`Omitted: ${100 - shown} issues, 40 PRs`), block);
	const short = index(
		gitHubWith(
			issues.map(({ number }) => issue(number)),
			[],
		),
	);
	assert.equal(short.split("\n- #").length - 1, 16);
});

test("a repeated issue loses its title and branch, an uncertain repository or base loses the entire index", () => {
	const issues = Array.from({ length: 100 }, (_, i) => titleOf(i + 1, "Local"));
	issues.push(titleOf(2, "Another repository"));
	const block = index(gitHubWith(issues, [pr({ number: 241 })]));
	assert.doesNotMatch(block, /Another repository|#2 |origin\/run\/2/);
	for (const fields of [
		{ nameWithOwner: "another/demo" },
		{ databaseId: null },
		{ databaseId: 111 },
		{ defaultBranchRef: { name: "other" } },
		{ owner: { id: "other" } },
		{ issues: { nodes: null, pageInfo: { hasNextPage: false } } },
	]) {
		const omitted = index(gitHubWith(issues, [], undefined, (page) => (page === 2 ? fields : {})));
		assert.match(omitted, /Index omitted/);
		assert.doesNotMatch(omitted, /Local|Another repository|origin/);
	}
});
