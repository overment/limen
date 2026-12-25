import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { asksTheOwner } from "../github/answers.ts";
import { type Exec, execOf } from "../host/exec.ts";
import { prerequisitesBlock } from "../host/prerequisites.ts";
import { settingsOf } from "../host/settings.ts";
import { decideAndAct, startWhileThereIsRoom } from "../host/tick.ts";
import { type IssuesOfThisTick, readsOfRepository, type WatchMemory } from "../host/watch-reads.ts";
import { type FakeIssue, fakeGitHub, markLine, newPullRequestFields, requestsOf, secondsOnly } from "./fake-gh.ts";
import { lockWorld } from "./lock-world.ts";
import { at, hostOfTheQuestion, PERSON, QUESTION_REPOSITORY, WRITER } from "./question-world.ts";

const NEEDS_OWNER = "needs-owner";
const RUN = "run:mac";
const HOURS = 3_600_000;
const readsOfLinks = (requests: readonly string[]) => requests.filter((each) => each.startsWith("the links of "));
const readsOfChanges = (requests: readonly string[]) => requests.filter((each) => each.startsWith("the change of "));

function world(t: TestContext) {
	const remote = lockWorld(t);
	const github = fakeGitHub(QUESTION_REPOSITORY, remote.remote);
	github.writer = WRITER;
	let minute = 30;
	github.now = () => Date.parse(at(minute));
	const tree = remote.inTheRemote(["mktree"], "");
	const commitOn = (branch: string, message: string) => {
		const [parent] = remote.inTheRemote(["for-each-ref", "--format=%(objectname)", `refs/heads/${branch}`]).split("\n");
		const commit = remote.inTheRemote(["commit-tree", tree, ...(parent ? ["-p", parent] : [])], message);
		remote.inTheRemote(["update-ref", `refs/heads/${branch}`, commit]);
		return commit;
	};
	commitOn("main", "First");
	const addIssue = (number: number, fields: Partial<FakeIssue> = {}) =>
		github.addIssue({ number, labels: [RUN], user: PERSON, created_at: at(number / 10), ...fields });
	const close = (number: number, reason = "completed", closed_at = secondsOnly(github.now())) =>
		Object.assign(github.issues.get(number) ?? {}, { state: "closed", state_reason: reason, closed_at });
	const addPull = (number: number, issue: number, base = "main") => {
		const pull = { ...newPullRequestFields(number, github.now()), head: `run/${issue}`, base, title: "", body: "" };
		github.pullRequests.push({ ...pull, author: WRITER.login, comments: [], commentAuthors: [] });
		return (mergeCommit?: string) =>
			Object.assign(github.pullRequests.find((each) => each.number === number) ?? {}, {
				state: "closed",
				...(mergeCommit ? { mergedHead: "f".repeat(40), mergeCommit } : {}),
			});
	};
	const person = (issue: number, body: string) =>
		github.addComment(issue, body, { user: PERSON, created_at: secondsOnly(github.now()) });
	const watch = (machine = "studio", git?: Exec) => {
		const runsRoot = join(remote.base, machine);
		const base = hostOfTheQuestion(github);
		const now = () => github.now();
		const memory: WatchMemory = new Map();
		const host = { ...base, machine, runsRoot, locks: remote.placeOf(machine, git), now };
		const ofTheMachine = settingsOf(undefined, { machine, places: ["mac"] }, { hostName: machine, platform: "darwin" });
		const settings = { ...ofTheMachine, machine: { ...ofTheMachine.machine, mostRunsAtOneTime: 1 } };
		const lines: string[] = [];
		const read = () => readsOfRepository(host, [], memory, settings, (line) => lines.push(line)).issues;
		const say = (_tick: unknown, _action: unknown, line: string) => lines.push(line);
		const act = (issues: IssuesOfThisTick) => {
			const { starts, actions } = decideAndAct({ host, order: 0, runsHere: [] }, issues, settings, say);
			const claims = actions.flatMap((action) => (action.kind === "claim-and-start" ? [action.issue] : []));
			return { claims, actions, start: () => startWhileThereIsRoom(starts, settings, say) };
		};
		return { lines, read, act, tick: () => act(read()), said: () => lines.join("\n"), runsRoot };
	};
	const questions = (issue?: number) =>
		github.comments.filter((each) => asksTheOwner(each.body) && (issue === undefined || each.issue === issue));
	const labels = (issue: number) => github.issues.get(issue)?.labels;
	const later = (minutes = 1) => {
		minute += minutes;
	};
	const facts = { addIssue, close, addPull, person, commitOn, questions, labels, later };
	return { github, remote, watch, ...facts };
}

