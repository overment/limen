import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { asksTheOwner } from "../github/answers.ts";
import { checksOrNoCheckOf } from "../github/checks.ts";
import { withTheRunOfTheLock } from "../github/claim.ts";
import { withOrigin } from "../github/documents.ts";
import { APPROVED, CHANGES_REQUESTED } from "../github/reviews.ts";
import { endedMarkLine } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";
import { endedAs, lineOf } from "../host/end-of-a-run.ts";
import { ENGINE_DEFAULTS } from "../host/engine.ts";
import { withTokens } from "../host/github-token.ts";
import { outageMemoryOf } from "../host/outage.ts";
import { latestPublishedBuilderEnd } from "../host/previous-handoff.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { PROPOSED_LIMITS, settingsOf } from "../host/settings.ts";
import { decideAndAct } from "../host/tick.ts";
import type { Host } from "../host/tick-state.ts";
import { readsOfRepository, type WatchMemory } from "../host/watch-reads.ts";
import { NO_WAKE } from "../host/watch-wake.ts";
import { decide } from "../loop/decide.ts";
import type { IssueView } from "../loop/world.ts";
import {
	FAKE_TOKEN,
	type FakeGitHub,
	type FakePullRequest,
	fakeGitHub,
	newPullRequestFields,
	okText,
	valueAfter,
} from "./fake-gh.ts";
import { A_HOST_THAT_TOUCHES_NO_LOCK } from "./locks-in-a-remote.ts";
import { at, PERSON, QUESTION_REPOSITORY, WRITER } from "./question-world.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const head = "a".repeat(40);
const reviewer = { login: "reviewer[bot]", type: "Bot" } as const;
const rejected = { id: 8, user: reviewer, state: CHANGES_REQUESTED, commit_id: head, submitted_at: at(2), body: "" };
const approval = { ...rejected, id: 9, state: APPROVED, submitted_at: at(4) };
const now = Date.parse(at(20));
const actions = (view: IssueView, machine = "studio", time = now) =>
	decide([view], { machine, places: ["mac"], mostRunsAtOneTime: 2, localRuns: [] }, PROPOSED_LIMITS, time);
const kinds = (view: IssueView) => actions(view).map((action) => action.kind);

function reader(github: FakeGitHub): Host {
	github.users.set(FAKE_TOKEN, WRITER);
	return {
		gh: withTokens(github.exec, () => FAKE_TOKEN),
		git: A_HOST_THAT_TOUCHES_NO_LOCK.git,
		locks: {
			...A_HOST_THAT_TOUCHES_NO_LOCK,
			git: ({ argv }) => {
				assert.ok(argv.includes("fetch") || argv.includes("for-each-ref"));
				return okText();
			},
		},
		repository: github.repository,
		machine: "studio",
		build: "unknown",
		runsRoot: "/no-runs",
		cloneUrl: "/no-clone",
		localCopy: undefined,
		engine: { binary: "pi", ...ENGINE_DEFAULTS, bridge: { path: undefined, providers: [] }, environment: {} },
		templates: loadTemplates(),
		now: () => github.now(),
		markAuthor: WRITER.login,
		reviewerLogin: reviewer.login,
		whyNoReviewerRun: undefined,
		branchesToConfirm: new Set(),
		mergeFailures: new Map(),
		pushFailures: new Map(),
		pushOnEvents: false,
		outage: outageMemoryOf([]),
		wake: NO_WAKE,
		commitIdentity: undefined,
		limits: PROPOSED_LIMITS,
		sandbox: sandboxChoiceOf({ sandbox: "none" }, { home: "/no-home", platform: "darwin" }),
	};
}

