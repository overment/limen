import assert from "node:assert/strict";
import { test } from "node:test";
import type { Call } from "../host/exec.ts";
import { BUILDER } from "./app-command-world.ts";
import { apiPathOf, type FakeEvent, type FakeUser, pollOf, requestsOf } from "./fake-gh.ts";
import { type FakeCheck, reviewOn } from "./fake-gh-pulls.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { HEAD, mergeWorld, OLDER } from "./merge-world.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, minutesAgo } from "./watch-world.ts";

const R = `repos/${ALPHA}`;
const ALWAYS = '{ "review": "always", "merge": "approved" }';
const OCTO: FakeUser = { login: "octo", type: "User" };
const MAYA: FakeUser = { login: "maya", type: "User" };
const BUILDER_APP: FakeUser = { login: BUILDER.login, type: "Bot" };
const GREEN: FakeCheck = { name: "check", status: "completed", conclusion: "success" };
const SKIPPED: FakeCheck = { name: "docs", status: "completed", conclusion: "skipped" };
const NEUTRAL: FakeCheck = { name: "lint", status: "completed", conclusion: "neutral" };
const GREEN_STATUS = { state: "success", statuses: [{ context: "coverage", state: "success" }] };
const RED: FakeCheck = { name: "check", status: "completed", conclusion: "failure" };
const RUNNING: FakeCheck = { name: "check", status: "in_progress", conclusion: null };
const CHECKS_OF_THE_HEAD = [`${R}/commits/${HEAD}/check-runs?per_page=100`, `${R}/commits/${HEAD}/status?per_page=100`];
const EVENTS = `${R}/issues/7/events?per_page=100`;
const FAST_MERGE = `${ALPHA}#7: merged the pull request #1 at 1111111 by squash, as a fast track with no review: octo added the label fast to the issue #7, and deleted its branch`;
const READS_OF_THE_PULL_REQUEST_UNTIL_THE_HOST_READS_IT_TO_MERGE = 4;
const mergeCalls = (calls: readonly Call[]) => calls.filter((call) => call.argv.includes("PUT"));

const api = await fakeGitHubOfThisFile();

type World = ReturnType<typeof mergeWorld>;
type Label = { readonly by?: FakeUser; readonly at?: string; readonly throughAnApp?: boolean };

function addFast({ github }: World, { by = OCTO, at = minutesAgo(3), throughAnApp = false }: Label = {}): void {
	const issue = github.issues.get(7);
	const through = throughAnApp ? { performed_via_github_app: { slug: "some-app" } } : {};
	const event: FakeEvent = { event: "labeled", label: { name: "fast" }, created_at: at, actor: by, ...through };
	issue?.events.push(event);
	issue?.labels.push("fast");
}

function beforeTheHostReadsThePullRequestToMerge({ github }: World, change: () => void): void {
	const before = github.failWhen;
	let reads = 0;
	github.failWhen = (argv) => {
		reads += apiPathOf(argv) === `${R}/pulls/1` ? 1 : 0;
		if (reads === READS_OF_THE_PULL_REQUEST_UNTIL_THE_HOST_READS_IT_TO_MERGE) {
			reads += 1;
			change();
		}
		return before(argv);
	};
}

const worldWithNoReviewerApp = (rule = ALWAYS, choices: { readonly outcomeOfTheBuilderRun?: string } = {}) =>
	mergeWorld(api, { rule, reviewer: false, ...choices });

test("review always and merge approved: a pull request whose issue a person with write access marked fast merges after its check passed, with no approval, and the line of the watch says that it was a fast track and names the person; the read costs the events of the issue and one permission, and the merge reads the events once more", async () => {
	const fast = worldWithNoReviewerApp();
	addFast(fast);
	fast.github.checks.set(HEAD, [GREEN]);
	fast.stopAfter(3);
	assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
	assert.deepEqual(fast.actionLines(), [FAST_MERGE]);
	assert.equal(fast.github.pullRequests[0]?.mergedHead, HEAD);
	assert.equal(fast.github.issues.get(7)?.state, "closed");
	const [first = [], second, third = []] = fast.world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual(
		first.filter((path) => path?.includes("/events") || path?.includes("/permission")),
		[EVENTS, `${R}/collaborators/octo/permission`],
	);
	assert.deepEqual(second, [pollOf(ALPHA), `${R}/pulls/1`, ...CHECKS_OF_THE_HEAD]);
	assert.deepEqual(third.slice(5, 11), [
		`${R}/pulls/1`,
		`${R}/issues/7`,
		EVENTS,
		`${R}/collaborators/octo/permission`,
		...CHECKS_OF_THE_HEAD,
	]);
	assert.deepEqual(third.slice(-3), [`${R}/pulls/1/merge`, `${R}/git/ref/heads/run/7`, `${R}/git/refs/heads/run/7`]);
});

test("a clean draft on the fast track asks no question about missing checks and never updates its branch", async () => {
	const fast = worldWithNoReviewerApp();
	addFast(fast);
	fast.pull.draft = true;
	fast.pull.mergeableState = "clean";
	fast.world.afterEachTick.push(({ number }) => {
		if (number === 2) {
			fast.pull.mergeableState = "behind";
		}
	});
	fast.stopAfter(4);
	assert.equal(await fast.world.watch(), 0);
	assert.deepEqual(fast.actionLines(), []);
	assert.deepEqual(mergeCalls(fast.world.calls), []);
	assert.ok(!fast.github.issues.get(7)?.labels.includes("needs-owner"));
});