test("an open blocker holds its issue and no other one: a parent, a mention and an issue that it blocks start in the one free slot", (t) => {
	const { addIssue, watch, questions, labels } = world(t);
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	addIssue(9, { parent: 7, body: "Blocked by #7. Depends on #8." });
	const studio = watch();
	assert.deepEqual(studio.tick().claims, [9]);
	assert.deepEqual(studio.tick().claims, [9]);
	assert.equal(studio.lines.filter((line) => line.includes("#8: waits")).length, 1, studio.said());
	assert.match(studio.said(), /octo\/demo#8: waits, and spends no attempt: #7 is open/);
	assert.equal(questions().length, 0);
	assert.deepEqual(labels(8), [RUN]);
});

test("a blocker is met by its commit on the default branch, not by its close: an open pull request, one that merged elsewhere and the poll of a merge that is not there yet hold the start", (t) => {
	const { github, addIssue, addPull, close, commitOn, watch, later } = world(t);
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	const merge = addPull(70, 7);
	close(7);
	const studio = watch();
	assert.deepEqual(studio.tick().claims, []);
	assert.match(studio.said(), /#7 is closed, but pull request #70 is open/);
	const onTheOtherBranch = commitOn("develop", "Change of #7");
	merge(onTheOtherBranch);
	assert.deepEqual(studio.tick().claims, []);
	assert.match(studio.said(), new RegExp(`commit ${onTheOtherBranch} of pull request #70 is not on main`));
	const landed = commitOn("main", "Change of #7 on main");
	Object.assign(github.pullRequests[0] ?? {}, { mergeCommit: landed });
	assert.deepEqual(
		studio.tick().claims,
		[],
		"the change is read again when a pull request opens or closes, or after 4 minutes",
	);
	later(5);
	const issues = studio.read();
	assert.deepEqual(studio.act(issues).claims, [8]);
	const view = issues.get(8)?.view;
	assert.ok(view);
	assert.deepEqual(prerequisitesBlock(view).slice(-1), [
		`- #7 landed on main with commit ${landed} of pull request #70.`,
	]);
});

test("a commit that closed the blocker counts as its change, and a blocker closed as completed with no change on GitHub holds nothing and says so", (t) => {
	const { github, addIssue, close, commitOn, watch } = world(t);
	addIssue(6, { labels: [] });
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 6 }, { issue: 7 }] });
	close(6);
	close(7);
	const commit = commitOn("main", "Closes #7");
	Object.assign(github.issues.get(7) ?? {}, { closingCommit: commit });
	const issues = watch().read();
	const view = issues.get(8)?.view;
	assert.ok(view);
	assert.deepEqual(prerequisitesBlock(view).slice(-2), [
		"- #6 was closed as completed, and GitHub links no change to it.",
		`- #7 landed on main with commit ${commit}.`,
	]);
	assert.deepEqual(watch().act(issues).claims, [8]);
});

test("while a met issue waits for a slot, its blocker is read once in 4 minutes, and an open blocker costs no request beyond the poll", (t) => {
	const { github, addIssue, close, watch, later } = world(t);
	addIssue(6, { labels: [] });
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	const studio = watch();
	studio.tick();
	assert.deepEqual([readsOfLinks(requestsOf(github.calls)), readsOfChanges(requestsOf(github.calls))], [[], []]);
	close(7);
	studio.tick();
	studio.tick();
	assert.deepEqual(readsOfChanges(requestsOf(github.calls)), ["the change of octo/demo#7"]);
	later(4);
	studio.tick();
	assert.equal(readsOfChanges(requestsOf(github.calls)).length, 2);
});

