import assert from "node:assert/strict";
import { test } from "node:test";
import { checksOf } from "../github/checks.ts";
import { changedPathsOf, pullRequestsOfTheRun, readBranchTip, readPullRequest } from "../github/pull-requests.ts";
import { approvedOnHead, type Review, readReviews } from "../github/reviews.ts";
import type { Permission } from "../github/triggers.ts";
import type { Answer, Exec } from "../host/exec.ts";
import { ok } from "./fake-gh.ts";

const R = "octo/demo";
const BOT = "limen-builder-octo[bot]";
const REVIEWER = "limen-reviewer-octo[bot]";
const HEAD = "1234567890abcdef1234567890abcdef12345678";
const OLDER = "189ac59d0000000000000000000000000000000";
const byPath =
	(answers: Readonly<Record<string, Answer>>): Exec =>
	(call) =>
		answers[call.argv.filter((part) => !part.startsWith("-")).at(-1) ?? ""] ?? ok(null);

const listed = (fields: Record<string, unknown> = {}) => ({
	number: 64,
	state: "open",
	head: { ref: "run/63", sha: HEAD, repo: { full_name: R } },
	base: { ref: "main", repo: { full_name: R, default_branch: "main" } },
	user: { login: BOT, type: "Bot" },
	labels: [],
	updated_at: "2026-11-23T00:28:28Z",
	...fields,
});

test("the open pull request of a run comes from this repository to its default branch, and the identity that writes opened it; one from a fork, to another base or by a person is not it", () => {
	const fork = listed({ number: 65, head: { ref: "run/63", sha: HEAD, repo: null } });
	const toNext = listed({ number: 66, base: { ref: "next", repo: { full_name: R, default_branch: "main" } } });
	const byAPerson = listed({ number: 67, user: { login: "octo", type: "User" } });
	const path = `repos/${R}/pulls?state=all&per_page=100&head=octo:run/63`;
	const run = { issue: 63, writer: BOT, branch: "run/63", base: "main" };
	const read = (pages: unknown, expected = run) => pullRequestsOfTheRun(byPath({ [path]: ok(pages) }), R, expected);
	assert.deepEqual(read([[]]), { closed: [] });
	const closed = listed({ number: 62, state: "closed" });
	assert.deepEqual(read([[closed]]), { closed: [62] });
	assert.deepEqual(read([[closed], [listed()]]), {
		closed: [62],
		openPullRequest: 64,
		listedHead: HEAD,
	});
	assert.throws(() => read([]), /no page/);
	assert.throws(() => read([null]), /not a list/);
	assert.throws(() => read([[listed()], [listed({ number: 99 })]]), /2 open pull requests/);
	const otherRepo = { full_name: "octo/other", default_branch: "main" };
	for (const other of [
		fork,
		toNext,
		byAPerson,
		listed({ state: "unknown" }),
		listed({ number: 0, state: "closed" }),
		listed({ head: { ref: "run/63", sha: HEAD, repo: otherRepo } }),
		listed({ head: { ref: "run/630", sha: HEAD, repo: { full_name: R } } }),
		listed({ base: { ref: "main", repo: otherRepo } }),
	]) {
		assert.throws(() => read([[other]]), /pull request/);
	}
	const stale = listed({ head: { ref: run.branch, sha: OLDER, repo: { full_name: R } } });
	assert.deepEqual(read([[stale]]), { closed: [], openPullRequest: 64, listedHead: OLDER });
	assert.throws(() => read([[listed()]], { ...run, base: "old" }), /base/);
	const match = read([[fork, toNext, byAPerson], [listed()]], { ...run, writer: "LIMEN-Builder-Octo[BOT]" });
	assert.equal(match.openPullRequest, 64);
});

test("a pull request by another writer does not change the selected pull request", () => {
	const path = `repos/${R}/pulls?state=all&per_page=100&head=octo:run/63`;
	const run = { issue: 63, writer: BOT, branch: "run/63", base: "main" };
	const other = listed({
		number: 65,
		user: { login: "octo", type: "User" },
		head: { ref: run.branch, sha: "a".repeat(40), repo: { full_name: R } },
	});
	const observations = [[listed()], [other]];
	for (const pages of [observations, observations.toReversed()]) {
		const pull = pullRequestsOfTheRun(byPath({ [path]: ok(pages) }), R, run);
		assert.equal(pull.openPullRequest, 64);
		assert.equal(pull.listedHead, HEAD);
	}
});