test("the label fast cannot merge a stale head with green checks; the new head waits for its own checks", async () => {
	const fast = worldWithNoReviewerApp();
	addFast(fast);
	fast.pull.reportedHead = OLDER;
	fast.pull.mergeableState = "clean";
	fast.github.checks.set(OLDER, [GREEN]);
	fast.github.checks.set(HEAD, [RUNNING]);
	fast.world.afterEachTick.push(({ number }) => {
		if (number === 3) {
			delete fast.pull.reportedHead;
		}
		if (number === 5) {
			fast.github.checks.set(HEAD, [GREEN]);
		}
	});
	fast.stopAfter(7);
	assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
	const merged = fast.world.ticks.filter((tick) => mergeCalls(tick.calls).length > 0);
	assert.deepEqual(
		merged.map((tick) => tick.number),
		[7],
	);
	assert.equal(fast.pull.mergedHead, HEAD);
	assert.equal(fast.actionLines().at(-1), FAST_MERGE);
});

test("the branch moves after the poll: no question about missing checks on the old fast head, then the new head merges", async () => {
	const fast = worldWithNoReviewerApp();
	addFast(fast);
	const { world, github, pull, pushTo } = fast;
	pushTo(OLDER);
	pull.reportedHead = OLDER;
	pull.polledTip = OLDER;
	github.checks.set(HEAD, [GREEN]);
	world.afterEachTick.push(({ number }) => {
		if (number === 1) {
			github.failWhen = (argv) => {
				if (argv.includes(`${R}/pulls/1`)) {
					pushTo(HEAD);
				}
				return undefined;
			};
		}
		if (number === 4) {
			github.failWhen = () => undefined;
			delete pull.reportedHead;
			delete pull.polledTip;
		}
	});
	fast.stopAfter(7);
	assert.equal(await world.watch(), 0, world.lines.join("\n"));
	assert.equal(github.issues.get(7)?.labels.includes("needs-owner"), false, fast.actionLines().join("\n"));
	assert.equal(github.comments.length, 1, "only the original run mark");
	assert.equal(requestsOf(world.ticks[1]?.calls ?? []).at(-1), `${R}/git/ref/heads/run/7`);
	assert.deepEqual(fast.actionLines(), [
		`${ALPHA}#7: pull request #1 reports ${OLDER}, but run/7 points to ${HEAD}; waiting for the heads to match`,
		FAST_MERGE,
	]);
	assert.ok(requestsOf(world.ticks[5]?.calls ?? []).includes(`${R}/commits/${HEAD}/check-runs?per_page=100`));
	assert.equal(pull.mergedHead, HEAD);
});

test("the same pull request with no label waits, and so does one whose label is only on the pull request: the label counts on the issue", async () => {
	for (const onThePullRequest of [false, true]) {
		const plain = worldWithNoReviewerApp();
		plain.github.checks.set(HEAD, [GREEN]);
		if (onThePullRequest) {
			plain.pull.labels.push("fast");
		}
		plain.stopAfter(4);
		assert.equal(await plain.world.watch(), 0, plain.world.lines.join("\n"));
		assert.deepEqual([plain.actionLines(), mergeCalls(plain.github.calls)], [[], []]);
		assert.deepEqual(
			requestsOf(plain.github.calls).filter((path) => path?.includes("/events")),
			[],
		);
	}
});

test("a label that an App added, that a person added through an App, or that a person with no write access added does not count: no merge, and one line of the watch says why; the newest labeled event decides when the label was removed and added again", async () => {
	const notCounted: [Label[], string][] = [
		[[{ by: BUILDER_APP }], `${BUILDER.login} added it as an App or through an App, and only a person may`],
		[[{ throughAnApp: true }], "octo added it as an App or through an App, and only a person may"],
		[[{ by: MAYA }], "maya added it and has no write access"],
		[[{ at: minutesAgo(4) }, { by: MAYA, at: minutesAgo(2) }], "maya added it and has no write access"],
	];
	for (const [labels, why] of notCounted) {
		const world = worldWithNoReviewerApp();
		for (const label of labels) {
			addFast(world, label);
		}
		world.github.checks.set(HEAD, [GREEN]);
		world.stopAfter(4);
		assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
		assert.deepEqual(mergeCalls(world.github.calls), [], why);
		assert.deepEqual(
			world.world.lines.filter((line) => line.includes("the label fast")),
			[`${ALPHA}#7: the label fast does not count: ${why}`],
		);
	}
	const addedAgain = worldWithNoReviewerApp();
	addFast(addedAgain, { by: MAYA, at: minutesAgo(4) });
	addFast(addedAgain, { at: minutesAgo(2) });
	addedAgain.github.checks.set(HEAD, [GREEN]);
	addedAgain.stopAfter(3);
	assert.equal(await addedAgain.world.watch(), 0, addedAgain.world.lines.join("\n"));
	assert.deepEqual(addedAgain.actionLines(), [FAST_MERGE]);
});

