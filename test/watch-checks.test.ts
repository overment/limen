import assert from "node:assert/strict";
import { test } from "node:test";
import { secondsOnly } from "./fake-gh.ts";
import type { FakeCheck } from "./fake-gh-pulls.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA } from "./watch-world.ts";

const CHECK = "check";
const TICKS_BEFORE_GITHUB_HOLDS_A_CHECK = 1;
const TICKS_UNTIL_THE_CHECK_PASSES = 5;
const RUNNING: FakeCheck = { name: CHECK, status: "in_progress", conclusion: null };
const GREEN: FakeCheck = { name: CHECK, status: "completed", conclusion: "success" };
const SKIPPED: FakeCheck = { name: "docs", status: "completed", conclusion: "skipped" };
const RED: FakeCheck = {
	name: CHECK,
	status: "completed",
	conclusion: "failure",
	output: { title: "1 error", summary: "prompt-lint: a line of the role is too long" },
	html_url: "https://github.com/octo/alpha/runs/5",
};

const api = await fakeGitHubOfThisFile();
const headOfTheOpenPullRequest = (review: ReturnType<typeof reviewWorld>) =>
	review.github.pullRequests.some((pull) => pull.state === "open") ? review.headOfTheBranch() : undefined;

test(
	"(a) no reviewer run starts while one check of the head runs, and one starts on the head after each check passed, with no read of the rules of the branch",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: approve");
		review.stopWhen(review.endedOrAsked);
		const marksWhileTheCheckDidNotPass: string[][] = [];
		let ticksOfThePullRequest = 0;
		review.world.afterEachTick.push(() => {
			const head = headOfTheOpenPullRequest(review);
			if (!head || review.github.checks.get(head)?.includes(GREEN)) {
				return;
			}
			ticksOfThePullRequest += 1;
			marksWhileTheCheckDidNotPass.push(review.marks());
			if (ticksOfThePullRequest > TICKS_BEFORE_GITHUB_HOLDS_A_CHECK) {
				const check = ticksOfThePullRequest < TICKS_UNTIL_THE_CHECK_PASSES ? RUNNING : GREEN;
				review.github.checks.set(head, [SKIPPED, check]);
			}
		});
		try {
			assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
			assert.equal(marksWhileTheCheckDidNotPass.length, TICKS_UNTIL_THE_CHECK_PASSES);
			for (const marks of marksWhileTheCheckDidNotPass) {
				assert.deepEqual(marks, ["alpha-7-builder-1 ready"]);
			}
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready", "alpha-7-reviewer-2 approve"]);
			const [pull] = review.github.pullRequests;
			assert.deepEqual(
				review.reviewsByTheReviewer().map((each) => [each.state, each.commit_id]),
				[["APPROVED", pull?.mergedHead]],
			);
			assert.equal(review.issue()?.state, "closed");
			const checksInTheFirstMessage = [
				"## Checks of the pull request",
				"",
				`Code read the checks of the commit ${pull?.mergedHead} on GitHub at the start of this run.`,
			].join("\n");
			const firstMessage = review.task("alpha-7-reviewer-2");
			assert.ok(firstMessage.includes(checksInTheFirstMessage), firstMessage);
			assert.match(firstMessage, /\n\n- docs: skipped\n- check: passed\n\n## The description of the pull request\n/);
			const readsOfTheBranch = review.github.calls.filter((call) =>
				call.argv.some((part) => part.includes(`repos/${ALPHA}/branches/`) || part.includes("/rules/")),
			);
			assert.deepEqual(readsOfTheBranch, []);
		} finally {
			review.stopTheEngines();
		}
	},
);

const TICKS_UNTIL_A_PERSON_RUNS_THE_CHECK_AGAIN = 1;
const TICKS_UNTIL_A_PERSON_ANSWERS = 4;
const RUNS_OF_ONE_REQUEST_IN_THIS_TEST = 3;

