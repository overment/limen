import { fieldsOf, numberIn, readPages, textIn } from "../github/api-json.ts";
import { RULE_FILE, type RuleRead } from "../github/repository-rule.ts";
import type { RepositoryRule } from "../loop/world.ts";
import type { Reading } from "./reading.ts";
import type { FileRead, TopLevelEntry } from "./repository-read.ts";
import {
	AGENTS_FILE,
	BRANCH_OF_THE_PREPARE_PULL_REQUEST,
	INSTRUCTIONS_FILE,
	instructionsText,
	repositoryText,
	VERSION_OF_THE_INSTRUCTIONS,
	versionOf,
} from "./repository-templates.ts";
import { ruleInWords } from "./rule-words.ts";

export type RuleAnswer = Pick<RepositoryRule, "review" | "merge">;

export const CAREFUL_RULE: RuleAnswer = { review: "always", merge: "owner" };
const ruleFileText = (answer: RuleAnswer) =>
	`${JSON.stringify({ review: answer.review, merge: answer.merge }, null, 2)}\n`;

function ruleStep(read: RuleRead, answer: RuleAnswer | undefined): FileStep {
	const path = RULE_FILE;
	if (!read.found) {
		const chosen = answer ?? CAREFUL_RULE;
		return { path, state: "create", detail: ruleInWords({ ...read.rule, ...chosen }), content: ruleFileText(chosen) };
	}
	if (read.problem !== undefined) {
		return { path, state: "kept", detail: `it ${read.problem}, so code merges nothing until it is corrected` };
	}
	const words = ruleInWords(read.rule);
	const wanted = answer ?? CAREFUL_RULE;
	if (wanted.review === read.rule.review && wanted.merge === read.rule.merge) {
		return { path, state: "unchanged", detail: words };
	}
	const proposed = `review ${wanted.review} and merge ${wanted.merge}`;
	return { path, state: "kept", detail: `${words} The file wins over ${proposed}.` };
}

type StepState = "create" | "add" | "update" | "unchanged" | "kept";
export type FileStep = {
	readonly path: string;
	readonly state: StepState;
	readonly detail: string;
	readonly content?: string;
};
type PrepareRead = {
	readonly rule: RuleRead;
	readonly instructions: FileRead;
	readonly agents: TopLevelEntry | undefined;
	readonly agentsText: string | undefined;
};

const WRITES: readonly StepState[] = ["create", "add", "update"];

function instructionsStep(read: FileRead): FileStep {
	const path = INSTRUCTIONS_FILE;
	const content = instructionsText();
	if (!read.found) {
		return { path, state: "create", detail: `version ${VERSION_OF_THE_INSTRUCTIONS}`, content };
	}
	if (read.kind !== "file") {
		return { path, state: "kept", detail: "it is not a plain file" };
	}
	if (read.text === content) {
		return { path, state: "unchanged", detail: `version ${VERSION_OF_THE_INSTRUCTIONS}` };
	}
	const version = versionOf(read.text);
	if (version !== undefined && version < VERSION_OF_THE_INSTRUCTIONS) {
		return { path, state: "update", detail: `version ${version} to ${VERSION_OF_THE_INSTRUCTIONS}`, content };
	}
	const whose =
		version === undefined ? "the text of the project, with no version line" : `version ${version}, with changes`;
	return { path, state: "kept", detail: whose };
}

function agentsStep(read: PrepareRead): FileStep {
	const path = AGENTS_FILE;
	const pointer = `${repositoryText("agents-pointer")}\n`;
	if (read.agents === undefined) {
		return { path, state: "create", detail: `with a pointer to ${INSTRUCTIONS_FILE}`, content: pointer };
	}
	if (read.agents.kind !== "file" || read.agentsText === undefined) {
		return {
			path,
			state: "kept",
			detail: `it is a ${read.agents.kind}: add the pointer to ${INSTRUCTIONS_FILE} by hand`,
		};
	}
	if (read.agentsText.includes(INSTRUCTIONS_FILE)) {
		const reading = repositoryText("reading");
		const route = read.agentsText.includes(reading)
			? ""
			: `. To guide both roles, adapt this in ${path} by hand:\n${reading}`;
		return { path, state: "unchanged", detail: `it points to ${INSTRUCTIONS_FILE}${route}` };
	}
	const ended = read.agentsText.endsWith("\n") ? read.agentsText : `${read.agentsText}\n`;
	return {
		path,
		state: "add",
		detail: `a pointer to ${INSTRUCTIONS_FILE} at the end`,
		content: `${ended}\n${pointer}`,
	};
}

const prepareSteps = (read: PrepareRead, answer: RuleAnswer | undefined): readonly FileStep[] => [
	ruleStep(read.rule, answer),
	instructionsStep(read.instructions),
	agentsStep(read),
];

export const writesIn = (steps: readonly FileStep[]) => steps.filter((step) => WRITES.includes(step.state));

type OpenPullRequest = { readonly number: number; readonly url: string };
export type Prepare = {
	readonly repository: string;
	readonly defaultBranch: string;
	readonly steps: readonly FileStep[];
	readonly waiting: OpenPullRequest | undefined;
};

export function readPrepare(reading: Reading, repository: string): PrepareRead {
	const agents = reading.topLevel(repository).find(({ name }) => name === AGENTS_FILE);
	const agentsFile = agents?.kind === "file" ? reading.file(repository, AGENTS_FILE) : undefined;
	return {
		rule: reading.rule(repository),
		instructions: reading.file(repository, INSTRUCTIONS_FILE),
		agents,
		agentsText: agentsFile?.found === true && agentsFile.kind === "file" ? agentsFile.text : undefined,
	};
}

function openPreparePullRequest(reading: Reading, repository: string): OpenPullRequest | undefined {
	const [owner] = repository.split("/");
	const head = `${owner}:${BRANCH_OF_THE_PREPARE_PULL_REQUEST}`;
	const path = `repos/${repository}/pulls?state=open&per_page=100&head=${head}`;
	const [first] = readPages(reading.gh, path, "the open pull request of the prepare branch");
	if (first === undefined) {
		return undefined;
	}
	const fields = fieldsOf(first, "a pull request");
	return { number: numberIn(fields, "number", "a pull request"), url: textIn(fields, "html_url", "a pull request") };
}

export function planPrepare(
	reading: Reading,
	repository: string,
	read: PrepareRead,
	answer: RuleAnswer | undefined,
): Prepare {
	const repositoryRead = reading.repository(repository);
	const defaultBranch = "facts" in repositoryRead ? repositoryRead.facts.defaultBranch : "";
	const steps = prepareSteps(read, answer);
	const needed = writesIn(steps).length > 0;
	const waiting = needed ? openPreparePullRequest(reading, repository) : undefined;
	return { repository, defaultBranch, steps, waiting };
}
