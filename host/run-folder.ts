import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inPrivateRecord, LOCAL_RUN_FILE, OVER_FILE, openRunRecord, type RunRecord } from "../extension/record.ts";
import { isARoleOfAnIssue, ROLE_WHEN_NONE_IS_NAMED, type Role } from "../extension/roles.ts";
import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { checkoutOf, FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { fieldsOf, numberIn, parseJson, textIn, textOrEmpty } from "../github/api-json.ts";
import { commitNamed, fileNamed } from "../github/documents.ts";
import { hasRunIdShape, parseRunId } from "../github/names.ts";
import {
	entriesAtCommit,
	type ProjectFile,
	projectFilesOf,
	projectTextCannotBeBuilt,
	withThousands,
} from "../github/project-text.ts";
import { FIRST_FILE_OF_THE_PROJECT_TEXT, type RunFields } from "../github/repository-rule.ts";
import { type ChecksRepair, checksRepairIn } from "../github/run-mark.ts";
import { FULL_COMMIT } from "./build.ts";
import type { Exec } from "./exec.ts";
import { type Folder, inFolder, namesIn } from "./preview-tree.ts";

export type RunFolder = {
	readonly root: string;
	readonly work: string;
	readonly code: string;
	readonly record: string;
};

type ProjectOfTheRun = {
	readonly repository: string;
	readonly defaultBranch: string;
	readonly targetBranch?: string | undefined;
	readonly commit: string;
	readonly files: readonly ProjectFile[];
};

export const PROMPTS_OF_THIS_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "prompts");
export const MOST_BYTES_OF_THE_TEXT_OF_LIMEN = 15 * 1024;
const LAST_LINE_BREAK = "\n";

export const MOST_LOCAL_BYTES = 64 * 1024;
export const WORK_FOLDER = "work";
export const RECORD_FOLDER = "record";

const SCOPE_SEPARATOR = "+";
const REPOSITORY_KEY_HEX_DIGITS = 24;

export function runFolderName(repository: string, run: string): string {
	const key = createHash("sha256").update(repository).digest("hex").slice(0, REPOSITORY_KEY_HEX_DIGITS);
	return `${key}${SCOPE_SEPARATOR}${run}`;
}

export function runFolderScope(name: string, facts: LocalRunFacts) {
	if (!name.includes(SCOPE_SEPARATOR)) {
		return "legacy";
	}
	return name === runFolderName(facts.repository, facts.run) ? "match" : "mismatch";
}

export function matchesRunFolder(name: string, facts: LocalRunFacts): boolean {
	const scope = runFolderScope(name, facts);
	return scope === "match" || (scope === "legacy" && name === facts.run);
}

export function runFolderOf(runsRoot: string, name: string): RunFolder {
	if (!name || name === "." || name === ".." || name.includes("/")) {
		throw new Error(`Not a single run folder name: ${name}`);
	}
	const root = join(runsRoot, name);
	const work = join(root, WORK_FOLDER);
	return { root, work, code: checkoutOf(work), record: join(root, RECORD_FOLDER) };
}

const promptOf = (prompts: string, ...path: string[]) => readFileSync(join(prompts, ...path), "utf8").trim();

function fileInItsTags({ path, text }: ProjectFile): string {
	const end = text.endsWith(LAST_LINE_BREAK) ? "" : LAST_LINE_BREAK;
	return `<project_file path=${JSON.stringify(path)}>\n${text}${end}</project_file>`;
}

function projectSection(project: ProjectOfTheRun, prompts: string): string {
	const { repository, defaultBranch, commit } = project;
	const kind = project.targetBranch ? "target" : "default";
	const facts = `Repository ${repository} · ${kind} branch ${defaultBranch} · commit ${commit}`;
	return `\n${promptOf(prompts, "project.md")}\n\n${facts}\n${project.files.map(fileInItsTags).join("\n")}\n`;
}

export function fixedPromptOf(role: Role, project?: ProjectOfTheRun, prompts = PROMPTS_OF_THIS_PACKAGE): string {
	const contractAndRole = `${promptOf(prompts, "contract.md")}\n\n${promptOf(prompts, "roles", `${role}.md`)}\n`;
	const withProject = project !== undefined && project.files.length > 0;
	return withProject ? `${contractAndRole}${projectSection(project, prompts)}` : contractAndRole;
}