function casesWhereTheLabelHasNoEffect() {
	const withContext = '{ "review": "always", "merge": "approved", "context": ["docs/rules.md"] }';
	const NO_EFFECT = `${ALPHA}#7: the label fast that octo added has no effect: `;
	const changesTheProjectText = "the pull request #1 changes the project text";
	type Case = [string, string, (world: World) => void, RegExp | undefined, string?];
	const cases: Case[] = [
		[
			"merge: owner",
			'{ "review": "always", "merge": "owner" }',
			() => undefined,
			undefined,
			"the rule of the repository has merge: owner",
		],
		[
			"the rule file",
			ALWAYS,
			({ pull }) => pull.files.push("src/a.ts", ".github/limen.json"),
			undefined,
			"the pull request #1 changes the rule file",
		],
		["AGENTS.md", ALWAYS, ({ pull }) => pull.files.push("AGENTS.md"), undefined, changesTheProjectText],
		[
			"a file of context",
			withContext,
			({ pull }) => pull.files.push("docs/rules.md"),
			undefined,
			changesTheProjectText,
		],
		[
			"a failed check",
			ALWAYS,
			({ pull, github }) => {
				pull.computesTo = "blocked";
				github.checks.set(HEAD, [RED]);
			},
			/alpha-7-builder-2/,
		],
		[
			"a pending check",
			ALWAYS,
			({ pull, github }) => {
				pull.computesTo = "blocked";
				github.checks.set(HEAD, [RUNNING]);
			},
			undefined,
		],
		[
			"no check at all",
			ALWAYS,
			({ github }) => github.checks.delete(HEAD),
			/^octo\/alpha#7: asked the owner on #7: no check succeeded on commit 1111111, the head of the pull request #1: the label fast that octo added requires a successful check run or commit status/,
		],
		["a conflict", ALWAYS, ({ pull }) => Object.assign(pull, { computesTo: "dirty" }), /alpha-7-builder-2/],
		[
			"a pending request for changes",
			ALWAYS,
			({ github }) => {
				github.permissions.set("maya", "write");
				reviewOn(github, 1, { user: MAYA, state: "CHANGES_REQUESTED", commit_id: HEAD });
			},
			/alpha-7-builder-2/,
			"a review asked for changes on the pull request #1",
		],
	];
	return { cases, NO_EFFECT };
}

test("a table of the cases where the label of a person with write access has no effect on the merge: merge owner, a change to the rule file, to AGENTS.md or to a file of context, a failed check, a pending check, no check at all, a conflict, and a pending request for changes", async () => {
	const { cases, NO_EFFECT } = casesWhereTheLabelHasNoEffect();
	for (const [name, rule, arrange, firstLine, whyNoEffect] of cases) {
		const world = worldWithNoReviewerApp(rule);
		addFast(world);
		world.github.checks.set(HEAD, [GREEN]);
		arrange(world);
		world.stopAfter(5);
		assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
		assert.deepEqual(mergeCalls(world.github.calls), [], name);
		assert.equal(world.pull.mergedHead, undefined, name);
		const saysNoEffect = (line: string) => line.startsWith(NO_EFFECT);
		assert.deepEqual(world.world.lines.filter(saysNoEffect), whyNoEffect ? [`${NO_EFFECT}${whyNoEffect}`] : [], name);
		const [first, ...more] = world.actionLines().filter((line) => !saysNoEffect(line));
		if (firstLine === undefined) {
			assert.deepEqual([first, more], [undefined, []], name);
		} else {
			assert.match(first ?? "", firstLine, name);
		}
		const questions = world.github.comments.filter((comment) => comment.body.includes("No check succeeded on commit"));
		assert.equal(questions.length, name === "no check at all" ? 1 : 0, `${name}: one comment asks the owner`);
		for (const { body } of questions) {
			assert.ok(body.includes(`[\`1111111\`](https://github.com/${ALPHA}/commit/${HEAD})`), body);
		}
	}
});

test("the checks of a fast head are read first in the tick after the watch first saw that head: a check that appears after the first tick gives the merge, and the owner is not asked about a head with no check in the tick that first sees it", async () => {
	const late = worldWithNoReviewerApp();
	addFast(late);
	late.pull.mergeableState = "clean";
	const FIRST_TICK = 1;
	late.world.afterEachTick.push((tick) => {
		if (tick.number !== FIRST_TICK) {
			return;
		}
		assert.deepEqual(late.actionLines(), [], "the first tick neither merges nor asks");
		assert.deepEqual(
			requestsOf(tick.calls).filter((path) => path?.includes(`/commits/${HEAD}/`)),
			[],
			"the first tick reads no check of the head",
		);
		late.github.checks.set(HEAD, [GREEN]);
	});
	late.stopAfter(3);
	assert.equal(await late.world.watch(), 0, late.world.lines.join("\n"));
	assert.deepEqual(late.actionLines(), [FAST_MERGE]);
	assert.equal(late.github.issues.get(7)?.labels.includes("needs-owner"), false);
});