test(
	"(b) a check that fails on each head: a builder run starts for each red head, with the failed check, its conclusion and its link in its first message, until the runs of the request are used up; then the owner is asked, and no reviewer run starts. The check passes after the question: needs-owner stays and nothing starts. After a comment of a person, a builder run starts with a new budget, its green head gets a reviewer run, and the approved head merges",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const limits = { mostRunsForOneIssue: RUNS_OF_ONE_REQUEST_IN_THIS_TEST };
		const review = reviewWorld(api, "Fake reviewer: approve", { limits });
		const needsOwner = () => review.issue()?.labels.includes("needs-owner") === true;
		const redHeads: string[] = [];
		const marksUnderTheLabel: string[][] = [];
		let askedInTick = 0;
		let headOfTheQuestion = "";
		review.world.afterEachTick.push((tick) => {
			const head = headOfTheOpenPullRequest(review);
			if (head && !review.github.checks.has(head)) {
				review.github.checks.set(head, [askedInTick > 0 ? GREEN : RED]);
				redHeads.push(head);
			}
			askedInTick ||= needsOwner() ? tick.number : 0;
			if (head && askedInTick > 0 && tick.number === askedInTick + TICKS_UNTIL_A_PERSON_RUNS_THE_CHECK_AGAIN) {
				headOfTheQuestion = head;
				review.github.checks.set(head, [GREEN]);
			}
			if (askedInTick > 0 && tick.number === askedInTick + TICKS_UNTIL_A_PERSON_ANSWERS) {
				marksUnderTheLabel.push(review.marks(), needsOwner() ? ["needs-owner"] : []);
				const question = questions()[0]?.created_at ?? new Date().toISOString();
				review.github.addComment(ISSUE, "Go on.", {
					user: { login: "octo", type: "User" },
					author_association: "OWNER",
					created_at: secondsOnly(Date.parse(question) + 1000),
				});
			}
		});
		const questions = () =>
			review.github.comments.filter((comment) => comment.body.includes("<!-- limen-owner-needed -->"));
		review.stopWhen(() => review.issue()?.state === "closed" || questions().length > 1);
		try {
			assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
			const builders = ["alpha-7-builder-1 ready", "alpha-7-builder-2 ready", "alpha-7-builder-3 ready"];
			assert.deepEqual(
				review.marks(),
				[...builders, "alpha-7-builder-4 ready", "alpha-7-reviewer-5 approve"],
				review.world.lines.join("\n"),
			);
			assert.deepEqual(marksUnderTheLabel, [builders, ["needs-owner"]], "nothing starts under needs-owner");
			const [first = ""] = redHeads;
			const [pull] = review.github.pullRequests;
			const firstMessage = review.task("alpha-7-builder-2");
			assert.match(firstMessage, /\n# Blockers\n/);
			assert.ok(
				firstMessage.includes(
					`- The checks that failed on the commit ${first}: check (failure, https://github.com/octo/alpha/runs/5).`,
				),
				firstMessage,
			);
			assert.match(firstMessage, /- What GitHub reports now, in its own words: mergeable_state "/);
			const reason = `the newest request had 3 runs, and the pull request #${pull?.number} still has checks that failed on its head commit`;
			assert.deepEqual(
				review.actionLines().filter((line) => line.includes("asked the owner")),
				[`${ALPHA}#7: asked the owner on #7: ${reason}`],
			);
			assert.equal(questions().length, 1);
			assert.deepEqual(
				review.actionLines().filter((line) => line.includes("removed needs-owner")),
				[
					`${ALPHA}#7: removed needs-owner from #7: a person with write access answered, so a run starts with the answer`,
				],
			);
			assert.notEqual(pull?.mergedHead, headOfTheQuestion);
			assert.deepEqual(
				review.reviewsByTheReviewer().map((each) => [each.state, each.commit_id]),
				[["APPROVED", pull?.mergedHead]],
			);
			assert.deepEqual([review.issue()?.state, needsOwner()], ["closed", false]);
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"a run starts and is told that the state of its base is unknown, with the reason, when GitHub does not give the checks",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake engine: nothing-to-do", { labels: ["run:mac"] });
		review.github.failWhen = (argv) =>
			argv.some((part) => part.includes("statusCheckRollup"))
				? "gh: Resource not accessible by integration"
				: undefined;
		review.stopWhen(() => review.marks().length > 0);
		try {
			assert.equal(await review.world.watch(), 0, review.world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 nothing-to-do"]);
			assert.match(
				review.task("alpha-7-builder-1"),
				/\n- State of main: unknown\. Code could not read its checks \(.*Resource not accessible by integration\)\. Unknown does not mean broken\.\n/,
			);
		} finally {
			review.stopTheEngines();
		}
	},
);
