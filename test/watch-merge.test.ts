import assert from "node:assert/strict";
import { test } from "node:test";
import type { Call } from "../host/exec.ts";
import { BUILDER } from "./app-command-world.ts";
import { branchHead, type FakeGitHub, pollOf, requestsOf, secondsOnly } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { HEAD, IDLE_TICK_WITH_A_WAITING_PULL_REQUEST, mergeWorld, OLDER, REVIEWER_BOT } from "./merge-world.ts";
import {
	FILES_OF_PULL_REQUEST_11,
	FILES_OF_PULL_REQUEST_12,
	PROJECT_TEXT_OF_DEMO,
	PROTECTED_FILE_OF_PULL_REQUEST_11,
} from "./pull-requests-of-demo.ts";
import { ALPHA, minutesAgo } from "./watch-world.ts";

const R = `repos/${ALPHA}`;
const FIRST_READ = [
	`${R}/labels`,
	pollOf(ALPHA),
	`${R}/issues/7`,
	`${R}/issues/7/comments`,
	`${R}/contents/.github/limen.json`,
	`${R}/contents/.github/workflows`,
	`${R}/pulls/1/reviews?per_page=100`,
	`${R}/pulls/1`,
	`${R}/pulls/1/files?per_page=100`,
];
const REVIEWS = `${R}/pulls/1/reviews?per_page=100`;
const PULL = `${R}/pulls/1`;
const CHECKS_OF_THE_HEAD = [`${R}/commits/${HEAD}/check-runs?per_page=100`, `${R}/commits/${HEAD}/status?per_page=100`];
const aPersonRemovesNeedsOwner = (github: FakeGitHub) => {
	const issue = github.issues.get(7);
	const labels = (issue?.labels ?? []).filter((label) => label !== "needs-owner");
	Object.assign(issue ?? {}, { labels, updated_at: secondsOnly(github.now()) });
};
const MERGED = `${ALPHA}#7: merged the pull request #1 at 1111111 by squash, and deleted its branch`;
const mergeCalls = (calls: readonly Call[]) => calls.filter((call) => call.argv.includes("PUT"));

const api = await fakeGitHubOfThisFile();

const THREE_RUNS_AND_NO_BACKOFF = { mostRunsForOneIssue: 3 };

test("(a) with no rule file and no approval the pull request stays open and nobody is asked; the tick after a change reads the checks of the head and not the reviews again, and an idle tick then costs one poll, because a pull request that waits only for a person has its merge state read each 4 minutes", async () => {
	const { world, github, stopAfter, actionLines } = mergeWorld(api);
	stopAfter(4);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), []);
	assert.deepEqual([github.pullRequests[0]?.state, github.issues.get(7)?.labels], ["open", ["run:mac"]]);
	assert.deepEqual(mergeCalls(github.calls), []);
	const [first, ...idle] = world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual(first, FIRST_READ);
	assert.deepEqual(idle, [
		[...IDLE_TICK_WITH_A_WAITING_PULL_REQUEST, PULL, ...CHECKS_OF_THE_HEAD],
		IDLE_TICK_WITH_A_WAITING_PULL_REQUEST,
		IDLE_TICK_WITH_A_WAITING_PULL_REQUEST,
	]);
});

test("(a3) a review that lands in the same second as the last change of a pull request is read in the next tick, because the count of its reviews is a part of its change; with no change the reviews are not read again", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api);
	world.afterEachTick.push((tick) => {
		if (tick.number === 2) {
			const sameSecond = pull.updated_at;
			approveOn(HEAD);
			pull.updated_at = sameSecond;
		}
	});
	stopAfter(3);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const readsOfTheReviews = world.ticks.map((tick) => requestsOf(tick.calls).filter((path) => path === REVIEWS).length);
	assert.deepEqual(readsOfTheReviews, [1, 0, 1]);
	assert.deepEqual(actionLines(), [MERGED]);
	assert.equal(github.pullRequests[0]?.mergedHead, HEAD);
});

const commentsOnAnIssue = (call: { readonly argv: readonly string[] }) =>
	call.argv.slice(0, 2).join(" ") === "issue comment";