function unchangedHead() {
	const bare = tempFolderOfATest("limen-warm-merge-");
	const branch = join(bare, "refs", "heads", "run");
	mkdirSync(branch, { recursive: true });
	const moveHead = (sha: string) => writeFileSync(join(branch, "40"), `${sha}\n`);
	moveHead(head);
	const github = fakeGitHub(QUESTION_REPOSITORY, bare);
	github.now = () => now;
	github.labels.set("needs-owner", "ffffff");
	const host = reader(github);
	const issue = github.addIssue({ number: 40, labels: ["run:mac", "review"], created_at: at(0) });
	const pull: FakePullRequest = {
		...newPullRequestFields(41, now),
		head: "run/40",
		base: "main",
		mergeableState: "clean",
		author: WRITER.login,
		title: "Example",
		body: "Closes #40",
		comments: [],
		commentAuthors: [],
		reviews: [rejected],
	};
	github.pullRequests.push(pull);
	for (const attempt of [1, 2, 3]) {
		const role = attempt === 2 ? "reviewer" : "builder";
		const run = `demo-40-${role}-${attempt}`;
		const origin = { run, role, machine: "studio", sandbox: "none", model: "fake" } as const;
		const endedAt = Date.parse(at(attempt));
		const mark = endedMarkLine({
			run,
			role,
			machine: origin.machine,
			state: "ended",
			lastSeen: endedAt,
			endedAt,
			sawUpTo: Date.parse(at(attempt === 3 ? 2 : 0)),
			...(role === "builder" ? { outcome: "ready", commit: head } : { outcome: "request-changes" }),
		});
		github.addComment(40, withOrigin([mark], origin), { user: WRITER, created_at: at(attempt) });
	}
	const flags = { machine: host.machine, places: ["mac"] };
	const settings = settingsOf(undefined, flags, { hostName: host.machine, platform: "darwin" });
	const poll = (memory: WatchMemory) => {
		const log: string[] = [];
		const { issues } = readsOfRepository(host, [], memory, settings, (line) => log.push(line));
		const snapshot = issues.get(40);
		assert.ok(snapshot, log.join("\n"));
		return snapshot;
	};
	const read = () => {
		const memory: WatchMemory = new Map();
		poll(memory);
		return poll(memory);
	};
	return { github, host, issue, pull, read, poll, moveHead, settings };
}

const success = { name: "native", status: "completed", conclusion: "success" };

test("a successful native check and no checks give the same owner decision on the rejected head", () => {
	const { github, host, read } = unchangedHead();
	assert.equal(checksOrNoCheckOf(github.exec, github.repository, head), "no-check");
	const before = read();
	github.checks.set(head, [success]);
	assert.equal(checksOrNoCheckOf(github.exec, github.repository, head), "passed");
	const after = read();
	assert.deepEqual(after.blockingReview, { pullRequest: 41, commit: head, id: 8, at: Date.parse(at(2)) });
	assert.equal(latestPublishedBuilderEnd(host, after)?.mark.commit, head);
	assert.equal(after.view.landing?.pullRequest?.requiredChecks, "passed");
	assert.deepEqual(after.view, before.view);
	const result = actions(after.view);
	assert.equal(result.length, 1);
	assert.ok(result[0]?.kind === "ask-owner" && result[0].changesRequestedOnHead);
});

test("a later App approval on this PR and commit replaces the App verdict, not the input or an owner hold", () => {
	const { github, issue, pull, read } = unchangedHead();
	github.checks.set(head, [success]);
	github.pullRequests.push({
		...pull,
		number: 42,
		head: "run/39",
		reportedHead: head,
		polledTip: head,
		reviews: [approval],
	});
	pull.reviews.push(
		{ ...approval, id: 10, commit_id: "b".repeat(40) },
		{ ...approval, id: 11, user: { ...reviewer, login: "other[bot]" } },
	);
	assert.deepEqual(kinds(read().view), ["ask-owner"]);
	pull.reviews.push({ ...approval, id: 12, submitted_at: at(5) });
	const { view } = read();
	assert.ok(view.inputs.some((input) => input.id === "review-8"));
	assert.deepEqual(actions(view), [{ kind: "merge", issue: 40, pullRequest: 41, head, method: "squash" }]);
	issue.labels.push("needs-owner");
	assert.deepEqual(actions(read().view), []);
	issue.labels = ["run:mac", "review", "stop"];
	assert.deepEqual(actions(read().view), [{ kind: "say-stop", issue: 40 }]);
});

test("an observed approval cannot override a failed check or a path only the owner merges", () => {
	const { github, pull, read } = unchangedHead();
	pull.reviews.push(approval);
	pull.files.push("AGENTS.md");
	github.checks.set(head, [{ ...success, conclusion: "failure" }]);
	assert.deepEqual(actions(read().view), [
		{ kind: "claim-and-start", issue: 40, attempt: 4, fix: { pullRequest: 41, blocker: "checks-failed" } },
	]);
	github.checks.set(head, [success]);
	const [question] = actions(read().view);
	assert.ok(question?.kind === "ask-owner");
	assert.deepEqual(question.mergeByHand, { pullRequest: 41, paths: ["AGENTS.md"] });
});

