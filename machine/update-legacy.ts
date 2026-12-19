import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { LOCAL_RUN_FILE, OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { parseRunId } from "../github/names.ts";
import { timeWithOffset } from "../host/clock.ts";
import { REPOSITORY_NAME } from "../host/config.ts";
import { type RunToDrain, runPidGoneOrRecycled } from "../host/machine.ts";
import { processPresence } from "../host/process.ts";
import { MOST_LOCAL_BYTES } from "../host/publication-receipt.ts";
import { type RunFolder, readLocalRun, runFolderOf } from "../host/run-folder.ts";

function legacyRecord(folder: RunFolder) {
	if (!lstatSync(folder.root).isDirectory() || !lstatSync(folder.record).isDirectory()) {
		return undefined;
	}
	const local = lstatSync(join(folder.record, LOCAL_RUN_FILE));
	if (!local.isFile() || local.nlink !== 1 || local.size > MOST_LOCAL_BYTES) {
		return undefined;
	}
	const over = lstatSync(join(folder.record, OVER_FILE), { throwIfNoEntry: false });
	const result = lstatSync(join(folder.record, RESULT_FILE), { throwIfNoEntry: false });
	if ((over && !over.isFile()) || (result && !result.isFile())) {
		return undefined;
	}
	const facts = readLocalRun(folder.record);
	if (!facts || !Number.isSafeInteger(facts.pid) || facts.pid <= 0) {
		return undefined;
	}
	timeWithOffset(facts.started);
	return { facts, hasResult: result !== undefined, over: over !== undefined };
}

export function legacyDotRuns(runs: string) {
	const pending: RunToDrain[] = [];
	const uncertain: string[] = [];
	const names = existsSync(runs) ? readdirSync(runs) : [];
	for (const name of names) {
		const id = name.startsWith(".") && parseRunId(name);
		if (!id) {
			continue;
		}
		const folder = runFolderOf(runs, name);
		let record: ReturnType<typeof legacyRecord>;
		try {
			record = legacyRecord(folder);
		} catch {
			record = undefined;
		}
		if (!record) {
			uncertain.push(folder.root);
			continue;
		}
		const { facts, hasResult, over } = record;
		if (
			facts.run !== name ||
			!REPOSITORY_NAME.test(facts.repository) ||
			facts.repository.split("/")[1] !== id.repository ||
			facts.issue !== id.issue ||
			facts.attempt !== id.attempt
		) {
			uncertain.push(folder.root);
			continue;
		}
		const presence = processPresence(facts.pid);
		if (over && runPidGoneOrRecycled(folder, facts, presence)) {
			continue;
		}
		if (presence === "denied" || presence === "unknown") {
			uncertain.push(folder.root);
		} else {
			pending.push({ folder, facts, hasResult, processAlive: presence === "live" });
		}
	}
	return { pending, uncertain };
}
