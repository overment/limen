import assert from "node:assert/strict";
import { readdirSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { test } from "node:test";
import { type Exec, timeOutOf } from "../host/exec.ts";
import { retentionPreview } from "../machine/retention-preview.ts";
import { commandWorld } from "./command-world.ts";
import { stopTheMachineAfter, theSameMachineAgain } from "./crash-world.ts";
import { branchHead, type FakeGitHub, type FakePullRequest, failed, markLine, ok, runMarksOf } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { anotherMachineLocks, lockIn, lockOfAnotherMachine } from "./locks-in-a-remote.ts";
import { reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, watchWorld } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const RUN = "alpha-7-builder-1";
const ERROR = "pull request create failed: GraphQL: Something went wrong while executing your query";
const creates = (argv: readonly string[]) => argv[0] === "pr" && argv[1] === "create";
const attempts = (github: FakeGitHub) => github.calls.filter(({ argv }) => creates(argv));
const onIssue = (github: FakeGitHub) => github.comments.filter(({ issue }) => issue === 7);

const OPENED = `Pull request [#8](https://github.com/${ALPHA}/pull/8) is open`;

test(
	"a timeout after creation recovers the PR and still needs one review on that commit",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = reviewWorld(api, "Fake reviewer: approve");
		const { world, github } = review;
		const exec = world.parts.gh;
		const gh: Exec = (call) => {
			const answer = exec(call);
			if (creates(call.argv)) {
				throw timeOutOf("gh", call.argv, 60_000);
			}
			return answer;
		};
		Object.assign(world.parts, { gh });
		review.stopWhen(review.endedOrAsked);
		try {
			assert.equal(await world.watch(), 0);
			assert.deepEqual(review.marks(), [`${RUN} ready`, "alpha-7-reviewer-2 approve"], world.lines.join("\n"));
			assert.equal(attempts(github).length, 1);
			assert.equal(github.pullRequests.length, 1);
			const [pull] = github.pullRequests;
			assert.equal(pull?.comments.length, 1);
			assert.equal(onIssue(github).length, 2);
			assert.ok(onIssue(github)[0]?.body.startsWith(OPENED));
			assert.ok(pull?.mergedHead);
			assert.deepEqual(
				review.reviewsByTheReviewer().map((each) => each.commit_id),
				[pull.mergedHead],
			);
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"only the create is retried and even a second ambiguous answer can recover an existing comment",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, parts, run } = commandWorld();
		const { github } = world;
		let pushes = 0;
		const git: Exec = (call) => {
			if (call.argv.includes("push") && call.argv.at(-1)?.endsWith(":refs/heads/run/7")) {
				pushes++;
			}
			return parts.git(call);
		};
		github.failWhen = (argv) => (creates(argv) && attempts(github).length === 1 ? ERROR : undefined);
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			if (creates(call.argv) && answer.status === 0) {
				const body = `Already here.\n\n---\nRun ${RUN} · studio · sandbox-exec · builder · fake/fake-model off`;
				github.addComment(8, body, { user: github.writer });
				return failed(ERROR);
			}
			return answer;
		};
		assert.equal(await run({ gh, git }), 0);
		assert.equal(attempts(github).length, 2);
		assert.deepEqual(attempts(github)[0], attempts(github)[1]);
		assert.equal(pushes, 1);
		assert.deepEqual(readdirSync(world.runsRoot), [basename(world.folderOf(RUN).root)]);
		assert.equal(github.pullRequests.length, 1);
		assert.equal(github.comments.filter((each) => each.issue === 8).length, 1);
		assert.equal(onIssue(github).length, 1);
		assert.ok(onIssue(github)[0]?.body.startsWith(OPENED));
		assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, undefined);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
	},
);

test(
	"a pull request closed before the create error stays closed and no second one opens",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, parts, run } = commandWorld();
		const { github } = world;
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			if (creates(call.argv) && attempts(github).length === 1) {
				const [pull] = github.pullRequests;
				assert.ok(pull);
				pull.state = "closed";
				return failed(ERROR);
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(attempts(github).length, 1);
		assert.deepEqual(
			github.pullRequests.map((pull) => [pull.number, pull.state, pull.comments]),
			[[8, "closed", []]],
		);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		assert.equal(onIssue(github).length, 1);
		assert.match(onIssue(github)[0]?.body ?? "", /pull request #8 was closed/);
		assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, true);
	},
);

for (const state of ["closed", "open"] as const) {
	test(`a late create appears ${state} while preparing the retry`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, parts, run } = commandWorld();
		const { github } = world;
		const lookup = state === "closed" ? `repos/${ALPHA}` : `repos/${ALPHA}/issues/7/comments`;
		let pending: FakePullRequest | undefined;
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			if (creates(call.argv) && attempts(github).length === 1) {
				pending = github.pullRequests.pop();
				throw timeOutOf("gh", call.argv, 60_000);
			}
			if (pending && call.argv.at(-1) === lookup) {
				github.pullRequests.push({ ...pending, state });
				pending = undefined;
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(attempts(github).length, 1);
		assert.equal(github.pullRequests.length, 1);
		assert.equal(github.pullRequests[0]?.comments.length, state === "closed" ? 0 : 1);
		assert.equal(onIssue(github).length, 1);
		const body = onIssue(github)[0]?.body ?? "";
		if (state === "closed") {
			assert.match(body, /pull request #8 was closed/);
			assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, true);
			assert.ok(github.issues.get(7)?.labels.includes("needs-owner"));
		} else {
			assert.ok(body.startsWith(OPENED));
			assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, undefined);
		}
	});
}