const HOLD_QUESTION = `${ALPHA}#7: asked the owner on #7: GitHub holds the pull request #1: it reports blocked or unstable, not clean, and each check of its head, commit 1111111, passed, so the checks do not explain it (a rule of the branch can ask for a review, or for a check that did not run); code does not merge it by the label fast that octo added, and no review of it starts while the label counts`;
const TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD = 3;

test("a fast pull request that GitHub keeps blocked after its check passed, as under a branch rule that asks for a review, does not wait in silence: the owner is asked with one comment, nothing merges, and no reviewer run starts though a reviewer App works", async () => {
	const held = mergeWorld(api, { rule: ALWAYS });
	addFast(held);
	held.pull.computesTo = "blocked";
	held.github.checks.set(HEAD, [GREEN]);
	held.world.afterEachTick.push((tick) => {
		if (tick.number === TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD) {
			assert.deepEqual(held.actionLines(), [], "one tick with passed checks under a hold asks nobody yet");
		}
	});
	held.stopAfter(8);
	assert.equal(await held.world.watch(), 0, held.world.lines.join("\n"));
	assert.deepEqual(held.actionLines(), [HOLD_QUESTION]);
	assert.deepEqual(mergeCalls(held.github.calls), []);
	const questions = held.github.comments.filter((comment) => comment.body.includes("GitHub blocked pull request"));
	assert.equal(questions.length, 1);
	assert.ok(questions[0]?.body.includes(`[\`1111111\`](https://github.com/${ALPHA}/commit/${HEAD})`));
	assert.equal(held.github.issues.get(7)?.labels.includes("needs-owner"), true);
});

test("a fast pull request that GitHub still reports blocked in the one tick after its check passed, and clean in the next, merges: the owner is asked only when the hold stays for two ticks in a row", async () => {
	const late = worldWithNoReviewerApp();
	addFast(late);
	late.pull.computesTo = "blocked";
	late.github.checks.set(HEAD, [GREEN]);
	late.world.afterEachTick.push((tick) => {
		if (tick.number === TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD) {
			late.pull.mergeableState = "clean";
		}
	});
	late.stopAfter(TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD + 2);
	assert.equal(await late.world.watch(), 0, late.world.lines.join("\n"));
	assert.deepEqual(late.actionLines(), [FAST_MERGE]);
	assert.equal(late.github.issues.get(7)?.labels.includes("needs-owner"), false);
});

test("a change of a held pull request that leaves its head, as a new label on it, does not start the two ticks again: the tick that reads the pull request anew reads the checks of its head and asks the question", async () => {
	const TICK_THAT_READS_THE_PULL_REQUEST_ANEW = TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD + 1;
	const held = worldWithNoReviewerApp();
	addFast(held);
	held.pull.computesTo = "blocked";
	held.github.checks.set(HEAD, [GREEN]);
	held.world.afterEachTick.push((tick) => {
		if (tick.number === TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD) {
			held.pull.labels.push("docs");
		}
		if (tick.number === TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD) {
			assert.deepEqual(held.actionLines(), [], "one tick with passed checks under a hold asks nobody yet");
		}
	});
	held.stopAfter(TICK_THAT_READS_THE_PULL_REQUEST_ANEW);
	assert.equal(await held.world.watch(), 0, held.world.lines.join("\n"));
	assert.deepEqual(held.actionLines(), [HOLD_QUESTION]);
});

test("under a hold of GitHub the checks of a fast head are read in each tick: a check that fails after the first read starts a fix run, and a head that still has no check gets the question of no check", async () => {
	const TICK_THAT_FIRST_READS_THE_CHECKS = 2;
	const red = worldWithNoReviewerApp();
	addFast(red);
	red.pull.computesTo = "blocked";
	red.github.checks.delete(HEAD);
	red.world.afterEachTick.push((tick) => {
		if (tick.number === TICK_THAT_FIRST_READS_THE_CHECKS) {
			red.github.checks.set(HEAD, [RED]);
		}
	});
	red.stopAfter(5);
	assert.equal(await red.world.watch(), 0, red.world.lines.join("\n"));
	assert.match(red.actionLines()[0] ?? "", /alpha-7-builder-2/);
	assert.deepEqual(mergeCalls(red.github.calls), []);
	const none = worldWithNoReviewerApp();
	addFast(none);
	none.pull.computesTo = "blocked";
	none.github.checks.delete(HEAD);
	none.stopAfter(5);
	assert.equal(await none.world.watch(), 0, none.world.lines.join("\n"));
	assert.equal(none.actionLines().length, 1);
	assert.match(none.actionLines()[0] ?? "", /asked the owner on #7: no check succeeded on commit 1111111/);
});

test("the label stop comes before the label fast: an issue with both merges nothing, and the watch asks for no permission of the person who added fast; the tick after stop goes merges it", async () => {
	const both = worldWithNoReviewerApp();
	addFast(both);
	both.github.checks.set(HEAD, [GREEN]);
	const issue = both.github.issues.get(7);
	issue?.events.push({ event: "labeled", label: { name: "stop" }, created_at: minutesAgo(1), actor: OCTO });
	issue?.labels.push("stop");
	const TICKS_UNDER_THE_STOP = 3;
	both.world.afterEachTick.push((tick) => {
		if (tick.number !== TICKS_UNDER_THE_STOP || !issue) {
			return;
		}
		assert.deepEqual(mergeCalls(both.github.calls), [], "nothing merges under the label stop");
		assert.deepEqual(
			requestsOf(both.github.calls).filter((path) => path?.includes("/permission")),
			[],
		);
		issue.labels = issue.labels.filter((label) => label !== "stop");
		issue.updated_at = new Date(both.world.parts.now()).toISOString();
	});
	both.stopAfter(TICKS_UNDER_THE_STOP + 3);
	assert.equal(await both.world.watch(), 0, both.world.lines.join("\n"));
	assert.deepEqual(
		both.actionLines().filter((line) => line.includes("merged the pull request")),
		[FAST_MERGE],
	);
});

test("a label that leaves the issue between the decision and the merge call stops the merge: the host reads the issue and the label event again just before it", async () => {
	const fast = worldWithNoReviewerApp();
	addFast(fast);
	fast.github.checks.set(HEAD, [GREEN]);
	const issue = fast.github.issues.get(7);
	beforeTheHostReadsThePullRequestToMerge(fast, () => {
		if (issue) {
			issue.labels = issue.labels.filter((label) => label !== "fast");
		}
	});
	fast.stopAfter(3);
	assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(fast.github.calls), []);
	assert.deepEqual(fast.actionLines(), [
		`${ALPHA}#7: the label fast left the issue #7 after the decision, so its pull request is not merged with no review; the next tick decides again`,
	]);
});