const FAULTS: readonly (readonly [string, (each: ReturnType<typeof world>) => void, RegExp])[] = [
	[
		"a blocker closed as not planned",
		({ close }) => close(7, "not_planned"),
		/- \[#7\]\(https:\/\/github\.com\/octo\/demo\/issues\/7\) was closed as not planned\./,
	],
	["a blocker closed as a duplicate", ({ close }) => close(7, "duplicate"), /issues\/7\) was closed as not planned\./],
	[
		"a blocker whose only pull request closed without a merge",
		({ addPull, close }) => {
			addPull(70, 7)();
			close(7);
		},
		/issues\/7\) was closed as completed, but pull request #70 was closed without a merge\./,
	],
	[
		"a blocker of another repository",
		({ github }) => {
			Object.assign(github.issues.get(8) ?? {}, { blockedBy: [{ issue: 3, repository: "octo/other" }] });
		},
		/- \[octo\/other#3\]\(https:\/\/github\.com\/octo\/other\/issues\/3\) can't be read/,
	],
	[
		"a blocker that GitHub hides",
		({ github }) => {
			Object.assign(github.issues.get(8) ?? {}, { blockedBy: [], hiddenLinks: 1 });
		},
		/- a hidden issue can't be read/,
	],
];

for (const [what, happens, says] of FAULTS) {
	test(`${what} gives one question over two watches, a restart and a label removed by hand, spends no attempt, and the answer starts the run`, (t) => {
		const here = world(t);
		const { github, addIssue, watch, questions, labels, person, later, remote } = here;
		addIssue(7, { labels: [] });
		addIssue(8, { blockedBy: [{ issue: 7 }] });
		happens(here);
		const [studio, laptop] = [watch("studio"), watch("laptop")];
		const [seenByStudio, seenByLaptop] = [studio.read(), laptop.read()];
		studio.act(seenByStudio);
		laptop.act(seenByLaptop);
		assert.equal(questions().length, 1, `${studio.said()}\n${laptop.said()}`);
		assert.match(questions()[0]?.body ?? "", says);
		assert.match(questions()[0]?.body ?? "", /^No run starts yet\./);
		assert.deepEqual(labels(8), [RUN, NEEDS_OWNER]);
		later();
		watch("studio").tick();
		laptop.tick();
		assert.equal(questions().length, 1);
		Object.assign(github.issues.get(8) ?? {}, { labels: [RUN], updated_at: secondsOnly(github.now()) });
		watch("studio").tick();
		assert.equal(questions().length, 1, "the same question is not repeated");
		assert.deepEqual(labels(8), [RUN, NEEDS_OWNER], "its label comes back while the prerequisite is as it was");
		assert.equal(remote.referencesOfTheRemote().includes("refs/limen/lock/"), false);
		later();
		const answer = person(8, "Go on without it.");
		const restarted = watch("studio");
		const issues = restarted.read();
		assert.deepEqual(restarted.act(issues).claims, [8]);
		const view = issues.get(8)?.view;
		assert.ok(view);
		assert.deepEqual(view.runs, []);
		assert.match(prerequisitesBlock(view).join("\n"), new RegExp(`comment-${answer.id} asked to go on without it\\.`));
	});
}

test("a blocker that was not planned, reopened and closed again as not planned is a new fact, so the old answer does not cover it", (t) => {
	const { github, addIssue, close, watch, questions, person, later } = world(t);
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	close(7, "not_planned");
	const studio = watch();
	studio.tick();
	later();
	person(8, "Go on without it.");
	assert.deepEqual(studio.tick().claims, [8]);
	Object.assign(github.issues.get(7) ?? {}, { state: "open", state_reason: "reopened", closed_at: null });
	assert.deepEqual(studio.tick().claims, []);
	later();
	close(7, "not_planned");
	assert.deepEqual(studio.tick().claims, []);
	assert.equal(questions().length, 2);
});

test("a loop of links gives one question on its lowest assigned issue, an issue outside of the loop only waits, and the answer starts only the issue that asked", (t) => {
	const { addIssue, watch, questions, labels, person, later } = world(t);
	addIssue(3, { labels: [], blockedBy: [{ issue: 5 }] });
	addIssue(4, { blockedBy: [{ issue: 3 }] });
	addIssue(5, { blockedBy: [{ issue: 4 }] });
	addIssue(6, { blockedBy: [{ issue: 5 }] });
	const [studio, laptop] = [watch("studio"), watch("laptop")];
	const [seenByStudio, seenByLaptop] = [studio.read(), laptop.read()];
	studio.act(seenByStudio);
	laptop.act(seenByLaptop);
	studio.tick();
	assert.deepEqual(
		questions().map(({ issue }) => issue),
		[4],
	);
	assert.match(questions()[0]?.body ?? "", /issues\/3\) is part of a loop of prerequisites: #4 → #3 → #5 → #4\./);
	assert.deepEqual([labels(5), labels(6)], [[RUN], [RUN]]);
	later();
	person(4, "Start this one first.");
	assert.deepEqual(studio.tick().claims, [4]);
	assert.equal(questions().length, 1);
});

