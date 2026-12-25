import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { asksTheOwner } from "../github/answers.ts";
import { withoutHiddenLines } from "../github/hidden-line.ts";
import { execOf, succeeded } from "../host/exec.ts";
import { localRunsHere } from "../host/machine.ts";
import { theSameMachineAgain } from "./crash-world.ts";
import { newPullRequestFields, OWNER, runMarksOf, secondsOnly } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const MOST_TICKS = 600;
const TICKS_WITH_NOTHING_TO_DO = 12;
const RUN = "run:mac";
const git = execOf("git");
const IDENTITY = {
	GIT_AUTHOR_NAME: "a person",
	GIT_AUTHOR_EMAIL: "person@limen.invalid",
	GIT_COMMITTER_NAME: "a person",
	GIT_COMMITTER_EMAIL: "person@limen.invalid",
};

function worldOf() {
	const world = watchWorld([ALPHA], { realPauseMs: 20 });
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits: TIMES_LONGER_THAN_A_TEST, engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	const bare = world.repositories[0]?.bare ?? "";
	const inTheRemote = (...argv: string[]) =>
		succeeded(git({ argv, cwd: bare, environment: IDENTITY }), `git ${argv[0]}`).trim();
	const landOnMain = (issue: number, pullRequest: number) => {
		const mergeCommit = inTheRemote("commit-tree", "main^{tree}", "-p", "main", "-m", `Change of #${issue}`);
		inTheRemote("update-ref", "refs/heads/main", mergeCommit);
		const pull = { ...newPullRequestFields(pullRequest, github.now()), title: "", body: "", author: OWNER.login };
		const merged = { state: "closed", mergedHead: mergeCommit, mergeCommit } as const;
		github.pullRequests.push({
			...pull,
			...merged,
			head: `run/${issue}`,
			base: "main",
			comments: [],
			commentAuthors: [],
		});
		const closed_at = secondsOnly(github.now());
		Object.assign(github.issues.get(issue) ?? {}, { state: "closed", state_reason: "completed", closed_at });
		return mergeCommit;
	};
	const steps: (() => boolean)[] = [];
	world.afterEachTick.push(({ number }) => {
		if (steps[0]?.()) {
			steps.shift();
		}
		if (steps.length === 0 || number >= MOST_TICKS) {
			world.controller.abort();
		}
	});
	const outcomes = (issue: number) => runMarksOf(github, issue).map(({ run, outcome }) => `${run} ${outcome}`);
	const task = (run: string) => readFileSync(join(world.folderOf(run).record, "task.md"), "utf8");
	const said = () => world.lines.join("\n");
	const noRunIsLeft = () => localRunsHere(world.runsRoot).length === 0;
	const questions = () => github.comments.filter(({ body }) => asksTheOwner(body));
	const nothingHappensFor = (ticks: number) => {
		let left = ticks;
		return () => {
			left -= 1;
			return left <= 0;
		};
	};
	return { world, github, bare, landOnMain, steps, outcomes, task, said, noRunIsLeft, questions, nothingHappensFor };
}

const comesBeforeTheTask = (message: string, heading: string) =>
	message.includes(heading) && message.indexOf(heading) < message.indexOf("\n# Task\n");