test("a label that was added again between the decision and the merge call stops the merge, though the issue still has it: when an App added it, it does not count any more, and when another person with write access added it, the decision named the wrong person", async () => {
	const addedAgain: [FakeUser, string][] = [
		[
			BUILDER_APP,
			`the label fast of the issue #7 does not count any more: ${BUILDER.login} added it as an App or through an App, and only a person may`,
		],
		[MAYA, "maya added the label fast to the issue #7 again after the decision"],
	];
	for (const [by, why] of addedAgain) {
		const fast = worldWithNoReviewerApp();
		addFast(fast);
		fast.github.permissions.set("maya", "write");
		fast.github.checks.set(HEAD, [GREEN]);
		const issue = fast.github.issues.get(7);
		beforeTheHostReadsThePullRequestToMerge(fast, () => {
			const at = new Date(fast.world.parts.now()).toISOString();
			issue?.events.push({ event: "labeled", label: { name: "fast" }, created_at: at, actor: by });
		});
		fast.stopAfter(3);
		assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
		assert.deepEqual(mergeCalls(fast.github.calls), [], why);
		assert.equal(issue?.labels.includes("fast"), true);
		assert.deepEqual(fast.actionLines(), [
			`${ALPHA}#7: ${why}, so its pull request is not merged with no review; the next tick decides again`,
		]);
	}
});

test(
	"with a reviewer App that works, review always and merge approved: the pull request of an issue that a person marked fast merges after its check passed with no reviewer run, and the same issue with no label gets its reviewer run before the merge",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		for (const labels of [["run:mac", "fast"], ["run:mac"]]) {
			const review = reviewWorld(api, "Fake reviewer: approve", { labels, rule: ALWAYS });
			review.stopWhen(review.endedOrAsked);
			review.world.afterEachTick.push(() => {
				const head = review.headOfTheBranch();
				if (head && review.github.pullRequests.length > 0) {
					review.github.checks.set(head, [GREEN]);
				}
			});
			try {
				assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
				const fast = labels.includes("fast");
				const marks = fast ? ["alpha-7-builder-1 ready"] : ["alpha-7-builder-1 ready", "alpha-7-reviewer-2 approve"];
				assert.deepEqual(review.marks(), marks);
				assert.equal(review.reviewsByTheReviewer().length, fast ? 0 : 1);
				assert.equal(review.issue()?.state, "closed", review.world.lines.join("\n"));
				assert.notEqual(review.github.pullRequests[0]?.mergedHead, undefined);
				const merged = review.actionLines().filter((line) => line.includes("merged the pull request"));
				assert.equal(merged.length, 1);
				assert.equal(
					merged[0]?.includes(`as a fast track with no review: octo added the label fast to the issue #${ISSUE}`),
					fast,
					merged[0],
				);
			} finally {
				review.stopTheEngines();
			}
		}
	},
);

const READY_FAST = { outcomeOfTheBuilderRun: "ready-fast" } as const;
const READY_FAST_MERGE = `${ALPHA}#7: merged the pull request #1 at 1111111 by squash, as a fast track with no review: the builder run alpha-7-builder-1 ended ready-fast, and deleted its branch`;
const NO_EFFECT_OF_READY_FAST = `${ALPHA}#7: the outcome ready-fast of the builder run alpha-7-builder-1 has no effect: `;
const readsOfTheChecks = (calls: readonly Call[]) =>
	requestsOf(calls).filter((path) => path?.includes(`/commits/${HEAD}/`));
const hasNeedsOwner = ({ github }: World) => github.issues.get(7)?.labels.includes("needs-owner");

