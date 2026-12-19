import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { NOTES_GOT_FILE } from "../extension/record.ts";
import { readIssue } from "../github/read.ts";
import { withTokens } from "../host/github-token.ts";
import { localRunsHere } from "../host/machine.ts";
import { BUILDER } from "./app-command-world.ts";
import { FAKE_TOKEN, type FakeUser, OWNER, requestsOf, secondsOnly } from "./fake-gh.ts";
import { reviewOn } from "./fake-gh-pulls.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA } from "./watch-world.ts";

const RITA: FakeUser = { login: "rita", type: "User" };
const TICKS_THAT_THE_RUN_LIVES_WITH_NEW_INPUT = 4;
const SECOND_RUN = "alpha-7-builder-2";
const THIRD_RUN = "alpha-7-builder-3";
const MESSAGE_FOLDERS_THAT_ARE_GONE = ["inbox", "sent", "read", "refused"];

const api = await fakeGitHubOfThisFile();

test(
	"a review of a person and a later comment that arrive while a builder run works, and that the run does not get, cost no read of a pull request; when the run ended, the watch reads the reviews before the next start, and one builder run starts on the same branch with the review and the comment in its first message",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake engine: commit-and-finish", { labels: ["run:mac"] });
		const { world, github } = review;
		github.permissions.set(RITA.login, "write");
		const pull = () => github.pullRequests[0];
		const recordOf = (run: string) => world.folderOf(run).record;
		const livesHere = (run: string) =>
			localRunsHere(world.runsRoot).some((local) => local.facts.run === run && local.processAlive);
		let step = 0;
		let reviewedInTick = 0;
		let readsOfAPullRequestWhileTheRunLived: (string | undefined)[] = ["not read"];
		let messageFoldersWhileTheRunLived: string[] = ["not read"];
		world.afterEachTick.push((tick) => {
			const issue = review.issue();
			if (step === 0 && issue && pull() !== undefined && localRunsHere(world.runsRoot).length === 0) {
				issue.body = "Fake engine: wait-for-the-test";
				github.addComment(ISSUE, "@limen go on", { user: OWNER, author_association: "OWNER" });
				step = 1;
			} else if (step === 1 && livesHere(SECOND_RUN)) {
				const commit_id = review.headOfTheBranch() ?? "";
				const body = "Name the file in the README.";
				reviewOn(github, pull()?.number ?? 0, { user: RITA, state: "CHANGES_REQUESTED", commit_id, body });
				const created_at = secondsOnly(Date.parse(pull()?.updated_at ?? "") + 1000);
				github.addComment(ISSUE, "See my review.", { user: OWNER, author_association: "OWNER", created_at });
				reviewedInTick = tick.number;
				step = 2;
			} else if (step === 2 && issue && tick.number === reviewedInTick + TICKS_THAT_THE_RUN_LIVES_WITH_NEW_INPUT) {
				const since = world.ticks.filter((each) => each.number > reviewedInTick);
				readsOfAPullRequestWhileTheRunLived = since
					.flatMap((each) => requestsOf(each.calls))
					.filter((path) => path?.includes("/pulls"));
				messageFoldersWhileTheRunLived = readdirSync(recordOf(SECOND_RUN)).filter((name) =>
					MESSAGE_FOLDERS_THAT_ARE_GONE.includes(name),
				);
				issue.body = "Fake engine: commit-and-finish";
				writeFileSync(join(recordOf(SECOND_RUN), "go-on"), "");
				step = 3;
			}
		});
		review.stopWhen(() => world.lines.some((line) => line.includes(`cleaned ${THIRD_RUN}`)));
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.deepEqual(readsOfAPullRequestWhileTheRunLived, [], "no read of a pull request for the live run");
			assert.deepEqual(messageFoldersWhileTheRunLived, [], "no message folder in the record of the live run");
			assert.ok(!world.lines.some((line) => line.includes("steer")), world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready", `${SECOND_RUN} ready`, `${THIRD_RUN} ready`]);
			const reviewedAt = Date.parse(pull()?.reviews.at(-1)?.submitted_at ?? "");
			const commentedAt = Date.parse(github.comments.find((each) => each.body === "See my review.")?.created_at ?? "");
			const asTheWriter = withTokens(github.exec, () => FAKE_TOKEN);
			const [, second, third] = readIssue(asTheWriter, ALPHA, ISSUE, BUILDER.login).view.runs;
			assert.ok(
				second && second.sawUpTo < reviewedAt && reviewedAt < commentedAt,
				"the review came before the comment",
			);
			assert.equal(third?.sawUpTo, commentedAt);
			const task = review.task(THIRD_RUN);
			assert.match(
				task,
				/## Review by rita at .*: changes requested on commit [0-9a-f]{40}\n\nSource: review-\d+\..*\n\n> Name the file in the README\./,
			);
			assert.match(task, /\n## Comment by octo at .+\n\nSee my review\.\n/);
			assert.match(task, /^- Branch: run\/7\./m);
			assert.equal(github.pullRequests.length, 1);
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"a comment that a builder run got as a note does not hide a review of a person that came before it: the end of the run writes no sawUpTo past the review, and the next builder run starts with the review and the comment in its first message",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake engine: commit-and-finish", { labels: ["run:mac"] });
		const { world, github } = review;
		github.permissions.set(RITA.login, "write");
		const pull = () => github.pullRequests[0];
		const recordOf = (run: string) => world.folderOf(run).record;
		const livesHere = (run: string) =>
			localRunsHere(world.runsRoot).some((local) => local.facts.run === run && local.processAlive);
		let step = 0;
		world.afterEachTick.push(() => {
			const issue = review.issue();
			if (step === 0 && issue && pull() !== undefined && localRunsHere(world.runsRoot).length === 0) {
				issue.body = "Fake engine: finish-after-a-note";
				github.addComment(ISSUE, "@limen go on", { user: OWNER, author_association: "OWNER" });
				step = 1;
			} else if (step === 1 && livesHere(SECOND_RUN)) {
				const commit_id = review.headOfTheBranch() ?? "";
				const body = "Name the file in the README.";
				reviewOn(github, pull()?.number ?? 0, { user: RITA, state: "CHANGES_REQUESTED", commit_id, body });
				const created_at = secondsOnly(Date.parse(pull()?.updated_at ?? "") + 1000);
				github.addComment(ISSUE, "See my review.", { user: OWNER, author_association: "OWNER", created_at });
				step = 2;
			} else if (step === 2 && issue && existsSync(join(recordOf(SECOND_RUN), "got-a-note"))) {
				issue.body = "Fake engine: commit-and-finish";
				step = 3;
			}
		});
		review.stopWhen(() => world.lines.some((line) => line.includes(`cleaned ${THIRD_RUN}`)));
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.deepEqual(review.marks(), ["alpha-7-builder-1 ready", `${SECOND_RUN} ready`, `${THIRD_RUN} ready`]);
			assert.deepEqual(JSON.parse(readFileSync(join(recordOf(SECOND_RUN), NOTES_GOT_FILE), "utf8")).notes, 1);
			const reviewedAt = Date.parse(pull()?.reviews.at(-1)?.submitted_at ?? "");
			const commentedAt = Date.parse(github.comments.find((each) => each.body === "See my review.")?.created_at ?? "");
			const asTheWriter = withTokens(github.exec, () => FAKE_TOKEN);
			const [, second, third] = readIssue(asTheWriter, ALPHA, ISSUE, BUILDER.login).view.runs;
			assert.ok(second && second.sawUpTo < reviewedAt && reviewedAt < commentedAt, "sawUpTo stays before the review");
			assert.equal(third?.sawUpTo, commentedAt);
			const task = review.task(THIRD_RUN);
			assert.match(
				task,
				/## Review by rita at .*: changes requested on commit [0-9a-f]{40}\n\nSource: review-\d+\..*\n\n> Name the file in the README\./,
			);
			assert.match(task, /\n## Comment by octo at .+\n\nSee my review\.\n/);
		} finally {
			review.stopTheEngines();
		}
	},
);
