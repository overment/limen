import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REVIEWER } from "./app-command-world.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { mergeWorld, OLDER } from "./merge-world.ts";
import { branchWithMergesOfTheBase, type HowTheBaseIsMerged } from "./merges-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, stopTheLiveEnginesIn } from "./watch-world.ts";

const REVIEW_EACH_PULL_REQUEST = '{ "review": "always" }';
const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const REVIEWER_OF_THE_NEW_HEAD = "alpha-7-reviewer-2";
const THE_CHECKS_ARE_NOT_READABLE = "Resource not accessible by integration (HTTP 403)";
const TICKS_WITH_CHECKS_THAT_ARE_NOT_READABLE = 8;
const short = (sha: string) => sha.slice(0, 7);
const api = await fakeGitHubOfThisFile();

function worldWithMerges(merges: readonly HowTheBaseIsMerged[]) {
	const merge = mergeWorld(api, {
		rule: REVIEW_EACH_PULL_REQUEST,
		engineTimeInEachTickMs: ENGINE_TIME_IN_EACH_TICK_MS,
	});
	const made = branchWithMergesOfTheBase(merge.world.repositories[0]?.bare ?? "", merges);
	const reviews = () => merge.pull.reviews.map((review) => [review.user.login, review.state, review.commit_id]);
	const claims = () =>
		merge.world.lines
			.filter((line) => line.includes("claimed attempt"))
			.map((line) => line.replace(/: engine process \d+$/, ""));
	const stopWhen = (over: () => boolean) =>
		merge.world.afterEachTick.push(() => {
			if (over()) {
				merge.world.controller.abort();
			}
		});
	const stopTheEngines = () => stopTheLiveEnginesIn(merge.world.runsRoot);
	const task = (run: string) => readFileSync(join(merge.world.folderOf(run).record, "task.md"), "utf8");
	return { ...merge, made, reviews, claims, stopWhen, stopTheEngines, task };
}

async function aReviewerRunReviewsTheNewHeadAfter(merges: readonly HowTheBaseIsMerged[]) {
	const { world, pull, made, approveOn, reviews, claims, stopWhen, stopTheEngines, task, actionLines } =
		worldWithMerges(merges);
	approveOn(made.approved);
	pull.mergeableState = "clean";
	stopWhen(() => pull.mergedHead !== undefined);
	try {
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.notEqual(made.head, made.approved, "the head moved after the approval");
		assert.deepEqual(claims(), [`${ALPHA}#7: claimed attempt 2 of #7 and started ${REVIEWER_OF_THE_NEW_HEAD}`]);
		const first = task(REVIEWER_OF_THE_NEW_HEAD);
		assert.ok(first.includes(`- The commit that you review, the head of the pull request: ${made.head}`), first);
		assert.doesNotMatch(first, /The scope of this review/);
		assert.deepEqual(reviews(), [
			[REVIEWER.login, "APPROVED", made.approved],
			[REVIEWER.login, "APPROVED", made.head],
		]);
		const ofTheNewHead = pull.reviews.at(-1)?.body ?? "";
		assert.match(ofTheNewHead, new RegExp(`\\nRun ${REVIEWER_OF_THE_NEW_HEAD} · studio · \\S+ · reviewer · `));
		assert.deepEqual(
			actionLines().filter((line) => line.includes("merged the pull request")),
			[`${ALPHA}#7: merged the pull request #1 at ${short(made.head)} by squash, and deleted its branch`],
		);
		const clones = world.lines.filter((line) => line.startsWith("The local copy "));
		assert.deepEqual(
			clones.map((line) => line.replace(/^.* gave the project to (\S+) after .*$/, "$1")),
			[world.folderOf(REVIEWER_OF_THE_NEW_HEAD).code],
			"the one clone is the workspace of the reviewer run",
		);
	} finally {
		stopTheEngines();
	}
}

test(
	"a merge of the base that Git makes with no conflict, pushed after an approval of the reviewer App, gets a reviewer run on the new head as each new head does: code writes no approval, the run reviews the whole head, and the repository is cloned only for its workspace",
	TEST_THAT_STARTS_PROCESSES,
	() => aReviewerRunReviewsTheNewHeadAfter(["as-git-makes-it", "as-git-makes-it"]),
);

test(
	"a merge of the base with a conflict that a run resolved by hand, pushed after an approval of the reviewer App, gets a reviewer run on the new head whose first message names no scope of merges",
	TEST_THAT_STARTS_PROCESSES,
	() => aReviewerRunReviewsTheNewHeadAfter(["with-a-conflict-resolved"]),
);

test(
	"a conflict still present when the heads match starts the first available builder attempt, not a review",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, pull, made, claims, stopWhen, stopTheEngines, task } = worldWithMerges([]);
		pull.reportedHead = OLDER;
		pull.mergeableState = "dirty";
		world.afterEachTick.push(({ number }) => {
			if (number === 4) {
				delete pull.reportedHead;
			}
		});
		stopWhen(() => claims().length > 0);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.equal(world.ticks.length, 5);
			assert.deepEqual(claims(), [`${ALPHA}#7: claimed attempt 2 of #7 and started alpha-7-builder-2`]);
			const conflict = [
				"# Blockers",
				"",
				"Facts that code read on GitHub, and the brief of this run.",
				"",
				"- Code started this run because the pull request #1 of this issue cannot go on as it is. No new input of a person started it.",
				"- What the loop read before the start: the pull request has a conflict with its base branch.",
				`- What GitHub reports now, in its own words: mergeable_state "dirty", on the head commit ${made.head}.`,
			].join("\n");
			assert.ok(task("alpha-7-builder-2").includes(conflict), task("alpha-7-builder-2"));
		} finally {
			stopTheEngines();
		}
	},
);

test(
	"an unreadable head starts no reviewer run while the watch backs off and retries the read",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, claims, reviews, stopAfter, actionLines } = worldWithMerges([]);
		github.failWhen = (argv) =>
			argv.some((part) => part.includes("/check-runs")) ? THE_CHECKS_ARE_NOT_READABLE : undefined;
		stopAfter(TICKS_WITH_CHECKS_THAT_ARE_NOT_READABLE);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const notRead = `${ALPHA}#7: its pull request is not read in this tick: the read of the check runs failed (exit 1): ${THE_CHECKS_ARE_NOT_READABLE}`;
		assert.deepEqual([claims(), actionLines(), reviews()], [[], [notRead, notRead], []]);
	},
);
