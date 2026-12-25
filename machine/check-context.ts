import { knowledgeOf, missingPin } from "../extension/knowledge.ts";
import type { Reference } from "../extension/references.ts";
import {
	type EntryAtACommit,
	MOST_BYTES_OF_THE_PROJECT_TEXT,
	projectFilesOf,
	projectTextCannotBeBuilt,
	withThousands,
} from "../github/project-text.ts";
import { CONTEXT_FIELD, FIRST_FILE_OF_THE_PROJECT_TEXT, RULE_FILE } from "../github/repository-rule.ts";
import type { Check, CheckResult } from "./check.ts";
import type { Reading } from "./reading.ts";

type OverTheContentsApi = { readonly path: string; readonly size: number };

const LIMIT = withThousands(MOST_BYTES_OF_THE_PROJECT_TEXT);
const capitalized = (sentence: string) => `${sentence.charAt(0).toUpperCase()}${sentence.slice(1)}.`;
const filesInWords = (count: number) => `${count} ${count === 1 ? "file" : "files"}`;

function fixOf(fileToChange: string | undefined, branch: string): string {
	if (fileToChange === undefined) {
		return `Shorten ${FIRST_FILE_OF_THE_PROJECT_TEXT} or a file that the field "${CONTEXT_FIELD}" of ${RULE_FILE} lists, or list fewer files, on ${branch}.`;
	}
	if (fileToChange === RULE_FILE) {
		return `Correct ${RULE_FILE} on ${branch}.`;
	}
	if (fileToChange === FIRST_FILE_OF_THE_PROJECT_TEXT) {
		return `Make ${FIRST_FILE_OF_THE_PROJECT_TEXT} a plain text file on ${branch}, or remove it.`;
	}
	return `Make ${JSON.stringify(fileToChange)} a plain text file on ${branch}, or take it out of the field "${CONTEXT_FIELD}" of ${RULE_FILE}.`;
}

async function checkKnowledge(reading: Reading, repository: string, pins: readonly Reference[]): Promise<CheckResult> {
	const config = reading.config();
	const grants = config.kind === "read" ? config.config.knowledge?.[repository.toLowerCase()] : undefined;
	const missing = missingPin(pins, grants);
	const fix = "Check the requested knowledge pins, machine grants and reviewed exports. See docs/knowledge.md.";
	if (missing) {
		return { status: "fail", detail: `No matching knowledge grant for ${missing.id}.`, fix };
	}
	try {
		await knowledgeOf(reading.settings().sandbox.hidden, pins);
	} catch (error) {
		return { status: "fail", detail: error instanceof Error ? error.message : "Knowledge unavailable.", fix };
	}
	return { status: "pass", detail: `Verified knowledge: ${pins.map((pin) => pin.id).join(", ")}.` };
}

async function contextResult(reading: Reading, repository: string): Promise<CheckResult> {
	const read = reading.repository(repository);
	const target = reading.targetBranch(repository);
	const branch = target ?? ("facts" in read ? read.facts.defaultBranch : "the default branch");
	const failed = (fault: string, fileToChange: string | undefined): CheckResult => ({
		status: "fail",
		detail: capitalized(projectTextCannotBeBuilt(repository, branch, fault)),
		fix: fixOf(fileToChange, target ?? "the default branch"),
	});
	let overTheContentsApi: OverTheContentsApi | undefined;
	const files = projectFilesOf((path): EntryAtACommit => {
		const entry = reading.entry(repository, path);
		if (entry.kind !== "over-the-contents-api") {
			return entry;
		}
		overTheContentsApi ??= { path, size: entry.size };
		return { kind: "file", bytes: new Uint8Array() };
	});
	if (overTheContentsApi !== undefined) {
		const { path, size } = overTheContentsApi;
		return failed(`${JSON.stringify(path)} is ${withThousands(size)} bytes, and the limit is ${LIMIT}`, path);
	}
	if ("fault" in files) {
		return failed(files.fault, files.fileToChange);
	}
	let sources = "";
	if (files.knowledge) {
		const result = await checkKnowledge(reading, repository, files.knowledge);
		if (result.status !== "pass") {
			return result;
		}
		sources = ` ${result.detail}`;
	}
	if (files.files.length === 0) {
		return {
			status: "pass",
			detail: `No ${FIRST_FILE_OF_THE_PROJECT_TEXT} and no listed file: a run gets no project text.${sources}`,
		};
	}
	const bytes = files.files.reduce((sum, file) => sum + file.bytes, 0);
	const names = files.files.map((file) => file.path).join(", ");
	const count = filesInWords(files.files.length);
	return {
		status: "pass",
		detail: `${count}, ${withThousands(bytes)} of the ${LIMIT} bytes that a run may get: ${names}.${sources}`,
	};
}

export const contextCheck = (reading: Reading, repository: string): Check => ({
	id: "context",
	title: "Project text",
	required: true,
	needs: reading.targetBranch(repository) === undefined ? "reach" : "target",
	run: () => contextResult(reading, repository),
});
