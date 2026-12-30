import assert from "node:assert/strict";
import { test } from "node:test";
import type { MarkLine as RunMark } from "../github/run-mark.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import { commandWorld } from "./command-world.ts";
import { markLine } from "./fake-gh.ts";
import { REPOSITORY } from "./host-world.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";

const mark = (fields: Partial<RunMark>): RunMark => ({
	run: "alpha-7-builder-1",
	role: "builder",
	machine: "other",
	state: "claimed",
	outcome: "",
	sawUpTo: Date.now(),
	lastSeen: Date.now(),
	endedAt: null,
	...fields,
});
const LAST = `This machine holds no local run of ${REPOSITORY}#7.`;

const died = { state: "ended", outcome: "died", endedAt: Date.now() } as const;
const deathsOnTheIssue = (count: number) =>
	Array.from({ length: count }, (_each, index) =>
		markLine(mark({ ...died, run: `alpha-7-builder-${index + 1}`, sawUpTo: Date.now() })),
	);

test(
	"two deaths in a row ask nobody and start nothing inside their backoff; the owner is asked once the request had 8 runs, and the line says why",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const inTheBackoff = commandWorld("commit-and-finish", ["run:mac"]);
		for (const comment of deathsOnTheIssue(2)) {
			inTheBackoff.world.github.addComment(7, comment);
		}
		assert.equal(await inTheBackoff.run(), 0);
		assert.deepEqual(inTheBackoff.lines.slice(1), [LAST]);
		assert.deepEqual(inTheBackoff.world.github.issues.get(7)?.labels, ["run:mac"]);
		const command = commandWorld("commit-and-finish", ["run:mac"]);
		for (const comment of deathsOnTheIssue(PROPOSED_LIMITS.mostRunsForOneIssue)) {
			command.world.github.addComment(7, comment);
		}
		assert.equal(await command.run(), 0);
		assert.deepEqual(command.lines.slice(1), ["asked the owner on #7: the newest request had 8 runs", LAST]);
		assert.deepEqual(command.world.github.issues.get(7)?.labels, ["run:mac", "needs-owner"]);
		const question = command.world.github.comments.at(-1)?.body ?? "";
		assert.deepEqual(question.split("\n\n").slice(-6), [
			"- Reason: the newest request had 8 runs",
			"@octo: the next comment here of a person who may start work is the answer, unless it starts with a mention of somebody. It removes `needs-owner` and starts a new run.",
			"<!-- limen-owner-needed -->",
			'<!-- limen-budget {"run":"alpha-7-builder-8"} -->',
			'<!-- limen-limit {"kind":"total-runs","count":8,"limit":8} -->',
			"---\nRun loop · studio · sandbox-exec · builder · fake/fake-model off",
		]);
	},
);