test("(a2) a pull request that waits for an approval and then gets a conflict: the watch reads its merge state again 4 minutes after the last read, and a builder run starts for the conflict in that tick, with no approval and no comment of a person", async () => {
	const { world, pull, stopAfter, actionLines } = mergeWorld(api);
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			pull.mergeableState = "dirty";
		}
	});
	stopAfter(19);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const readsOfTheState = world.ticks.filter((tick) => requestsOf(tick.calls).includes(PULL));
	assert.deepEqual(
		readsOfTheState.map((tick) => tick.number),
		[1, 2, 18, 19],
		"each tick until the state is known, then 4 minutes later, then each tick while a blocker is on",
	);
	const startsAndEnds = actionLines().filter((line) => line.includes("alpha-7-builder-2"));
	assert.match(startsAndEnds[0] ?? "", /ended alpha-7-builder-2: died, because the start failed: /);
	const startedInTick = world.ticks.findIndex((tick) => tick.calls.some(commentsOnAnIssue)) + 1;
	assert.equal(startedInTick, 18);
});

test("(b) an approval of the reviewer App on the head: once GitHub reports the pull request clean, code merges it with the head as sha, deletes the branch, and GitHub closes the issue through Closes #7", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api);
	approveOn(HEAD);
	stopAfter(3);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [MERGED]);
	const [merge, ...more] = mergeCalls(github.calls);
	assert.deepEqual(more, []);
	assert.deepEqual(merge?.argv, [
		"api",
		"--method",
		"PUT",
		`${R}/pulls/1/merge`,
		"-f",
		`sha=${HEAD}`,
		"-f",
		"merge_method=squash",
	]);
	assert.equal(github.users.get(merge?.environment?.GH_TOKEN ?? "")?.login, BUILDER.login, "the builder App merges");
	assert.deepEqual([github.pullRequests[0]?.mergedHead, github.deletedBranches], [HEAD, ["run/7"]]);
	const issue = github.issues.get(7);
	assert.deepEqual(
		[issue?.state, issue?.state_reason, issue?.closed_by?.login],
		["closed", "completed", BUILDER.login],
	);
	const [first, second, third] = world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual(first, FIRST_READ, "GitHub has not computed the state yet");
	assert.deepEqual(second, [
		...IDLE_TICK_WITH_A_WAITING_PULL_REQUEST,
		PULL,
		...CHECKS_OF_THE_HEAD,
		`${R}/pulls/1`,
		`${R}/issues/7`,
		...CHECKS_OF_THE_HEAD,
		`${R}/git/ref/heads/run/7`,
		`${R}/pulls/1/merge`,
		`${R}/git/refs/heads/run/7`,
	]);
	assert.deepEqual(third, [pollOf(ALPHA)], "the issue is closed, so no pull request waits");
});

test("(b2) in a repository with a file in .github/workflows, the watch reads neither the merge state nor the checks of a head for 60 seconds after it first read that head, so an approved head with no check yet is not merged in that time; the merge comes after it", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api);
	github.repositoryFiles.set(".github/workflows/ci.yml", "on: pull_request\n");
	approveOn(HEAD);
	stopAfter(7);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [MERGED]);
	const readsOfTheHead = (calls: readonly Call[]) =>
		requestsOf(calls).filter((path) => [PULL, ...CHECKS_OF_THE_HEAD].includes(path ?? "")).length;
	const inTheGrace = world.ticks.slice(0, 4);
	assert.deepEqual(
		inTheGrace.map((tick) => readsOfTheHead(tick.calls)),
		[0, 0, 0, 0],
		"four ticks of 15 s",
	);
	const ticksWithAMerge = world.ticks.filter((tick) => mergeCalls(tick.calls).length > 0).map((tick) => tick.number);
	assert.deepEqual(ticksWithAMerge, [6], "tick 5 reads the state that GitHub has not computed, and tick 6 merges");
});

test("(b3) a read of .github/workflows that GitHub refuses stops no read of a pull request: the watch prints one line, each head waits its 60 seconds as in a repository with workflows, and the approved head merges after them", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api);
	github.failWhen = (argv) =>
		argv.some((part) => part.endsWith("/contents/.github/workflows"))
			? "Resource not accessible by integration (HTTP 403)"
			: undefined;
	approveOn(HEAD);
	stopAfter(7);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [MERGED]);
	const refused = world.lines.filter((line) => line.includes("the folder .github/workflows is not read"));
	assert.equal(refused.length, 1, world.lines.join("\n"));
	assert.match(refused[0] ?? "", /waits 60 seconds as in a repository with workflows: .*HTTP 403/);
	const ticksWithAMerge = world.ticks.filter((tick) => mergeCalls(tick.calls).length > 0).map((tick) => tick.number);
	assert.deepEqual(ticksWithAMerge, [6]);
});

