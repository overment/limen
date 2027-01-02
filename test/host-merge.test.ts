import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { checksOf } from "../github/checks.ts";
import { loadTemplates } from "../github/templates.ts";
import { closeLanded, merge as mergeVerified, waitsAfterAFailedMerge } from "../host/act-merge.ts";
import { ENGINE_DEFAULTS } from "../host/engine.ts";
import { withTokens } from "../host/github-token.ts";
import { outageMemoryOf } from "../host/outage.ts";
import { factsNow } from "../host/pull-request-facts.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { tickStateOf } from "../host/tick.ts";
import type { ActionOf, Host, TickState } from "../host/tick-state.ts";
import { NO_WAKE } from "../host/watch-wake.ts";
import { type FakeGitHub, fakeGitHub, newPullRequestFields } from "./fake-gh.ts";
import { verified } from "./fake-gh-pulls.ts";
import { A_HOST_THAT_TOUCHES_NO_LOCK } from "./locks-in-a-remote.ts";
import { readAsTheWriter, WRITER } from "./question-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const REPOSITORY = "octo/demo";
const HEAD = "1111111111111111111111111111111111111111";
const OLDER = "0000000000000000000000000000000000000000";
const TOKEN = "ghs_writerOfTheTree";

const START_OF_THE_TEST_CLOCK = Date.parse("2026-12-11T12:00:00Z");
const merge = (tick: TickState, action: ActionOf<"merge">) => mergeVerified(tick, action, verified).line;
const MINUTE_MS = 60_000;
const HALF_A_MINUTE = 0.5;

type World = {
	github: FakeGitHub;
	tick: TickState;
	minutesPass: (minutes: number) => void;
	pushTo: (head: string) => void;
};

function world(): World {
	let passedMs = 0;
	const bare = tempFolderOfATest("limen-merge-");
	const branch = join(bare, "refs", "heads", "run", "7");
	mkdirSync(dirname(branch), { recursive: true });
	writeFileSync(branch, `${HEAD}\n`);
	writeFileSync(join(bare, "refs/heads/main"), verified.base);
	const github = fakeGitHub(REPOSITORY, bare);
	github.previewTree = () => verified.tree;
	github.users.set(TOKEN, WRITER);
	github.addIssue({ number: 7, labels: ["run:mac"] });
	const pull = { ...newPullRequestFields(1), mergeableState: "clean", head: "run/7", base: "main", title: "t" };
	github.pullRequests.push({ ...pull, body: "Closes #7", author: WRITER.login, comments: [], commentAuthors: [] });
	const gh = withTokens(github.exec, () => TOKEN);
	const host: Host = {
		gh,
		git: gh,
		repository: REPOSITORY,
		machine: "studio",
		build: "b0b0b0b",
		runsRoot: "/no-runs",
		cloneUrl: "/no-clone",
		locks: A_HOST_THAT_TOUCHES_NO_LOCK,
		localCopy: undefined,
		engine: { binary: "pi", ...ENGINE_DEFAULTS, bridge: { path: undefined, providers: [] }, environment: {} },
		templates: loadTemplates(),
		sandbox: {
			name: NO_SANDBOX,
			readOnly: [],
			writable: [],
			hidden: [],
			machServices: [],
			localSockets: [],
			commandVariables: {},
			why: "",
		},
		now: () => START_OF_THE_TEST_CLOCK + passedMs,
		markAuthor: WRITER.login,
		reviewerLogin: undefined,
		whyNoReviewerRun: "no reviewer App is stored",
		branchesToConfirm: new Set(),
		mergeFailures: new Map(),
		pushOnEvents: false,
		pushFailures: new Map(),
		baseFailures: new Map(),
		outage: outageMemoryOf([]),
		wake: NO_WAKE,
		commitIdentity: undefined,
		limits: PROPOSED_LIMITS,
	};
	const minutesPass = (minutes: number) => {
		passedMs += minutes * MINUTE_MS;
	};
	const pushTo = (head: string) => writeFileSync(branch, `${head}\n`);
	const read = readAsTheWriter(github, 7);
	const landing = {
		rule: { review: "never", merge: "ready", method: "squash" },
		projectText: [],
		reviewerRuns: false,
		pullRequest: {
			number: 1,
			head: HEAD,
			reviewLabel: false,
			approvedOnHead: false,
			reviewOnHead: undefined,
			changesTheRule: false,
			changedPaths: [],
			merged: false,
			mergeState: "clean",
			requiredChecks: "passed",
		},
	} as const;
	const tick = tickStateOf(host, { ...read, view: { ...read.view, landing } }, []);
	return { github, tick, minutesPass, pushTo };
}

