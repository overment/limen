import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarkLine as RunMark } from "../github/run-mark.ts";
import { BUILDER } from "./app-command-world.ts";
import { markLine, OWNER, secondsOnly } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, minutesAgo } from "./watch-world.ts";

const MENTION =
	"@octo: the next comment here of a person who may start work is the answer, unless it starts with a mention of somebody.";
const QUESTION_LINE = "<!-- limen-owner-needed -->";
const TICKS_WITH_NO_ANSWER = 4;

const api = await fakeGitHubOfThisFile();

test(
	"a blocked run sets needs-owner with a mention of the person who asked; a comment of a person with no write access and one of a bot change nothing; the answer of the owner removes the label and starts one run whose first message holds it",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const answer = reviewWorld(api, "Fake engine: ask-the-owner", { labels: ["run:mac"] });
		const { world, github } = answer;
		github.permissions.set("eve", "read");
		let askedAt = 0;
		const say = (body: string, user: { login: string; type: "User" | "Bot" }, association: string) =>
			github.addComment(ISSUE, body, { user, author_association: association, created_at: aSecondAfterTheQuestion() });
		const aSecondAfterTheQuestion = () => {
			const question = github.comments.find((comment) => comment.body.includes(QUESTION_LINE));
			return secondsOnly(Date.parse(question?.created_at ?? new Date().toISOString()) + 1000);
		};
		world.afterEachTick.push((tick) => {
			const needsOwner = answer.issue()?.labels.includes("needs-owner") === true;
			if (askedAt === 0 && needsOwner) {
				askedAt = tick.number;
				say("Blue, I think.", { login: "eve", type: "User" }, "COLLABORATOR");
				say("Automated note: blue.", { login: "some-app[bot]", type: "Bot" }, "NONE");
			}
			if (askedAt > 0 && tick.number === askedAt + TICKS_WITH_NO_ANSWER) {
				assert.deepEqual(answer.marks(), ["alpha-7-builder-1 blocked"], "no run for eve or the bot");
				assert.ok(needsOwner, "the label stays");
				say("Use blue.", OWNER, "OWNER");
			}
		});
		answer.stopWhen(() => github.pullRequests.length > 0);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			const blocked = github.comments.find((comment) => comment.body.includes("\n> The run ended **blocked**. "));
			assert.equal(blocked?.user.login, BUILDER.login);
			assert.equal(answer.read().questionBudget, undefined);
			assert.match(
				blocked?.body ?? "",
				new RegExp(
					`^The issue names no color\\.\\n\\nWhich color\\?\\n\\n> \\[!IMPORTANT\\]\\n> .*\\n\\n${MENTION} .*\\n\\n${QUESTION_LINE}\\n\\n<!-- limen-run .* -->\\n\\n---\\nRun alpha-7-builder-1 `,
				),
			);
			assert.deepEqual(answer.marks(), ["alpha-7-builder-1 blocked", "alpha-7-builder-2 ready"]);
			assert.ok(
				answer
					.actionLines()
					.includes(
						`${ALPHA}#7: removed needs-owner from #7: a person with write access answered, so a run starts with the answer`,
					),
				world.lines.join("\n"),
			);
			assert.equal(answer.issue()?.labels.includes("needs-owner"), false);
			const firstMessage = answer.task("alpha-7-builder-2");
			assert.match(firstMessage, /## Answer of octo at .*, to the question to the owner\n\nUse blue\./);
			assert.doesNotMatch(firstMessage, /Blue, I think|Automated note/, "a comment of eve or of a bot is no input");
		} finally {
			answer.stopTheEngines();
		}
	},
);

const diedAt = Date.parse(minutesAgo(5));
const EACH_RUN_OF_A_REQUEST = [1, 2, 3, 4, 5, 6, 7, 8];
const died = (attempt: number): RunMark => ({
	run: `alpha-7-builder-${attempt}`,
	role: "builder",
	machine: "other",
	state: "ended",
	outcome: "died",
	sawUpTo: diedAt,
	lastSeen: diedAt,
	endedAt: diedAt,
});

test(
	"on a repository of an organization, where GitHub shows the owner as a CONTRIBUTOR, the answer of the owner after the 8 runs of a request died removes needs-owner and starts one run",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const answer = reviewWorld(api, "Fake engine: commit-and-finish", { labels: ["run:mac"] });
		const { world, github } = answer;
		for (const attempt of EACH_RUN_OF_A_REQUEST) {
			github.addComment(ISSUE, markLine(died(attempt)), {
				user: { login: BUILDER.login, type: "Bot" },
				author_association: "NONE",
				created_at: minutesAgo(5),
			});
		}
		let answered = false;
		world.afterEachTick.push(() => {
			if (!answered && answer.issue()?.labels.includes("needs-owner") === true) {
				answered = true;
				github.addComment(ISSUE, "Try again.", {
					user: OWNER,
					author_association: "CONTRIBUTOR",
					created_at: aSecondAfterTheQuestionIn(github.comments),
				});
			}
		});
		answer.stopWhen(() => github.pullRequests.length > 0);
		try {
			assert.equal(await world.watch(), 0, world.lines.join("\n"));
			assert.ok(answered, world.lines.join("\n"));
			assert.deepEqual(answer.read().questionBudget, { kind: "total-runs", count: 8, limit: 8 });
			assert.match(
				github.comments.find((comment) => comment.body.includes(QUESTION_LINE))?.body ?? "",
				/the newest request had 8 runs/,
			);
			assert.deepEqual(answer.marks(), [
				...EACH_RUN_OF_A_REQUEST.map((attempt) => `alpha-7-builder-${attempt} died`),
				"alpha-7-builder-9 ready",
			]);
			assert.equal(answer.issue()?.labels.includes("needs-owner"), false);
			const message = answer.task("alpha-7-builder-9");
			assert.match(message, /## Answer of octo at .*, to the question to the owner\n\nTry again\./);
			assert.match(message, /Issue attempt 9\. Prior runs on record: 8 builder, 0 reviewer .*; 8 died, 0 stopped\./);
			assert.match(message, /Recent outcomes \(3 earlier omitted\): 4 builder died; .*8 builder died\./);
			assert.match(
				message,
				/Newest request \(answer to a question for the owner\): 1\/8 runs including this one, 7 left\./,
			);
		} finally {
			answer.stopTheEngines();
		}
	},
);

function aSecondAfterTheQuestionIn(comments: readonly { body: string; created_at: string }[]) {
	const question = comments.find((comment) => comment.body.includes(QUESTION_LINE));
	return secondsOnly(Date.parse(question?.created_at ?? new Date().toISOString()) + 1000);
}