function watch() {
	const world = unchangedHead();
	const { github, host, poll, settings } = world;
	const memory: WatchMemory = new Map();
	const questions = () => github.comments.filter(({ body }) => asksTheOwner(body));
	const next = (afterRead?: () => void) => {
		const snapshot = poll(memory);
		afterRead?.();
		const lines: string[] = [];
		const before = github.calls.length;
		const result = decideAndAct(
			{ host, order: 0, runsHere: [] },
			new Map([[40, snapshot]]),
			settings,
			(_state, _action, line) => lines.push(line),
		);
		const writes = github.calls
			.slice(before)
			.map(({ argv }) => (argv[0] === "api" ? valueAfter(argv, "--method") : argv.slice(0, 2).join(" ")))
			.filter(Boolean);
		const { actions } = result;
		return { ...snapshot, actions, lines, writes, kinds: actions.map(({ kind }) => kind) };
	};
	return { ...world, next, questions };
}

const tied = { ...approval, submitted_at: rejected.submitted_at };
const human = { ...approval, user: PERSON, submitted_at: at(20.5) };
const questionWrites = ["issue edit", "issue comment"];

function beforeTheReviewLabel(ties?: FakePullRequest["reviews"]) {
	const world = watch();
	const { github, issue, pull, next } = world;
	issue.labels = ["run:mac"];
	if (ties) {
		pull.reviews = ties;
		pull.mergeableState = "blocked";
	}
	github.checks.set(head, [success]);
	for (const checks of ["pending", "passed"]) {
		const tick = next();
		assert.equal(tick.view.landing?.pullRequest?.requiredChecks, checks);
		assert.deepEqual(tick.actions, []);
		const nextTime = github.now() + world.settings.tickMs;
		github.now = () => nextTime;
	}
	issue.labels.push("review");
	pull.mergeableState = "clean";
	return world;
}

test("a cold watch parks before checks settle and a later approval cannot restart it", () => {
	const { github, issue, pull, next, questions, moveHead } = watch();
	const first = next();
	assert.equal(first.view.landing?.pullRequest?.requiredChecks, "pending");
	assert.deepEqual(first.kinds, ["ask-owner"]);
	assert.deepEqual(first.writes, questionWrites);
	assert.ok(issue.labels.includes("needs-owner"));
	github.now = () => Date.parse(at(21));
	pull.reviews.push(human);
	const held = next();
	assert.equal(held.view.landing?.pullRequest?.approvedOnHead, true);
	assert.deepEqual(held.actions, []);
	moveHead("b".repeat(40));
	assert.deepEqual(next().actions, []);
	assert.ok(issue.labels.includes("needs-owner"));
	assert.equal(questions().length, 1);
});

test("on a cold watch reversing tied App reviews changes an owner hold into a merge on the next tick", () => {
	const parked = watch();
	parked.pull.reviews = [tied, rejected];
	parked.github.checks.set(head, [success]);
	const first = parked.next();
	assert.equal(first.view.landing?.pullRequest?.approvedOnHead, true);
	assert.equal(first.view.landing?.pullRequest?.reviewOnHead, "changes-requested");
	assert.equal(first.blockingReview, undefined);
	assert.deepEqual(first.kinds, ["ask-owner"]);
	assert.deepEqual(first.writes, questionWrites);
	assert.deepEqual(parked.next().actions, []);
	assert.ok(parked.issue.labels.includes("needs-owner"));
	assert.equal(parked.pull.state, "open");

	const reversed = watch();
	reversed.pull.reviews = [rejected, tied];
	reversed.github.checks.set(head, [success]);
	const pending = reversed.next();
	assert.equal(pending.view.landing?.pullRequest?.approvedOnHead, true);
	assert.equal(pending.view.landing?.pullRequest?.reviewOnHead, "approved");
	assert.equal(pending.blockingReview, undefined);
	assert.deepEqual(pending.actions, []);
	assert.deepEqual(reversed.next().writes, ["PUT", "DELETE"]);
	assert.equal(reversed.pull.mergedHead, head);
	assert.deepEqual(reversed.questions(), []);
});

