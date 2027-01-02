import assert from "node:assert/strict";
import { test } from "node:test";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import { loadTheWakeScript } from "./repository-wake-script.ts";
import {
	ANN,
	ago,
	BEN,
	CAT,
	comment,
	event,
	finderOf,
	issue,
	LIMEN,
	NOW,
	pull,
	question,
	REPOSITORY,
	STRANGER,
	type User,
	type Wake,
} from "./repository-wake-world.ts";

const script = await loadTheWakeScript();
const find = finderOf(script.find);
const labeled = (label: string, about = issue()) =>
	event("issues", { action: "labeled", issue: about, label: { name: label }, sender: LIMEN });
const said = (user: User, body: string, about: object = issue(), change: object = {}) =>
	event("issue_comment", { action: "created", issue: about, comment: comment(user, body), sender: user, ...change });
const closed = (change: object = {}) =>
	event("pull_request_target", { action: "closed", pull_request: pull({ merged: true, ...change }), sender: ANN });
const approval = (outcome = "approve", role = "reviewer") =>
	comment(LIMEN, `**Approved**\n\n<!-- limen-run ${JSON.stringify({ run: "shop-7-reviewer-2", role, outcome })} -->`);
const aPull = { pull_request: {}, number: 8, user: LIMEN };

test("a question of Limen wakes the person who opened the issue, with the question as the reason", async () => {
	const github = { "issues/7/comments": [question("**Blocked:** The `cart` table has no [index](https://x.test/i).")] };
	const seen = await find({ event: labeled(NEEDS_OWNER_LABEL), github });
	assert.equal(seen.code, 0);
	assert.deepEqual(seen.wakes, [
		{
			to: 11,
			name: "needs-owner #7 for ann",
			key: "-11",
			body: {
				event: "issue.needs-owner",
				status: "blocked",
				job: "The cart keeps its items",
				title: "The cart keeps its items",
				jobId: `${REPOSITORY}#7`,
				branch: "run/7",
				recipient: "ann",
				from: "",
				reason: "Blocked: The cart table has no index.",
				handoff:
					"Read the last comment on the issue, then answer on the issue. If only your person can decide, ask them.",
				url: "https://github.com/acme/shop/issues/7",
				reminder: false,
				plant: REPOSITORY,
			},
		},
	]);
});

test("the people assigned to an issue own it in place of the person who opened it, and an issue of an App wakes the default bot", async () => {
	const github = { "issues/7/comments": [question("Which one?")] };
	const both = await find({ event: labeled(NEEDS_OWNER_LABEL, issue({ assignees: [BEN, CAT] })), github });
	assert.deepEqual(both.heard, ["issue.needs-owner -> ben-k", "issue.needs-owner -> Cat", "issue.needs-owner -> ann"]);
	const ofAnApp = await find({ event: labeled(NEEDS_OWNER_LABEL, issue({ user: LIMEN })), github });
	assert.deepEqual(ofAnApp.heard, ["issue.needs-owner -> default"]);
	assert.deepEqual([ofAnApp.wakes[0]?.to, ofAnApp.wakes[0]?.key], [0, ""]);
});

test("the person who opened an issue of somebody else hears about a question and the merge, once, and not to answer", async () => {
	const github = { "issues/7/comments": [question("Which one?")] };
	const asked = await find({ event: labeled(NEEDS_OWNER_LABEL, issue({ assignees: [BEN] })), github });
	assert.deepEqual(asked.heard, ["issue.needs-owner -> ben-k", "issue.needs-owner -> ann"]);
	const [toBen, toAnn] = asked.wakes.map((wake) => String(wake.body.handoff));
	assert.match(toBen ?? "", /^Read the last comment on the issue, then answer/);
	assert.match(toAnn ?? "", /somebody else is assigned to it\. They answer\. Only tell your person/);
	const merged = { "issues/7": issue({ assignees: [BEN] }), pulls: [pull()] };
	assert.deepEqual((await find({ event: closed(), github: merged })).heard, [
		"pull-request.landed -> ben-k",
		"pull-request.landed -> ann",
	]);
	const together = await find({ event: labeled(NEEDS_OWNER_LABEL, issue({ assignees: [ANN, BEN] })), github });
	assert.deepEqual(together.heard, ["issue.needs-owner -> ann", "issue.needs-owner -> ben-k"]);
	const approved = event("issue_comment", { action: "created", issue: issue(), comment: approval(), sender: LIMEN });
	assert.deepEqual((await find({ event: approved, github: merged })).heard, ["pull-request.approved -> ben-k"]);
	assert.deepEqual((await find({ event: said(CAT, "I would keep it.", issue({ assignees: [BEN] })) })).heard, [
		"issue.commented -> ben-k",
	]);
});