test("an issue that is still open one tick after its merge is closed as completed by code, once", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api, { closes: false });
	approveOn(HEAD);
	stopAfter(5);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [
		MERGED,
		`${ALPHA}#7: closed #7 as completed: its pull request #1 is merged, and the issue was still open`,
	]);
	assert.deepEqual([github.issues.get(7)?.state, github.issues.get(7)?.state_reason], ["closed", "completed"]);
});

for (const sameRepository of [true, false]) {
	test(`a missing repository ID defers the merge lookup: same ID returns=${sameRepository}`, async () => {
		const { world, github, approveOn, stopAfter } = mergeWorld(api, { closes: false });
		const original = github.databaseId;
		approveOn(HEAD);
		world.afterEachTick.push(({ number }) => {
			if (number === 2) {
				github.databaseId = null;
			}
			if (number === 3) {
				github.databaseId = sameRepository ? original : 67890;
			}
		});
		stopAfter(6);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const lookups = world.ticks.slice(2).filter(({ calls }) => requestsOf(calls).includes(PULL));
		assert.deepEqual(
			lookups.map((tick) => tick.number),
			sameRepository ? [4] : [],
		);
		assert.equal(github.issues.get(7)?.state, sameRepository ? "closed" : "open");
	});
}

test("a lost repository ID pauses the gate and its return requires fresh reads", async () => {
	const { world, github, pull, approveOn, stopAfter } = mergeWorld(api);
	const original = github.databaseId;
	pull.mergeableState = "clean";
	approveOn(HEAD);
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			github.databaseId = null;
		}
		if (number === 3) {
			github.databaseId = original;
		}
	});
	stopAfter(5);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const [, second, third, fourth, fifth] = world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual([second, third], [[pollOf(ALPHA)], [pollOf(ALPHA)]]);
	assert.deepEqual(fourth?.slice(-3), [REVIEWS, PULL, `${PULL}/files?per_page=100`]);
	assert.deepEqual(fifth?.slice(1, 4), [PULL, ...CHECKS_OF_THE_HEAD]);
	assert.equal(pull.mergedHead, HEAD);
});

test("(c) an approval on an older commit than the head does not count; an approval of a person with write access on the head does", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api);
	github.permissions.set("maya", "write");
	approveOn(OLDER);
	world.afterEachTick.push((tick) => {
		if (tick.number === 3) {
			approveOn(HEAD, { login: "maya", type: "User" });
		}
	});
	stopAfter(5);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const ticksWithAMerge = world.ticks.filter((tick) => mergeCalls(tick.calls).length > 0).map((tick) => tick.number);
	assert.deepEqual(
		ticksWithAMerge,
		[4],
		"the tick after the approval on the head merges: the watch read the state and the checks of the head before",
	);
	assert.deepEqual(actionLines(), [MERGED]);
});

test("a review in the same second as the last change of the pull request, after the watch read it, leaves the list as it was; the read of the reviews in the next tick still finds it", async () => {
	const { world, github, pull, stopAfter, actionLines } = mergeWorld(api);
	world.afterEachTick.push((tick) => {
		if (tick.number === 1) {
			pull.reviews.push({
				id: 1,
				user: REVIEWER_BOT,
				state: "APPROVED",
				commit_id: HEAD,
				submitted_at: pull.updated_at,
				body: "",
			});
		}
	});
	stopAfter(4);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [MERGED]);
	assert.equal(github.pullRequests[0]?.mergedHead, HEAD);
});