test("an approval with a cached pass offers merge but a failing rerun stops the actual request", () => {
	const { github, pull, read, next } = beforeTheReviewLabel();
	github.checks.set(head, [{ ...success, conclusion: "failure" }]);
	pull.reviews.push({ ...approval, submitted_at: human.submitted_at });
	const tick = next();
	assert.deepEqual(tick.kinds, ["merge"]);
	assert.ok(tick.actions[0]?.kind === "merge" && !tick.actions[0].fastTrack);
	assert.match(tick.lines[0] ?? "", /checks failed/);
	assert.deepEqual(tick.writes, []);
	assert.deepEqual(github.deletedBranches, []);
	const fresh = read().view;
	assert.equal(fresh.landing?.pullRequest?.requiredChecks, "failed");
	assert.deepEqual(kinds(fresh), ["claim-and-start"]);
});

test("after a human-approved merge the question reaches the closed issue if branch deletion fails", () => {
	for (const refuseDelete of [false, true]) {
		const { github, issue, pull, next, questions } = beforeTheReviewLabel();
		pull.reviews.push(human);
		github.failWhen = (argv) => (refuseDelete && argv.includes("DELETE") ? "branch stays" : undefined);
		const tick = next();
		assert.deepEqual(tick.kinds, ["merge", "ask-owner"]);
		assert.equal(pull.mergedHead, head);
		assert.equal(issue.state, "closed");
		if (refuseDelete) {
			assert.deepEqual(tick.writes, ["PUT", "DELETE", ...questionWrites]);
			assert.deepEqual(github.deletedBranches, []);
			assert.ok(issue.labels.includes("needs-owner"));
			assert.match(questions()[0]?.body ?? "", /pullrequestreview-8/);
		} else {
			assert.deepEqual(tick.writes, ["PUT", "DELETE"]);
			assert.deepEqual(github.deletedBranches, ["run/40"]);
			assert.match(tick.lines[1] ?? "", /cannot confirm run\/40/);
			assert.ok(!issue.labels.includes("needs-owner"));
			assert.deepEqual(questions(), []);
		}
	}
});

test("a read-only person's approval gives no merge attempt", () => {
	const { github, pull, next } = beforeTheReviewLabel();
	github.permissions.set("guest", "read");
	pull.reviews.push({ ...human, user: { login: "guest", type: "User" } });
	const tick = next();
	assert.equal(tick.view.landing?.pullRequest?.approvedOnHead, false);
	assert.deepEqual(tick.kinds, ["ask-owner"]);
	assert.deepEqual(tick.writes, questionWrites);
});

test("a failed rerun stops the human-approved merge but not the same-head question", () => {
	const { github, host, pull, next, questions } = beforeTheReviewLabel();
	pull.reviews.push(human);
	github.checks.set(head, [{ ...success, conclusion: "failure" }]);
	const tick = next();
	assert.deepEqual(tick.kinds, ["merge", "ask-owner"]);
	assert.match(tick.lines[0] ?? "", /checks failed/);
	assert.deepEqual(tick.writes, questionWrites);
	assert.equal(host.mergeFailures.size, 0);
	assert.match(questions()[0]?.body ?? "", /demo-40-builder-3/);
	assert.deepEqual(next().actions, []);
});

function refuseFirstMerge({ github, host, pull, next }: ReturnType<typeof watch>) {
	github.failWhen = (argv) => (argv.includes("PUT") ? "merge refused" : undefined);
	const tick = next();
	assert.equal(tick.view.landing?.pullRequest?.approvedOnHead, true);
	const nextTryAt = github.now() + 60_000;
	assert.deepEqual(host.mergeFailures.get(41), { head, attempts: 1, nextTryAt });
	assert.equal(pull.state, "open");
	assert.deepEqual(github.deletedBranches, []);
	github.failWhen = () => undefined;
	github.now = () => nextTryAt - 1;
	assert.deepEqual(next().actions, []);
	github.now = () => nextTryAt;
	return tick;
}

test("a refused human-approved merge posts a question and the hold outlasts the retry delay", () => {
	const world = beforeTheReviewLabel();
	world.pull.reviews.push(human);
	const tick = refuseFirstMerge(world);
	assert.deepEqual(tick.kinds, ["merge", "ask-owner"]);
	assert.deepEqual(tick.writes, ["PUT", ...questionWrites]);
	assert.equal(tick.blockingReview?.id, 8);
	assert.deepEqual(world.next().actions, []);
	assert.ok(world.issue.labels.includes("needs-owner"));
	assert.equal(world.questions().length, 1);
	assert.match(world.questions()[0]?.body ?? "", /pullrequestreview-8/);
});

