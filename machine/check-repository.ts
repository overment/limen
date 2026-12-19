import { GITHUB, installLinkOf } from "../apps/manifest.ts";
import { fieldsOf, listOf, parseJson, textIn } from "../github/api-json.ts";
import { placeLabel } from "../github/names.ts";
import { DEFAULT_RULE, RULE_FILE } from "../github/repository-rule.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { MERGE_METHODS } from "../loop/world.ts";
import type { Check, CheckResult } from "./check.ts";
import { identityInWords, type ReadIdentity } from "./read-identity.ts";
import type { Reading } from "./reading.ts";
import { INSTRUCTIONS_FILE, VERSION_OF_THE_INSTRUCTIONS, versionOf } from "./repository-templates.ts";
import { noRuleFileInWords, ruleInWords } from "./rule-words.ts";

const settingsOfARepository = (repository: string) => `${GITHUB}/${repository}/settings`;

function howToInstallTheBuilder(identity: ReadIdentity & { readonly kind: "none" }, repository: string): string {
	const app = identity.builderToInstall;
	return app === undefined
		? `install the builder App on ${repository}`
		: `install ${app.name} on ${repository}: ${installLinkOf(GITHUB, app.slug)}`;
}

function reachResult(reading: Reading, repository: string): CheckResult {
	const identity = reading.identity();
	if (identity.kind === "none") {
		return {
			status: "fail",
			detail: `No identity can read ${repository}. ${identity.problem}`,
			fix: `gh auth login, or ${howToInstallTheBuilder(identity, repository)}`,
		};
	}
	const read = reading.repository(repository);
	if ("facts" in read) {
		const { isPrivate, defaultBranch } = read.facts;
		const visibility = isPrivate ? "Private" : "Public";
		const readAs = `Read as ${identityInWords(identity)}.`;
		return { status: "pass", detail: `${visibility}; the default branch is ${defaultBranch}. ${readAs}` };
	}
	if (read.notFound) {
		return {
			status: "fail",
			detail: `${identity.name} cannot see ${repository}: GitHub answers 404.`,
			fix: `Check the name. For a private repository, give ${identity.name} access to it.`,
		};
	}
	return {
		status: "fail",
		detail: `The read failed as ${identityInWords(identity)}: ${read.problem}`,
		fix: `See the whole error: gh api repos/${repository}`,
	};
}

export const reachCheck = (reading: Reading, repository: string): Check => ({
	id: "reach",
	title: "Reach",
	required: true,
	needs: "gh",
	run: () => reachResult(reading, repository),
});

export function issuesCheck(reading: Reading, repository: string): Check {
	const issuesResult = (): CheckResult => {
		const read = reading.repository(repository);
		if ("facts" in read && read.facts.hasIssues) {
			return { status: "pass", detail: "Issues are on." };
		}
		return {
			status: "fail",
			detail: "Issues are off. Limen takes each task from an issue.",
			fix: `Turn on Issues under Features: ${settingsOfARepository(repository)}`,
		};
	};
	return { id: "issues", title: "Issues", required: true, needs: "reach", run: issuesResult };
}

const sameLabel = (a: string) => (b: string) => a.toLowerCase() === b.toLowerCase();

function labelsResult(reading: Reading, repository: string): CheckResult {
	const places = reading.settings().machine.places.map(placeLabel);
	const missing = reading.missingLabels(repository).filter((label) => places.some(sameLabel(label)));
	if (missing.length === 0) {
		return { status: "pass", detail: `The labels of the places of this machine exist: ${places.join(", ")}.` };
	}
	const [isOrAre, itOrThem] = missing.length === 1 ? ["is", "it"] : ["are", "them"];
	return {
		status: "warning",
		detail: `${missing.join(", ")} ${isOrAre} missing, so an issue cannot ask this machine for a run with ${itOrThem}.`,
		fix: `${COMMAND_NAME} repo add ${repository} creates ${itOrThem}.`,
	};
}

export const labelsCheck = (reading: Reading, repository: string): Check => ({
	id: "labels",
	title: "Labels",
	required: false,
	needs: "reach",
	run: () => labelsResult(reading, repository),
});

const FIELDS_OF_THE_RULE = "review, merge, method, context and knowledge";
const contextInWords = (count: number) => `Context: ${count} listed ${count === 1 ? "file" : "files"}.`;

function ruleResult(reading: Reading, repository: string): CheckResult {
	const read = reading.rule(repository);
	if (!read.found) {
		return { status: "pass", detail: noRuleFileInWords() };
	}
	if (read.problem !== undefined) {
		return {
			status: "warning",
			detail: `${RULE_FILE} ${read.problem}, so code merges nothing.`,
			fix: `Correct ${RULE_FILE} on the default branch. Its fields are ${FIELDS_OF_THE_RULE}.`,
		};
	}
	return { status: "pass", detail: `${ruleInWords(read.rule)} ${contextInWords(read.context.length)}` };
}