test("(e) a rule file that does not parse makes the rule merge: owner, with one line when that starts and one when it holds a rule again; no merge until then", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule: "{ merge: ready" });
	approveOn(HEAD);
	let fixedAt = 0;
	world.afterEachTick.push((tick) => {
		if (tick.number === 18) {
			github.repositoryFiles.set(".github/limen.json", '{ "merge": "ready" }');
		}
		if (fixedAt === 0 && mergeCalls(github.calls).length > 0) {
			fixedAt = tick.number;
		}
	});
	stopAfter(40);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const ruleLines = world.lines.filter((line) => line.includes(".github/limen.json"));
	assert.deepEqual(ruleLines, [
		`${ALPHA}: .github/limen.json is not JSON, so code merges no pull request of this repository (merge: owner).`,
		`${ALPHA}: .github/limen.json holds a rule again: review label, merge ready, method squash, context [].`,
	]);
	const reads = world.ticks.filter((tick) => requestsOf(tick.calls).includes(`${R}/contents/.github/limen.json`));
	assert.deepEqual(
		reads.map((tick) => tick.number),
		[1, 17, 33],
		"one read of the rule each 4 minutes of the clock",
	);
	assert.ok(fixedAt > 33 - 1 && fixedAt <= 34, `merged in the tick after the new rule was read: ${fixedAt}`);
	assert.deepEqual(actionLines(), [MERGED]);
});

test("(e2) a rule that changes to other valid values prints one line with the new values when the watch reads it again, and no line at a later read of the same values", async () => {
	const { world, github, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule: '{ "merge": "owner" }' });
	approveOn(HEAD);
	const changed = { merge: "owner", review: "always", method: "rebase", context: ["docs/rules.md"] };
	const ruleLines = () => world.lines.filter((line) => line.includes(".github/limen.json"));
	const saidAtTick: number[] = [];
	world.afterEachTick.push((tick) => {
		if (tick.number === 5) {
			github.repositoryFiles.set(".github/limen.json", JSON.stringify(changed));
		}
		if (ruleLines().length > saidAtTick.length) {
			saidAtTick.push(tick.number);
		}
	});
	stopAfter(34);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(ruleLines(), [
		`${ALPHA}: .github/limen.json holds a new rule: review always, merge owner, method rebase, context ["docs/rules.md"].`,
	]);
	assert.deepEqual(saidAtTick, [17], "the first read that comes 4 minutes after the last one");
	assert.deepEqual(actionLines(), []);
});

const askedToMergeByHand = (...paths: string[]) =>
	`${ALPHA}#7: asked the owner on #7: GitHub reports the pull request #1 clean and the rule of the repository allows its merge, but it changes ${paths.join(", ")}, and code never merges a change to the project text or to the rule file: the owner merges it by hand`;
const questionsToMergeByHand = (github: { comments: readonly { body: string }[] }) =>
	github.comments.map((comment) => comment.body).filter((body) => body.includes("<!-- limen-merge-by-hand "));

test("(f) a pull request that changes .github/limen.json is never merged by code: the owner is asked once to merge it by hand", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule: '{ "merge": "ready" }' });
	pull.files.push("src/a.ts", ".github/limen.json");
	approveOn(HEAD);
	stopAfter(5);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual([actionLines(), mergeCalls(github.calls)], [[askedToMergeByHand(".github/limen.json")], []]);
	assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
	assert.equal(questionsToMergeByHand(github).length, 1);
});

test("(h) a pull request that changes the project text is never merged by code, and the owner is asked once: the AGENTS.md at the root, a listed file, or a listed file that it renames", async () => {
	const rule = '{ "merge": "ready", "review": "never", "context": ["spec/vision.md"] }';
	const changes = [
		["AGENTS.md"],
		["src/a.ts", "spec/vision.md"],
		[{ filename: "spec/v.md", previous_filename: "spec/vision.md" }],
	];
	const asked = [["AGENTS.md"], ["spec/vision.md"], ["spec/vision.md"]];
	for (const [index, files] of changes.entries()) {
		const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule });
		pull.files.push(...files);
		approveOn(HEAD);
		stopAfter(5);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const paths = asked[index] ?? [];
		const lines = [askedToMergeByHand(...paths)];
		const base = branchHead(world.repositories[0]?.bare ?? "", "main");
		const commit = typeof files[0] === "string" ? HEAD : base;
		const [question = ""] = questionsToMergeByHand(github);
		for (const path of paths) {
			assert.ok(question.includes(`[\`${path}\`](https://github.com/${ALPHA}/blob/${commit}/${path})`), question);
		}
		assert.deepEqual([actionLines(), mergeCalls(github.calls)], [lines, []], JSON.stringify(files));
		const labels = ["run:mac", "needs-owner"];
		assert.deepEqual([github.issues.get(7)?.labels, github.pullRequests[0]?.state], [labels, "open"]);
	}
});