const action = (head = HEAD) => ({ kind: "merge", issue: 7, pullRequest: 1, head, method: "squash" }) as const;
const puts = (github: FakeGitHub) => github.calls.filter((call) => call.argv.includes("PUT")).length;

const PASSED_BUILD = { name: "build", status: "completed", conclusion: "success" };

function afterAPass() {
	const { github, tick } = world();
	github.checks.set(HEAD, [PASSED_BUILD]);
	assert.equal(checksOf(tick.host.gh, REPOSITORY, HEAD), "passed");
	return { github, tick, decided: action() };
}

function noMergeOrDelete(github: FakeGitHub) {
	assert.equal(puts(github), 0);
	assert.equal(
		github.calls.some(({ argv }) => argv.includes("DELETE")),
		false,
	);
}

test("a late stop or owner hold prevents merge and branch deletion even on a fast track", () => {
	for (const label of ["Stop", "needs-owner"]) {
		for (const fast of [true, false]) {
			const { github, tick, decided } = afterAPass();
			const issue = github.issues.get(7);
			assert.ok(issue);
			issue.labels.push(label);
			const fastTrack = { source: "run", by: "builder" } as const;
			assert.match(merge(tick, fast ? { ...decided, fastTrack } : decided), /hold/);
			noMergeOrDelete(github);
		}
	}
});

test("an ordinary merge stops when a rerun fails or is pending on the same clean head after a pass", () => {
	for (const [verdict, run] of [
		["failed", { status: "completed", conclusion: "failure" }],
		["pending", { status: "in_progress", conclusion: null }],
	] as const) {
		const { github, tick, decided } = afterAPass();
		github.checks.set(HEAD, [{ name: "build", ...run }]);
		const line = merge(tick, decided);
		noMergeOrDelete(github);
		assert.ok(line.includes(`checks ${verdict}`), line);
		github.checks.set(HEAD, [PASSED_BUILD]);
		merge(tick, decided);
		assert.equal(github.pullRequests[0]?.mergedHead, HEAD);
		assert.deepEqual(github.deletedBranches, ["run/7"]);
	}
});

test("a failed or pending commit status stops an ordinary merge even when the check run still passes", () => {
	for (const state of ["failure", "pending"]) {
		const { github, tick, decided } = afterAPass();
		github.combinedStatuses.set(HEAD, { state, statuses: [{ context: "coverage", state }] });
		merge(tick, decided);
		noMergeOrDelete(github);
	}
});

test("an unreadable final check run or status stops an ordinary merge after a pass", () => {
	for (const part of ["check-runs", "status"]) {
		const { github, tick, decided } = afterAPass();
		const path = `repos/${REPOSITORY}/commits/${HEAD}/${part}?per_page=100`;
		github.failWhen = (argv) => (argv.includes(path) ? "read unavailable" : undefined);
		assert.throws(() => merge(tick, decided), /read unavailable/);
		noMergeOrDelete(github);
	}
});