function bytesOfTheTextOfLimen(fixedPrompt: string, project: ProjectOfTheRun | undefined): number {
	const ofTheProject = (project?.files ?? []).reduce((sum, file) => sum + file.bytes, 0);
	return Buffer.byteLength(fixedPrompt) - ofTheProject;
}

export function writeFixedPrompt(folder: RunFolder, fixedPrompt: string): void {
	writeFileSync(join(folder.work, FIXED_PROMPT_FILE), fixedPrompt);
}

export function createRunFolder(runsRoot: string, name: string): { folder: RunFolder; record: RunRecord } {
	const folder = runFolderOf(runsRoot, name);
	if (existsSync(folder.root)) {
		throw new Error(`The run folder already exists: ${folder.root}`);
	}
	mkdirSync(folder.work, { recursive: true });
	return { folder, record: openRunRecord(folder.record) };
}

function containsOnly(folder: Folder, ...expected: string[]) {
	const remaining = new Set(expected);
	for (const name of namesIn(folder)) {
		if (!remaining.delete(name)) {
			return false;
		}
	}
	return remaining.size === 0;
}

function onlyEmptyRunFolders(run: Folder) {
	if (!containsOnly(run, RECORD_FOLDER, WORK_FOLDER)) {
		return false;
	}
	return inFolder(run, RECORD_FOLDER, (record) => {
		return containsOnly(record) && inFolder(run, WORK_FOLDER, (work) => containsOnly(work));
	});
}

export function emptyStart(root: string | Folder, name: string): boolean {
	if (!hasRunIdShape(name)) {
		return false;
	}
	const inspect = (parent: Folder) => inFolder(parent, name, onlyEmptyRunFolders);
	try {
		if (typeof root !== "string") {
			return inspect(root);
		}
		return inPrivateRecord(root, (path) => inspect({ path, device: statSync(path, { bigint: true }).dev })) ?? false;
	} catch {
		return false;
	}
}

type FixedPromptOfTheRun =
	| (RunFields & { readonly text: string; readonly guides: readonly string[] })
	| { readonly fault: string };
type Base = Omit<ProjectOfTheRun, "files">;

export function fixedPromptOfTheRun(git: Exec, code: string, role: Role, base: Base): FixedPromptOfTheRun {
	const { repository, commit } = base;
	const at = commitNamed(repository, commit);
	const cannotBeBuilt = (fault: string) => ({ fault: projectTextCannotBeBuilt(repository, at, fault) });
	const read = projectFilesOf(entriesAtCommit(git, code, commit), (path, label) =>
		fileNamed(repository, commit, path, label),
	);
	if ("fault" in read) {
		return cannotBeBuilt(read.fault);
	}
	const { files, ...fields } = read;
	const project = { ...base, files };
	const text = fixedPromptOf(role, project);
	const ofLimen = bytesOfTheTextOfLimen(text, project);
	if (ofLimen > MOST_BYTES_OF_THE_TEXT_OF_LIMEN) {
		const limit = withThousands(MOST_BYTES_OF_THE_TEXT_OF_LIMEN);
		return cannotBeBuilt(`the text that Limen writes is ${withThousands(ofLimen)} bytes, and the limit is ${limit}`);
	}
	const guides = [...new Set([FIRST_FILE_OF_THE_PROJECT_TEXT, ...files.map(({ path }) => path)])];
	return { text, guides, ...fields };
}

import { type StartFacts, savedFacts } from "./attempt-facts.ts";

type ReviewOfARun = { readonly pullRequest: number; readonly commit: string };
export type LocalRunFacts = {
	readonly startFacts?: StartFacts;
	readonly repository: string;
	readonly issue: number;
	readonly run: string;
	readonly attempt: number;
	readonly pid: number;
	readonly branch: string;
	readonly defaultBranch: string;
	readonly targetBranch?: string;
	readonly base: string;
	readonly pushed: string;
	readonly branchOnRemote: boolean;
	readonly pushing?: string;
	readonly prCreateAttempted?: true;
	readonly started: number;
	readonly model: string;
	readonly engineProfile?: string;
	readonly releaseCommit?: string;
	readonly sandbox: string;
	readonly checksFailedRepair?: true;
	readonly checksRepair?: ChecksRepair;
	readonly knowledgeMaintenance?: true;
	readonly review?: ReviewOfARun;
	readonly repositoryId?: number;
};