const RULE_OF_DEMO = JSON.stringify({ review: "always", merge: "approved", context: PROJECT_TEXT_OF_DEMO.slice(1) });
const LINE_OF_11 = `<!-- limen-merge-by-hand {"pullRequest":1,"paths":["${PROTECTED_FILE_OF_PULL_REQUEST_11}"]} -->`;

test("(j) the files of #11 with an approval on the head: needs-owner and one comment that names the blocking path and says that the owner merges by hand; a new approved head with the same blocking path gets no second comment, and each tick of the wait reads only the lists, because needs-owner parks the issue", async () => {
	const { world, github, pull, pushTo, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule: RULE_OF_DEMO });
	pull.files.push(...FILES_OF_PULL_REQUEST_11);
	approveOn(HEAD);
	const needsOwner = () => github.issues.get(7)?.labels.includes("needs-owner") === true;
	let askedInTick = 0;
	world.afterEachTick.push((tick) => {
		askedInTick ||= needsOwner() ? tick.number : 0;
		if (askedInTick > 0 && tick.number === askedInTick + 2) {
			pushTo(OLDER);
			approveOn(OLDER);
		}
	});
	stopAfter(9);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [askedToMergeByHand(PROTECTED_FILE_OF_PULL_REQUEST_11)]);
	const [question = "", ...more] = questionsToMergeByHand(github);
	assert.deepEqual(more, []);
	assert.ok(question.startsWith(`Please merge pull request [#1](https://github.com/${ALPHA}/pull/1) by hand.`));
	const path = PROTECTED_FILE_OF_PULL_REQUEST_11;
	assert.ok(question.includes(`[\`${path}\`](https://github.com/${ALPHA}/blob/${HEAD}/${path})`), question);
	assert.match(question, /only the owner can merge changes to these protected files/);
	assert.ok(question.includes(`<!-- limen-owner-needed -->\n\n${LINE_OF_11}`), question);
	assert.doesNotMatch(question, /limen-limit|limen-budget/);
	assert.deepEqual([needsOwner(), github.pullRequests[0]?.state, mergeCalls(github.calls)], [true, "open", []]);
	const whileItWaits = world.ticks[askedInTick + 1];
	assert.deepEqual(requestsOf(whileItWaits?.calls ?? []), IDLE_TICK_WITH_A_WAITING_PULL_REQUEST);
});

test("(k) the files of #12 with an approval on the head are merged by code, as before", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule: RULE_OF_DEMO });
	pull.files.push(...FILES_OF_PULL_REQUEST_12);
	approveOn(HEAD);
	stopAfter(3);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [MERGED]);
	assert.equal(github.issues.get(7)?.labels.includes("needs-owner"), false);
});

test("(l) while the files of #11 wait for the merge of the owner, needs-owner parks the issue: a conflict starts no run; after a person removes the label, a builder run starts for the conflict with no comment of a person; when the runs of the request are used up, here 3 with a retry at once, the owner is asked, and the comment to merge by hand stays one", async () => {
	const choices = { rule: RULE_OF_DEMO, ...THREE_RUNS_AND_NO_BACKOFF };
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, choices);
	pull.files.push(...FILES_OF_PULL_REQUEST_11);
	approveOn(HEAD);
	let conflictSince = 0;
	const linesWhileParked: string[][] = [];
	world.afterEachTick.push((tick) => {
		if (actionLines().length === 1 && conflictSince === 0) {
			pull.mergeableState = "dirty";
			conflictSince = tick.number;
		}
		if (conflictSince > 0 && tick.number === conflictSince + 3) {
			linesWhileParked.push(actionLines());
			aPersonRemovesNeedsOwner(github);
		}
	});
	stopAfter(12);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const died = (run: string) => new RegExp(`^${ALPHA}#7: ended ${run}: died, because the start failed: `);
	const [first, second = "", third = "", asked = "", ...more] = actionLines();
	assert.equal(first, askedToMergeByHand(PROTECTED_FILE_OF_PULL_REQUEST_11));
	assert.deepEqual(linesWhileParked, [[first]], "three ticks with a conflict under needs-owner start nothing");
	assert.match(second, died("alpha-7-builder-2"));
	assert.match(third, died("alpha-7-builder-3"));
	assert.match(
		asked,
		/asked the owner on #7: the newest request had 3 runs, and the pull request #1 still has a conflict with its base branch$/,
	);
	assert.deepEqual(more, []);
	assert.equal(questionsToMergeByHand(github).length, 1);
	const labelCalls = github.calls.flatMap(({ argv }) => {
		const at = argv.indexOf("needs-owner");
		return argv.includes("edit") && at > 0 ? [`${argv[at - 1]} needs-owner`] : [];
	});
	assert.deepEqual(labelCalls, ["--add-label needs-owner", "--add-label needs-owner"], "code never removes the label");
	assert.equal(github.issues.get(7)?.labels.includes("needs-owner"), true);
});