test("a pull request whose mergeable is null reads as unknown, so GitHub computes it and the next tick reads it again", () => {
	const pull = (fields: Record<string, unknown>) =>
		byPath({
			[`repos/${R}/pulls/64`]: ok({
				state: "open",
				merged: false,
				head: { sha: HEAD },
				base: { ref: "main" },
				...fields,
			}),
		});
	for (const state of ["clean", "behind", "dirty", "unknown"]) {
		const draft = pull({
			draft: true,
			mergeable: state === "unknown" ? null : state !== "dirty",
			mergeable_state: state,
		});
		assert.equal(readPullRequest(draft, R, 64).mergeState, "draft");
	}
	assert.equal(readPullRequest(pull({ mergeable: null, mergeable_state: "unknown" }), R, 64).mergeState, "unknown");
	assert.equal(readPullRequest(pull({ mergeable: null, mergeable_state: "clean" }), R, 64).mergeState, "unknown");
	assert.equal(readPullRequest(pull({ mergeable: false, mergeable_state: "behind" }), R, 64).mergeState, "unknown");
	assert.equal(readPullRequest(pull({ mergeable: true, mergeable_state: "behind" }), R, 64).mergeState, "behind");
	assert.deepEqual(readPullRequest(pull({ mergeable: true, mergeable_state: "clean" }), R, 64), {
		open: true,
		merged: false,
		head: HEAD,
		mergeState: "clean",
		base: undefined,
	});
	assert.equal(readPullRequest(pull({ base: { sha: OLDER } }), R, 64).base, OLDER);
	const merged = pull({ state: "closed", merged: true, mergeable: null, mergeable_state: "unknown" });
	assert.deepEqual([readPullRequest(merged, R, 64).open, readPullRequest(merged, R, 64).merged], [false, true]);
});

test("a landing can lack a preview but still checks rebase count, preview identity and the current tree", () => {
	const sha = "a".repeat(40);
	const previous = "d".repeat(40);
	const base = "b".repeat(40);
	const tree = "c".repeat(40);
	const landing = { branch: "main", base, tree, reviewLabel: false, resolution: false, rebase: true };
	const run = { issue: 63, writer: BOT, confirmRoute: true, landing } as const;
	const read = (mergeCommit: string | null | undefined, preview?: object, commits = 1) => {
		const fields = listed({
			mergeable: true,
			commits,
			merge_commit_sha: mergeCommit,
			base: { ...listed().base, sha: previous },
		});
		const gh = byPath({ [`repos/${R}/pulls/64`]: ok(fields), [`repos/${R}/git/commits/${sha}`]: ok(preview) });
		return readPullRequest(gh, R, 64, undefined, run);
	};
	assert.equal(read(null).head, HEAD);
	assert.equal(read(undefined).head, HEAD);
	assert.throws(() => read(null, undefined, 2), /test merge/);
	assert.throws(() => read("invalid"), /test merge/);
	const fresh = { sha, parents: [{ sha: base }, { sha: HEAD }], tree: { sha: tree } };
	assert.equal(read(sha, fresh).head, HEAD);
	assert.throws(() => read(sha, { ...fresh, tree: null }), /test merge/);
	assert.throws(() => read(sha, { ...fresh, tree: { sha: previous } }), /differ from the checked batch/);
	assert.throws(() => read(sha, { ...fresh, sha: previous }), /test merge/);
	assert.throws(() => read(sha, { ...fresh, parents: [{}, { sha: HEAD }] }), /test merge/);
	assert.throws(() => read(sha, { ...fresh, parents: [{ sha: previous }, { sha: base }] }), /test merge/);
});

test("the final branch read accepts only a commit on the exact run branch", () => {
	const tip = (ref: string, type: string) => {
		const gh = byPath({ [`repos/${R}/git/ref/heads/run/63`]: ok({ ref, object: { type, sha: HEAD } }) });
		return readBranchTip(gh, R, "run/63");
	};
	assert.equal(tip("refs/heads/run/63", "commit"), HEAD);
	assert.throws(() => tip("refs/heads/run/630", "commit"), /did not return the commit/);
	assert.throws(() => tip("refs/heads/run/63", "tree"), /did not return the commit/);
});

test("the changed paths of a pull request hold each file of it and the old name of each file that it renames", () => {
	const files = (list: unknown[]) => byPath({ [`repos/${R}/pulls/64/files?per_page=100`]: ok([list]) });
	const rule = ".github/limen.json";
	const changed = changedPathsOf(
		files([
			{ filename: "docs/a.md", previous_filename: null },
			{ filename: ".github/old.json", previous_filename: rule },
			{ filename: "AGENTS.md", status: "removed" },
		]),
		R,
		64,
		OLDER,
	);
	assert.deepEqual(changed.paths, ["docs/a.md", ".github/old.json", rule, "AGENTS.md"]);
	assert.deepEqual(
		[...changed.atBase],
		[
			[rule, OLDER],
			["AGENTS.md", OLDER],
		],
	);
});

