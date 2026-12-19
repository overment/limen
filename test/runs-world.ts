import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { openRunRecord } from "../extension/record.ts";
import { runId } from "../github/names.ts";
import { type LocalRunFacts, markOver, runFolderName, runFolderOf, writeLocalRun } from "../host/run-folder.ts";

const PROCESS_ID_THAT_NO_PROCESS_HOLDS = 2 ** 22 + 1;
export const DAY_MS = 24 * 60 * 60 * 1000;

type RunInTheWorld = {
	readonly repository: string;
	readonly issue: number;
	readonly pid?: number;
	readonly started: number;
	readonly over?: number;
};

export function moveToLegacyFolder(runsRoot: string, repository: string, run: string): void {
	renameSync(runFolderOf(runsRoot, runFolderName(repository, run)).root, runFolderOf(runsRoot, run).root);
}

export function putRun(runsRoot: string, run: RunInTheWorld, layout: "legacy" | "scoped" = "legacy"): string {
	const name = runId({ repository: run.repository.split("/")[1] ?? "", issue: run.issue, role: "builder", attempt: 1 });
	const folderName = layout === "scoped" ? runFolderName(run.repository, name) : name;
	const folder = runFolderOf(runsRoot, folderName);
	mkdirSync(join(folder.code, ".git"), { recursive: true });
	const record = openRunRecord(folder.record);
	const facts: LocalRunFacts = {
		repository: run.repository,
		issue: run.issue,
		run: name,
		attempt: 1,
		pid: run.pid ?? PROCESS_ID_THAT_NO_PROCESS_HOLDS,
		branch: `run/${run.issue}`,
		defaultBranch: "main",
		base: "b",
		pushed: "b",
		branchOnRemote: false,
		started: run.started,
		model: "fake/fake-model",
		sandbox: "none",
	};
	writeLocalRun(record, facts);
	if (run.over !== undefined) {
		markOver(folder.record, run.over);
	}
	return folderName;
}
