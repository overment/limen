import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { RULE_FILE } from "../github/repository-rule.ts";
import { localRunsHere } from "../host/machine.ts";
import { branchHead, type FakeGitHub, runMarksOf } from "./fake-gh.ts";
import { lockIn } from "./locks-in-a-remote.ts";
import { pushCommit } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 20;
const MOST_TICKS = 600;
const RUN = "alpha-7-maintainer-1";
const BUILDER_RUN = "alpha-7-builder-1";
const MERGED_BY_CODE_WHEN_THE_CHECKS_PASS = '{ "review": "never", "merge": "ready" }';

function worldOf(behavior: string, isDone: (github: FakeGitHub) => boolean, labels = ["role:maintainer"]) {
	const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
	world.writeConfig({
		repositories: [ALPHA],
		places: ["mac"],
		limits: TIMES_LONGER_THAN_A_TEST,
		engine: FAKE_MODEL,
	});
	const github = world.githubOf(ALPHA);
	github.repositoryFiles.set(".github/limen.json", MERGED_BY_CODE_WHEN_THE_CHECKS_PASS);
	const body = `Fake engine: ${behavior}`;
	github.addIssue({ number: 7, labels: ["run:mac", ...labels], body, created_at: minutesAgo(10) });
	world.afterEachTick.push(({ number }) => {
		const over = isDone(github) && localRunsHere(world.runsRoot).length === 0;
		if (over || number >= MOST_TICKS) {
			world.controller.abort();
		}
	});
	const recordOf = (run: string, name: string) => readFileSync(join(world.folderOf(run).record, name), "utf8");
	return { world, github, bare: world.repositories[0]?.bare ?? "", recordOf };
}

const needsOwner = (github: FakeGitHub) => github.issues.get(7)?.labels.includes("needs-owner") === true;

test(
	"an issue with the label role:maintainer gets a maintainer run: its record says which guides it may change, its pull request opens, code never merges it although the rule merges a ready builder, and the owner is asked once",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, recordOf } = worldOf("commit-and-finish", needsOwner);
		world.afterEachTick.push(() => {
			const [pull] = github.pullRequests;
			if (pull && pull.files.length === 0) {
				pull.files.push("docs/tides.md");
			}
		});
		const tip = branchHead(bare, "main") ?? "";
		github.checks.set(tip, [{ name: "test", status: "completed", conclusion: "success" }]);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const said = world.lines.join("\n");
		const call = JSON.parse(recordOf(RUN, "engine-call.json"));
		assert.equal(call.role, "maintainer", said);
		assert.ok(call.argv.includes("--no-skills") && !call.argv.includes("--skill"));
		assert.match(
			recordOf(RUN, "task.md"),
			/every run loads: "AGENTS\.md"\. You may change them, project skills under \.agents\/skills\/ and other Markdown/,
		);
		const works = `- State of main: works at its commit ${tip}, the base of this run.\n- Passed there: test. `;
		assert.ok(recordOf(RUN, "task.md").includes(works), recordOf(RUN, "task.md"));
		const boundary = JSON.parse(recordOf(RUN, "boundary.json"));
		const base = branchHead(bare, "main");
		assert.deepEqual(boundary, {
			branch: "run/7",
			base,
			start: base,
			ruleFile: ".github/limen.json",
			guidesOfEveryRun: ["AGENTS.md"],
		});
		assert.deepEqual(
			runMarksOf(github, 7).map(({ run, role, outcome }) => [run, role, outcome]),
			[[RUN, "maintainer", "ready"]],
		);
		assert.deepEqual([github.pullRequests.length, github.pullRequests[0]?.state], [1, "open"]);
		assert.ok(!github.calls.some(({ argv }) => argv.includes("PUT")), said);
		const questions = github.comments.filter(({ body }) => body.includes("limen-merge-by-hand"));
		assert.equal(questions.length, 1);
		assert.match(questions[0]?.body ?? "", /^Please merge pull request .*docs\/tides\.md/);
		assert.equal(github.issues.get(7)?.state, "open");
	},
);

test(
	"a maintainer that ends nothing-to-do closes its issue and asks nobody; when the close fails once, the next tick closes it and writes no second comment",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare } = worldOf("nothing-to-do", ({ issues }) => issues.get(7)?.state === "closed");
		let failures = 0;
		github.failWhen = (argv) => {
			const fails = argv.slice(0, 2).join(" ") === "issue close" && failures === 0;
			failures += fails ? 1 : 0;
			return fails ? "HTTP 502" : undefined;
		};
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(failures, 1);
		assert.deepEqual([github.issues.get(7)?.state, github.issues.get(7)?.state_reason], ["closed", "completed"]);
		assert.equal(needsOwner(github), false);
		assert.equal(github.comments.length, 1);
		assert.match(github.comments[0]?.body ?? "", /^The guides already say it\.\n[\s\S]*nothing to change/);
		assert.deepEqual([lockIn(bare, 7), github.pullRequests.length], [undefined, 0]);
	},
);