test("a loop that a handoff closes gives one question, on the issue whose builder named the other one, also when that is not the lowest", (t) => {
	const { github, addIssue, watch, questions } = world(t);
	addIssue(3, { blockedBy: [{ issue: 5 }] });
	addIssue(5);
	const endedAt = github.now();
	const mark = { run: "demo-5-builder-1", role: "builder", machine: "studio", state: "ended" } as const;
	const ended = { ...mark, outcome: "blocked", sawUpTo: endedAt, lastSeen: endedAt, endedAt, waitsFor: [3] };
	github.addComment(5, markLine(ended));
	const studio = watch();
	assert.deepEqual(studio.tick().claims, []);
	studio.tick();
	assert.deepEqual(
		questions().map(({ issue }) => issue),
		[5],
	);
	assert.match(questions()[0]?.body ?? "", /is part of a loop of prerequisites: #5 → #3 → #5\./);
	assert.match(studio.said(), /#3: waits, and spends no attempt: #5 is open, in the loop #3 → #5 → #3/);
});

test("an explicit @limen starts an issue with an open blocker, also after a run of that request; a plain comment does not, and neither does an @limen older than the link", (t) => {
	const { github, addIssue, watch, person, later, questions } = world(t);
	addIssue(7, { labels: [] });
	const issue = addIssue(8);
	person(8, "@limen rename the file too");
	later();
	issue.blockedBy.push({ issue: 7, at: secondsOnly(github.now()) });
	const studio = watch();
	assert.deepEqual(studio.tick().claims, [], "the link came after the request");
	later();
	person(8, "One more detail.");
	assert.deepEqual(studio.tick().claims, []);
	later();
	const request = person(8, "@limen start anyway");
	const issues = studio.read();
	assert.deepEqual(studio.act(issues).claims, [8]);
	const view = issues.get(8)?.view;
	assert.ok(view);
	assert.deepEqual(prerequisitesBlock(view).slice(-1), [
		`- #7 is open. comment-${request.id} asked to go on without it.`,
	]);
	const endedAt = github.now();
	const mark = { run: "demo-8-builder-1", role: "builder", machine: "studio", state: "ended" } as const;
	github.addComment(8, markLine({ ...mark, outcome: "continue", sawUpTo: endedAt, lastSeen: endedAt, endedAt }));
	later();
	assert.deepEqual(watch().tick().claims, [8], "the request still counts for the run after a continue");
	issue.blockedBy.splice(0, 1, { issue: 7, at: secondsOnly(github.now()) });
	assert.deepEqual(watch().tick().claims, [], "a link added again after the request holds again");
	assert.equal(questions().length, 0);
});

test("a builder that was told to go on without a prerequisite and then names it waits for it: an earlier @limen or answer starts no second run", (t) => {
	const { github, addIssue, close, watch, person, later, questions } = world(t);
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	const endsBlocked = (attempt: number) => {
		later();
		const endedAt = github.now();
		const mark = { run: `demo-8-builder-${attempt}`, role: "builder", machine: "studio", state: "ended" } as const;
		const seen = { sawUpTo: endedAt, lastSeen: endedAt, endedAt };
		github.addComment(8, markLine({ ...mark, ...seen, outcome: "blocked", waitsFor: [7] }));
		later();
	};
	later();
	person(8, "@limen start anyway");
	const studio = watch();
	assert.deepEqual(studio.tick().claims, [8]);
	endsBlocked(1);
	assert.deepEqual(studio.tick().claims, []);
	close(7, "not_planned");
	assert.deepEqual(studio.tick().claims, []);
	assert.equal(questions().length, 1);
	later();
	person(8, "Go on without it.");
	assert.deepEqual(studio.tick().claims, [8]);
	endsBlocked(2);
	assert.deepEqual(studio.tick().claims, []);
	assert.equal(
		questions().length,
		2,
		"the new handoff is a new fact, so its question is written and not only the label",
	);
	later();
	person(8, "@limen really go on without it");
	assert.deepEqual(studio.tick().claims, [8]);
});

test("a link added between the poll and the claim starts nothing: the lock goes, no run folder and no mark is there, and a link removed starts the issue with no comment", (t) => {
	const { github, addIssue, watch, remote } = world(t);
	addIssue(7, { labels: [] });
	const issue = addIssue(8);
	const studio = watch();
	const decided = studio.tick();
	assert.deepEqual(decided.claims, [8]);
	issue.blockedBy.push({ issue: 7 });
	decided.start();
	assert.match(studio.said(), /the claim of attempt 1 of #8 is stale, so nothing starts here/);
	assert.deepEqual(github.comments, []);
	assert.equal(remote.referencesOfTheRemote().includes("refs/limen/lock/"), false);
	assert.deepEqual(studio.tick().claims, []);
	issue.blockedBy.pop();
	assert.deepEqual(studio.tick().claims, [8]);
	assert.deepEqual(github.comments, []);
	assert.throws(() => readdirSync(studio.runsRoot), /ENOENT/);
});

test("an owner who corrects the link after the read of the tick gets no question about the old one", (t) => {
	const { addIssue, close, watch, questions, labels, remote } = world(t);
	addIssue(7, { labels: [] });
	const issue = addIssue(8, { blockedBy: [{ issue: 7 }] });
	close(7, "not_planned");
	const studio = watch();
	const seen = studio.read();
	issue.blockedBy.pop();
	studio.act(seen);
	assert.deepEqual([questions().length, labels(8)], [0, [RUN]]);
	assert.doesNotMatch(remote.referencesOfTheRemote(), /refs\/limen\/lock\//);
	assert.deepEqual(studio.tick().claims, [8]);
});

test("a read of a blocker that fails is no question and no start: the issue waits and starts when GitHub answers again", (t) => {
	const { github, addIssue, close, watch, questions, labels } = world(t);
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	close(7);
	github.failWhen = (argv) => (argv.some((arg) => arg.includes("CLOSED_EVENT")) ? "HTTP 502" : undefined);
	const studio = watch();
	assert.deepEqual(studio.tick().claims, []);
	assert.match(studio.said(), /#8: waits, and spends no attempt: a prerequisite is not read in this tick: .*HTTP 502/);
	assert.deepEqual([questions().length, labels(8)], [0, [RUN]]);
	github.failWhen = () => undefined;
	assert.deepEqual(studio.tick().claims, [8]);
});

test("a machine that stops in the middle of a question before the first run: no attempt is spent, and another watch asks once after the lock expired", (t) => {
	const { github, addIssue, close, watch, questions, labels, later, remote } = world(t);
	addIssue(7, { labels: [] });
	addIssue(8, { blockedBy: [{ issue: 7 }] });
	close(7, "not_planned");
	let stopped = false;
	const git = execOf("git");
	const studio = watch("studio", (call) =>
		stopped ? { status: 128, stdout: "", stderr: "the machine stopped here\n" } : git(call),
	);
	const seen = studio.read();
	github.failWhen = (argv) => {
		stopped ||= argv.includes("comment");
		return stopped ? "the machine stopped here" : undefined;
	};
	studio.act(seen);
	github.failWhen = () => undefined;
	assert.equal(questions().length, 0);
	assert.match(remote.referencesOfTheRemote(), /refs\/limen\/lock\/8$/m);
	const laptop = watch("laptop");
	laptop.tick();
	assert.equal(questions().length, 0, "the lock still counts");
	later((24 * HOURS) / 60_000);
	laptop.tick();
	assert.match(laptop.said(), /released the lock of a question on #8: no run held it/);
	assert.doesNotMatch(remote.referencesOfTheRemote(), /refs\/limen\/lock\//);
	laptop.tick();
	laptop.tick();
	assert.equal(questions().length, 1, laptop.said());
	assert.deepEqual(labels(8), [RUN, NEEDS_OWNER]);
	assert.deepEqual(laptop.read().get(8)?.view.runs, []);
});