for (const listing of ["exact", "stale once", "always stale"]) {
	test(`creation recovers with a listing that is ${listing}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, parts, run, lines } = commandWorld();
		const { github, bare } = world;
		let listings = 0;
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			const [pull] = github.pullRequests;
			if (pull && creates(call.argv)) {
				if (listing !== "exact") {
					pull.reportedHead = world.gitIn(bare, "rev-parse", "main");
				}
				return failed(ERROR);
			}
			if (pull && call.argv.at(-1)?.endsWith("&head=octo:run/7")) {
				listings++;
				if (listing === "stale once") {
					delete pull.reportedHead;
				}
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.ok(lines.includes(`published ${RUN}: ready`), lines.join("\n"));
		assert.equal(attempts(github).length, 1);
		assert.equal(listings, 4, "three recovery checks and one receipt read after release");
		const report = await retentionPreview(realpathSync(world.runsRoot), Date.now() + 100_000);
		assert.equal(report.runs[0]?.publication, listing === "always stale" ? "unproven" : "confirmed");
		const [pull] = github.pullRequests;
		assert.equal(pull?.comments.length, 1);
		assert.ok(pull.comments[0]?.includes(`/commit/${world.gitIn(bare, "rev-parse", "run/7")}`));
		assert.equal(onIssue(github).length, 1);
		assert.ok(onIssue(github)[0]?.body.startsWith(OPENED));
		const marks = runMarksOf(github, 7);
		assert.equal(marks.length, 1);
		assert.equal(marks[0]?.outcome, "ready");
		assert.equal(marks[0]?.publicationFailed, undefined);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
		assert.equal(lockIn(bare, 7), undefined);
	});
}

for (const change of ["closed", "retargeted", "replaced", "branch moved before handoff"]) {
	test(`the recovered pull request changed: ${change}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, parts, run } = commandWorld();
		const { github } = world;
		const beforeHandoff = change === "branch moved before handoff";
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			const pull = github.pullRequests[0];
			if (creates(call.argv)) {
				return failed(ERROR);
			}
			if (pull && beforeHandoff && call.argv.at(-1)?.endsWith("/issues/8/comments")) {
				pull.reportedHead = world.gitIn(world.bare, "rev-parse", "run/7");
				world.gitIn(world.bare, "update-ref", "refs/heads/run/7", "main");
			}
			if (pull && call.argv[0] === "pr" && call.argv[1] === "comment") {
				if (change === "closed") {
					pull.state = "closed";
				} else if (change === "retargeted") {
					pull.base = "next";
				} else {
					pull.number = 9;
				}
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(attempts(github).length, 1);
		assert.equal(github.pullRequests[0]?.comments.length, beforeHandoff ? 0 : 1);
		assert.equal(onIssue(github).length, 1);
		assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, true);
		assert.equal(onIssue(github)[0]?.body.startsWith(OPENED), false);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		assert.equal(lockIn(world.bare, 7), undefined);
	});
}

test(
	"a verified retry survives a lost answer to the final issue comment without a second mark",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, parts, run } = commandWorld();
		const { github } = world;
		github.failWhen = (argv) => (creates(argv) && attempts(github).length === 1 ? ERROR : undefined);
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			if (call.argv[0] === "issue" && call.argv[1] === "comment" && onIssue(github).length === 1) {
				return failed("connection reset by peer");
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(attempts(github).length, 2);
		assert.equal(github.pullRequests.length, 1);
		assert.equal(github.pullRequests[0]?.comments.length, 1);
		assert.equal(onIssue(github).length, 1);
		assert.ok(onIssue(github)[0]?.body.startsWith(OPENED));
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
		assert.equal(lockIn(world.bare, 7), undefined);
	},
);

for (const when of ["during the owner lookup", "after the failure comment"]) {
	test(`the host loses the lock ${when} and writes nothing more`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, parts, run, lines } = commandWorld();
		const { github, bare } = world;
		const other = lockOfAnotherMachine(RUN, Date.now() + 3_600_000);
		github.failWhen = (argv) => (creates(argv) ? ERROR : undefined);
		const beforeComment = when === "during the owner lookup";
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			const lookup = call.argv.at(-1)?.endsWith("/permission");
			const comment = call.argv[0] === "issue" && call.argv[1] === "comment";
			if (attempts(github).length === 2 && (beforeComment ? lookup : comment)) {
				anotherMachineLocks(bare, 7, other);
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.deepEqual(lockIn(bare, 7), other);
		assert.equal(onIssue(github).length, beforeComment ? 0 : 1);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
		assert.match(lines.join("\n"), /lost the lock of #7/);
	});
}