test("(m) after the owner merges the files of #11 by hand, code closes the issue as completed when GitHub left it open", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, {
		rule: RULE_OF_DEMO,
		closes: false,
	});
	pull.files.push(...FILES_OF_PULL_REQUEST_11);
	approveOn(HEAD);
	world.afterEachTick.push(() => {
		if (actionLines().length === 1 && pull.state === "open") {
			Object.assign(pull, { state: "closed", mergedHead: HEAD });
		}
	});
	stopAfter(7);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [
		askedToMergeByHand(PROTECTED_FILE_OF_PULL_REQUEST_11),
		`${ALPHA}#7: closed #7 as completed: its pull request #1 is merged, and the issue was still open`,
	]);
	assert.deepEqual([github.issues.get(7)?.state, github.issues.get(7)?.state_reason], ["closed", "completed"]);
});

test("(n) the files of #11 on an issue that is a sub-issue on GitHub: the issue gets needs-owner and one comment that mentions the person who asked on it, and its parent gets no comment and no label", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, { rule: RULE_OF_DEMO });
	pull.files.push(...FILES_OF_PULL_REQUEST_11);
	approveOn(HEAD);
	github.addIssue({ number: 40, title: "The parent on GitHub", created_at: minutesAgo(20) });
	Object.assign(github.issues.get(7) ?? {}, { parent: 40 });
	stopAfter(6);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [askedToMergeByHand(PROTECTED_FILE_OF_PULL_REQUEST_11)]);
	const [question = "", ...more] = questionsToMergeByHand(github);
	assert.deepEqual(more, []);
	assert.match(question, /^@octo: if you reply before the next run,/m);
	const writes = github.calls.flatMap(({ argv }) => {
		const label = argv.includes("edit") && argv.includes("needs-owner") ? ["label"] : [];
		return argv.includes("comment") && argv.includes("7") ? ["comment"] : label;
	});
	assert.deepEqual(writes, ["label", "comment"], "the label parks the issue first, as for each question");
	assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
	assert.deepEqual(github.issues.get(40)?.labels, []);
	assert.deepEqual(
		github.comments.filter((comment) => comment.issue === 40),
		[],
	);
});

test("(i) a pull request that changes a file that the field context does not list, also one named AGENTS.md in a folder, is merged by code", async () => {
	const rule = '{ "merge": "ready", "review": "never", "context": ["spec/vision.md"] }';
	const { world, github, pull, stopAfter, actionLines } = mergeWorld(api, { rule });
	pull.files.push("spec/contract.md", "docs/AGENTS.md");
	stopAfter(3);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [MERGED]);
	assert.equal(mergeCalls(github.calls).length, 1);
});

test("(g) on an approved pull request with a conflict, or with checks that failed, a builder run starts for that blocker with no comment of a person; when they die until the runs of the request are used up, here 3 with a retry at once, the owner is asked once with the count and the blocker", async () => {
	for (const [state, what] of [
		["dirty", "a conflict with its base branch"],
		["blocked", "checks that failed on its head commit"],
	] as const) {
		const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api, THREE_RUNS_AND_NO_BACKOFF);
		pull.computesTo = state;
		github.checks.set(HEAD, [{ status: "completed", conclusion: "failure" }]);
		approveOn(HEAD);
		stopAfter(6);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const died = (run: string) => new RegExp(`^${ALPHA}#7: ended ${run}: died, because the start failed: `);
		const reason = `the newest request had 3 runs, and the pull request #1 still has ${what}`;
		const [first = "", second = "", asked = "", ...more] = actionLines();
		assert.match(first, died("alpha-7-builder-2"));
		assert.match(second, died("alpha-7-builder-3"));
		assert.equal(asked, `${ALPHA}#7: asked the owner on #7: ${reason}`);
		assert.deepEqual(more, []);
		const startedInTick = world.ticks.findIndex((tick) => tick.calls.some(commentsOnAnIssue)) + 1;
		assert.equal(startedInTick, 2, "the first builder run starts in the second tick, when GitHub computed the state");
		assert.ok(github.issues.get(7)?.labels.includes("needs-owner"));
		const questions = github.comments.filter((comment) => comment.body.includes(`- Reason: ${reason}`));
		assert.equal(questions.length, 1);
		assert.deepEqual(mergeCalls(github.calls), []);
	}
});