test("on a warm watch reversing tied App reviews changes an owner hold into a retry after a refused merge", () => {
	const parked = beforeTheReviewLabel([tied, rejected]);
	const first = refuseFirstMerge(parked);
	assert.equal(first.blockingReview, undefined);
	assert.deepEqual(first.kinds, ["merge", "ask-owner"]);
	assert.deepEqual(first.writes, ["PUT", ...questionWrites]);
	assert.deepEqual(parked.next().actions, []);
	assert.ok(parked.issue.labels.includes("needs-owner"));
	assert.equal(parked.questions().length, 1);
	assert.match(parked.questions()[0]?.body ?? "", /Reviewer App change request: unconfirmed/);

	const reversed = beforeTheReviewLabel([rejected, tied]);
	const refused = refuseFirstMerge(reversed);
	assert.equal(refused.blockingReview, undefined);
	assert.deepEqual(refused.kinds, ["merge"]);
	assert.deepEqual(refused.writes, ["PUT"]);
	assert.deepEqual(reversed.next().writes, ["PUT", "DELETE"]);
	assert.equal(reversed.pull.mergedHead, head);
	assert.equal(reversed.host.mergeFailures.size, 0);
	assert.deepEqual(reversed.questions(), []);
});

test("a head change after the poll stops both actions and the new head needs its own review", () => {
	const { github, host, moveHead, pull, next } = beforeTheReviewLabel();
	pull.reviews.push(human);
	const moved = "b".repeat(40);
	const tick = next(() => moveHead(moved));
	assert.deepEqual(tick.kinds, ["merge", "ask-owner"]);
	assert.deepEqual(tick.writes, []);
	assert.match(tick.lines[0] ?? "", /head of #41 moved/);
	assert.match(tick.lines[1] ?? "", /waiting for the heads to match/);
	assert.ok(host.branchesToConfirm.has(41));
	github.checks.set(moved, [success]);
	const pending = next();
	const current = pending.view.landing?.pullRequest;
	assert.equal(current?.head, moved);
	assert.equal(current?.approvedOnHead, false);
	assert.equal(current?.reviewOnHead, undefined);
	assert.equal(current?.requiredChecks, "pending");
	assert.deepEqual(pending.actions, []);
	const ready = next();
	assert.deepEqual(ready.actions, [{ kind: "claim-and-start", issue: 40, attempt: 4, review: { pullRequest: 41 } }]);
	assert.deepEqual(ready.writes, []);
});

const secondRejection = { ...rejected, id: 9, submitted_at: at(4) };

test("same-head change requests still spend the ordinary rounds", () => {
	const { pull, read } = unchangedHead();
	pull.reviews.push(secondRejection, { ...rejected, id: 10, submitted_at: at(5) });
	const [question] = actions(read().view);
	assert.ok(question?.kind === "ask-owner");
	assert.deepEqual(question.budget, { kind: "change-requests", count: 3, limit: 2 });
});

test("two machines offer the same builder; an expired claim does not say whether that builder started", () => {
	const { github, pull, read } = unchangedHead();
	pull.reviews.push(secondRejection);
	const { view } = read();
	const start = { kind: "claim-and-start", issue: 40, attempt: 4 };
	assert.deepEqual(actions(view), [start]);
	assert.deepEqual(actions(read().view, "laptop"), [start]);
	const run = "demo-40-builder-4";
	const expiresAt = now + PROPOSED_LIMITS.leaseMs;
	const lock = { run, role: "builder", machine: "studio", sawUpTo: Date.parse(at(4)), expiresAt } as const;
	const runs = withTheRunOfTheLock(view.runs, lock, 4, PROPOSED_LIMITS.leaseMs);
	assert.deepEqual(actions({ ...view, runs }, "laptop"), []);
	const later = expiresAt + 1;
	assert.deepEqual(actions({ ...view, runs }, "laptop", later), [{ kind: "end-run", issue: 40, run, outcome: "died" }]);
	const claimed = runs.at(-1);
	assert.ok(claimed);
	const died = endedMarkLine(lineOf(endedAs(claimed, "died", later)));
	github.addComment(40, died, { user: WRITER, created_at: new Date(later).toISOString() });
	assert.deepEqual(actions(read().view, "laptop", later), [{ ...start, attempt: 5 }]);
});