test("review always and merge approved: a pull request whose builder run ended ready-fast merges after its check passed, with no label, no approval and no reviewer run though a reviewer App works; the line names the run, and the merge reads no event and no permission", async () => {
	const fast = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	fast.github.checks.set(HEAD, [GREEN]);
	fast.stopAfter(3);
	assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
	assert.deepEqual(fast.actionLines(), [READY_FAST_MERGE]);
	assert.equal(fast.github.pullRequests[0]?.mergedHead, HEAD);
	assert.equal(fast.github.issues.get(7)?.state, "closed");
	assert.deepEqual(
		requestsOf(fast.github.calls).filter((path) => path?.includes("/events") || path?.includes("/permission")),
		[],
	);
	const [, second, third = []] = fast.world.ticks.map((tick) => requestsOf(tick.calls));
	assert.deepEqual(second, [pollOf(ALPHA), `${R}/pulls/1`, ...CHECKS_OF_THE_HEAD]);
	assert.deepEqual(third.slice(5, 9), [`${R}/pulls/1`, `${R}/issues/7`, ...CHECKS_OF_THE_HEAD]);
	assert.deepEqual(third.slice(-3), [`${R}/pulls/1/merge`, `${R}/git/ref/heads/run/7`, `${R}/git/refs/heads/run/7`]);
});

test("only skipped and neutral checks send ready-fast to review and ask the owner once for the fast label", async () => {
	const run = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	run.github.checks.set(HEAD, [SKIPPED, NEUTRAL]);
	run.stopAfter(2);
	assert.equal(await run.world.watch(), 0, run.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(run.github.calls), []);
	assert.match(run.actionLines().join("\n"), /alpha-7-reviewer-2/);
	assert.equal(hasNeedsOwner(run), false);

	const label = mergeWorld(api, { rule: ALWAYS });
	addFast(label);
	label.github.checks.set(HEAD, [SKIPPED, NEUTRAL]);
	label.stopAfter(5);
	assert.equal(await label.world.watch(), 0, label.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(label.github.calls), []);
	assert.equal(hasNeedsOwner(label), true);
	const questions = label.github.comments.filter((comment) => comment.body.includes("No check succeeded"));
	assert.equal(questions.length, 1);
	assert.equal(label.actionLines().length, 1);
	assert.match(label.actionLines()[0] ?? "", /asked the owner on #7: no check succeeded on commit 1111111/);
});

test("an approval still merges a head with only skipped and neutral checks, without a fast track", async () => {
	const approved = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	approved.approveOn(HEAD);
	approved.github.checks.set(HEAD, [SKIPPED, NEUTRAL]);
	approved.stopAfter(3);
	assert.equal(await approved.world.watch(), 0, approved.world.lines.join("\n"));
	assert.equal(approved.pull.mergedHead, HEAD);
	assert.deepEqual(readsOfTheChecks(approved.github.calls), [...CHECKS_OF_THE_HEAD, ...CHECKS_OF_THE_HEAD]);
	assert.doesNotMatch(approved.actionLines().join("\n"), /fast track/);
});

test("a successful status alone and a success alongside a skip each allow a fast merge", async () => {
	const label = worldWithNoReviewerApp();
	addFast(label);
	label.github.combinedStatuses.set(HEAD, GREEN_STATUS);
	label.stopAfter(3);
	assert.equal(await label.world.watch(), 0, label.world.lines.join("\n"));
	assert.deepEqual(label.actionLines(), [FAST_MERGE]);

	const run = worldWithNoReviewerApp(ALWAYS, READY_FAST);
	run.github.checks.set(HEAD, [GREEN, SKIPPED]);
	run.stopAfter(3);
	assert.equal(await run.world.watch(), 0, run.world.lines.join("\n"));
	assert.deepEqual(run.actionLines(), [READY_FAST_MERGE]);
});

test("success on an older head cannot skip review after a push between the decision and the merge", async () => {
	const run = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	run.pushTo(OLDER);
	run.github.checks.set(OLDER, [GREEN]);
	run.github.checks.set(HEAD, [NEUTRAL]);
	beforeTheHostReadsThePullRequestToMerge(run, () => run.pushTo(HEAD));
	run.stopAfter(5);
	assert.equal(await run.world.watch(), 0, run.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(run.github.calls), []);
	assert.match(run.actionLines().join("\n"), /moved from 0000000 to 1111111/);
	assert.match(run.actionLines().join("\n"), /alpha-7-reviewer-2/);
});

test("a push during the final check read stops a fast merge even if the pull request still reports the old head", async () => {
	const fast = worldWithNoReviewerApp();
	addFast(fast);
	fast.pushTo(OLDER);
	fast.pull.reportedHead = OLDER;
	fast.github.checks.set(OLDER, [GREEN]);
	beforeTheHostReadsThePullRequestToMerge(fast, () => {
		fast.github.failWhen = (argv) => {
			if (apiPathOf(argv) === `${R}/commits/${OLDER}/status?per_page=100`) {
				fast.pushTo(HEAD);
			}
			return undefined;
		};
	});
	fast.stopAfter(3);
	assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(fast.github.calls), []);
	assert.deepEqual(fast.github.deletedBranches, []);
	assert.deepEqual(fast.actionLines(), [
		`${ALPHA}#7: pull request #1 reports ${OLDER}, but run/7 points to ${HEAD}; waiting for the heads to match`,
	]);
});