test("a head that a builder run pushed before it died is not merged, also when GitHub reports it clean and the rule asks for no review: the next builder run starts for the head that no run ended ready on", async () => {
	const choices = { rule: '{ "merge": "ready" }', ...THREE_RUNS_AND_NO_BACKOFF };
	const { world, github, pull, pushTo, stopAfter, actionLines } = mergeWorld(api, choices);
	pull.computesTo = "dirty";
	stopAfter(8);
	world.afterEachTick.push(() => {
		if (actionLines().length === 1) {
			pushTo(OLDER);
			pull.mergeableState = "clean";
		}
	});
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const died = (run: string) => new RegExp(`^${ALPHA}#7: ended ${run}: died, because the start failed: `);
	const [first = "", second = "", asked = "", ...more] = actionLines();
	assert.match(first, died("alpha-7-builder-2"));
	assert.match(second, died("alpha-7-builder-3"));
	assert.match(
		asked,
		/asked the owner on #7: the newest request had 3 runs, and the pull request #1 still has a head commit that no run ended ready on/,
	);
	assert.deepEqual(more, []);
	assert.deepEqual(mergeCalls(github.calls), []);
	assert.equal(pull.mergedHead, undefined);
});

const endedFixRun = (attempt: number) => {
	const at = Date.parse(minutesAgo(5 - attempt));
	const run = `alpha-7-builder-${attempt}`;
	const mark = { run, role: "builder", machine: "studio", state: "ended", outcome: "ready" };
	const line = JSON.stringify({ ...mark, sawUpTo: at, lastSeen: at, endedAt: at });
	return `**Run ${run}** · builder · ended\n\n<!-- limen-run ${line} -->`;
};

test("checks that failed and then pass do not lift needs-owner: after the 8 runs of the request the owner is asked, and when GitHub reports the pull request clean later, the label stays, nothing merges, and each tick of the wait reads only the lists; the merge comes after a person removes the label", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api);
	pull.computesTo = "blocked";
	github.checks.set(HEAD, [{ status: "completed", conclusion: "failure" }]);
	approveOn(HEAD);
	for (const attempt of [2, 3, 4, 5, 6, 7, 8]) {
		github.addComment(7, endedFixRun(attempt), {
			user: { login: BUILDER.login, type: "Bot" },
			author_association: "NONE",
		});
	}
	const needsOwner = () => github.issues.get(7)?.labels.includes("needs-owner") === true;
	let askedInTick = 0;
	const mergesWhileParked: number[] = [];
	world.afterEachTick.push((tick) => {
		askedInTick ||= needsOwner() ? tick.number : 0;
		if (askedInTick > 0 && tick.number === askedInTick + 1) {
			github.checks.set(HEAD, [{ status: "completed", conclusion: "success" }]);
			pull.mergeableState = "clean";
		}
		if (askedInTick > 0 && tick.number === askedInTick + 4) {
			mergesWhileParked.push(mergeCalls(github.calls).length, needsOwner() ? 1 : 0);
			aPersonRemovesNeedsOwner(github);
		}
	});
	stopAfter(12);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.deepEqual(actionLines(), [
		`${ALPHA}#7: asked the owner on #7: the newest request had 8 runs, and the pull request #1 still has checks that failed on its head commit`,
		MERGED,
	]);
	assert.deepEqual(mergesWhileParked, [0, 1], "three ticks of a clean pull request under needs-owner merge nothing");
	const whileItWaits = world.ticks[askedInTick + 2];
	assert.deepEqual(requestsOf(whileItWaits?.calls ?? []), IDLE_TICK_WITH_A_WAITING_PULL_REQUEST);
	assert.equal(github.comments.filter((comment) => comment.user?.type === "User").length, 0, "no comment of a person");
	assert.equal(mergeCalls(github.calls).length, 1);
});