let reviewIds = 0;
const review = (login: string, state: string, commit = HEAD, at = "2026-11-21T17:49:18Z", type = "User") => ({
	id: ++reviewIds,
	user: { login, type },
	state,
	commit_id: commit,
	submitted_at: at,
});
const permissions: Readonly<Record<string, Permission>> = { octo: "admin", maya: "write", tom: "triage" };
const who = (reviewer: string | undefined = REVIEWER, author = BOT) => ({
	reviewer,
	author,
	permissionOf: (login: string) => permissions[login] ?? "none",
});
const reviewsOf = (list: unknown[]): Review[] =>
	readReviews(byPath({ [`repos/${R}/pulls/64/reviews?per_page=100`]: ok([list]) }), R, 64);

test("an approval counts from the reviewer App, or from a person with write, maintain or admin who did not write the pull request, and only on the head commit", () => {
	const approvedBy = (login: string, type = "User") =>
		approvedOnHead(reviewsOf([review(login, "APPROVED", HEAD, undefined, type)]), HEAD, who());
	assert.equal(approvedBy(REVIEWER, "Bot"), true);
	assert.equal(approvedBy("octo"), true);
	assert.equal(approvedBy("maya"), true);
	assert.equal(approvedBy("tom"), false, "triage");
	assert.equal(approvedBy("limen-other[bot]", "Bot"), false, "another App");
	assert.equal(
		approvedOnHead(reviewsOf([review("octo", "APPROVED")]), HEAD, who(REVIEWER, "octo")),
		false,
		"the author",
	);
	assert.equal(
		approvedOnHead(reviewsOf([review(REVIEWER, "APPROVED", HEAD, undefined, "Bot")]), HEAD, {
			...who(),
			reviewer: undefined,
		}),
		false,
	);
	assert.equal(approvedOnHead(reviewsOf([review(REVIEWER, "APPROVED", OLDER, undefined, "Bot")]), HEAD, who()), false);
});

test("changes requested after the newest approval on the head stop the merge; changes requested before it, a comment, a dismissed or a pending review do not", () => {
	const approval = review("octo", "APPROVED", HEAD, "2026-11-21T17:50:00Z");
	const later = review("maya", "CHANGES_REQUESTED", HEAD, "2026-11-21T17:51:00Z");
	const earlier = review("maya", "CHANGES_REQUESTED", OLDER, "2026-11-21T17:40:00Z");
	assert.equal(approvedOnHead(reviewsOf([approval, later]), HEAD, who()), false);
	assert.equal(approvedOnHead(reviewsOf([earlier, approval]), HEAD, who()), true);
	const byTriage = review("tom", "CHANGES_REQUESTED", HEAD, "2026-11-21T17:52:00Z");
	assert.equal(approvedOnHead(reviewsOf([approval, byTriage]), HEAD, who()), true, "a request that does not count");
	const quiet = [
		review("maya", "COMMENTED"),
		review("maya", "DISMISSED"),
		{ ...review("maya", "PENDING"), submitted_at: null },
	];
	assert.equal(approvedOnHead(reviewsOf([approval, ...quiet]), HEAD, who()), true);
	assert.equal(reviewsOf(quiet).length, 0);
});

test("the checks of a head failed when a check run ended in failure, timed out, was cancelled or needs an action, or a status failed; they pend while a run or a status is not finished", () => {
	const checks = (runs: unknown[], status: { state: string; statuses: unknown[] }) =>
		checksOf(
			byPath({
				[`repos/${R}/commits/${HEAD}/check-runs?per_page=100`]: ok([{ total_count: runs.length, check_runs: runs }]),
				[`repos/${R}/commits/${HEAD}/status?per_page=100`]: ok(status),
			}),
			R,
			HEAD,
		);
	const none = { state: "pending", statuses: [] };
	assert.equal(checks([], none), "passed", "no check and no status");
	assert.equal(checks([{ status: "completed", conclusion: "success" }], none), "passed");
	for (const conclusion of ["failure", "timed_out", "cancelled", "action_required"]) {
		assert.equal(checks([{ status: "completed", conclusion }], none), "failed", conclusion);
	}
	assert.equal(checks([{ status: "in_progress", conclusion: null }], none), "pending");
	assert.equal(checks([], { state: "failure", statuses: [{}] }), "failed");
	assert.equal(checks([], { state: "pending", statuses: [{}] }), "pending");
});
