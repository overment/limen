import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readIssue } from "../github/read.ts";
import { withTokens } from "../host/github-token.ts";
import { localRunsHere } from "../host/machine.ts";
import { BUILDER, REVIEWER } from "./app-command-world.ts";
import type { FakeGitHub as FakeAppsApi } from "./apps-fake-github.ts";
import { branchHead, FAKE_TOKEN } from "./fake-gh.ts";
import { asTheApps } from "./merge-world.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	stopTheLiveEnginesIn,
	TIMES_LONGER_THAN_A_TEST,
	watchWorld,
} from "./watch-world.ts";

const ENGINE_TIME_IN_EACH_TICK_MS = 20;
export const ISSUE = 7;

type ReviewChoices = {
	readonly labels?: string[];
	readonly rule?: string;
	readonly reviewer?: boolean;
	readonly limits?: Readonly<Record<string, number>>;
};

export function reviewWorld(api: FakeAppsApi, body: string, choices: ReviewChoices = {}) {
	const world = watchWorld([ALPHA], { realPauseMs: ENGINE_TIME_IN_EACH_TICK_MS });
	asTheApps(world, api, choices.reviewer ?? true);
	const limits = { ...TIMES_LONGER_THAN_A_TEST, ...choices.limits };
	world.writeConfig({ repositories: [ALPHA], places: ["mac"], limits, engine: FAKE_MODEL });
	const github = world.githubOf(ALPHA);
	if (choices.rule !== undefined) {
		github.repositoryFiles.set(".github/limen.json", choices.rule);
	}
	const labels = choices.labels ?? ["run:mac", "review"];
	github.addIssue({ number: ISSUE, title: "Add hello.txt", labels, body, created_at: minutesAgo(10) });
	const bare = world.repositories[0]?.bare ?? "";
	const asTheWriter = withTokens(github.exec, () => FAKE_TOKEN);
	const read = () => readIssue(asTheWriter, ALPHA, ISSUE, BUILDER.login);
	const marks = () => read().view.runs.map((mark) => `${mark.run} ${mark.outcome}`);
	const stopWhen = (over: () => boolean) =>
		world.afterEachTick.push(() => {
			if (over() && localRunsHere(world.runsRoot).length === 0) {
				world.controller.abort();
			}
		});
	const issue = () => github.issues.get(ISSUE);
	const endedOrAsked = () => issue()?.state === "closed" || issue()?.labels.includes("needs-owner") === true;
	const task = (run: string) => readFileSync(join(world.folderOf(run).record, "task.md"), "utf8");
	const reviewsByTheReviewer = () =>
		(github.pullRequests[0]?.reviews ?? []).filter((review) => review.user.login === REVIEWER.login);
	const headOfTheBranch = () => branchHead(bare, `run/${ISSUE}`);
	const actionLines = () => world.lines.filter((line) => line.startsWith(`${ALPHA}#`));
	const stopTheEngines = () => stopTheLiveEnginesIn(world.runsRoot);
	return {
		world,
		github,
		bare,
		read,
		marks,
		stopWhen,
		issue,
		endedOrAsked,
		task,
		reviewsByTheReviewer,
		headOfTheBranch,
		actionLines,
		stopTheEngines,
	};
}