for (const change of ["stop", "closed", "already ended"]) {
	test(`the issue changed during the retry: ${change}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, parts, run } = commandWorld();
		const { github, bare } = world;
		github.failWhen = (argv) => (creates(argv) && attempts(github).length === 1 ? ERROR : undefined);
		const gh: Exec = (call) => {
			const answer = parts.gh(call);
			if (creates(call.argv) && attempts(github).length === 2) {
				const issue = github.issues.get(7);
				assert.ok(issue);
				if (change === "stop") {
					issue.labels.push("stop");
				} else if (change === "closed") {
					issue.state = "closed";
				} else {
					const mark = markLine({
						run: RUN,
						role: "builder",
						machine: "studio",
						state: "ended",
						outcome: "died",
						sawUpTo: Date.now(),
						lastSeen: Date.now(),
						endedAt: Date.now(),
					});
					github.addComment(7, mark);
				}
			}
			return answer;
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(attempts(github).length, 2);
		assert.deepEqual(github.pullRequests[0]?.comments, []);
		assert.equal(onIssue(github).length, 1);
		assert.equal(runMarksOf(github, 7)[0]?.outcome, change === "already ended" ? "died" : "stopped");
		assert.ok(!github.issues.get(7)?.labels.includes("needs-owner"));
		assert.equal(lockIn(bare, 7), undefined);
	});
}

for (const fault of [
	"denied",
	"unavailable",
	"changed default",
	"moved",
	"lost lock",
	"wrong base",
	"wrong author",
] as const) {
	test(`creation stops without a retry: ${fault}`, TEST_THAT_STARTS_PROCESSES, async () => {
		const { world, parts, run, lines } = commandWorld();
		const { github, bare } = world;
		const other = lockOfAnotherMachine(RUN, Date.now() + 3_600_000);
		github.failWhen = (argv) => {
			if (!creates(argv) || fault.startsWith("wrong")) {
				return undefined;
			}
			if (fault === "lost lock") {
				anotherMachineLocks(bare, 7, other);
			}
			if (fault === "moved") {
				world.gitIn(bare, "update-ref", "refs/heads/run/7", "main");
			}
			return fault === "denied" ? "GraphQL: Resource not accessible by integration" : ERROR;
		};
		const gh: Exec = (call) => {
			if (creates(call.argv) && fault.startsWith("wrong")) {
				parts.gh(call);
				const pull = github.pullRequests[0];
				assert.ok(pull);
				if (fault === "wrong author") {
					pull.author = "eve";
				} else {
					pull.base = "next";
				}
				return failed(ERROR);
			}
			if (fault === "changed default" && attempts(github).length && call.argv.at(-1) === `repos/${ALPHA}`) {
				return ok({ full_name: ALPHA, default_branch: "next" });
			}
			if (fault === "unavailable" && attempts(github).length && call.argv.at(-1)?.includes("/pulls?")) {
				return failed("unavailable", 503);
			}
			return parts.gh(call);
		};
		assert.equal(await run({ gh }), 0);
		assert.equal(attempts(github).length, 1);
		assert.equal(github.pullRequests[0]?.comments.length ?? 0, 0);
		if (fault === "lost lock") {
			assert.deepEqual(lockIn(bare, 7), other);
			assert.deepEqual(github.comments, []);
			assert.deepEqual(github.issues.get(7)?.labels, ["run:mac"]);
			assert.match(lines.join("\n"), /lock.*run\/7/);
			return;
		}
		assert.equal(lockIn(bare, 7), undefined);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		assert.equal(onIssue(github).length, 1);
		assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, true);
		const reason = onIssue(github)[0]?.body ?? "";
		const expected = {
			denied: /Resource not accessible/,
			unavailable: /unavailable/,
			"changed default": /cannot confirm/,
			moved: /remote branch is not at the pushed commit/,
			"wrong author": /pull request #8 does not match/,
			"wrong base": /pull request #8 does not match/,
		};
		assert.match(reason, expected[fault]);
		assert.match(reason, /run\/7/);
		assert.match(reason, /main/);
		assert.ok(reason.includes(world.gitIn(world.folderOf(RUN).code, "rev-parse", "HEAD")), reason);
	});
}

test(
	"a restart after the last failed create but before the failure comment cannot reset the budget",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA]);
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"] });
		stopTheMachineAfter(world, github, () =>
			github.calls.some(({ argv }) => argv[0] === "issue" && argv[1] === "comment"),
		);
		const stop = github.failWhen;
		github.failWhen = (argv) => (creates(argv) ? ERROR : stop(argv));
		assert.equal(await world.watch(), 0);
		const bare = world.repositories[0]?.bare ?? "";
		assert.ok(branchHead(bare, "run/7"));
		assert.equal(attempts(github).length, 2);
		assert.deepEqual(onIssue(github), []);
		const again = theSameMachineAgain(world, github, 4);
		assert.equal(await again.watch(), 0);
		assert.equal(attempts(github).length, 2);
		assert.equal(onIssue(github).length, 1);
		assert.equal(runMarksOf(github, 7)[0]?.publicationFailed, true);
		assert.deepEqual(github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		assert.equal(lockIn(bare, 7), undefined);
	},
);
