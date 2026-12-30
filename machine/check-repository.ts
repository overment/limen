import { GITHUB, installLinkOf } from "../apps/manifest.ts";
import { fieldsOf, listOf, parseJson, textIn } from "../github/api-json.ts";
import { engineLabel, placeLabel, sameName } from "../github/names.ts";
import { DEFAULT_RULE, RULE_FILE, targetRuleProblem } from "../github/repository-rule.ts";
import { validDefaultForTarget } from "../github/target-branch.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { messageOf } from "../host/error-facts.ts";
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

function targetResult(reading: Reading, repository: string, branch: string): CheckResult {
	const read = reading.repository(repository);
	const fix = `Check targetBranches for ${repository} and access to the non-default branch ${branch}.`;
	if (
		!("facts" in read) ||
		!read.facts.isPrivate ||
		!read.facts.privateVisibility ||
		!sameName(read.facts.name, repository)
	) {
		return { status: "fail", detail: `Cannot verify the private repository ${repository} for target ${branch}.`, fix };
	}
	if (!validDefaultForTarget(read.facts.defaultBranch, branch)) {
		return { status: "fail", detail: `Target ${branch} must not be the default branch.`, fix };
	}
	try {
		const commit = reading.targetCommit(repository);
		return { status: "pass", detail: `The target branch is ${branch} at ${commit}.` };
	} catch (error) {
		return { status: "fail", detail: `Cannot verify target ${branch}: ${messageOf(error)}`, fix };
	}
}

export const targetCheck = (reading: Reading, repository: string, branch: string): Check => ({
	id: "target",
	title: "Target branch",
	required: true,
	needs: "reach",
	run: () => targetResult(reading, repository, branch),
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
	const { places, engines = [] } = reading.settings().machine;
	const chosenByAPerson = [...places.map(placeLabel), ...engines.map(engineLabel)];
	const missing = reading.missingLabels(repository).filter((label) => chosenByAPerson.some(sameLabel(label)));
	if (missing.length === 0) {
		const what = engines.length > 0 ? "places and the engine profiles" : "places";
		return {
			status: "pass",
			detail: `The labels of the ${what} of this machine exist: ${chosenByAPerson.join(", ")}.`,
		};
	}
	const flag = reading.targetBranch(repository) === undefined ? "" : " --no-prepare";
	const [isOrAre, itOrThem] = missing.length === 1 ? ["is", "it"] : ["are", "them"];
	return {
		status: "warning",
		detail: `${missing.join(", ")} ${isOrAre} missing, so an issue cannot ask this machine for a run with ${itOrThem}.`,
		fix: `${COMMAND_NAME} repo add ${repository}${flag} creates ${itOrThem}.`,
	};
}

export const labelsCheck = (reading: Reading, repository: string): Check => ({
	id: "labels",
	title: "Labels",
	required: false,
	needs: "reach",
	run: () => labelsResult(reading, repository),
});

const FIELDS_OF_THE_RULE = "review, merge, method, context, knowledge and maintainer";
const contextInWords = (count: number) => `Context: ${count} listed ${count === 1 ? "file" : "files"}.`;

function maintainerInWords(reading: Reading, place: string): string {
	const { machine } = reading.settings();
	const here = machine.places.includes(place)
		? "this machine serves it, so the watch opens upkeep issues"
		: "this machine does not serve it";
	return ` Maintainer: at the place ${place}; ${here}.`;
}

function whyNoUpkeep(reading: Reading, repository: string): string | undefined {
	const isPinned = reading.settings().taskOwnerIds?.[repository.toLowerCase()] !== undefined;
	const field = isPinned ? "taskOwnerIds" : "targetBranches";
	return isPinned || reading.targetBranch(repository) !== undefined ? field : undefined;
}

function ruleResult(reading: Reading, repository: string): CheckResult {
	const read = reading.rule(repository);
	const target = reading.targetBranch(repository);
	if (target !== undefined) {
		const problem = targetRuleProblem(read);
		if (problem !== undefined) {
			return {
				status: "fail",
				detail: `${RULE_FILE} on ${target}: ${problem}`,
				fix: `Set "review": "always" and "merge": "owner" in ${RULE_FILE} on ${target}.`,
			};
		}
	}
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
	const rule = `${ruleInWords(read.rule)} ${contextInWords(read.context.length)}`;
	if (read.maintainer === undefined) {
		return { status: "pass", detail: rule };
	}
	const field = whyNoUpkeep(reading, repository);
	return field === undefined
		? { status: "pass", detail: `${rule}${maintainerInWords(reading, read.maintainer)}` }
		: {
				status: "warning",
				detail: `${rule} The field maintainer has no effect, because this machine names the repository in ${field}.`,
				fix: `Remove "maintainer" from ${RULE_FILE}, or the repository from ${field}.`,
			};
}

export const ruleCheck = (reading: Reading, repository: string): Check => ({
	id: "rule",
	title: "Rule file",
	required: reading.targetBranch(repository) !== undefined,
	needs: reading.targetBranch(repository) === undefined ? "reach" : "target",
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
	needs: reading.targetBranch(repository) === undefined ? "reach" : "rule",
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
	const target = reading.targetBranch(repository);
	const fix =
		target === undefined
			? `${COMMAND_NAME} repo add ${repository} offers it in a pull request.`
			: `Prepare ${INSTRUCTIONS_FILE} by hand on ${target}.`;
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
	needs: reading.targetBranch(repository) === undefined ? "reach" : "target",
	run: () => instructionsResult(reading, repository),
});