test("a temporary check read error retries on the same revision and merges only after a pass", async () => {
	const { world, github, pull, approveOn, stopAfter } = mergeWorld(api);
	pull.computesTo = "clean";
	github.checks.set(HEAD, [{ status: "completed", conclusion: "success" }]);
	let reads = 0;
	github.failWhen = (argv) =>
		argv.some((part) => part.includes("/check-runs")) && ++reads === 1 ? "temporary error (HTTP 503)" : undefined;
	approveOn(HEAD);
	stopAfter(12);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const ticks = world.ticks.filter((tick) => tick.calls.some(({ argv }) => argv.join().includes("/check-runs")));
	assert.ok((ticks[1]?.number ?? 0) > (ticks[0]?.number ?? 0) + 1);
	assert.equal(mergeCalls(github.calls).length, 1);
	assert.equal(github.pullRequests[0]?.mergedHead, HEAD);
});

test("an unreadable verdict waits with backoff and never authorizes a merge", async () => {
	const { world, github, pull, approveOn, stopAfter, actionLines } = mergeWorld(api);
	pull.computesTo = "blocked";
	github.failWhen = (argv) =>
		argv.some((part) => part.includes("/check-runs")) ? "Resource not accessible by integration (HTTP 403)" : undefined;
	approveOn(HEAD);
	stopAfter(12);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.match(actionLines()[0] ?? "", /Resource not accessible by integration/);
	const checkReads = github.calls.filter((call) => call.argv.some((part) => part.includes("/check-runs")));
	assert.ok(checkReads.length > 1 && checkReads.length < 6);
	assert.deepEqual([mergeCalls(github.calls), github.issues.get(7)?.labels], [[], ["run:mac"]]);
});

test("(k) a merge call that GitHub refuses for a clean pull request is not made again in each tick: the watch waits 1 minute, then 3, with the poll as its only request and no read of the pull request; a new head is tried at once and starts the wait at 1 minute again, and the merge that works ends it", async () => {
	const { world, github, pushTo, approveOn, stopAfter, actionLines } = mergeWorld(api);
	const REFUSED = "Merge commits are not allowed on this repository (HTTP 405)";
	github.failWhen = (argv) => (argv.includes("PUT") ? REFUSED : undefined);
	approveOn(HEAD);
	world.afterEachTick.push((tick) => {
		if (tick.number === 8) {
			pushTo(OLDER);
			approveOn(OLDER);
		}
		if (tick.number === 13) {
			github.failWhen = () => undefined;
		}
	});
	stopAfter(15);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	const shaOf = (call: Call) => call.argv.find((part) => part.startsWith("sha="));
	const triesOfEachTick = world.ticks.flatMap((tick) =>
		mergeCalls(tick.calls).map((call) => [tick.number, shaOf(call)]),
	);
	assert.deepEqual(triesOfEachTick, [
		[2, `sha=${HEAD}`],
		[6, `sha=${HEAD}`],
		[10, `sha=${OLDER}`],
		[14, `sha=${OLDER}`],
	]);
	const ticksOfAWait = [3, 4, 5, 7, 8, 11, 12, 13];
	for (const number of ticksOfAWait) {
		const requests = requestsOf(world.ticks[number - 1]?.calls ?? []);
		assert.deepEqual(requests, IDLE_TICK_WITH_A_WAITING_PULL_REQUEST, `tick ${number} of a wait`);
	}
	const tryAfterTheWait = requestsOf(world.ticks[5]?.calls ?? []);
	assert.deepEqual(tryAfterTheWait, [
		...IDLE_TICK_WITH_A_WAITING_PULL_REQUEST,
		PULL,
		PULL,
		`${R}/issues/7`,
		...CHECKS_OF_THE_HEAD,
		`${R}/git/ref/heads/run/7`,
		`${R}/pulls/1/merge`,
		PULL,
	]);
	const failed = (head: string, tries: string, wait: string) =>
		`${ALPHA}#7: the merge of #1 at ${head} failed, ${tries}: ${REFUSED}; code tries again after ${wait}, or when the head changes`;
	assert.deepEqual(actionLines(), [
		failed("1111111", "1 try", "1 minute"),
		failed("1111111", "2 tries in a row", "3 minutes"),
		failed("0000000", "1 try", "1 minute"),
		`${ALPHA}#7: merged the pull request #1 at 0000000 by squash, and deleted its branch`,
	]);
	assert.equal(github.pullRequests[0]?.mergedHead, OLDER);
});