test("a question that the loop writes after the label is read again for 30 seconds, and a person's comment is no question", async () => {
	const reads = { count: 0 };
	const late = () => {
		reads.count += 1;
		const old = question("An old question.", { created_at: ago(5) });
		return reads.count < 3 ? [old] : [old, question("The last 2 runs died.")];
	};
	const seen = await find({ event: labeled(NEEDS_OWNER_LABEL), github: { "issues/7/comments": late } });
	assert.deepEqual(seen.waits, [5000, 5000]);
	assert.equal(seen.wakes[0]?.body.reason, "The last 2 runs died.");
	const none = await find({
		event: labeled(NEEDS_OWNER_LABEL),
		github: { "issues/7/comments": [comment(ANN, "Stop.\n<!-- limen-owner-needed -->")] },
	});
	assert.equal(
		none.waits.reduce((sum, wait) => sum + wait, 0),
		30_000,
	);
	assert.equal(none.wakes[0]?.body.reason, "The label needs-owner was added, and no comment of Limen says why.");
});

test("a merged pull request of a run wakes the owner of its issue, also when the owner merged it", async () => {
	const seen = await find({ event: closed() });
	assert.deepEqual(seen.heard, ["pull-request.landed -> ann"]);
	const body: Wake["body"] = seen.wakes[0]?.body ?? {};
	assert.deepEqual(
		[body.jobId, body.url, body.reason],
		[`${REPOSITORY}#7`, "https://github.com/acme/shop/pull/8", "Keep the items"],
	);
	assert.equal(
		body.handoff,
		"Verify the merge. Stay quiet unless the last review has worthwhile follow-ups. Check for duplicates. Open a separate issue only with your person's permission. Otherwise, ask your person.",
	);
	for (const change of [
		{ merged: false },
		{ head: { ref: "feature", repo: { full_name: REPOSITORY } } },
		{ head: { ref: "run/7", repo: { full_name: "x/shop" } } },
	]) {
		assert.deepEqual((await find({ event: closed(change) })).heard, []);
	}
});

test("an approval of the reviewer App wakes the owner only when a person merges", async () => {
	const approved = event("issue_comment", { action: "created", issue: issue(), comment: approval(), sender: LIMEN });
	const github = { pulls: [pull()] };
	const seen = await find({ event: approved, github });
	assert.deepEqual(seen.heard, ["pull-request.approved -> ann"]);
	assert.equal(seen.wakes[0]?.body.url, "https://github.com/acme/shop/pull/8");
	for (const rule of ['{"merge":"approved"}', "{}", "no JSON"]) {
		assert.deepEqual((await find({ event: approved, github, rule })).heard, [], rule);
	}
	assert.deepEqual((await find({ event: approved, github: { pulls: [] } })).heard, []);
	for (const other of [
		approval("request-changes"),
		approval("ready", "builder"),
		comment(LIMEN, "Hello"),
		{ ...approval(), user: ANN },
	]) {
		const event_ = event("issue_comment", { action: "created", issue: issue(), comment: other, sender: other.user });
		assert.deepEqual((await find({ event: event_, github })).heard, []);
	}
});

test("a comment wakes the owner and each person whom it mentions, once each, and never its author", async () => {
	const cases: readonly (readonly [User, string, readonly string[]])[] = [
		[BEN, "I would keep it.", ["issue.commented -> ann"]],
		[ANN, "Done.", []],
		[BEN, "@Ann and @cat, see this. @ann!", ["issue.mentioned -> ann", "issue.mentioned -> Cat"]],
		[ANN, "@ben-k can you look? @ann", ["issue.mentioned -> ben-k"]],
		[BEN, "@limen fix it", ["issue.commented -> ann"]],
		[BEN, "@stranger @nobody-here", ["issue.commented -> ann"]],
	];
	for (const [author, body, heard] of cases) {
		assert.deepEqual((await find({ event: said(author, body) })).heard, heard, body);
	}
	const seen = await find({ event: said(BEN, "First.\n\nThen **@cat** decides the price.") });
	assert.deepEqual([seen.wakes[0]?.body.from, seen.wakes[0]?.body.reason], ["ben-k", "Then @cat decides the price."]);
});

