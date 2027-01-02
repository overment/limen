import { type Reference, referenceList, repeatedKeys } from "../extension/references.ts";
import { EXTENSION_NAME, listAt, NAME_IN_A_LABEL } from "../host/config-fields.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import { MERGE_METHODS, MERGE_RULES, REVIEW_RULES, type RepositoryRule } from "../loop/world.ts";
import { type Fields, fieldsOf, oneObjectOrItsFault, parseJson } from "./api-json.ts";
import { bytesOfAFile, saysNotFound } from "./contents-api.ts";

export const CONTEXT_FIELD = "context";
export const FIRST_FILE_OF_THE_PROJECT_TEXT = "AGENTS.md";
const CONTROL_CHARACTER = /\p{Cc}/u;
const PARTS_THAT_NAME_NO_FILE = ["", ".", ".."];

type ContextRead = { readonly paths: readonly string[]; readonly problem: string | undefined };

function faultOfAPath(path: string, earlier: readonly string[]): string | undefined {
	if (path === "") {
		return "is empty";
	}
	if (path.startsWith("/")) {
		return "starts with /, and a path is written from the root of the repository";
	}
	if (path.includes("\\")) {
		return "holds a backslash, and the parts of a path are joined by /";
	}
	if (CONTROL_CHARACTER.test(path)) {
		return "holds a control character";
	}
	const part = path.split("/").find((each) => PARTS_THAT_NAME_NO_FILE.includes(each));
	if (part !== undefined) {
		return part === "" ? "has an empty part" : `has the part "${part}"`;
	}
	if (path === FIRST_FILE_OF_THE_PROJECT_TEXT) {
		return `is ${FIRST_FILE_OF_THE_PROJECT_TEXT}, which is always the first file of the project text`;
	}
	return earlier.includes(path) ? "is named two times" : undefined;
}

const CONTROL_CHARACTERS = /\p{Cc}/gu;
const escaped = (character: string) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
const shownWithNoControlCharacter = (value: unknown) => `${JSON.stringify(value)}`.replace(CONTROL_CHARACTERS, escaped);
const inTheField = (shown: unknown) => `has ${shownWithNoControlCharacter(shown)} in the field "${CONTEXT_FIELD}"`;
const wrongContext = (shown: unknown, fault: string): ContextRead => ({
	paths: [],
	problem: `${inTheField(shown)}, which ${fault}`,
});

function contextOf(value: unknown): ContextRead {
	if (value === undefined) {
		return { paths: [], problem: undefined };
	}
	if (!Array.isArray(value)) {
		return wrongContext(value, "is not a list of paths");
	}
	const paths: string[] = [];
	for (const path of value) {
		if (typeof path !== "string") {
			return wrongContext(path, "is not a string");
		}
		const fault = faultOfAPath(path, paths);
		if (fault !== undefined) {
			return wrongContext(path, fault);
		}
		paths.push(path);
	}
	return { paths, problem: undefined };
}

export type RunFields = {
	readonly knowledge?: readonly Reference[];
	readonly maintainer?: string;
	readonly extensions?: readonly string[];
};

export type RuleRead = RunFields & {
	readonly rule: RepositoryRule;
	readonly context: readonly string[];
	readonly problem: string | undefined;
	readonly found: boolean;
};

export const RULE_FILE = ".github/limen.json";
const THE_RULE_FILE = `the rule file ${RULE_FILE}`;
export const DEFAULT_RULE: RepositoryRule = { review: "label", merge: "approved", method: "squash" };
const RULE_OF_A_WRONG_FILE: RepositoryRule = { ...DEFAULT_RULE, merge: "owner" };
const CHOICES = { review: REVIEW_RULES, merge: MERGE_RULES, method: MERGE_METHODS } as const;
export const MAINTAINER_FIELD = "maintainer";
export const RULE_FIELDS = [...Object.keys(CHOICES), CONTEXT_FIELD, "knowledge", MAINTAINER_FIELD, "extensions"];

const wrong = (problem: string): RuleRead => ({ rule: RULE_OF_A_WRONG_FILE, context: [], problem, found: true });

type Choice<T> = { readonly value?: T; readonly problem?: string };

