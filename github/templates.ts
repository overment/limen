import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type Values = {
	readonly facts: Readonly<Record<string, string>>;
	readonly summary?: string;
};

const PLACEHOLDER = /\{\{\s*([a-z][a-z0-9_.-]*)\s*\}\}/g;
const PLACE_OF_THE_SUMMARY = "summary";
export const FACT_OF_THE_ENGINE_ERROR = "run.error";
export const FACT_OF_THE_FAILED_CHECKS = "checks.failed";
export const FACT_OF_THE_PREREQUISITES = "prerequisites.faults";
export const FACTS_OF_AN_UPKEEP_ISSUE = {
	guides: "upkeep.guides",
	reports: "upkeep.reports",
	files: "report.files",
	evidence: "report.evidence",
} as const;
const FACTS_OF_LINES: readonly string[] = [
	FACT_OF_THE_ENGINE_ERROR,
	FACT_OF_THE_FAILED_CHECKS,
	FACT_OF_THE_PREREQUISITES,
	...Object.values(FACTS_OF_AN_UPKEEP_ISSUE),
];

export const placeholdersIn = (template: string): string[] =>
	[...template.matchAll(PLACEHOLDER)].map(([, name = ""]) => name);

function textFor(name: string, values: Values): string {
	if (name === PLACE_OF_THE_SUMMARY && values.summary !== undefined) {
		return values.summary;
	}
	const fact = values.facts[name];
	if (fact === undefined || (fact.includes("\n") && !FACTS_OF_LINES.includes(name))) {
		throw new Error(`The fact "${name}" has no value, or its value has a line break: ${JSON.stringify(fact)}`);
	}
	return fact;
}

export const render = (template: string, values: Values): string =>
	template.replace(PLACEHOLDER, (_whole: string, name: string) => textFor(name, values)).trim();

export const TEMPLATES_OF_THIS_PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..", "templates");
export type TemplateFiles = { readonly documents: ReadonlyMap<string, string> };

const MARKDOWN = ".md";

function templatesIn(folder: string): [string, string][] {
	const files = existsSync(folder) ? readdirSync(folder).filter((file) => file.endsWith(MARKDOWN)) : [];
	return files.map((file) => [file.slice(0, -MARKDOWN.length), readFileSync(join(folder, file), "utf8").trim()]);
}

export const readTemplateFiles = (folder: string): TemplateFiles => ({
	documents: new Map(templatesIn(join(folder, "documents"))),
});

export const loadTemplates = (): TemplateFiles => readTemplateFiles(TEMPLATES_OF_THIS_PACKAGE);
