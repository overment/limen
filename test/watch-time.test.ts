import assert from "node:assert/strict";
import { existsSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ENGINE_OUTPUT_FILE, TASK_FILE } from "../extension/record.ts";
import { readIssue } from "../github/read.ts";
import { withTokens } from "../host/github-token.ts";
import { processAlive } from "../host/process.ts";
import { BUILDER_OF_THE_WORLDS, FAKE_TOKEN } from "./fake-gh.ts";
import { TEST_THAT_STARTS_PROCESSES } from "./session.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const RUN = "alpha-7-builder-1";
const STALL_MS = 600_000;
const SILENT_FOR_LONGER_THAN_THE_LIMIT_MS = STALL_MS + 60_000;
const MOST_TICKS = 30;

test(
	"a live run whose engine wrote nothing for longer than stallMs, by the clock of the test and a modification time that the test sets, is ended died with one comment from the loop, and the same tick ends its process group",
	TEST_THAT_STARTS_PROCESSES,
	async () => {
		const world = watchWorld([ALPHA], { realPauseMs: 50 });
		const limits = { ...TIMES_LONGER_THAN_A_TEST, stallMs: STALL_MS };
		world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits, engine: FAKE_MODEL });
		const github = world.githubOf(ALPHA);
		github.addIssue({ number: 7, labels: ["run:mac"], body: "Fake engine: sleep", created_at: minutesAgo(10) });
		const record = world.folderOf(RUN).record;
		const output = join(record, ENGINE_OUTPUT_FILE);
		const endLine = `${ALPHA}#7: ended ${RUN}: died, because the engine of the run wrote nothing for 10 minutes`;
		let silencedFirstAtTick = 0;
		let endedAtTick = 0;
		const ended = () => world.lines.find((line) => line.startsWith(endLine));
		const engineOfTheEndLine = () => Number(/; ended the engine process (\d+)/.exec(ended() ?? "")?.[1]);
		let theEngineLivesOneTickAfterTheEnd: boolean | undefined;
		world.afterEachTick.push((tick) => {
			if (endedAtTick > 0 && tick.number === endedAtTick + 1) {
				theEngineLivesOneTickAfterTheEnd = processAlive(engineOfTheEndLine());
			}
			endedAtTick ||= ended() === undefined ? 0 : tick.number;
			if (existsSync(output) && endedAtTick === 0) {
				const longAgo = new Date(world.parts.now() - SILENT_FOR_LONGER_THAN_THE_LIMIT_MS);
				utimesSync(output, longAgo, longAgo);
				silencedFirstAtTick ||= tick.number;
			}
			if ((endedAtTick > 0 && tick.number > endedAtTick) || tick.number >= MOST_TICKS) {
				world.controller.abort();
			}
		});
		try {
			assert.equal(await world.watch(), 0);
			const reason = "the engine of the run wrote nothing for 10 minutes";
			assert.ok(endedAtTick > 0, world.lines.join("\n"));
			assert.ok(
				silencedFirstAtTick > 0 && endedAtTick <= silencedFirstAtTick + 2,
				`${silencedFirstAtTick} ${endedAtTick}`,
			);
			assert.match(ended() ?? "", /for 10 minutes; ended the engine process \d+/);
			assert.equal(theEngineLivesOneTickAfterTheEnd, false, "the tick of the end ended the engine");
			assert.ok(!world.lines.some((line) => line.includes("stopped the process")), world.lines.join("\n"));
			const view = readIssue(
				withTokens(github.exec, () => FAKE_TOKEN),
				ALPHA,
				7,
				BUILDER_OF_THE_WORLDS.login,
			).view;
			assert.deepEqual(
				view.runs.map((mark) => `${mark.run} ${mark.state} ${mark.outcome}`),
				[`${RUN} ended died`],
			);
			const comments = github.comments.filter((comment) => comment.issue === 7 && comment.body.includes("limit"));
			assert.equal(comments.length, 1);
			const body = comments[0]?.body ?? "";
			assert.ok(body.startsWith(`Run ${RUN} exceeded its time limit (\`stallMs\`).`), body);
			assert.ok(body.includes("Any pushed commits remain on the run's branch."), body);
			assert.ok(body.includes(`- Reason: ${reason}`), body);
			assert.match(body, /\nRun loop · studio · /);
			const task = readFileSync(join(record, TASK_FILE), "utf8");
			assert.ok(task.includes("- Most time with no output: code ends this run when it writes nothing for 10 minutes"));
			assert.ok(task.includes("- Most time of the run: code ends this run 120 minutes after its start."));
		} finally {
			stopTheLiveEnginesIn(world.runsRoot);
		}
	},
);