test("neither shortcut calls merge when the success disappears or a blocker appears at the final read", async () => {
	for (const checks of [[], [SKIPPED], [NEUTRAL], [GREEN, RUNNING], [GREEN, RED]]) {
		for (const source of ["label", "run"]) {
			const fast = worldWithNoReviewerApp(ALWAYS, source === "run" ? READY_FAST : {});
			if (source === "label") {
				addFast(fast);
				fast.github.combinedStatuses.set(HEAD, GREEN_STATUS);
			} else {
				fast.github.checks.set(HEAD, [GREEN]);
			}
			beforeTheHostReadsThePullRequestToMerge(fast, () => {
				fast.github.combinedStatuses.delete(HEAD);
				fast.github.checks.set(HEAD, checks);
			});
			fast.stopAfter(3);
			assert.equal(await fast.world.watch(), 0, fast.world.lines.join("\n"));
			assert.deepEqual(mergeCalls(fast.github.calls), [], source);
			assert.equal(readsOfTheChecks(fast.github.calls).length, 6, source);
			assert.match(fast.actionLines().join("\n"), /the next tick decides again/);
		}
	}
});

test("a failed status read just before a fast merge stops the call even after a successful check run", async () => {
	const run = worldWithNoReviewerApp(ALWAYS, READY_FAST);
	run.github.checks.set(HEAD, [GREEN]);
	beforeTheHostReadsThePullRequestToMerge(run, () => {
		run.github.failWhen = (argv) => (apiPathOf(argv) === CHECKS_OF_THE_HEAD[1] ? "status unavailable" : undefined);
	});
	run.stopAfter(3);
	assert.equal(await run.world.watch(), 0, run.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(run.github.calls), []);
	assert.match(run.world.lines.join("\n"), /landing deferred: .*status unavailable/);
});

test("a ready-fast pull request waits while its check runs, and a check that fails starts a builder run of the gate, as after ready: nothing merges, and the owner is not asked", async () => {
	const running = worldWithNoReviewerApp(ALWAYS, READY_FAST);
	running.github.checks.set(HEAD, [RUNNING]);
	running.pull.computesTo = "blocked";
	running.stopAfter(5);
	assert.equal(await running.world.watch(), 0, running.world.lines.join("\n"));
	assert.deepEqual([running.actionLines(), mergeCalls(running.github.calls)], [[], []]);
	const red = worldWithNoReviewerApp(ALWAYS, READY_FAST);
	red.github.checks.set(HEAD, [RED]);
	red.pull.computesTo = "blocked";
	red.stopAfter(5);
	assert.equal(await red.world.watch(), 0, red.world.lines.join("\n"));
	assert.match(red.actionLines()[0] ?? "", /alpha-7-builder-2/);
	assert.deepEqual([mergeCalls(red.github.calls), hasNeedsOwner(red)], [[], false]);
});

test("a table of the cases where ready-fast gives no merge and the rule decides: merge owner, a change to the rule file or to AGENTS.md, the label review on the pull request or on the issue, and a request for changes; one line of the watch says why", async () => {
	type Case = [string, string, (world: World) => void, string];
	const cases: Case[] = [
		[
			"merge: owner",
			'{ "review": "always", "merge": "owner" }',
			() => undefined,
			"the rule of the repository has merge: owner",
		],
		[
			"the rule file",
			ALWAYS,
			({ pull }) => pull.files.push("src/a.ts", ".github/limen.json"),
			"the pull request #1 changes the rule file",
		],
		["AGENTS.md", ALWAYS, ({ pull }) => pull.files.push("AGENTS.md"), "the pull request #1 changes the project text"],
		[
			"the label review on the pull request",
			ALWAYS,
			({ pull }) => pull.labels.push("review"),
			"the label review is on the pull request #1 or on its issue",
		],
		[
			"the label review on the issue",
			ALWAYS,
			({ github }) => github.issues.get(7)?.labels.push("review"),
			"the label review is on the pull request #1 or on its issue",
		],
		[
			"a request for changes",
			ALWAYS,
			({ github }) => {
				github.permissions.set("maya", "write");
				reviewOn(github, 1, { user: MAYA, state: "CHANGES_REQUESTED", commit_id: HEAD });
			},
			"a review asked for changes on the pull request #1",
		],
	];
	for (const [name, rule, arrange, why] of cases) {
		const world = worldWithNoReviewerApp(rule, READY_FAST);
		world.github.checks.set(HEAD, [GREEN]);
		arrange(world);
		world.stopAfter(4);
		assert.equal(await world.world.watch(), 0, world.world.lines.join("\n"));
		assert.deepEqual(mergeCalls(world.github.calls), [], name);
		const noEffect = world.world.lines.filter((line) => line.startsWith(NO_EFFECT_OF_READY_FAST));
		assert.deepEqual(noEffect, [`${NO_EFFECT_OF_READY_FAST}${why}`], name);
		assert.equal(hasNeedsOwner(world), false, name);
	}
});

