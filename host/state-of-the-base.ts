import type { CheckOnACommit } from "../github/checks.ts";
import { MOST_CHECKS_READ_OF_ONE_COMMIT } from "../github/checks-of-commits.ts";
import { cleanWith, failedChecksOf, MOST_CHARACTERS_OF_A_NAME } from "../github/failed-checks.ts";
import {
	MOST_COMMITS_READ_FOR_A_RESULT,
	newestResultOf,
	type ResultOfTheBase,
	withOneTimeLimit,
} from "../github/result-of-the-base.ts";
import { type EngineChoice, secretsOfTheMachine } from "./engine.ts";
import { messageOf } from "./error-facts.ts";
import { type Exec, succeeded } from "./exec.ts";
import { linesOfTheFailedChecks } from "./failed-checks-brief.ts";
import type { Host } from "./tick-state.ts";
import type { Workspace } from "./workspace.ts";

type ReaderOfTheBase = Pick<Host, "gh" | "git" | "repository"> & { readonly engine: Pick<EngineChoice, "environment"> };
type Base = Pick<Workspace, "base" | "defaultBranch">;

const MOST_FAILED_CHECKS_NAMED = 5;
const MOST_OTHER_CHECKS_NAMED = 5;
const MORE_MAY_HAVE_FAILED = `- That commit has more than ${MOST_CHECKS_READ_OF_ONE_COMMIT} checks, and code read only that many: more may have failed.`;
const WHAT_GIVES_NO_RESULT = `Checks that are missing, skipped, cancelled or still running give none. Nor do checks that a schedule or a person started, or a commit with more than ${MOST_CHECKS_READ_OF_ONE_COMMIT} checks.`;
const UNKNOWN_IS_NOT_BROKEN = "Unknown does not mean broken.";

function commitsFromTheTip(git: Exec, code: string, base: string): string[] {
	const argv = ["rev-list", "--first-parent", `--max-count=${MOST_COMMITS_READ_FOR_A_RESULT}`, base];
	return succeeded(git({ argv, cwd: code }), "the read of the commits of the base branch")
		.trim()
		.split("\n");
}

function placeOf({ commit, newerCommits, failed }: ResultOfTheBase): string {
	if (newerCommits === 0) {
		return `at its commit ${commit}, the base of this run.`;
	}
	const result = failed.length > 0 ? "no newer result of these checks" : "no complete result";
	const [commits, have, their] = newerCommits === 1 ? ["commit", "has", "its"] : ["commits", "have", "their"];
	return `at its commit ${commit}. ${newerCommits} newer ${commits}, up to the base of this run, ${have} ${result}, so ${their} effect is unknown.`;
}

function namesOf(checks: readonly CheckOnACommit[], nameOf: (check: CheckOnACommit) => string): string {
	const rest = checks.length - MOST_OTHER_CHECKS_NAMED;
	const names = checks.slice(0, MOST_OTHER_CHECKS_NAMED).map(nameOf).join(", ");
	return rest > 0 ? `${names} and ${rest} more` : names;
}

function linesWhenItWorks(branch: string, result: ResultOfTheBase, secrets: readonly string[]): string[] {
	const clean = cleanWith(secrets);
	const nameOf = ({ name }: CheckOnACommit) => clean(name, MOST_CHARACTERS_OF_A_NAME);
	const withItsEnd = (check: CheckOnACommit) => `${nameOf(check)} (${clean(check.conclusion)})`;
	const others = result.withNoResult;
	const noResult = others.length > 0 ? ` No result there: ${namesOf(others, withItsEnd)}.` : "";
	return [
		`- State of ${branch}: works ${placeOf(result)}`,
		`- Passed there: ${namesOf(result.passed, nameOf)}.${noResult} What these checks do not test is unknown.`,
	];
}

function linesWhenItIsBroken(branch: string, result: ResultOfTheBase, gh: Exec, source: SourceOfTheWords): string[] {
	const { checks } = failedChecksOf({ gh, ...source }, result.failed.slice(0, MOST_FAILED_CHECKS_NAMED));
	const rest = result.failed.length - checks.length;
	return [
		`- State of ${branch}: broken ${placeOf(result)}`,
		...linesOfTheFailedChecks({ head: result.commit, checks }),
		...(rest > 0 ? [`- Failed checks of that commit that are not listed here: ${rest}.`] : []),
		...(result.allRead ? [] : [MORE_MAY_HAVE_FAILED]),
		`- These failures are already on ${branch} at that commit: unless your task or a brief below asks you to repair them, do not investigate them or prove again that they are not yours. Judge anything else that fails as usual, also another failure inside the same check.`,
	];
}

type SourceOfTheWords = { readonly repository: string; readonly secrets: readonly string[] };

export function stateOfTheBase(host: ReaderOfTheBase, { base, defaultBranch }: Base, code: string): string[] {
	const { repository } = host;
	try {
		const gh = withOneTimeLimit(host.gh);
		const secrets = secretsOfTheMachine(host.engine.environment);
		const commits = commitsFromTheTip(host.git, code, base);
		const result = newestResultOf(gh, repository, commits);
		if (!result) {
			const read = commits.length === 1 ? "1 commit" : `${commits.length} commits`;
			return [
				`- State of ${defaultBranch}: unknown. Code read ${read} back from the base of this run and found no finished result. ${WHAT_GIVES_NO_RESULT} ${UNKNOWN_IS_NOT_BROKEN}`,
			];
		}
		return result.failed.length > 0
			? linesWhenItIsBroken(defaultBranch, result, gh, { repository, secrets })
			: linesWhenItWorks(defaultBranch, result, secrets);
	} catch (error) {
		const why = cleanWith([])(messageOf(error));
		return [`- State of ${defaultBranch}: unknown. Code could not read its checks (${why}). ${UNKNOWN_IS_NOT_BROKEN}`];
	}
}
