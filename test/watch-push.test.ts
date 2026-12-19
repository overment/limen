import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import { localRunsHere } from "../host/machine.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { commandWorld } from "./command-world.ts";
import { branchHead } from "./fake-gh.ts";
import { IDENTITY } from "./repository-templates.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, BETA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST, watchWorld } from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 50;
const RENEW_EACH_FOURTH_TICK_OF_THE_TEST_CLOCK_MS = 60_000;
const EXIT_WHEN_A_COMMIT_IS_NO_ANCESTOR = 1;
const ALPHA_PUSHED = /^octo\/alpha#1: pushed [0-9a-f]{7} of alpha-1-builder-1$/;
const ALPHA_RENEWED = /^octo\/alpha#1: renewed alpha-1-builder-1$/;
const BETA_RENEWED_AND_PUSHED = /^rook\/beta#2: renewed beta-2-builder-1 and pushed [0-9a-f]{7}$/;
const RUN = "alpha-7-builder-1";
const PUSHED = /^pushed [0-9a-f]{7} of alpha-7-builder-1$/;
const REJECTED = `the push of ${RUN} failed`;
const RENEWALS_OF_TWO_TICKS = 2;

const env = withoutLocalGitVariables();
const gitIn = (folder: string, ...argv: string[]) =>
	execFileSync("git", argv, { cwd: folder, env, encoding: "utf8" }).trim();