test(
	"an issue with an open blocker waits over a restart while another issue is done, and starts by itself with attempt 1 once the change is on main; its first message names the blocker, the commit and the pull request",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, landOnMain, steps, outcomes, task, said, noRunIsLeft, questions } = worldOf();
		github.addIssue({ number: 7, created_at: minutesAgo(30) });
		github.addIssue({ number: 8, labels: [RUN], created_at: minutesAgo(20), blockedBy: [{ issue: 7 }] });
		github.addIssue({ number: 9, labels: [RUN], created_at: minutesAgo(10), parent: 7, body: "See #7." });
		steps.push(() => outcomes(9).length === 1 && noRunIsLeft());
		try {
			assert.equal(await world.watch(), 0, said());
			assert.deepEqual([outcomes(8), outcomes(9)], [[], ["alpha-9-builder-1 ready"]], said());
			assert.doesNotMatch(task("alpha-9-builder-1"), /## Prerequisites/);
			const commentsBefore = github.comments.filter(({ issue }) => issue === 8);
			assert.deepEqual(commentsBefore, []);
			const commit = landOnMain(7, 70);
			const again = theSameMachineAgain(world, github, async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
			assert.equal(await again.watch(), 0, again.lines.join("\n"));
			assert.match(again.lines.join("\n"), /#8: claimed attempt 1 of #8/);
			const message = task("alpha-8-builder-1");
			assert.ok(comesBeforeTheTask(message, "\n## Prerequisites\n"), message);
			assert.ok(message.includes(`\n- #7 landed on main with commit ${commit} of pull request #70.\n`), message);
			assert.match(message, new RegExp(`Base: main at commit ${commit}\\.`));
			assert.deepEqual(questions(), []);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"a link added while a run works does not stop that run: it ends with its handoff, the next run waits, and it starts with no comment once the link is removed",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, steps, outcomes, said, noRunIsLeft, questions, nothingHappensFor } = worldOf();
		github.addIssue({ number: 5, created_at: minutesAgo(30) });
		const body = "Fake engine: continue";
		const issue = github.addIssue({ number: 8, labels: [RUN], created_at: minutesAgo(20), body });
		const quiet = nothingHappensFor(TICKS_WITH_NOTHING_TO_DO);
		steps.push(
			() => {
				if (lockIn(bare, 8) === undefined) {
					return false;
				}
				issue.blockedBy.push({ issue: 5 });
				return true;
			},
			() => outcomes(8).length === 1 && noRunIsLeft(),
			() => {
				assert.deepEqual([outcomes(8), lockIn(bare, 8)], [["alpha-8-builder-1 continue"], undefined], said());
				if (!quiet()) {
					return false;
				}
				issue.blockedBy.pop();
				return true;
			},
			() => outcomes(8).length === 2 && noRunIsLeft(),
		);
		try {
			assert.equal(await world.watch(), 0, said());
			assert.deepEqual(outcomes(8), ["alpha-8-builder-1 continue", "alpha-8-builder-2 ready"], said());
			assert.match(said(), /#8: waits, and spends no attempt: #5 is open/);
			assert.deepEqual(questions(), []);
			assert.deepEqual(issue.labels, [RUN]);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"a link removed while a run works changes nothing for that run, and the next run starts at once with no block Prerequisites",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, steps, outcomes, task, said, noRunIsLeft, questions } = worldOf();
		github.addIssue({ number: 5, created_at: minutesAgo(30) });
		const body = "Fake engine: continue";
		const blockedBy = [{ issue: 5 }];
		const issue = github.addIssue({ number: 8, labels: [RUN], created_at: minutesAgo(20), body, blockedBy });
		github.addComment(8, "@limen start with what is there");
		steps.push(
			() => {
				if (lockIn(bare, 8) === undefined) {
					return false;
				}
				issue.blockedBy.pop();
				return true;
			},
			() => outcomes(8).length === 2 && noRunIsLeft(),
		);
		try {
			assert.equal(await world.watch(), 0, said());
			assert.deepEqual(outcomes(8), ["alpha-8-builder-1 continue", "alpha-8-builder-2 ready"], said());
			assert.match(task("alpha-8-builder-1"), /^- #5 is open\. comment-\d+ asked to go on without it\.$/m);
			assert.doesNotMatch(task("alpha-8-builder-2"), /## Prerequisites/);
			assert.doesNotMatch(said(), /#8: waits/);
			assert.deepEqual(questions(), []);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"a builder that names a missing prerequisite asks nobody: its branch is pushed, only its own issue waits, a plain comment does not start it, and the next run goes on from the branch once the named change is on main",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, landOnMain, steps, outcomes, task, said, noRunIsLeft, questions, nothingHappensFor } =
			worldOf();
		github.addIssue({ number: 5, labels: ["run:away"], created_at: minutesAgo(30) });
		const issue = github.addIssue({
			number: 8,
			labels: [RUN],
			created_at: minutesAgo(20),
			body: "Fake engine: needs-5-8",
		});
		const quiet = nothingHappensFor(TICKS_WITH_NOTHING_TO_DO);
		let commit = "";
		steps.push(
			() => outcomes(8).length === 1 && noRunIsLeft(),
			() => {
				github.addComment(8, "The parser is nearly done.");
				return true;
			},
			() => {
				assert.deepEqual([outcomes(8), lockIn(bare, 8)], [["alpha-8-builder-1 blocked"], undefined], said());
				if (!quiet()) {
					return false;
				}
				commit = landOnMain(5, 50);
				return true;
			},
			() => outcomes(8).length === 2 && noRunIsLeft(),
		);
		try {
			assert.equal(await world.watch(), 0, said());
			assert.deepEqual(outcomes(8), ["alpha-8-builder-1 blocked", "alpha-8-builder-2 ready"], said());
			assert.deepEqual(questions(), []);
			assert.deepEqual(issue.labels, [RUN], "no needs-owner");
			assert.deepEqual(github.issues.get(5)?.labels, ["run:away"], "the named issue is not changed");
			assert.ok(!github.comments.some((comment) => comment.issue === 5));
			const [end] = github.comments.filter((comment) => comment.issue === 8);
			assert.ok(
				withoutHiddenLines(end?.body ?? "").startsWith(
					`The parser must land first.\n\n> [!NOTE]\n> The run ended **blocked** by [#5](https://github.com/${ALPHA}/issues/5). No answer is needed: the next run starts from this branch once that work is on \`main\`. To start now, comment \`@limen\`.`,
				),
				end?.body,
			);
			assert.deepEqual(runMarksOf(github, 8)[0]?.waitsFor, [5], "a run cannot wait for its own issue");
			const second = task("alpha-8-builder-2");
			assert.match(second, /The branch existed before this run/);
			assert.ok(second.includes(`\n- #5 landed on main with commit ${commit} of pull request #50.\n`), second);
			assert.match(second, /The parser is nearly done\./);
			assert.match(second, /outcome: blocked\)/);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);

test(
	"an explicit @limen starts the next run of a builder that named a prerequisite, and a named issue that does not exist gives one question instead of a silent wait",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, steps, outcomes, task, said, noRunIsLeft, questions, nothingHappensFor } = worldOf();
		github.addIssue({ number: 5, created_at: minutesAgo(30) });
		github.addIssue({ number: 8, labels: [RUN], created_at: minutesAgo(20), body: "Fake engine: needs-5" });
		github.addIssue({ number: 9, labels: [RUN], created_at: minutesAgo(10), body: "Fake engine: needs-404" });
		let request = 0;
		steps.push(
			() => outcomes(8).length === 1 && outcomes(9).length === 1 && noRunIsLeft(),
			() => {
				request = github.addComment(8, "@limen use the old parser").id;
				return true;
			},
			() => outcomes(8).length === 2 && noRunIsLeft(),
			nothingHappensFor(TICKS_WITH_NOTHING_TO_DO),
		);
		try {
			assert.equal(await world.watch(), 0, said());
			assert.deepEqual(outcomes(8), ["alpha-8-builder-1 blocked", "alpha-8-builder-2 ready"], said());
			const second = task("alpha-8-builder-2");
			assert.ok(second.includes(`\n- #5 is open. comment-${request} asked to go on without it.\n`), second);
			assert.deepEqual(outcomes(9), ["alpha-9-builder-1 blocked"]);
			assert.deepEqual(
				questions().map(({ issue }) => issue),
				[9],
			);
			assert.match(questions()[0]?.body ?? "", /issues\/404\) can't be read: GitHub finds no such issue/);
			assert.deepEqual(github.issues.get(9)?.labels, [RUN, "needs-owner"]);
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);
