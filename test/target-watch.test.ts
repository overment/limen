import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { BOUNDARY_FILE, RESULT_FILE } from "../extension/record.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { RULE_FILE } from "../github/repository-rule.ts";
import { checkedTarget } from "../github/target-branch.ts";
import type { Exec } from "../host/exec.ts";
import { withTokens } from "../host/github-token.ts";
import { readLocalRun } from "../host/run-folder.ts";
import { confirmRecordedTarget } from "../host/target-guard.ts";
import { watchCommand } from "../host/watch.ts";
import { apiPathOf, branchHead, FAKE_TOKEN, ok } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { gitIn, pushCommit } from "./project-repository.ts";
import { reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import { ALPHA, FAKE_MODEL, TIMES_LONGER_THAN_A_TEST } from "./watch-world.ts";

const api = await fakeGitHubOfThisFile();
const target = "staging";
const policy = JSON.stringify({ review: "always", merge: "owner", context: ["VISION.md"], maintainer: "mac" });
const production = JSON.stringify({ review: "never", merge: "ready" });

function site() {
	const review = reviewWorld(api, "Fake reviewer: request-changes 1", { labels: ["run:mac"], rule: production });
	const { github, bare, world } = review;
	const base = pushCommit(
		bare,
		{ [RULE_FILE]: policy, "AGENTS.md": "target instructions", "VISION.md": "target vision" },
		target,
	);
	const main = pushCommit(bare, { [RULE_FILE]: production, "AGENTS.md": "production only" });
	github.repositoryFiles.set(`${RULE_FILE}?ref=${base}`, policy);
	const metadata = { full_name: ALPHA, private: true, visibility: "private", default_branch: "main" };
	const gh: Exec = (call) => (apiPathOf(call.argv) === `repos/${ALPHA}` ? ok(metadata) : world.parts.gh(call));
	world.writeConfig({
		repositories: [ALPHA],
		places: ["mac"],
		limits: TIMES_LONGER_THAN_A_TEST,
		engine: FAKE_MODEL,
		targetBranches: { [ALPHA]: target },
	});
	return {
		...review,
		gh,
		base,
		main,
		metadata,
		run: () => watchCommand([], { ...world.parts, gh }, world.controller.signal),
	};
}

test(
	"development branch supplies checkout, context, repair and fresh review but never auto-merge, and its field maintainer limits no builder; every run reads that the development branch is broken, although the release branch works",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = site();
		const { world, github, bare, main, base } = review;
		const check = { name: "test", status: "completed" };
		github.checks.set(main, [{ ...check, conclusion: "success" }]);
		github.checks.set(base, [{ ...check, conclusion: "failure", html_url: "https://ci.example/runs/9" }]);
		let approvedTicks = 0;
		review.stopWhen(() => {
			if (review.marks().length >= 4) {
				approvedTicks++;
			}
			return approvedTicks >= 3 || review.endedOrAsked() || world.ticks.length > 150;
		});
		try {
			assert.equal(await review.run(), 0);
			assert.deepEqual(
				review.marks(),
				[
					"alpha-7-builder-1 ready",
					"alpha-7-reviewer-2 request-changes",
					"alpha-7-builder-3 ready",
					"alpha-7-reviewer-4 approve",
				],
				world.lines.join("\n"),
			);
			const [pull] = github.pullRequests;
			assert.equal(github.pullRequests.length, 1);
			assert.equal(pull?.base, target);
			assert.equal(pull?.state, "open");
			assert.equal(review.issue()?.state, "open");
			assert.equal(review.reviewsByTheReviewer().at(-1)?.commit_id, review.headOfTheBranch());
			assert.equal(branchHead(bare, "main"), main);
			assert.equal(branchHead(bare, target), base);
			assert.equal(gitIn(bare, "rev-parse", "run/7~2"), base);
			for (const mark of review.marks()) {
				const folder = world.folderOf(mark.split(" ")[0] ?? "");
				const facts = readLocalRun(folder.record);
				assert.ok(facts);
				assert.equal(facts.targetBranch, target);
				const switched = { gh: review.gh, repository: ALPHA, markAuthor: "builder" };
				assert.throws(() => confirmRecordedTarget(switched, facts), /target .* changed/);
				assert.throws(() => confirmRecordedTarget({ ...switched, targetBranch: "next" }, facts), /target .* changed/);
				assert.equal(facts?.base, base);
				const fixed = readFileSync(join(folder.work, FIXED_PROMPT_FILE), "utf8");
				const message = readFileSync(join(folder.record, "task.md"), "utf8");
				assert.ok(
					message.includes(`- State of staging: broken at its commit ${base}, the base of this run.\n`),
					message,
				);
				assert.ok(
					message.includes(`failed on the commit ${base}: test (failure, https://ci.example/runs/9).`),
					message,
				);
				assert.ok(message.includes("- These failures are already on staging at that commit: "), message);
				assert.match(fixed, /target branch staging/);
				assert.match(fixed, /target instructions/);
				assert.match(fixed, /target vision/);
				assert.doesNotMatch(fixed, /production only/);
				assert.equal(
					existsSync(join(folder.record, BOUNDARY_FILE)),
					false,
					"maintainer has no effect with a target branch",
				);
			}
		} finally {
			review.stopTheEngines();
		}
	},
);

test(
	"a base switch after reading the reviewer verdicts prevents a review on the release branch",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const review = site();
		const { world, github } = review;
		const result = join(world.folderOf("alpha-7-reviewer-2").record, RESULT_FILE);
		let switched = false;
		const gh: Exec = (call) => {
			const response = review.gh(call);
			const pull = github.pullRequests[0];
			if (pull && apiPathOf(call.argv)?.includes(`/pulls/${pull.number}/reviews`) && existsSync(result)) {
				pull.base = "main";
				switched = true;
			}
			return response;
		};
		review.stopWhen(() => review.endedOrAsked() || world.ticks.length > 100);
		try {
			assert.equal(await watchCommand([], { ...world.parts, gh }, world.controller.signal), 0);
			assert.ok(switched, world.lines.join("\n"));
			assert.deepEqual(review.reviewsByTheReviewer(), []);
			assert.equal(github.pullRequests[0]?.state, "open");
			assert.ok(review.issue()?.labels.includes("needs-owner"), world.lines.join("\n"));
		} finally {
			review.stopTheEngines();
		}
	},
);

test("target verification refuses wrong visibility, default, missing branch, stale revision, missing or unsafe rule", () => {
	const { gh: exec, base, main, metadata, github } = site();
	const gh = withTokens(exec, () => FAKE_TOKEN);
	assert.equal(checkedTarget(gh, ALPHA, target, base).commit, base);
	assert.throws(() => checkedTarget(gh, ALPHA, "main"), /default branch/);
	assert.throws(() => checkedTarget(gh, ALPHA, "gone"));
	assert.throws(() => checkedTarget(gh, ALPHA, target, main), /revision/);
	metadata.visibility = "internal";
	assert.throws(() => checkedTarget(gh, ALPHA, target), /private/);
	metadata.visibility = "private";
	metadata.private = false;
	assert.throws(() => checkedTarget(gh, ALPHA, target), /private/);
	metadata.private = true;
	const key = `${RULE_FILE}?ref=${base}`;
	github.repositoryFiles.delete(key);
	assert.throws(() => checkedTarget(gh, ALPHA, target), /merge: owner/);
	for (const text of [production, "{", '{"merge":"owner"}', '{"review":"always"}']) {
		github.repositoryFiles.set(key, text);
		assert.throws(() => checkedTarget(gh, ALPHA, target));
	}
});
