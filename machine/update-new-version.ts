import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_NAME } from "../host/command-name.ts";
import { configPathOf } from "../host/config.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Answer, type Exec, succeeded } from "../host/exec.ts";
import { limenPlacesOf, variableThatNamesTheRuns } from "../host/limen-home.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import { entryOfCopy } from "../host/release-path.ts";
import type { CheckResult } from "./check.ts";
import { type DoctorFacts, shownPath } from "./doctor-facts.ts";

export type StagingFacts = DoctorFacts & { readonly copy: string; readonly tempFolder: string };
type NewVersion = { readonly commit: string; readonly short: string };
type Stage = { readonly app: string; readonly runsThatThisProcessHolds: string; readonly index: string };

const PREFIX_OF_A_STAGE = "limen-update-";
const FLAGS_OF_THE_LAUNCHER = ["--disable-warning=ExperimentalWarning"] as const;
const COMMAND_THAT_LOADS_THE_CONFIGURATION = "watch";
const MOST_MS_OF_THE_STAGED_WATCH = 30_000;

const stageIn = (folder: string): Stage => ({
	app: join(folder, "app"),
	runsThatThisProcessHolds: join(folder, "held"),
	index: join(folder, "index"),
});

function exportTheCommit(git: Exec, copy: string, commit: string, stage: Stage): void {
	const environment = { GIT_INDEX_FILE: stage.index };
	mkdirSync(stage.app);
	succeeded(git({ argv: ["read-tree", commit], cwd: copy, environment }), "git read-tree");
	const argv = ["checkout-index", "--all", `--prefix=${stage.app}/`];
	succeeded(git({ argv, cwd: copy, environment }), "git checkout-index");
}

function definedOf(environment: Readonly<Record<string, string | undefined>>): Record<string, string> {
	const defined: Record<string, string> = {};
	for (const [name, value] of Object.entries(environment)) {
		if (value !== undefined) {
			defined[name] = value;
		}
	}
	return defined;
}

function watchOfTheStage(facts: StagingFacts, stage: Stage, entry: string): Answer {
	const lock = takeWatchLock(stage.runsThatThisProcessHolds);
	if (typeof lock === "string") {
		throw new Error(lock);
	}
	const node = facts.program(facts.nodePath);
	return node({
		argv: [...FLAGS_OF_THE_LAUNCHER, entry, COMMAND_THAT_LOADS_THE_CONFIGURATION],
		cwd: stage.app,
		environment: { ...definedOf(facts.environment), ...variableThatNamesTheRuns(stage.runsThatThisProcessHolds) },
		timeoutMs: MOST_MS_OF_THE_STAGED_WATCH,
		onTimeout: { signal: "SIGKILL", name: `The staged ${COMMAND_NAME} watch` },
	});
}

const printedBy = (answer: Answer) =>
	[answer.stdout, answer.stderr]
		.map((text) => text.trim())
		.filter(Boolean)
		.join("\n");

function resultOfTheWatch(facts: StagingFacts, newest: NewVersion, answer: Answer): CheckResult {
	const places = limenPlacesOf(facts);
	if (answer.status === 0) {
		const config = shownPath(configPathOf(undefined, places).path, facts.home);
		const apps = shownPath(places.appsFile, facts.home);
		return { status: "pass", detail: `The new version (commit ${newest.short}) loads ${config} and ${apps}.` };
	}
	const printed = printedBy(answer) || "nothing";
	return {
		status: "fail",
		detail: `The new version (commit ${newest.short}) does not start on this machine. Its ${COMMAND_NAME} watch ended with exit code ${answer.status} and printed:\n${printed}`,
		fix: `Correct what the error names, then run ${COMMAND_NAME} update again. The copy and the running watch are as before.`,
	};
}

export function newVersionResult(facts: StagingFacts, newest: NewVersion): CheckResult {
	const folder = mkdtempSync(join(facts.tempFolder, PREFIX_OF_A_STAGE));
	try {
		const stage = stageIn(folder);
		exportTheCommit(facts.program("git"), facts.copy, newest.commit, stage);
		let entry: string;
		try {
			entry = entryOfCopy(stage.app);
		} catch (error) {
			return { status: "fail", detail: messageOf(error), fix: "Keep the installed set together." };
		}
		return resultOfTheWatch(facts, newest, watchOfTheStage(facts, stage, entry));
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