test(
	"a comment that a maintainer did not see keeps its issue open after nothing-to-do: the next maintainer starts with the comment, and its end closes the issue",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare, recordOf } = worldOf(
			"nothing-to-do",
			({ issues }) => issues.get(7)?.state === "closed",
		);
		const states: (string | undefined)[] = [];
		world.afterEachTick.push(() => {
			if (states.length === 0 && lockIn(bare, 7)?.run === RUN) {
				const in10Seconds = new Date(world.parts.now() + 10_000).toISOString();
				github.addComment(7, "Look at the tide page too.", { created_at: in10Seconds });
			}
			states.push(...(lockIn(bare, 7) ? [github.issues.get(7)?.state] : []));
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual(
			runMarksOf(github, 7).map(({ run, outcome }) => [run, outcome]),
			[
				[RUN, "nothing-to-do"],
				["alpha-7-maintainer-2", "nothing-to-do"],
			],
		);
		assert.deepEqual([...new Set(states)], ["open"]);
		assert.match(recordOf("alpha-7-maintainer-2", "task.md"), /Look at the tide page too\./);
	},
);

test(
	"a builder that ends nothing-to-do still asks the owner; in a project with no maintainer it has no limit on the guides, so its first message and its record name none",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, recordOf } = worldOf("nothing-to-do", needsOwner, []);
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.equal(github.issues.get(7)?.state, "open");
		const { argv } = JSON.parse(recordOf(BUILDER_RUN, "engine-call.json"));
		assert.equal(argv[argv.indexOf("--skill") + 1], join(world.folderOf(BUILDER_RUN).work, "skills"));
		assert.doesNotMatch(recordOf(BUILDER_RUN, "task.md"), /guides that every run loads/);
		assert.equal(existsSync(join(world.folderOf(BUILDER_RUN).record, "boundary.json")), false);
	},
);

test(
	"in a project with a maintainer, also at a place of another machine, the first message of a builder names the guides that it leaves alone and the one exception, and its record holds the limit",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, bare, recordOf } = worldOf("nothing-to-do", needsOwner, []);
		world.writeConfig({
			repositories: [ALPHA],
			places: ["mac"],
			limits: TIMES_LONGER_THAN_A_TEST,
			engine: FAKE_MODEL,
			skills: { [ALPHA]: { project: true } },
		});
		const base = pushCommit(bare, {
			".agents/skills/tides/SKILL.md": "---\nname: tides\ndescription: Tides\n---\nBase.",
			[RULE_FILE]: '{ "maintainer": "linux", "context": ["rules.txt"] }',
			"rules.txt": "One.\n",
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.match(
			recordOf(BUILDER_RUN, "task.md"),
			/every run loads: "AGENTS\.md", "rules\.txt"\. A run with the role maintainer changes them\. Change one only where your own change makes it wrong/,
		);
		const { argv } = JSON.parse(recordOf(BUILDER_RUN, "engine-call.json"));
		const { work, code } = world.folderOf(BUILDER_RUN);
		assert.ok(argv.includes("--no-skills"));
		const first = argv.indexOf("--skill");
		assert.deepEqual(argv.slice(first, first + 4), [
			"--skill",
			join(work, "skills"),
			"--skill",
			join(code, ".agents/skills"),
		]);
		const { guidesOfEveryRun, base: ofTheRecord } = JSON.parse(recordOf(BUILDER_RUN, "boundary.json"));
		assert.deepEqual([guidesOfEveryRun, ofTheRecord], [["AGENTS.md", "rules.txt"], base]);
	},
);

test(
	"with room for two runs, only one of two upkeep issues starts, and a newer builder issue takes the other place",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, github, bare } = worldOf("sleep", () => false);
		const body = "Fake engine: sleep";
		github.addIssue({ number: 8, labels: ["run:mac", "role:maintainer"], body, created_at: minutesAgo(9) });
		const locked = () => [7, 8, 9].filter((issue) => lockIn(bare, issue));
		const seen: number[][] = [];
		world.afterEachTick.push(({ number }) => {
			seen.push(locked());
			if (number === 2) {
				github.addIssue({ number: 9, labels: ["run:mac"], body, created_at: minutesAgo(1) });
			}
			if (number === 5) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		assert.deepEqual([seen[0], seen.at(-1)], [[7], [7, 9]]);
		stopTheLiveEnginesIn(world.runsRoot);
	},
);
