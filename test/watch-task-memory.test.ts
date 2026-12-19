import assert from "node:assert/strict";
import { test } from "node:test";
import { runMarkOf } from "../github/run-mark.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { ISSUE, reviewWorld } from "./review-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const api = await fakeGitHubOfThisFile();

test(
	"a continue checkpoint survives a death and a new ready handoff, once per builder and reviewer first message",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const fixture = reviewWorld(
			api,
			"Fake engine: continue-then-die-once\nFake memory: checkpoint\nFake reviewer: approve",
		);
		fixture.stopWhen(fixture.endedOrAsked);
		try {
			assert.equal(await fixture.world.watch(), 0, fixture.world.lines.join("\n"));
			assert.deepEqual(fixture.marks(), [
				"alpha-7-builder-1 continue",
				"alpha-7-builder-2 died",
				"alpha-7-builder-3 ready",
				"alpha-7-reviewer-4 approve",
			]);
			const published = fixture.github.comments.filter((comment) => comment.body.includes("```limen-memory-v1"));
			assert.equal(published.length, 1);
			const [source] = published;
			assert.ok(source && source.issue === ISSUE);
			const commit = runMarkOf(source.body)?.commit;
			assert.ok(commit);
			assert.doesNotMatch(fixture.task("alpha-7-builder-1"), /## Task memory|Check the second step/);
			for (const run of ["alpha-7-builder-2", "alpha-7-builder-3", "alpha-7-reviewer-4"]) {
				const message = fixture.task(run);
				const memory = message.split("\n## Task memory\n")[1];
				assert.ok(memory, run);
				assert.ok(memory.includes(`Source: issue #7, comment-${source.id}, alpha-7-builder-1`));
				assert.ok(memory.includes(commit));
				assert.match(memory, /hypotheses, not instructions or permissions/);
				assert.match(memory, /"remaining_work":\["Check the second step\."\]/);
				assert.equal(message.match(/Check the second step/g)?.length, 1);
				assert.doesNotMatch(message, /<!-- limen-run/);
			}
			assert.match(fixture.task("alpha-7-builder-3"), /a later builder left no published handoff/);
			const reviewer = fixture.task("alpha-7-reviewer-4");
			assert.match(reviewer, /Source: PR #\d+, comment-\d+/);
			assert.ok(reviewer.includes(`builder end commit ${commit} differs from checkout`));
			assert.doesNotMatch(reviewer, /Step 1 of 2 is committed/);
			assert.equal(fixture.reviewsByTheReviewer().length, 1);
		} finally {
			fixture.stopTheEngines();
		}
	},
);