export function roleOfALocalRun({ run, review }: Pick<LocalRunFacts, "run" | "review">): Role {
	const named = parseRunId(run)?.role;
	const works = named !== undefined && isARoleOfAnIssue(named) ? named : ROLE_WHEN_NONE_IS_NAMED;
	return review ? "reviewer" : works;
}

const TEXTS = ["repository", "run", "branch", "defaultBranch", "base", "pushed", "model"] as const;
const NUMBERS = ["issue", "attempt", "pid", "started"] as const;

export const localRunText = (facts: LocalRunFacts) => `${JSON.stringify(facts, null, 2)}\n`;

export function writeLocalRun(record: RunRecord, facts: LocalRunFacts): void {
	record.replaceWhole(LOCAL_RUN_FILE, localRunText(facts));
}

function reviewIn(value: unknown, what: string): ReviewOfARun {
	const fields = fieldsOf(value, `the review of ${what}`);
	return { pullRequest: numberIn(fields, "pullRequest", what), commit: textIn(fields, "commit", what) };
}

export function readLocalRunFile(recordDir: string) {
	const path = join(recordDir, LOCAL_RUN_FILE);
	if (!existsSync(path)) {
		return undefined;
	}
	const text = readFileSync(path, "utf8");
	return { text, facts: localRunFrom(text, path) };
}

export const readLocalRun = (recordDir: string) => readLocalRunFile(recordDir)?.facts;

export function localRunFrom(content: string, what: string): LocalRunFacts {
	const fields = fieldsOf(parseJson(content, what), what);
	const text = (name: (typeof TEXTS)[number]) => textIn(fields, name, what);
	const number = (name: (typeof NUMBERS)[number]) => numberIn(fields, name, what);
	const writtenBeforeTheFact = typeof fields.branchOnRemote !== "boolean";
	const pushing = textOrEmpty(fields, "pushing");
	const engineProfile = textOrEmpty(fields, "engineProfile");
	const repository = text("repository");
	return {
		...savedFacts(fields.startFacts, repository),
		repository,
		issue: number("issue"),
		run: text("run"),
		attempt: number("attempt"),
		pid: number("pid"),
		branch: text("branch"),
		defaultBranch: text("defaultBranch"),
		...("targetBranch" in fields ? { targetBranch: textIn(fields, "targetBranch", what) } : {}),
		base: text("base"),
		pushed: text("pushed"),
		branchOnRemote: writtenBeforeTheFact ? text("pushed") !== text("base") : fields.branchOnRemote === true,
		...(pushing ? { pushing } : {}),
		started: number("started"),
		model: text("model"),
		...(engineProfile ? { engineProfile } : {}),
		...(typeof fields.releaseCommit === "string" && FULL_COMMIT.test(fields.releaseCommit)
			? { releaseCommit: fields.releaseCommit }
			: {}),
		sandbox: textOrEmpty(fields, "sandbox") || NO_SANDBOX,
		...(fields.checksFailedRepair === true ? { checksFailedRepair: true } : {}),
		...checksRepairIn(fields.checksRepair),
		...(fields.knowledgeMaintenance === true ? { knowledgeMaintenance: true } : {}),
		...(fields.review === undefined ? {} : { review: reviewIn(fields.review, what) }),
		...(typeof fields.repositoryId === "number" ? { repositoryId: fields.repositoryId } : {}),
		...(fields.prCreateAttempted === true ? { prCreateAttempted: true } : {}),
	};
}

export const isOver = (recordDir: string) => existsSync(join(recordDir, OVER_FILE));

export function markOver(recordDir: string, now: number): void {
	writeFileSync(join(recordDir, OVER_FILE), `${new Date(now).toISOString()}\n`);
}