export const ruleCheck = (reading: Reading, repository: string): Check => ({
	id: "rule",
	title: "Rule file",
	required: false,
	needs: "reach",
	run: () => ruleResult(reading, repository),
});

const CODE_NEVER_MERGES = "owner";

function ruleOrDefault(reading: Reading, repository: string) {
	try {
		return reading.rule(repository).rule;
	} catch {
		return DEFAULT_RULE;
	}
}

function mergeMethodResult(reading: Reading, repository: string): CheckResult {
	const rule = ruleOrDefault(reading, repository);
	if (rule.merge === CODE_NEVER_MERGES) {
		return { status: "pass", detail: "The owner merges, so code needs no merge method." };
	}
	const read = reading.repository(repository);
	const methods = "facts" in read ? read.facts.mergeMethods : undefined;
	if (methods === undefined) {
		return { status: "skipped", detail: "GitHub did not show the merge methods of this repository to this login." };
	}
	if (methods[rule.method]) {
		return { status: "pass", detail: `The repository allows ${rule.method}, the method of the rule.` };
	}
	const allowed = MERGE_METHODS.filter((method) => methods[method]);
	const orTheRule = allowed.length === 0 ? "" : `, or set "method" in the rule file to ${allowed.join(" or ")}`;
	return {
		status: "warning",
		detail: `The rule merges by ${rule.method}, and the repository does not allow it.`,
		fix: `Allow ${rule.method} under Pull Requests: ${settingsOfARepository(repository)}${orTheRule}.`,
	};
}

export const mergeMethodCheck = (reading: Reading, repository: string): Check => ({
	id: "merge-method",
	title: "Merge method",
	required: false,
	needs: "reach",
	run: () => mergeMethodResult(reading, repository),
});

const MOST_NAMES_SHOWN = 5;

function secretsResult(reading: Reading, repository: string): CheckResult {
	const answer = reading.gh({ argv: ["api", `repos/${repository}/actions/secrets?per_page=${MOST_NAMES_SHOWN}`] });
	if (answer.status !== 0) {
		return { status: "skipped", detail: "This login cannot list the Actions secrets of the repository." };
	}
	const what = "the Actions secrets";
	const fields = fieldsOf(parseJson(answer.stdout, what), what);
	const count = typeof fields.total_count === "number" ? fields.total_count : 0;
	if (count === 0) {
		return { status: "pass", detail: "The repository has no Actions secret." };
	}
	const names = listOf(fields.secrets, what).map((secret) => textIn(fieldsOf(secret, "a secret"), "name", "a secret"));
	const more = count > names.length ? `, and ${count - names.length} more` : "";
	return {
		status: "warning",
		detail: `${count} Actions secret${count === 1 ? "" : "s"}: ${names.join(", ")}${more}. The code of a run can read a repository secret through CI.`,
		fix: `Move each one to an environment that only the default branch can use: ${settingsOfARepository(repository)}/environments`,
	};
}

export const secretsCheck = (reading: Reading, repository: string): Check => ({
	id: "secrets",
	title: "Secrets",
	required: false,
	needs: "reach",
	run: () => secretsResult(reading, repository),
});

function instructionsResult(reading: Reading, repository: string): CheckResult {
	const read = reading.file(repository, INSTRUCTIONS_FILE);
	const fix = `${COMMAND_NAME} repo add ${repository} offers it in a pull request.`;
	if (!read.found) {
		const detail = `No ${INSTRUCTIONS_FILE}: an agent that is not a run does not learn how to hand work to Limen.`;
		return { status: "warning", detail, fix };
	}
	if (read.kind !== "file") {
		return { status: "warning", detail: `${INSTRUCTIONS_FILE} is not a plain file.`, fix };
	}
	const version = versionOf(read.text);
	if (version === undefined) {
		return { status: "pass", detail: `${INSTRUCTIONS_FILE} is the text of the project, with no version line.` };
	}
	if (version < VERSION_OF_THE_INSTRUCTIONS) {
		const detail = `${INSTRUCTIONS_FILE} is version ${version}, and this Limen writes version ${VERSION_OF_THE_INSTRUCTIONS}.`;
		return { status: "warning", detail, fix };
	}
	return { status: "pass", detail: `${INSTRUCTIONS_FILE} is version ${version}.` };
}

export const instructionsCheck = (reading: Reading, repository: string): Check => ({
	id: "instructions",
	title: "Instructions",
	required: false,
	needs: "reach",
	run: () => instructionsResult(reading, repository),
});