test("an ordinary merge needs no successful check: no checks, skipped and neutral are allowed", () => {
	for (const conclusions of [[], ["skipped", "neutral"]]) {
		const { github, tick } = world();
		github.checks.set(
			HEAD,
			conclusions.map((conclusion) => ({ status: "completed", conclusion })),
		);
		merge(tick, action());
		assert.equal(github.pullRequests[0]?.mergedHead, HEAD);
	}
});

test("the host reads the pull request again before the merge: a head that moved after the decision is not merged, and the next tick decides again", () => {
	const { github, tick } = world();
	assert.equal(
		merge(tick, action(OLDER)),
		"the head of #1 moved from 0000000 to 1111111 after the decision, so it is not merged; the next tick decides again",
	);
	assert.equal(puts(github), 0);
	const pull = github.pullRequests[0];
	if (pull) {
		pull.mergeableState = "blocked";
	}
	assert.match(merge(tick, action()), /^GitHub now reports #1 as blocked, so it is not merged/);
	assert.equal(puts(github), 0);
});

test("a draft conversion after the decision stops before the final checks", () => {
	const { github, tick } = world();
	const pull = github.pullRequests[0];
	assert.ok(pull);
	pull.draft = true;
	assert.match(merge(tick, action()), /reports #1 as draft/);
	noMergeOrDelete(github);
});

test("the branch moved after the decision but the pull request still reports the approved head: no merge or delete", () => {
	const { github, tick, pushTo } = world();
	const pull = github.pullRequests[0];
	assert.ok(pull);
	pushTo(OLDER);
	pull.reportedHead = OLDER;
	const decided = action(OLDER);
	pushTo(HEAD);
	assert.equal(
		merge(tick, decided),
		`pull request #1 reports ${OLDER}, but run/7 points to ${HEAD}; waiting for the heads to match`,
	);
	assert.equal(puts(github), 0);
	assert.deepEqual(github.deletedBranches, []);
});

test("a pull request that is merged already is never merged again, so of two machines in the same moment one merges and the other does nothing", () => {
	const first = world();
	assert.equal(merge(first.tick, action()), "merged the pull request #1 at 1111111 by squash, and deleted its branch");
	assert.equal(merge(first.tick, action()), "the pull request #1 is merged already, so it is not merged again");
	assert.equal(puts(first.github), 1);
	assert.deepEqual(first.github.deletedBranches, ["run/7"]);
	const second = world();
	second.github.failWhen = (argv) => {
		const pull = second.github.pullRequests[0];
		if (argv.includes("PUT") && pull) {
			pull.mergedHead = HEAD;
			return "Pull Request is not mergeable (HTTP 405)";
		}
		return undefined;
	};
	assert.equal(merge(second.tick, action()), "another merge of #1 came first, so nothing more is done");
});

test("a pull request whose issue is closed is not merged, so an issue that was closed as not planned never lands after the close", () => {
	const { github, tick } = world();
	Object.assign(github.issues.get(7) ?? {}, { state: "closed", state_reason: "not_planned" });
	assert.equal(merge(tick, action()), "the issue #7 is closed, so its pull request #1 is not merged");
	assert.equal(puts(github), 0);
});

test("a merge call that fails records its head, the count of its tries and the time of the next try: 1, 3 and then 10 minutes after the failure, the steps of retryBackoffMs; the wait holds for that head only, and a new head clears the record", () => {
	const { github, tick, minutesPass } = world();
	const { host } = tick;
	github.failWhen = (argv) =>
		argv.includes("PUT") ? "Merge commits are not allowed on this repository (HTTP 405)" : undefined;
	const failedAfter = (tries: string, wait: string) =>
		`the merge of #1 at 1111111 failed, ${tries}: Merge commits are not allowed on this repository (HTTP 405); code tries again after ${wait}, or when the head changes`;
	const lines: string[] = [];
	const waits: number[] = [];
	for (const minutes of [1, 3, 10, 10]) {
		lines.push(merge(tick, action()));
		const failure = host.mergeFailures.get(1);
		assert.deepEqual([failure?.head, failure?.attempts], [HEAD, waits.length + 1]);
		waits.push(((failure?.nextTryAt ?? 0) - host.now()) / MINUTE_MS);
		assert.equal(waitsAfterAFailedMerge(host, 1, HEAD), true);
		minutesPass(minutes - HALF_A_MINUTE);
		assert.equal(waitsAfterAFailedMerge(host, 1, HEAD), true, "30 seconds before the end of the wait");
		minutesPass(HALF_A_MINUTE);
		assert.equal(waitsAfterAFailedMerge(host, 1, HEAD), false, "the wait is over");
	}
	assert.deepEqual(waits, [1, 3, 10, 10]);
	assert.deepEqual(lines, [
		failedAfter("1 try", "1 minute"),
		failedAfter("2 tries in a row", "3 minutes"),
		failedAfter("3 tries in a row", "10 minutes"),
		failedAfter("4 tries in a row", "10 minutes"),
	]);
	assert.equal(puts(github), 4);
	merge(tick, action());
	assert.equal(waitsAfterAFailedMerge(host, 1, HEAD), true);
	assert.equal(waitsAfterAFailedMerge(host, 1, OLDER), false, "another head does not wait");
	assert.equal(host.mergeFailures.size, 0, "a new head clears the record");
	merge(tick, action());
	assert.deepEqual(host.mergeFailures.get(1), { head: HEAD, attempts: 1, nextTryAt: host.now() + MINUTE_MS });
});

test("a merge call that fails on a new head counts from 1 again, also when nothing cleared the record of the head before", () => {
	const { github, tick, pushTo } = world();
	const { host } = tick;
	github.failWhen = (argv) => (argv.includes("PUT") ? "Required status check is expected (HTTP 405)" : undefined);
	merge(tick, action());
	merge(tick, action());
	assert.equal(host.mergeFailures.get(1)?.attempts, 2);
	pushTo(OLDER);
	merge(tick, action(OLDER));
	assert.deepEqual(host.mergeFailures.get(1), { head: OLDER, attempts: 1, nextTryAt: host.now() + MINUTE_MS });
});

test("a merge that works clears the record of its failures, and a failed delete of the branch is not an error", () => {
	const { github, tick } = world();
	github.failWhen = (argv) => (argv.includes("PUT") ? "Required status check is expected (HTTP 405)" : undefined);
	merge(tick, action());
	assert.equal(tick.host.mergeFailures.size, 1);
	github.failWhen = (argv) => (argv.includes("DELETE") ? "Reference does not exist (HTTP 422)" : undefined);
	assert.equal(
		merge(tick, action()),
		"merged the pull request #1 at 1111111 by squash; its branch stays: Reference does not exist (HTTP 422)",
	);
	assert.equal(tick.host.mergeFailures.size, 0);
});

test("close-landed closes the issue as completed", () => {
	const { github, tick } = world();
	assert.equal(
		closeLanded(tick, { kind: "close-landed", issue: 7, pullRequest: 1 }),
		"closed #7 as completed: its pull request #1 is merged, and the issue was still open",
	);
	assert.deepEqual([github.issues.get(7)?.state, github.issues.get(7)?.state_reason], ["closed", "completed"]);
});

test("a pull request of the branch run/<n> counts for the issue only when the identity that writes wrote it", () => {
	const { tick } = world();
	const listed = {
		number: 1,
		head: HEAD,
		branchTip: HEAD,
		branch: "run/7",
		fromThisRepository: true,
		toTheDefaultBranch: true,
		author: WRITER.login,
		labels: [],
		change: "first",
	};
	const byAPerson = { ...listed, author: "someone-else" };
	assert.equal(factsNow(tick.host, { listed: [byAPerson] }, new Map(), 7), undefined);
	assert.equal(factsNow(tick.host, { listed: [listed] }, new Map(), 7)?.number, 1);
});