test(
	"of two repositories of one watch, the one that pushOnEvents names pushes a commit when its branch moved and nothing at a renew, and the other pushes at a renew; each publishes a branch that its run squashed after that push",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA, BETA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
		const limits = { ...TIMES_LONGER_THAN_A_TEST, renewMs: RENEW_EACH_FOURTH_TICK_OF_THE_TEST_CLOCK_MS };
		world.writeConfig({ repositories: [ALPHA, BETA], pushOnEvents: [ALPHA], limits, engine: FAKE_MODEL });
		const [alpha, beta] = [world.githubOf(ALPHA), world.githubOf(BETA)];
		const bareOf = (name: string) => world.repositories.find((each) => each.name === name)?.bare ?? "";
		const [bareOfAlpha, bareOfBeta] = [bareOf(ALPHA), bareOf(BETA)];
		alpha.addIssue({ number: 1, labels: ["run:mac"], body: "Fake engine: squash-when-the-test-says-go-on" });
		beta.addIssue({ number: 2, labels: ["run:mac"], body: "Fake engine: squash-when-the-test-says-go-on" });
		const seen = (line: RegExp) => world.lines.some((each) => line.test(each));
		let pushedBeforeTheSquash: string | undefined;
		let pushedAtARenewBeforeTheSquash: string | undefined;
		world.afterEachTick.push(() => {
			const bothWait = seen(ALPHA_PUSHED) && seen(ALPHA_RENEWED) && seen(BETA_RENEWED_AND_PUSHED);
			if (pushedBeforeTheSquash === undefined && bothWait) {
				pushedBeforeTheSquash = branchHead(bareOfAlpha, "run/1");
				pushedAtARenewBeforeTheSquash = branchHead(bareOfBeta, "run/2");
				writeFileSync(join(world.folderOf("alpha-1-builder-1").record, "go-on"), "");
				writeFileSync(join(world.folderOf("beta-2-builder-1", BETA).record, "go-on"), "");
			}
			const bothRunsEnded = pushedBeforeTheSquash !== undefined && localRunsHere(world.runsRoot).length === 0;
			if (bothRunsEnded) {
				world.controller.abort();
			}
		});
		assert.equal(await world.watch(), 0, world.lines.join("\n"));
		const said = world.lines.join("\n");
		assert.match(world.lines.find((line) => line.startsWith("limen watch on")) ?? "", / for octo\/alpha\.$/, said);
		assert.ok(world.lines.includes(`${ALPHA}#1: published alpha-1-builder-1: ready`), said);
		assert.ok(world.lines.includes(`${BETA}#2: published beta-2-builder-1: ready`), said);
		assert.ok(!world.lines.some((line) => /^octo\/alpha#1: renewed .+ and pushed/.test(line)), said);
		assert.ok(!world.lines.some((line) => /^rook\/beta#2: pushed /.test(line)), said);
		const published = branchHead(bareOfAlpha, "run/1") ?? "";
		assert.ok(pushedBeforeTheSquash && published && published !== pushedBeforeTheSquash, said);
		const isAncestor = spawnSync(
			"git",
			["--git-dir", bareOfAlpha, "merge-base", "--is-ancestor", pushedBeforeTheSquash, published],
			{ env },
		);
		assert.equal(
			isAncestor.status,
			EXIT_WHEN_A_COMMIT_IS_NO_ANCESTOR,
			"the squash replaced the commit that was pushed",
		);
		assert.equal(gitIn(bareOfAlpha, "rev-list", "--count", "main..run/1"), "1");
		assert.equal(
			gitIn(bareOfAlpha, "ls-tree", "--name-only", "run/1", "early.txt", "hello.txt"),
			"early.txt\nhello.txt",
		);
		const { pushed, branchOnRemote, pushing } = world.localRun("alpha-1-builder-1");
		assert.deepEqual(
			{ pushed, branchOnRemote, pushing },
			{ pushed: published, branchOnRemote: true, pushing: undefined },
		);
		assert.equal(alpha.pullRequests[0]?.head, "run/1");
		const publishedAtARenew = branchHead(bareOfBeta, "run/2");
		assert.ok(pushedAtARenewBeforeTheSquash && publishedAtARenew !== pushedAtARenewBeforeTheSquash, said);
		assert.equal(gitIn(bareOfBeta, "rev-list", "--count", "main..run/2"), "1");
		assert.equal(world.localRun("beta-2-builder-1", BETA).pushed, publishedAtARenew);
		assert.equal(beta.pullRequests[0]?.head, "run/2");
	},
);

test(
	"on events, the person's commit stays and the lease renews: the watch reports one rejection per head before and after a squash, and publication stops with the final rejection in its comment",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, onLine, run } = commandWorld("squash-then-wait-to-finish", ["run:mac"], true);
		const { code, record } = world.folderOf(RUN);
		const commitIn = (clone: string, file: string) => {
			writeFileSync(join(clone, file), `${file}\n`);
			gitIn(clone, "add", file);
			gitIn(clone, ...IDENTITY, "commit", "-q", "-m", `Add ${file}`);
			return gitIn(clone, "rev-parse", "HEAD");
		};
		let ofThePerson = "";
		let beforeTheSquash = "";
		let rejected = false;
		let renewalsAfterTheRejection = 0;
		onLine.push((line) => {
			if (ofThePerson === "" && PUSHED.test(line)) {
				const clone = join(world.base, "person");
				gitIn(world.base, "clone", "-q", "--branch", "run/7", world.bare, clone);
				ofThePerson = commitIn(clone, "person.txt");
				gitIn(clone, "push", "-q", "origin", "run/7");
				beforeTheSquash = commitIn(code, "next.txt");
			}
			if (line.startsWith(REJECTED) && !line.includes(beforeTheSquash)) {
				writeFileSync(join(record, "finish"), "");
			}
			rejected ||= line.startsWith(REJECTED);
			renewalsAfterTheRejection += rejected && line === `renewed ${RUN}` ? 1 : 0;
			const aLaterTickTriedTheSamePushAgain = renewalsAfterTheRejection === RENEWALS_OF_TWO_TICKS;
			if (aLaterTickTriedTheSamePushAgain && line === `renewed ${RUN}`) {
				writeFileSync(join(record, "go-on"), "");
			}
		});
		assert.equal(await run({ limits: { ...PROPOSED_LIMITS, renewMs: 1 } }), 0);
		const said = lines.join("\n");
		const afterTheSquash = gitIn(code, "rev-parse", "run/7");
		assert.notEqual(afterTheSquash, beforeTheSquash, said);
		const reason = (head: string) =>
			`git push failed (exit 1): To ${world.bare}; ! [rejected] ${head} -> run/7 (stale info); ` +
			`error: failed to push some refs to '${world.bare}'`;
		const rejection = (head: string) => `${REJECTED}: ${reason(head)}; the next tick tries again`;
		const rejections = lines.filter((line) => line.startsWith(REJECTED));
		assert.ok(renewalsAfterTheRejection >= RENEWALS_OF_TWO_TICKS, said);
		assert.deepEqual(rejections, [rejection(beforeTheSquash), rejection(afterTheSquash)], said);
		assert.ok(!lines.some((line) => line.startsWith("renew failed")), said);
		const ended = lines.find((line) => line.startsWith(`ended ${RUN}: ready, but `)) ?? "";
		const failure = `the push of the branch failed: ${reason(afterTheSquash)}`;
		assert.equal(ended, `ended ${RUN}: ready, but ${failure}; the label needs-owner is set`, said);
		assert.equal(branchHead(world.bare, "run/7"), ofThePerson);
		const comments = world.github.comments.filter((comment) => comment.issue === 7).map((comment) => comment.body);
		const asked = comments.find((body) => body.startsWith("The run finished, but publication stopped.")) ?? "";
		assert.ok(asked.includes(`\n- Reason: ${failure}\n`), comments.join("\n\n"));
		assert.ok(world.github.issues.get(7)?.labels.includes(NEEDS_OWNER_LABEL));
		assert.equal(world.github.pullRequests.length, 0);
	},
);
