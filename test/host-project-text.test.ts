import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { commandWorld } from "./command-world.ts";
import { runMarksOf } from "./fake-gh.ts";
import { REPOSITORY } from "./host-world.ts";
import { PROJECT_TEXTS_THAT_CANNOT_BE_BUILT, pushCommit, ruleListing, sentenceOf } from "./project-repository.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const RUN = "alpha-7-builder-1";
const LINE_OF_A_QUESTION = "<!-- limen-owner-needed -->";

test(
	"a run starts with the project text of the head of the default branch, not of its own branch, in its fixed prompt",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const { world, lines, run } = commandWorld();
		const base = pushCommit(world.bare, {
			"AGENTS.md": "# Agents of alpha\n",
			".github/limen.json": ruleListing("spec/vision.md"),
			"spec/vision.md": "# Vision of alpha\n",
		});
		pushCommit(world.bare, { "AGENTS.md": "# Agents of the branch of the run\n" }, "run/7");
		assert.equal(await run(), 0);
		assert.match(lines[2] ?? "", /^claimed attempt 1 of #7 and started alpha-7-builder-1: engine process \d+$/);
		const fixedPrompt = readFileSync(join(world.folderOf(RUN).work, "AGENTS.override.md"), "utf8");
		assert.ok(
			fixedPrompt.endsWith(
				[
					`Repository ${REPOSITORY} · default branch main · commit ${base}`,
					'<project_file path="AGENTS.md">\n# Agents of alpha\n</project_file>',
					'<project_file path="spec/vision.md">\n# Vision of alpha\n</project_file>\n',
				].join("\n"),
			),
			fixedPrompt,
		);
	},
);

const FAULT_WITH_LINKS_IN_ITS_SENTENCE = "a listed path that the commit does not hold";

test(
	"a listed path that the commit does not hold: the run ends died with one comment that names the fault and holds the ended mark, no engine starts, and the owner is asked one time with the sentence of the fault",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const [, files, fault] =
			PROJECT_TEXTS_THAT_CANNOT_BE_BUILT.find(([name]) => name === FAULT_WITH_LINKS_IN_ITS_SENTENCE) ??
			assert.fail(FAULT_WITH_LINKS_IN_ITS_SENTENCE);
		const { world, lines, run } = commandWorld();
		const base = pushCommit(world.bare, files);
		assert.equal(await run(), 0);
		const line = lines[2] ?? "";
		assert.match(line, /^ended alpha-7-builder-1: died, because the start failed: the project text of /);
		assert.match(line, /, and no engine started; asked the owner on #7: the project text of /);
		const sentence = line.slice(line.lastIndexOf("the project text of"));
		assert.match(sentence, sentenceOf(REPOSITORY, base, fault));
		assert.equal(await run(), 0, "a second pass of the loop");
		assert.deepEqual(
			runMarksOf(world.github, 7).map((mark) => [mark.run, mark.state, mark.outcome]),
			[[RUN, "ended", "died"]],
		);
		assert.deepEqual(world.github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		const questions = world.github.comments.filter((comment) => comment.body.includes(LINE_OF_A_QUESTION));
		assert.equal(questions.length, 1);
		assert.ok(questions[0]?.body.includes(`- Reason: ${sentence}\n`), questions[0]?.body);
		const ends = world.github.comments.filter((comment) => comment.body.includes("<!-- limen-run "));
		assert.equal(ends.length, 1, "one comment holds the ended mark");
		assert.ok(ends[0]?.body.includes(`- Reason: the start failed: ${sentence}\n`), ends[0]?.body);
		const { record, work } = world.folderOf(RUN);
		assert.deepEqual(readdirSync(work), ["code"]);
		assert.equal(existsSync(join(record, "engine.jsonl")), false, "no engine wrote output");
		assert.equal(existsSync(join(record, "local.json")), false, "no engine process was recorded");
	},
);