function choiceOf<T extends string>(fields: Fields, name: string, choices: readonly T[]): Choice<T> {
	const value = fields[name];
	if (value === undefined) {
		return {};
	}
	const choice = choices.find((candidate) => candidate === value);
	const problem = `has ${JSON.stringify(value)} in the field "${name}", which is not one of ${choices.join(", ")}`;
	return choice === undefined ? { problem } : { value: choice };
}

function placeOf(value: unknown, field: string): Choice<string> {
	if (value === undefined) {
		return {};
	}
	return typeof value === "string" && NAME_IN_A_LABEL.test(value)
		? { value }
		: { problem: `has ${JSON.stringify(value)} in the field "${field}", which is not the name of a place` };
}

function requestsOf(fields: Fields): Pick<RunFields, "knowledge" | "extensions"> {
	const names = fields.extensions;
	const extensions = () => (Array.isArray(names) && !names.length ? [] : listAt(names, "extensions", EXTENSION_NAME));
	return {
		...("knowledge" in fields ? { knowledge: referenceList(fields.knowledge, "knowledge") } : {}),
		...("extensions" in fields ? { extensions: extensions() } : {}),
	};
}

export function ruleOfFile(text: string | undefined): RuleRead {
	if (text === undefined) {
		return { rule: DEFAULT_RULE, context: [], problem: undefined, found: false };
	}
	const fields = oneObjectOrItsFault(text);
	if (typeof fields === "string") {
		return wrong(fields);
	}
	const unknown = Object.keys(fields).find((name) => !RULE_FIELDS.includes(name));
	if (unknown !== undefined) {
		return wrong(`has the field "${unknown}", which is not known; the known fields are ${RULE_FIELDS.join(", ")}`);
	}
	const requested = ["knowledge", "extensions"].find((key) => key in fields);
	if (requested && repeatedKeys(text, fields)) {
		return wrong(`has duplicate JSON keys with ${requested}`);
	}
	let requests: RunFields;
	try {
		requests = requestsOf(fields);
	} catch (error) {
		return wrong(error instanceof Error ? error.message : "has an invalid request");
	}
	const review = choiceOf(fields, "review", CHOICES.review);
	const merge = choiceOf(fields, "merge", CHOICES.merge);
	const method = choiceOf(fields, "method", CHOICES.method);
	const context = contextOf(fields[CONTEXT_FIELD]);
	const maintainer = placeOf(fields[MAINTAINER_FIELD], MAINTAINER_FIELD);
	const problem = review.problem ?? merge.problem ?? method.problem ?? context.problem ?? maintainer.problem;
	if (problem !== undefined) {
		return wrong(problem);
	}
	return {
		rule: {
			review: review.value ?? DEFAULT_RULE.review,
			merge: merge.value ?? DEFAULT_RULE.merge,
			method: method.value ?? DEFAULT_RULE.method,
		},
		context: context.paths,
		...requests,
		...(maintainer.value ? { maintainer: maintainer.value } : {}),
		problem: undefined,
		found: true,
	};
}

export function ruleOfContents(read: unknown): RuleRead {
	if (read === undefined) {
		return ruleOfFile(undefined);
	}
	const bytes = bytesOfAFile(fieldsOf(read, THE_RULE_FILE));
	if (bytes === undefined) {
		return wrong("is not a file that GitHub gives as base64");
	}
	return ruleOfFile(bytes.toString("utf8"));
}

export function targetRuleProblem(read: RuleRead): string | undefined {
	if (read.problem) {
		return read.problem;
	}
	if (!read.found || read.rule.review !== "always" || read.rule.merge !== "owner") {
		return `A development branch requires ${RULE_FILE} with review: always and merge: owner.`;
	}
	return undefined;
}

export function readRepositoryRule(gh: Exec, repository: string, commit?: string): RuleRead {
	const ref = commit ? `?ref=${encodeURIComponent(commit)}` : "";
	const answer = gh({ argv: ["api", `repos/${repository}/contents/${RULE_FILE}${ref}`] });
	if (saysNotFound(answer)) {
		return ruleOfFile(undefined);
	}
	return ruleOfContents(parseJson(succeeded(answer, `the read of ${THE_RULE_FILE}`), THE_RULE_FILE));
}