test("a comment on a pull request of a run is for the owner of its issue, and on another pull request for its author", async () => {
	const ofARun = await find({ event: said(BEN, "Why this way?", issue(aPull)) });
	assert.deepEqual(ofARun.heard, ["pull-request.commented -> ann"]);
	assert.equal(ofARun.wakes[0]?.body.jobId, `${REPOSITORY}#7`);
	const own = pull({ user: CAT, head: { ref: "feature/x", repo: { full_name: REPOSITORY } } });
	const ofCat = await find({ event: said(BEN, "Why?", issue(aPull)), github: { "pulls/8": own } });
	assert.deepEqual(ofCat.heard, ["pull-request.commented -> Cat"]);
	assert.deepEqual([ofCat.wakes[0]?.body.jobId, ofCat.wakes[0]?.body.branch], [`${REPOSITORY}#8`, "feature/x"]);
});

test("a mention in a quote, in code, in an address or in a hidden line is no mention", () => {
	const none = [
		"> @ann said",
		"`@ann`",
		"```\n@ann\n```",
		"a@ann.example",
		"@ann/tools",
		"see x/@ann",
		"<!-- @ann -->",
		"@limen",
		"@",
	];
	for (const body of none) {
		assert.deepEqual(script.mentionsIn(body), [], body);
	}
	assert.deepEqual(script.mentionsIn("(@Ann) @ben-k's, @cat.\n```\n@x\n```\n@dan"), ["ann", "ben-k", "cat", "dan"]);
	assert.deepEqual(script.mentionsIn("@ann_corp"), ["ann_corp"]);
});

test("an edit wakes only a person whom it newly mentions", async () => {
	const edited = (body: string, from?: string) =>
		said(BEN, body, issue(), { action: "edited", changes: from === undefined ? {} : { body: { from } } });
	assert.deepEqual((await find({ event: edited("@ann @cat look", "@ann look") })).heard, ["issue.mentioned -> Cat"]);
	assert.deepEqual((await find({ event: edited("@ann look!", "@ann look") })).heard, []);
	assert.deepEqual((await find({ event: edited("@ann look") })).heard, []);
});

test("a new issue or pull request wakes the people whom its text mentions, and nobody else", async () => {
	const opened = (body: string) => event("issues", { action: "opened", issue: issue({ body }), sender: ANN });
	assert.deepEqual((await find({ event: opened("For @ben-k") })).heard, ["issue.mentioned -> ben-k"]);
	assert.deepEqual((await find({ event: opened("Plain") })).heard, []);
	const byAnApp = event("issues", { action: "opened", issue: issue({ body: "@ann", user: LIMEN }), sender: LIMEN });
	assert.deepEqual((await find({ event: byAnApp })).heard, []);
	const by = pull({ user: CAT, body: "@ann please", head: { ref: "x", repo: { full_name: REPOSITORY } } });
	const seen = await find({ event: event("pull_request_target", { action: "opened", pull_request: by, sender: CAT }) });
	assert.deepEqual(seen.heard, ["pull-request.mentioned -> ann"]);
});

test("a person who is assigned or asked for a review is woken, and not by their own hand", async () => {
	const assigned = (assignee: User, sender: User) =>
		event("issues", { action: "assigned", issue: issue(), assignee, sender });
	assert.deepEqual((await find({ event: assigned(BEN, ANN) })).heard, ["issue.assigned -> ben-k"]);
	assert.deepEqual((await find({ event: assigned(ANN, ANN) })).heard, []);
	const asked = event("pull_request_target", {
		action: "review_requested",
		pull_request: pull(),
		requested_reviewer: CAT,
		sender: ANN,
	});
	assert.deepEqual((await find({ event: asked })).heard, ["pull-request.review-requested -> Cat"]);
	const team = event("pull_request_target", {
		action: "review_requested",
		pull_request: pull(),
		requested_team: {},
		sender: ANN,
	});
	assert.deepEqual((await find({ event: team })).heard, []);
});

test("a review of a person wakes the owner and the people whom its lines mention", async () => {
	const inputs = event("workflow_dispatch", { inputs: { pull: "8", review: "5" }, sender: LIMEN });
	const review = { user: BEN, state: "CHANGES_REQUESTED", body: "", html_url: "https://github.com/acme/shop/pull/8#r" };
	const github = { "pulls/8/reviews/5": review, "pulls/8/reviews/5/comments": [{ body: "@cat is this right?" }] };
	assert.deepEqual((await find({ event: inputs, github })).heard, [
		"pull-request.mentioned -> Cat",
		"pull-request.reviewed -> ann",
	]);
	const silent = await find({ event: inputs, github: { ...github, "pulls/8/reviews/5/comments": [] } });
	assert.equal(silent.wakes[0]?.body.reason, "The review says changes_requested.");
	const wrong = await find({ event: event("workflow_dispatch", { inputs: { pull: "8/../9", review: "5" } }) });
	assert.deepEqual([wrong.code, wrong.outputs], [1, []]);
});