test("a ready-fast pull request whose head has no check gets the normal review and no question: with a reviewer App a reviewer run starts in the tick that first reads the checks, and with none the decision is the same in each tick, the owner is not asked, and the checks are read once and then not in each tick", async () => {
	const reviewed = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	reviewed.github.checks.delete(HEAD);
	reviewed.stopAfter(2);
	assert.equal(await reviewed.world.watch(), 0, reviewed.world.lines.join("\n"));
	assert.deepEqual(mergeCalls(reviewed.github.calls), []);
	assert.match(reviewed.actionLines().join("\n"), /alpha-7-reviewer-2/);
	assert.equal(hasNeedsOwner(reviewed), false);

	const waits = worldWithNoReviewerApp(ALWAYS, READY_FAST);
	waits.github.checks.delete(HEAD);
	waits.stopAfter(6);
	assert.equal(await waits.world.watch(), 0, waits.world.lines.join("\n"));
	assert.deepEqual(waits.actionLines(), [
		`${NO_EFFECT_OF_READY_FAST}no check succeeded on the head of the pull request #1`,
	]);
	assert.deepEqual([mergeCalls(waits.github.calls), hasNeedsOwner(waits)], [[], false]);
	assert.deepEqual(waits.github.comments.filter((comment) => comment.body.includes("No check succeeded")).length, 0);
	assert.equal(readsOfTheChecks(waits.github.calls).length, 2, "one read of the check runs and of the statuses");
});

test("a ready-fast pull request that GitHub keeps blocked after its check passed gets the normal review and no question: a reviewer run starts after the hold stayed for two ticks, nothing merges by the outcome, and with no reviewer App the decision stays the same in each tick", async () => {
	const held = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	held.pull.computesTo = "blocked";
	held.github.checks.set(HEAD, [GREEN]);
	held.world.afterEachTick.push((tick) => {
		if (tick.number === TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD) {
			assert.deepEqual(held.actionLines(), [], "one tick with passed checks under a hold starts no review yet");
		}
	});
	held.stopAfter(TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD + 1);
	assert.equal(await held.world.watch(), 0, held.world.lines.join("\n"));
	assert.match(held.actionLines().join("\n"), /alpha-7-reviewer-2/);
	assert.deepEqual([mergeCalls(held.github.calls), hasNeedsOwner(held)], [[], false]);

	const waits = worldWithNoReviewerApp(ALWAYS, READY_FAST);
	waits.pull.computesTo = "blocked";
	waits.github.checks.set(HEAD, [GREEN]);
	waits.stopAfter(8);
	assert.equal(await waits.world.watch(), 0, waits.world.lines.join("\n"));
	assert.deepEqual(waits.actionLines(), [
		`${NO_EFFECT_OF_READY_FAST}GitHub holds the pull request #1 after the checks of its head passed`,
	]);
	assert.deepEqual([mergeCalls(waits.github.calls), hasNeedsOwner(waits)], [[], false]);
});

test("a ready-fast pull request that GitHub reports clean after one tick of a hold merges: the hold must stay for two ticks before the review of the rule starts", async () => {
	const late = mergeWorld(api, { rule: ALWAYS, ...READY_FAST });
	late.pull.computesTo = "blocked";
	late.github.checks.set(HEAD, [GREEN]);
	late.world.afterEachTick.push((tick) => {
		if (tick.number === TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD) {
			late.pull.mergeableState = "clean";
		}
	});
	late.stopAfter(TICK_THAT_FIRST_READS_PASSED_CHECKS_UNDER_A_HOLD + 2);
	assert.equal(await late.world.watch(), 0, late.world.lines.join("\n"));
	assert.deepEqual(late.actionLines(), [READY_FAST_MERGE]);
});

test(
	"the whole watch with the fake engine and a reviewer App that works, under review always and merge approved: a builder run that ends ready-fast gets the comment of ready-fast on its issue, and its pull request merges after its check passed with no reviewer run",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const body = "Fake engine: finish-ready-fast\nFake reviewer: approve";
		const review = reviewWorld(api, body, { labels: ["run:mac"], rule: ALWAYS });
		review.stopWhen(review.endedOrAsked);
		review.world.afterEachTick.push(() => {
			const head = review.headOfTheBranch();
			if (head && review.github.pullRequests.length > 0) {
				review.github.checks.set(head, [GREEN]);
			}
		});
		try {
			assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready-fast"]);
			assert.equal(review.reviewsByTheReviewer().length, 0);
			assert.equal(review.issue()?.state, "closed", review.world.lines.join("\n"));
			assert.notEqual(review.github.pullRequests[0]?.mergedHead, undefined);
			const merged = review.actionLines().filter((line) => line.includes("merged the pull request"));
			assert.equal(merged.length, 1);
			assert.match(
				merged[0] ?? "",
				/as a fast track with no review: the builder run alpha-7-builder-1 ended ready-fast, and deleted its branch$/,
			);
			const comments = review.github.comments.filter((comment) => comment.body.includes("ended **ready-fast**"));
			assert.equal(comments.length, 1);
			assert.match(
				comments[0]?.body ?? "",
				/^Pull request \[#\d+\]\(\S+\) is open for this issue\. The run ended \*\*ready-fast\*\*: .*#issuecomment-\d+\)/,
			);
			assert.doesNotMatch(comments[0]?.body ?? "", /Added hello\.txt/);
		} finally {
			review.stopTheEngines();
		}
	},
);
