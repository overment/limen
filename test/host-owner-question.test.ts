import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import {
	answersTheOwner,
	asksTheOwner,
	budgetQuestionFor,
	LINE_OF_A_QUESTION_TO_THE_OWNER,
	mergeByHandComment,
	newestQuestionAsksToMergeByHand,
	newestQuestionBudget,
} from "../github/answers.ts";
import { lockReference } from "../github/claim.ts";
import type { CommentOnGitHub } from "../github/comments.ts";
import { withOrigin } from "../github/documents.ts";
import type { IssueRead } from "../github/read.ts";
import type { EndedMark } from "../github/run-mark.ts";
import { loadTemplates } from "../github/templates.ts";
import { askOwner, MENTION_OF_A_MERGE_BY_HAND, partsThatAskTheOwner } from "../host/act-owner.ts";
import { runFolderName } from "../host/run-folder.ts";
import { settingsOf } from "../host/settings.ts";
import { decideAndAct, startWhileThereIsRoom } from "../host/tick.ts";
import { locksOfThisTick, locksOnTheReads } from "../host/watch-reads.ts";
import type { FailedCheck, Input, Landing, PullRequestView } from "../loop/world.ts";
import { type FakeGitHub, fakeGitHub, markLine, requestsOf } from "./fake-gh.ts";
import { lockWorld } from "./lock-world.ts";
import {
	at,
	gitHubOfTheQuestion,
	hostOfTheQuestion,
	PERSON,
	QUESTION_REPOSITORY,
	readAsTheWriter,
	WRITER,
} from "./question-world.ts";

const TOKEN_OF_THE_WRITER = "ghs_writerOfTheQuestion";
const hostFor = (github: FakeGitHub) => hostOfTheQuestion(github, TOKEN_OF_THE_WRITER);

function requestWithDeaths(t: TestContext, deaths = 8, laptopAheadMs = 0) {
	const remote = lockWorld(t);
	const github = fakeGitHub(QUESTION_REPOSITORY, remote.base);
	github.writer = WRITER;
	github.now = () => Date.parse(at(30));
	const issue = github.addIssue({ number: 40, labels: ["run:mac"], user: PERSON, created_at: at(0) });
	const reviews: Input[] = [];
	function addRun(
		attempt: number,
		when = attempt,
		outcome: "died" | "ready" | "request-changes" | "approve" | "continue" = "died",
		sawUpTo = reviews.at(-1)?.at ?? Date.parse(at(0)),
	) {
		const endedAt = Date.parse(at(when));
		const role = outcome === "request-changes" || outcome === "approve" ? "reviewer" : "builder";
		const body = markLine({
			run: `demo-40-${role}-${attempt}`,
			role,
			machine: "other",
			state: "ended",
			outcome,
			...(outcome === "died" ? { cause: "no-tool-call" } : {}),
			sawUpTo,
			lastSeen: endedAt,
			endedAt,
		});
		github.addComment(40, body, { created_at: at(when) });
		if (outcome === "request-changes") {
			reviews.push({ id: `review-${attempt}`, kind: "review", at: endedAt, byTheReviewer: true });
		}
	}
	for (let attempt = 1; attempt <= deaths; attempt++) {
		addRun(attempt);
	}
	const read = () => {
		const snapshot = readAsTheWriter(github, 40);
		const inputs = [...snapshot.view.inputs, ...reviews].sort((a, b) => a.at - b.at);
		return { ...snapshot, view: { ...snapshot.view, inputs } };
	};
	const watch = (machine: string, aheadMs = 0) => {
		const runsRoot = join(remote.base, machine);
		const now = () => github.now() + aheadMs;
		const host = { ...hostFor(github), machine, runsRoot, locks: remote.placeOf(machine), now };
		const flags = { machine, places: ["mac"] };
		const settings = settingsOf(undefined, flags, { hostName: machine, platform: "darwin" });
		const repository = { host, order: 0, runsHere: [] };
		return (source: IssueRead | "with-lock" = read()) => {
			const snapshot = source === "with-lock" ? locksOnTheReads(host, locksOfThisTick(host)).on(read()) : source;
			const lines: string[] = [];
			const say = (_tick: unknown, _action: unknown, line: string) => lines.push(line);
			const result = decideAndAct(repository, new Map([[40, snapshot]]), settings, say);
			const start = () => startWhileThereIsRoom(result.starts, settings, say);
			return { ...result, lines, start, runsRoot };
		};
	};
	const questions = () => github.comments.filter((comment) => asksTheOwner(comment.body));
	const laptop = watch("laptop", laptopAheadMs);
	return { github, issue, read, questions, addRun, studio: watch("studio"), laptop, remote };
}

function duringPermissionLookup(github: FakeGitHub, change: () => void) {
	github.failWhen = (argv) => {
		if (argv.includes(`repos/${QUESTION_REPOSITORY}/collaborators/${PERSON.login}/permission`)) {
			github.failWhen = () => undefined;
			github.now = () => Date.parse(at(34.5));
			change();
		}
		return undefined;
	};
}

test("closing the issue during the budget mention lookup cancels the question and releases the lock", (t) => {
	const { github, issue, questions, studio, remote } = requestWithDeaths(t);
	duringPermissionLookup(github, () => {
		issue.state = "closed";
	});
	const resumed = studio();
	assert.equal(issue.state, "closed");
	assert.equal(questions().length, 0, resumed.lines.join("\n"));
	assert.deepEqual(issue.labels, ["run:mac"]);
	assert.equal(remote.referencesOfTheRemote(), "");
});

function budgetQuestionWithIndex(t: TestContext) {
	const { github, issue, read, questions, remote } = requestWithDeaths(t);
	const denied: string[] = [];
	const denyWorkIndex = (repository: string) => denied.push(repository);
	const host = { ...hostFor(github), locks: remote.placeOf("studio"), denyWorkIndex };
	const tick = { host, read: read(), runsHere: [] };
	const ask = () => askOwner(tick, { kind: "ask-owner", issue: 40, reason: "Limit", budgetRun: "demo-40-builder-8" });
	const path = `repos/${QUESTION_REPOSITORY}/issues/40`;
	return { github, issue, questions, remote, denied, ask, path };
}