test("agents that answer each other without end stop waking each other", async () => {
	const talk = (count: number) => ({
		"issues/7/comments": Array.from({ length: count }, () => comment(BEN, "And you?")),
	});
	assert.deepEqual((await find({ event: said(BEN, "@ann and you?"), github: talk(12) })).heard, [
		"issue.mentioned -> ann",
	]);
	const stopped = await find({ event: said(BEN, "@ann and you?"), github: talk(13) });
	assert.deepEqual([stopped.code, stopped.heard], [0, []]);
	assert.match(stopped.lines.join("\n"), /more than 12 comments in an hour/);
	const inReviews = {
		"issues/8/comments": Array.from({ length: 5 }, () => comment(BEN, "And you?")),
		"pulls/8/comments": Array.from({ length: 3 }, () => comment(ANN, "And you?")),
		"pulls/8/reviews": Array.from({ length: 6 }, (_, index) => ({
			user: BEN,
			submitted_at: ago(index === 0 ? 2 : 0.5),
		})),
	};
	const onThePull = said(BEN, "@ann and you?", issue(aPull));
	assert.deepEqual((await find({ event: onThePull, github: inReviews })).heard, []);
	const fewer = { ...inReviews, "pulls/8/comments": [] };
	assert.deepEqual((await find({ event: onThePull, github: fewer })).heard, ["pull-request.mentioned -> ann"]);
});

test("a question or an approved pull request that still waits wakes its owner after 4 hours, then once a day", async () => {
	const pass = event("schedule", {});
	const at = (hours: number, head = "abc", state = "APPROVED") => ({
		issues: [issue({ assignees: [BEN] })],
		"issues/7/comments": [question("Which price?", { created_at: ago(hours) })],
		pulls: [pull()],
		"pulls/8/reviews": [{ user: LIMEN, state, commit_id: head, submitted_at: ago(hours) }],
	});
	const seen = await find({ event: pass, github: at(5) });
	assert.deepEqual(seen.heard, ["issue.needs-owner -> ben-k", "pull-request.approved -> ann"]);
	assert.deepEqual(
		seen.wakes.map((wake) => [wake.key, wake.body.reminder, wake.body.reason]),
		[
			["-22-7-needs-owner", true, "Which price?"],
			["-11-7-approved", true, "Keep the items"],
		],
	);
	assert.deepEqual((await find({ event: pass, github: at(3) })).heard, []);
	assert.deepEqual((await find({ event: pass, github: at(9) })).heard, []);
	assert.equal((await find({ event: pass, github: at(25) })).heard.length, 2);
	assert.deepEqual((await find({ event: pass, github: at(5, "an older commit") })).heard, [
		"issue.needs-owner -> ben-k",
	]);
	assert.deepEqual((await find({ event: pass, github: at(5), rule: '{"merge":"ready"}' })).heard, [
		"issue.needs-owner -> ben-k",
	]);
	const due = Array.from({ length: 72 }, (_, hours) => hours).filter((hours) =>
		script.isDue(NOW - hours * 3_600_000, NOW),
	);
	assert.deepEqual(due, [4, 5, 6, 7, 24, 25, 26, 27, 48, 49, 50, 51]);
});

test("a public or unknown repository wakes nobody, and a read that fails says so and is red", async () => {
	const other = [
		undefined,
		{ private: true },
		{ visibility: "public", private: false },
		{ visibility: "internal", private: true },
	];
	for (const repository of other) {
		const seen = await find({ event: event("issue_comment", { ...said(BEN, "@ann").payload, repository }) });
		assert.deepEqual([seen.code, seen.outputs], [0, ["wakes=[]"]]);
	}
	const passOfAPublicOne = await find({
		event: event("schedule", {}),
		github: { "": { visibility: "public", private: false } },
	});
	assert.deepEqual(passOfAPublicOne.heard, []);
	const failed = await find({ event: closed(), github: { "issues/7": undefined } });
	assert.deepEqual([failed.code, failed.outputs], [1, []]);
	assert.match(failed.lines.join("\n"), /GitHub answered HTTP 404 to the read of issues\/7$/);
	assert.ok(STRANGER.id);
});
