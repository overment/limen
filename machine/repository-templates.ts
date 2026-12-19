import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, TEMPLATES_OF_THIS_PACKAGE } from "../github/templates.ts";
import { COMMAND_NAME } from "../host/command-name.ts";

export const INSTRUCTIONS_FILE = ".github/limen.md";
export const AGENTS_FILE = "AGENTS.md";
export const BRANCH_OF_THE_PREPARE_PULL_REQUEST = "limen/prepare";

type RepositoryTemplate = "limen" | "agents-pointer" | "reading" | "prepare.title" | "prepare.body";
type TemplateFacts = Readonly<Record<string, string>>;

const FOLDER_OF_THE_FILES_FOR_A_REPOSITORY = "repository";
const VERSION_LINE = /^Version (\d+) of this file\./m;

const templateOf = (name: RepositoryTemplate) =>
	readFileSync(join(TEMPLATES_OF_THIS_PACKAGE, FOLDER_OF_THE_FILES_FOR_A_REPOSITORY, `${name}.md`), "utf8");

export function repositoryText(name: RepositoryTemplate, facts: TemplateFacts = {}): string {
	const allFacts = { "limen.command": COMMAND_NAME, "limen.instructions": INSTRUCTIONS_FILE, ...facts };
	const reading = name === "agents-pointer" ? { summary: templateOf("reading").trim() } : {};
	return render(templateOf(name), { facts: allFacts, ...reading });
}

export const instructionsText = () => `${repositoryText("limen")}\n`;

export function versionOf(text: string): number | undefined {
	const [, version] = VERSION_LINE.exec(text) ?? [];
	return version === undefined ? undefined : Number(version);
}

export const VERSION_OF_THE_INSTRUCTIONS = versionOf(templateOf("limen")) ?? 0;