for (const stage of ["full read", "recheck"]) {
	test(`a budget question vetoes the work index on missing state in the ${stage}`, (t) => {
		const { github, issue, questions, remote, denied, ask, path } = budgetQuestionWithIndex(t);
		const corrupt = () => Object.assign(issue, { state: undefined });
		if (stage === "recheck") {
			duringPermissionLookup(github, corrupt);
		} else {
			corrupt();
		}
		const before = github.calls.length;
		assert.throws(ask, /no recognized state/);
		assert.deepEqual(denied, [QUESTION_REPOSITORY]);
		const reads = requestsOf(github.calls.slice(before)).filter((request) => request.startsWith(path));
		assert.deepEqual(reads, stage === "recheck" ? [path, `${path}/comments`, path] : [path]);
		assert.equal(questions().length, 0);
		assert.deepEqual(issue.labels, ["run:mac"]);
		assert.equal(remote.referencesOfTheRemote(), "");
	});
}

test("a budget question vetoes the work index on a failed issue or comments read, not a changed issue", (t) => {
	const { github, issue, questions, remote, denied, ask, path } = budgetQuestionWithIndex(t);
	github.failWhen = (argv) => (argv.includes(path) ? "403 forbidden" : undefined);
	assert.throws(ask, /the issue read failed/);
	assert.deepEqual(denied, [QUESTION_REPOSITORY]);
	duringPermissionLookup(github, () => {
		github.failWhen = (argv) => (argv.includes(`${path}/comments`) ? "403 forbidden" : undefined);
	});
	assert.throws(ask, /the comment read failed/);
	assert.deepEqual(denied, [QUESTION_REPOSITORY, QUESTION_REPOSITORY]);
	duringPermissionLookup(github, () => {
		issue.title = "A new title";
	});
	assert.match(ask(), /changed since this tick/);
	duringPermissionLookup(github, () => {
		issue.state = "closed";
	});
	assert.match(ask(), /changed since this tick/, "closed during the recheck");
	assert.match(ask(), /changed since this tick/, "already closed at the full read");
	assert.equal(denied.length, 2);
	assert.equal(questions().length, 0);
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a missing lock cancels the budget question even if the issue and comments did not change", (t) => {
	const { github, issue, questions, studio, remote } = requestWithDeaths(t);
	duringPermissionLookup(github, () => {
		remote.inTheRemote(["update-ref", "-d", lockReference(40)]);
	});
	assert.match(studio().lines.join("\n"), /lost the lock of #40/);
	assert.equal(questions().length, 0);
	assert.deepEqual(issue.labels, ["run:mac"]);
});

test("a takeover during the permission lookup for a budget question cannot bury the answer", (t) => {
	const { github, issue, read, questions, studio, laptop, remote } = requestWithDeaths(t, 8, 60_000);
	duringPermissionLookup(github, () => {
		laptop("with-lock");
		laptop();
		github.now = () => Date.parse(at(34.75));
		github.addComment(40, "Try again.", { user: PERSON });
	});
	const resumed = studio();
	assert.equal(questions().length, 1, resumed.lines.join("\n"));
	assert.match(questions()[0]?.body ?? "", /Run loop · laptop/);
	assert.equal(read().view.inputs.at(-1)?.kind, "answer");
	assert.deepEqual(laptop().actions, [
		{ kind: "owner-answered", issue: 40 },
		{ kind: "claim-and-start", issue: 40, attempt: 9 },
	]);
	assert.deepEqual(issue.labels, ["run:mac"]);
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a takeover during the permission lookup for a claim stops the first watch before it creates the folder", (t) => {
	const { github, issue, read, questions, studio, laptop, remote } = requestWithDeaths(t, 7, 60_000);
	github.addComment(40, "More detail.", { user: PERSON, created_at: at(29) });
	const delayed = studio();
	duringPermissionLookup(github, () => {
		laptop("with-lock");
		laptop();
	});
	delayed.start();
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	assert.equal(questions().length, 1);
	const last = read().marks.at(-1)?.mark;
	assert.equal(last?.attempt, 8);
	assert.equal(last.outcome, "died");
	const folder = runFolderName(QUESTION_REPOSITORY, "demo-40-builder-8");
	assert.equal(existsSync(join(delayed.runsRoot, folder)), false, delayed.lines.join("\n"));
	assert.ok(!github.calls.some(({ argv }) => argv.includes("clone")));
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a queued start cannot repeat attempt eight after another watch parks the request", (t) => {
	const { issue, read, questions, addRun, studio, laptop, remote } = requestWithDeaths(t, 7);
	const delayed = laptop();
	assert.deepEqual(delayed.actions, [{ kind: "claim-and-start", issue: 40, attempt: 8 }]);
	assert.deepEqual(studio().actions, delayed.actions);
	addRun(8, 30);
	studio();
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	delayed.start();
	const folder = runFolderName(QUESTION_REPOSITORY, "demo-40-builder-8");
	assert.equal(existsSync(join(delayed.runsRoot, folder)), false, delayed.lines.join("\n"));
	assert.equal(questions().length, 1);
	assert.equal(read().marks.length, 8);
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a claim checks the persisted attempt and needs-owner independently and releases the lock on a failed read", (t) => {
	const { issue, github, addRun, laptop, read, remote } = requestWithDeaths(t, 6);
	const delayed = laptop();
	issue.labels.push("needs-owner");
	delayed.start();
	issue.labels = ["run:mac"];
	github.failWhen = (argv) => (argv.includes(`repos/${QUESTION_REPOSITORY}/issues/40`) ? "read failed" : undefined);
	delayed.start();
	assert.match(delayed.lines.join("\n"), /read failed/);
	github.failWhen = () => undefined;
	addRun(7, 30);
	delayed.start();
	const folder = runFolderName(QUESTION_REPOSITORY, "demo-40-builder-7");
	assert.equal(existsSync(join(delayed.runsRoot, folder)), false, delayed.lines.join("\n"));
	assert.equal(read().comments.length, 7);
	assert.equal(remote.referencesOfTheRemote(), "");
});

function pullRequestOf({ issue, read, remote }: ReturnType<typeof requestWithDeaths>) {
	const branches = join(remote.base, "refs", "heads", "run");
	mkdirSync(branches, { recursive: true });
	return (fields: Partial<PullRequestView> = {}) => {
		const head = fields.head ?? "abcdef0";
		writeFileSync(join(branches, "40"), `${head}\n`);
		const snapshot = read();
		const fast = issue.labels.includes("fast");
		const landing: Landing = {
			rule: { review: "always", merge: "approved", method: "squash" },
			projectText: [],
			reviewerRuns: true,
			pullRequest: {
				number: 41,
				head,
				reviewLabel: false,
				approvedOnHead: false,
				reviewOnHead: undefined,
				changesTheRule: false,
				changedPaths: ["src/a.ts"],
				merged: false,
				mergeState: "clean",
				requiredChecks: "passed",
				checksOfTheHead: fast ? "no-check" : "passed",
				...(fast ? { fastTrack: { source: "label", by: PERSON.login, at: Date.parse(at(9)) } } : {}),
				...fields,
			},
		};
		return { ...snapshot, view: { ...snapshot.view, landing } };
	};
}

test("a conflict repair and three changes stop at seven runs without a lock; one answer starts attempt eight once", (t) => {
	const request = requestWithDeaths(t, 0);
	const { github, issue, read, questions, addRun, studio, laptop, remote } = request;
	const withPullRequest = pullRequestOf(request);
	addRun(1, 1, "ready");
	assert.deepEqual(studio(withPullRequest({ mergeState: "conflict" })).actions, [
		{ kind: "claim-and-start", issue: 40, attempt: 2, fix: { pullRequest: 41, blocker: "conflict" } },
	]);
	for (const attempt of [2, 4, 6]) {
		addRun(attempt, attempt, "ready");
		addRun(attempt + 1, attempt + 1, "request-changes");
	}
	issue.labels.push("needs-owner");
	github.addComment(40, "A note under a manual hold.", { user: PERSON, created_at: at(20) });
	assert.equal(read().view.inputs.at(-1)?.kind, "comment");
	assert.deepEqual(studio().actions, []);
	issue.labels = ["run:mac"];
	studio();
	assert.equal(questions().length, 1);
	assert.doesNotMatch(questions()[0]?.body ?? "", /limen-budget/);
	assert.deepEqual(read().questionBudget, { kind: "change-requests", count: 3, limit: 2 });
	assert.deepEqual(laptop().actions, []);
	assert.ok(!remote.calls.some(({ argv }) => argv.includes("push")));
	github.addComment(40, "Try again.", { user: PERSON, created_at: at(31) });
	assert.deepEqual(laptop().actions, [
		{ kind: "owner-answered", issue: 40 },
		{ kind: "claim-and-start", issue: 40, attempt: 8 },
	]);
	addRun(8, 32, "ready", Date.parse(at(31)));
	assert.deepEqual(studio().actions, []);
	assert.deepEqual(issue.labels, ["run:mac"]);
	assert.equal(questions().length, 1);
});

test("a new head after the third verdict exhausts reviews, not runs; a later unchanged-head question has no limit", (t) => {
	const request = requestWithDeaths(t, 0);
	const { github, issue, read, questions, addRun, studio, laptop, remote } = request;
	const withPullRequest = pullRequestOf(request);
	for (const attempt of [1, 3]) {
		addRun(attempt, attempt, "ready");
		addRun(attempt + 1, attempt + 1, "request-changes");
	}
	addRun(5, 5, "ready");
	assert.deepEqual(studio(withPullRequest({ head: "1234567" })).actions, [
		{ kind: "claim-and-start", issue: 40, attempt: 6, review: { pullRequest: 41 } },
	]);
	addRun(6, 6, "approve");
	studio(withPullRequest({ head: "abcdef0" }));
	assert.match(questions()[0]?.body ?? "", /the newest request had 3 reviews, and the most is 3/);
	assert.doesNotMatch(questions()[0]?.body ?? "", /limen-budget/);
	const before = github.calls.length;
	assert.deepEqual(read().questionBudget, { kind: "reviewer-verdicts", count: 3, limit: 3 });
	assert.equal(github.calls.length - before, 2, "only the issue and comments");
	assert.ok(!remote.calls.some(({ argv }) => argv.includes("push")));
	issue.labels = ["run:mac"];
	addRun(7, 31, "ready");
	github.now = () => Date.parse(at(32));
	laptop(withPullRequest({ reviewOnHead: "changes-requested" }));
	const question = questions()[1]?.body ?? "";
	assert.ok(question.includes(`pull request [#41](https://github.com/${QUESTION_REPOSITORY}/pull/41)?`));
	assert.match(question, /Commit: unconfirmed/);
	assert.match(question, /Reviewer App change request: unconfirmed/);
	assert.match(question, /after that review: unconfirmed/);
	assert.doesNotMatch(question, /ended ready with the same head|builder-7|review-4/);
	assert.doesNotMatch(questions()[1]?.body ?? "", /limen-budget|limen-limit/);
	assert.equal(read().questionBudget, undefined);
	assert.deepEqual(studio().actions, []);
});

const failedHead = "c".repeat(40);
const cancelledCheck = (checkRun: number, fields: Partial<FailedCheck> = {}): FailedCheck => ({
	key: "0123456789ab",
	name: "deploy",
	conclusion: "cancelled",
	link: `https://github.com/${QUESTION_REPOSITORY}/actions/runs/9/job/${checkRun}`,
	checkRun,
	outsideTheCode: true,
	words: ["The job has exceeded the maximum execution time of 1h0m0s", "The operation was canceled."],
	...fields,
});

function failedOutsideTheCode(t: TestContext) {
	const request = requestWithDeaths(t, 0);
	request.addRun(1, 1, "ready");
	const withPullRequest = pullRequestOf(request);
	const withChecks = (...checks: FailedCheck[]) =>
		withPullRequest({
			head: failedHead,
			mergeState: "waits",
			requiredChecks: "failed",
			failedChecks: { checks, othersRun: false },
		});
	const aPersonRemovesTheLabel = () => {
		request.issue.labels = ["run:mac"];
	};
	return { ...request, withChecks, aPersonRemovesTheLabel };
}

test("the question about checks that failed outside the code names each check, the words of GitHub as inert text, the commit, the rerun and how to go on", (t) => {
	const { questions, studio, withChecks } = failedOutsideTheCode(t);
	const hostile = cancelledCheck(6, {
		key: "ba9876543210",
		name: "e2e `x` @maya",
		link: "https://evil.example/a) [b](c",
		words: [],
		whyNoWords: "code could not read its annotations (HTTP 403)",
	});
	studio(withChecks(cancelledCheck(5), hostile));
	const [question, ...more] = questions();
	assert.deepEqual(more, []);
	const repository = `https://github.com/${QUESTION_REPOSITORY}`;
	const data = /<!-- limen-failed-checks (\{.*\}) -->/.exec(question?.body ?? "")?.[0];
	const [body, origin] = question?.body.split("\n---\n") ?? [];
	assert.match(origin ?? "", /^Run loop · studio · /);
	assert.equal(
		body,
		[
			`GitHub never started these checks, cancelled them or stopped them at their time limit, on commit [\`ccccccc\`](${repository}/commit/${failedHead}) of pull request [#41](${repository}/pull/41). That doesn't show a fault in the code, so no builder started.`,
			"",
			`- [\`deploy\`](${repository}/actions/runs/9/job/5) (\`cancelled\`). The reason on GitHub: \`The job has exceeded the maximum execution time of 1h0m0s\` · \`The operation was canceled.\``,
			"- `` e2e `x` @maya `` (`cancelled`). The reason is unknown: `code could not read its annotations (HTTP 403)`",
			"",
			"Next step: fix the cause and rerun these checks on GitHub. Limen doesn't rerun them. After they pass, remove `needs-owner` to continue. If you think the code is at fault, comment here with what to change.",
			"",
			mentionOf("octo"),
			"",
			LINE_OF_A_QUESTION_TO_THE_OWNER,
			"",
			data,
			"",
		].join("\n"),
	);
});

test("two watches that read the same failed checks before either writes ask once, and a watch cannot ask while the other one writes", (t) => {
	const { github, issue, questions, studio, laptop, withChecks, remote } = failedOutsideTheCode(t);
	const first = withChecks(cancelledCheck(5));
	const second = withChecks(cancelledCheck(5));
	let whileTheFirstWrites = "";
	github.failWhen = (argv) => {
		if (argv[0] === "issue" && argv[1] === "comment") {
			github.failWhen = () => undefined;
			whileTheFirstWrites = laptop(second).lines.join("\n");
		}
		return undefined;
	};
	studio(first);
	assert.match(whileTheFirstWrites, /a lock holds #40/);
	assert.match(laptop(second).lines.join("\n"), /changed since this tick read it/);
	assert.equal(questions().length, 1);
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	assert.deepEqual(laptop(withChecks(cancelledCheck(5))).actions, []);
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a watch that stopped between the comment and the label, and a label that a person removed before a rerun: the next watch adds only the label; a rerun that failed again and a new commit each get their own question", (t) => {
	const world = failedOutsideTheCode(t);
	const { github, issue, questions, studio, laptop, withChecks, aPersonRemovesTheLabel, remote } = world;
	github.failWhen = (argv) => (argv.includes("--add-label") ? "the watch stopped here" : undefined);
	studio(withChecks(cancelledCheck(5)));
	assert.deepEqual([questions().length, issue.labels], [1, ["run:mac"]]);
	github.failWhen = () => undefined;
	assert.match(laptop(withChecks(cancelledCheck(5))).lines.join("\n"), /restored needs-owner on #40/);
	assert.deepEqual([questions().length, issue.labels], [1, ["run:mac", "needs-owner"]]);
	aPersonRemovesTheLabel();
	studio(withChecks(cancelledCheck(5)));
	assert.deepEqual([questions().length, issue.labels], [1, ["run:mac", "needs-owner"]]);
	aPersonRemovesTheLabel();
	studio(withChecks(cancelledCheck(6)));
	assert.deepEqual([questions().length, issue.labels], [2, ["run:mac", "needs-owner"]]);
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a comment of a person starts a builder after the question; when the same checks still fail after that run, the owner is asked again, because the answer did not settle it", (t) => {
	const { github, issue, questions, addRun, studio, laptop, withChecks } = failedOutsideTheCode(t);
	studio(withChecks(cancelledCheck(5)));
	github.addComment(40, "The deploy step hangs on a prompt. Pass --yes.", { user: PERSON, created_at: at(31) });
	const answered = withChecks(cancelledCheck(5));
	assert.deepEqual(laptop(answered).actions, [
		{ kind: "owner-answered", issue: 40 },
		{ kind: "claim-and-start", issue: 40, attempt: 2 },
	]);
	addRun(2, 32, "ready", Date.parse(at(31)));
	github.now = () => Date.parse(at(33));
	laptop(withChecks(cancelledCheck(5)));
	assert.deepEqual([questions().length, issue.labels], [2, ["run:mac", "needs-owner"]]);
	issue.labels = ["run:mac"];
	studio(withChecks(cancelledCheck(5)));
	assert.deepEqual([questions().length, issue.labels], [2, ["run:mac", "needs-owner"]]);
});

test("a comment that arrives after the decision cancels the question about the checks, so the comment starts its run", (t) => {
	const { github, issue, questions, studio, withChecks, remote } = failedOutsideTheCode(t);
	const before = withChecks(cancelledCheck(5));
	github.addComment(40, "Use the other region.", { user: PERSON, created_at: at(29) });
	assert.match(studio(before).lines.join("\n"), /changed since this tick read it/);
	assert.deepEqual([questions().length, issue.labels], [0, ["run:mac"]]);
	assert.equal(remote.referencesOfTheRemote(), "");
});

const rejectedHead = "a".repeat(40);
const rejection = { id: 8, pullRequest: 41, commit: rejectedHead, at: Date.parse(at(5)) };
const ready: EndedMark = {
	run: "demo-40-builder-2",
	role: "builder",
	machine: "other",
	state: "ended",
	outcome: "ready",
	sawUpTo: rejection.at,
	lastSeen: Date.parse(at(6)),
	endedAt: Date.parse(at(7)),
	commit: rejectedHead,
};

function report(mark: EndedMark) {
	const { run, machine, role } = mark;
	const origin = { run, machine, role, sandbox: "none", model: "m" };
	return withOrigin(["My claim: checks passed.", markLine(mark)], origin);
}

test("a missing same-head template cannot leave a hold without a question", (t) => {
	const request = requestWithDeaths(t, 0);
	const { github, issue } = request;
	const base = hostFor(github);
	const documents = new Map(base.templates.documents);
	assert.ok(documents.delete("owner-needed.same-head"));
	const host = { ...base, templates: { documents } };
	const read = pullRequestOf(request)({ head: rejectedHead, reviewOnHead: "changes-requested" });
	const action = { kind: "ask-owner", issue: 40, reason: "Review", changesRequestedOnHead: true } as const;
	const before = [...issue.labels];
	assert.throws(
		() => askOwner({ host, read, runsHere: [] }, action),
		/No template exists for the document "owner-needed\.same-head"/,
	);
	assert.deepEqual(issue.labels, before);
	assert.equal(request.questions().length, 0);
});

function sameHeadQuestion(t: TestContext) {
	const request = requestWithDeaths(t, 0);
	const { github, issue } = request;
	const snapshot = pullRequestOf(request);
	const host = { ...hostFor(github), reviewerLogin: "reviewer[bot]" };
	return (latest: string[], created = at(8), review = rejection) => {
		issue.labels = ["run:mac"];
		github.comments.length = 0;
		for (const body of latest) {
			github.addComment(40, body, { created_at: created, user: WRITER });
		}
		github.addComment(40, report({ ...ready, run: "demo-40-builder-1" }), { created_at: at(7) });
		const read = { ...snapshot({ head: rejectedHead, reviewOnHead: "changes-requested" }), blockingReview: review };
		const action = { kind: "ask-owner", issue: 40, reason: "Review", changesRequestedOnHead: true } as const;
		askOwner({ host, read, runsHere: [] }, action);
		const body = github.comments.at(-1)?.body ?? "";
		assert.doesNotMatch(body, /My claim|builder-1/);
		return body;
	};
}

test("the builder citation requires a unique successful latest end after the review, not merely a matching SHA", (t) => {
	const question = sameHeadQuestion(t);
	const end = report(ready);
	const confirmed = question([end]);
	assert.match(confirmed, /demo-40-builder-2/);
	const link = `[\`aaaaaaa\`](https://github.com/${QUESTION_REPOSITORY}/commit/${rejectedHead})`;
	assert.ok(confirmed.includes(link), confirmed);
	assert.doesNotMatch(confirmed.replace(link, ""), /a{7}/);
	assert.match(question([report({ ...ready, outcome: "ready-fast" })]), /builder-2` \(ready-fast\)/);
	const { commit: _unknown, ...legacy } = ready;
	for (const body of [
		question([end, end]),
		question([end.replace("<!-- limen-run", "<!-- malformed")]),
		question([end.replace('"state":"ended"', '"state":"unknown"')]),
		question([end], at(5)),
		question([end], at(4)),
		question([end], "unknown"),
		question([report(legacy)]),
		question([report({ ...ready, commit: "b".repeat(40) })]),
		question([report({ ...ready, endedAt: rejection.at })]),
		question([report({ ...ready, sawUpTo: rejection.at - 1 })]),
		question([report({ ...ready, sawUpTo: Date.parse(at(9)), endedAt: Date.parse(at(10)) })]),
		question([report({ ...ready, publicationFailed: true })]),
		question([report({ ...ready, run: "demo-41-builder-2" })]),
		question([report({ ...ready, run: "other-40-builder-2" })]),
		question([end.replace("Run demo-40-builder-2", "Run demo-40-builder-3")]),
		...["died", "stopped", "blocked", "continue", "unknown"].map((outcome) =>
			question([report({ ...ready, outcome })]),
		),
	]) {
		assert.match(body, /review-8/);
		assert.match(body, /after that review: unconfirmed/);
		assert.doesNotMatch(body, /comment-|builder-2/);
	}
	for (const stale of [
		{ ...rejection, pullRequest: 42 },
		{ ...rejection, commit: "b".repeat(40) },
	]) {
		const body = question([end], at(8), stale);
		assert.match(body, /Reviewer App change request: unconfirmed/);
		assert.doesNotMatch(body, /review-8|builder-2/);
	}
});

test("a question about missing checks at the limit does not suppress the first budget question", (t) => {
	const request = requestWithDeaths(t, 7);
	const { issue, questions, addRun, studio, laptop } = request;
	const withPullRequest = pullRequestOf(request);
	addRun(8, 8, "ready");
	issue.labels.push("fast");
	studio(withPullRequest());
	assert.match(questions()[0]?.body ?? "", /No check succeeded/);
	assert.doesNotMatch(questions()[0]?.body ?? "", /abcdef0/);
	assert.deepEqual(issue.labels, ["run:mac", "fast", "needs-owner"]);
	issue.labels = ["run:mac"];
	const second = withPullRequest();
	studio(withPullRequest());
	laptop(second);
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	assert.equal(questions().length, 2);
	assert.doesNotMatch(questions()[0]?.body ?? "", /limen-budget|limen-limit/);
	assert.match(questions()[1]?.body ?? "", /the newest request had 8 runs .*7 died before the first tool call/);
	assert.match(questions()[1]?.body ?? "", /limen-budget \{"run":"demo-40-builder-8"\}/);
});

function assertOneQuestionAndRelease(request: ReturnType<typeof requestWithDeaths>) {
	const { github, issue, read, questions, studio, laptop, remote } = request;
	const first = read();
	const second = read();
	studio(first);
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	github.addComment(40, "Try again.", { user: PERSON, created_at: at(31) });
	github.now = () => Date.parse(at(32));
	laptop(second);
	assert.equal(questions().length, 1);
	assert.equal(read().view.inputs.at(-1)?.kind, "answer");
	assert.deepEqual(studio().actions, [
		{ kind: "owner-answered", issue: 40 },
		{ kind: "claim-and-start", issue: 40, attempt: 9 },
	]);
	laptop(second);
	assert.deepEqual(issue.labels, ["run:mac"]);
	assert.equal(questions().length, 1);
	assert.equal(remote.referencesOfTheRemote(), "");
	return questions()[0]?.body ?? "";
}

test("two watches read eight deaths before either writes: a stale budget question cannot bury the owner's answer", (t) => {
	assertOneQuestionAndRelease(requestWithDeaths(t));
});

test("two watches ask once when attempt eight also exceeds the review limit, and the answer releases the request", (t) => {
	const request = requestWithDeaths(t, 2);
	for (const attempt of [3, 5, 7]) {
		const afterBackoff = attempt + 3;
		request.addRun(attempt, afterBackoff, "ready");
		request.addRun(attempt + 1, afterBackoff + 1, "request-changes");
	}
	const question = assertOneQuestionAndRelease(request);
	assert.deepEqual(request.read().questionBudget, { kind: "total-runs", count: 8, limit: 8 });
	assert.match(question, /limen-budget \{"run":"demo-40-reviewer-8"\}/);
	assert.match(question, /the newest request had 8 runs .*2 died before the first tool call/);
});

test("a legacy run marker still restores the label without a new question or a guessed limit", (t) => {
	const { github, issue, read, questions, studio } = requestWithDeaths(t);
	const old = '<!-- limen-budget {"run":"demo-40-builder-8"} -->';
	github.addComment(40, `${LINE_OF_A_QUESTION_TO_THE_OWNER}\n\n${old}`, { user: WRITER });
	assert.match(studio().lines.join("\n"), /restored needs-owner/);
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	assert.equal(questions().length, 1);
	assert.equal(read().questionBudget, undefined);
});

test("a second watch cannot post while the first writes the budget question", (t) => {
	const { github, read, questions, studio, laptop, remote } = requestWithDeaths(t);
	const second = read();
	let otherWatch = "";
	github.failWhen = (argv) => {
		if (argv[0] === "issue" && argv[1] === "comment") {
			github.failWhen = () => undefined;
			otherWatch = laptop(second).lines.join("\n");
		}
		return undefined;
	};
	studio();
	assert.match(otherWatch, /a lock holds #40/);
	assert.equal(questions().length, 1);
	assert.match(questions()[0]?.body ?? "", /Run loop · studio/);
	assert.equal(remote.referencesOfTheRemote(), "");
});

test("a watch whose lease expires during the second read leaves the budget question to the next watch", (t) => {
	const { github, issue, read, questions, studio, laptop, remote } = requestWithDeaths(t);
	const snapshot = read();
	github.failWhen = (argv) => {
		if (argv.includes(`repos/${QUESTION_REPOSITORY}/issues/40`)) {
			github.now = () => Date.parse(at(36));
		}
		return undefined;
	};
	assert.match(studio(snapshot).lines.join("\n"), /lock of #40 expired/);
	assert.equal(questions().length, 0);
	assert.deepEqual(issue.labels, ["run:mac"]);
	assert.equal(remote.referencesOfTheRemote(), "");
	laptop();
	assert.equal(questions().length, 1);
});

test("a watch cannot park an answered request again after another watch took over its lock", (t) => {
	const { github, issue, questions, addRun, studio, laptop, remote } = requestWithDeaths(t);
	const addComment = github.addComment;
	const next = [{ kind: "claim-and-start", issue: 40, attempt: 10 }];
	github.addComment = (...args) => {
		const question = addComment(...args);
		github.addComment = addComment;
		github.now = () => Date.parse(at(36));
		assert.match(laptop("with-lock").lines.join("\n"), /released the lock of demo-40-builder-8/);
		assert.match(laptop().lines.join("\n"), /restored needs-owner/);
		github.now = () => Date.parse(at(37));
		const answer = github.addComment(40, "Try again.", { user: PERSON });
		assert.deepEqual(laptop().actions, [
			{ kind: "owner-answered", issue: 40 },
			{ kind: "claim-and-start", issue: 40, attempt: 9 },
		]);
		github.now = () => Date.parse(at(38));
		addRun(9, 38, "continue", Date.parse(answer.created_at));
		assert.deepEqual(laptop().actions, next);
		return question;
	};
	const resumed = studio();
	assert.deepEqual(issue.labels, ["run:mac"]);
	assert.match(resumed.lines.join("\n"), /lost the lock of #40/);
	assert.deepEqual(laptop().actions, next);
	assert.equal(questions().length, 1);
	assert.equal(remote.referencesOfTheRemote(), "");
});

for (const loss of ["lease expires", "remote lock disappears"]) {
	test(`if the ${loss} during the budget comment, the next watch adds only the label`, (t) => {
		const { github, issue, questions, studio, laptop, remote } = requestWithDeaths(t);
		github.failWhen = (argv) => {
			if (argv[0] === "issue" && argv[1] === "comment") {
				if (loss === "lease expires") {
					github.now = () => Date.parse(at(35));
				} else {
					remote.inTheRemote(["update-ref", "-d", lockReference(40)]);
				}
			}
			return undefined;
		};
		studio();
		assert.deepEqual(issue.labels, ["run:mac"]);
		assert.equal(questions().length, 1);
		laptop();
		assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
		assert.equal(questions().length, 1);
	});
}

test("another watch can finish a failed label write without repeating the budget question", (t) => {
	const { github, issue, questions, studio, laptop, remote } = requestWithDeaths(t);
	github.failWhen = (argv) => (argv.includes("--add-label") ? "label write failed" : undefined);
	assert.match(studio().lines.join("\n"), /label write failed/);
	assert.equal(questions().length, 1);
	assert.deepEqual(issue.labels, ["run:mac"]);
	github.failWhen = () => undefined;
	laptop();
	assert.deepEqual(issue.labels, ["run:mac", "needs-owner"]);
	assert.equal(questions().length, 1);
	assert.equal(remote.referencesOfTheRemote(), "");
});

function issueThatNeedsTheOwner(author = PERSON) {
	const github = gitHubOfTheQuestion();
	github.addIssue({ number: 40, labels: ["run:mac", "needs-owner"], user: author, created_at: at(0) });
	return github;
}

const mentionOfAMergeByHand = (login: string) =>
	`@${login}: if a person who may start work replies before the next run, Limen removes \`needs-owner\` and starts a new run with that reply.`;
const mentionOf = (login: string) =>
	`@${login}: the next comment here of a person who may start work is the answer, unless it starts with a mention of somebody. It removes \`needs-owner\` and starts a new run.`;

test("a question mentions the person who made the newest request of its issue, and always holds the line of a question", () => {
	const github = issueThatNeedsTheOwner();
	assert.deepEqual(partsThatAskTheOwner(hostFor(github), readAsTheWriter(github, 40)), [
		mentionOf("octo"),
		LINE_OF_A_QUESTION_TO_THE_OWNER,
	]);
	github.permissions.set("maya", "write");
	github.addComment(40, "@limen go on", {
		user: { login: "maya", type: "User" },
		author_association: "COLLABORATOR",
		created_at: at(9),
	});
	assert.deepEqual(partsThatAskTheOwner(hostFor(github), readAsTheWriter(github, 40))[0], mentionOf("maya"));
});

test("a question on an issue that is a sub-issue on GitHub asks like any other: it mentions who asked on that issue, and names no parent", () => {
	const github = issueThatNeedsTheOwner({ login: "maya", type: "User" });
	github.permissions.set("maya", "write");
	github.addIssue({ number: 41, labels: ["run:mac", "needs-owner"], user: PERSON, parent: 40, created_at: at(1) });
	assert.deepEqual(partsThatAskTheOwner(hostFor(github), readAsTheWriter(github, 41)), [
		mentionOf("octo"),
		LINE_OF_A_QUESTION_TO_THE_OWNER,
	]);
});

test("no mention when the newest requester is a bot or has no write access: only the line of a question", () => {
	const byABot = issueThatNeedsTheOwner({ login: "some-app[bot]", type: "Bot" });
	assert.deepEqual(partsThatAskTheOwner(hostFor(byABot), readAsTheWriter(byABot, 40)), [
		LINE_OF_A_QUESTION_TO_THE_OWNER,
	]);
	const byTriage = issueThatNeedsTheOwner({ login: "tom", type: "User" });
	byTriage.permissions.set("tom", "triage");
	assert.deepEqual(partsThatAskTheOwner(hostFor(byTriage), readAsTheWriter(byTriage, 40)), [
		LINE_OF_A_QUESTION_TO_THE_OWNER,
	]);
});

const comment = (id: number, minutes: number, login: string, body = "text"): CommentOnGitHub => ({
	id,
	body,
	at: Date.parse(at(minutes)),
	login,
	isBot: login.endsWith("[bot]"),
});
const markComment = (id: number, minutes: number, sawUpToMinutes: number) =>
	comment(
		id,
		minutes,
		WRITER.login,
		`<!-- limen-run ${JSON.stringify({ run: `demo-41-builder-${id}`, role: "builder", machine: "m", state: "ended", outcome: "ready", sawUpTo: Date.parse(at(sawUpToMinutes)), lastSeen: 1, endedAt: 2 })} -->`,
	);

test("an answer is a comment after the newest question of the writer that the next run saw at its claim, by sawUpTo of the first mark of another run that ended after the question; the mark of the run that asked, written after its question, ends no answer; with no question there is no answer", () => {
	const originOfTheRunThatAsked = "Run demo-41-builder-9 · m · none · builder · no model";
	const asks = `Blocked.\n\n${LINE_OF_A_QUESTION_TO_THE_OWNER}\n\n---\n${originOfTheRunThatAsked}`;
	const question = comment(1, 10, WRITER.login, asks);
	const before = comment(2, 5, "octo");
	const answer = comment(3, 12, "octo");
	const whileTheNextRunWorked = comment(8, 14, "octo");
	const afterTheNextRun = comment(5, 20, "octo");
	const markOfTheRunThatAsked = markComment(9, 11, 4);
	const asked = [before, question, markOfTheRunThatAsked, answer, whileTheNextRunWorked];
	assert.deepEqual([before, answer, whileTheNextRunWorked].map(answersTheOwner(asked, WRITER.login)), [
		false,
		true,
		true,
	]);
	const isAnAnswer = answersTheOwner([...asked, markComment(4, 15, 12), afterTheNextRun], WRITER.login);
	assert.deepEqual([before, answer, whileTheNextRunWorked, afterTheNextRun].map(isAnAnswer), [
		false,
		true,
		false,
		false,
	]);
	const aRunThatSawNoAnswer = markComment(10, 13, 4);
	const afterIt = answersTheOwner(
		[question, markOfTheRunThatAsked, aRunThatSawNoAnswer, afterTheNextRun],
		WRITER.login,
	);
	assert.equal(afterIt(afterTheNextRun), false, "a comment after a run that ended with no answer is no answer");
	const noQuestion = answersTheOwner([before, answer], WRITER.login);
	assert.deepEqual([before, answer].map(noQuestion), [false, false]);
	const inTheSameSecond = comment(6, 10, "octo");
	assert.equal(answersTheOwner([question, inTheSameSecond], WRITER.login)(inTheSameSecond), false, "known gap");
	const asTheOwnerPutIt = comment(7, 10, PERSON.login, `${LINE_OF_A_QUESTION_TO_THE_OWNER}`);
	assert.equal(
		answersTheOwner([asTheOwnerPutIt, answer], WRITER.login)(answer),
		false,
		"a question only of the writer counts",
	);
});

const LOOP_ORIGIN = "Run loop · studio · none · builder · no model";
const questionWith = (lines: string, origin = LOOP_ORIGIN) =>
	`Asked.\n\n${LINE_OF_A_QUESTION_TO_THE_OWNER}\n\n${lines}\n\n---\n${origin}`;

function readQuestionWith(lines: string) {
	const github = issueThatNeedsTheOwner();
	github.addComment(40, questionWith(lines), { user: WRITER });
	return readAsTheWriter(github, 40);
}

test("a total limit needs a run of the repository and issue being read", () => {
	const runs = '<!-- limen-limit {"kind":"total-runs","count":8,"limit":8} -->';
	const read = (run: string) => readQuestionWith(`<!-- limen-budget {"run":"${run}"} -->\n\n${runs}`).questionBudget;
	assert.deepEqual(read("Demo-40-builder-9"), { kind: "total-runs", count: 8, limit: 8 });
	for (const run of [
		"demo-41-builder-8",
		"other-40-builder-8",
		"demo-40-builder-08",
		"demo-40-builder-9007199254740992",
	]) {
		assert.equal(read(run), undefined, run);
	}
});

test("a run fence on any hidden line conflicts with a review limit", () => {
	const fence = '<!-- limen-budget {"run":"demo-40-builder-8"} -->';
	const changes = '<!-- limen-limit {"kind":"change-requests","count":3,"limit":2} -->';
	for (const boundary of ["\r", "\u2028", "\u2029", "\r\n", "\n"]) {
		const read = readQuestionWith(`note${boundary}${fence}\n\n${changes}`);
		assert.ok(read.comments.some(budgetQuestionFor(WRITER.login, "demo-40-builder-8")));
		assert.equal(read.questionBudget, undefined, JSON.stringify(boundary));
	}
});

test("only one consistent limit on the latest loop question of the writer diagnoses a budget stop", () => {
	const changes = '<!-- limen-limit {"kind":"change-requests","count":3,"limit":2} -->';
	const runs = '<!-- limen-limit {"kind":"total-runs","count":8,"limit":8} -->';
	const fence = '<!-- limen-budget {"run":"demo-40-builder-8"} -->';
	const question = (lines: string, login = WRITER.login, source = LOOP_ORIGIN) =>
		comment(1, 10, login, questionWith(lines, source));
	const read = (...comments: CommentOnGitHub[]) =>
		newestQuestionBudget(comments, WRITER.login, QUESTION_REPOSITORY, 40);
	const valid = question(changes);
	const copied = question(changes, PERSON.login);
	assert.equal(read(copied), undefined);
	assert.deepEqual(read(valid, copied), { kind: "change-requests", count: 3, limit: 2 });
	const over = question(`${fence}\n${runs.replace('"limit":8', '"limit":5')}`);
	assert.deepEqual(read(over), { kind: "total-runs", count: 8, limit: 5 });
	assert.equal(read(question(changes, WRITER.login, LOOP_ORIGIN.replace("loop", "demo-40-builder-8"))), undefined);
	assert.equal(read(comment(2, 11, WRITER.login, `${changes}\n\n---\n${LOOP_ORIGIN}`)), undefined);
	for (const invalid of [
		"",
		fence,
		runs,
		`${fence.replace("builder-8", "builder-7")}\n${runs}`,
		`${fence}\n${changes}`,
		`${changes}\n${changes}`,
		`${changes}\n${runs}`,
		`${changes}\n<!-- limen-limit broken -->`,
		`${changes}\n<!-- limen-merge-by-hand {"pullRequest":1,"paths":[]} -->`,
		changes.replace("change-requests", "unknown"),
		changes.replace("3", '"3"'),
		changes.replace("3", "3.5"),
		changes.replace("3", "9007199254740992"),
		changes.replace("3", "2"),
		changes.replace("2", "0"),
		changes.replace("2", "4"),
		changes.replace("}", ',"extra":"no"}'),
		changes.replace("}", ',"count":3}'),
	]) {
		assert.equal(read(valid, question(invalid)), undefined, invalid);
	}
});

test("only the newest question of the writer says that the owner is asked to merge by hand, with the pull request and the blocking paths of its hidden line; a run after it changes nothing, and a later question of another kind ends it", () => {
	const asked = { pullRequest: 48, paths: [".agents/styleguide.md", "docs/a->b.md", "docs/a `#(1)`.md"] };
	const origin = { run: "loop", machine: "studio", sandbox: "sandbox-exec", role: "builder", model: "none" } as const;
	const parts = [mentionOfAMergeByHand("octo"), LINE_OF_A_QUESTION_TO_THE_OWNER];
	const repository = QUESTION_REPOSITORY;
	const head = "a".repeat(40);
	const body = mergeByHandComment(loadTemplates(), { asked, origin, repository, head }, parts);
	const url = `https://github.com/${repository}/blob/${head}`;
	assert.ok(body.includes(`[\`.agents/styleguide.md\`](${url}/.agents/styleguide.md)`), body);
	assert.ok(body.includes(`[\`docs/a->b.md\`](${url}/docs/a-%3Eb.md)`), body);
	assert.ok(body.includes(`[\`\` docs/a \`#(1)\`.md \`\`](${url}/docs/a%20%60%23%281%29%60.md)`), body);
	const question = comment(1, 10, WRITER.login, body);
	const read = (comments: CommentOnGitHub[]) => newestQuestionAsksToMergeByHand(comments, WRITER.login);
	assert.deepEqual(read([question, comment(2, 12, "octo")]), asked);
	assert.deepEqual(read([question, markComment(3, 15, 12)]), asked, "a fix run after the question");
	const ofAnotherKind = comment(4, 20, WRITER.login, `Asked.\n\n${LINE_OF_A_QUESTION_TO_THE_OWNER}\n\n---\nRun x`);
	assert.equal(read([question, ofAnotherKind]), undefined);
	assert.equal(read([comment(5, 10, PERSON.login, body)]), undefined, "a question only of the writer counts");
	assert.equal(read([]), undefined);
});

test("the merge question mentions the owner and promises an answer only before the next run", () => {
	const github = issueThatNeedsTheOwner();
	const parts = partsThatAskTheOwner(hostFor(github), readAsTheWriter(github, 40), MENTION_OF_A_MERGE_BY_HAND);
	assert.deepEqual(parts, [mentionOfAMergeByHand("octo"), LINE_OF_A_QUESTION_TO_THE_OWNER]);
});
