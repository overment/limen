import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import { readObject, textIn } from "./api-json.ts";
import { isARunBranch, sameName } from "./names.ts";
import { readBranchTip } from "./pull-requests.ts";
import { readRepositoryRule, targetRuleProblem } from "./repository-rule.ts";

export const validDefaultForTarget = (production: string, branch: string) =>
	production.length > 0 && !isARunBranch(production) && !sameName(production, branch);

export function checkedTarget(gh: Exec, repository: string, branch: string, expectedCommit?: string) {
	const repo = readObject(gh, `repos/${repository}`, repository);
	const production = textIn(repo, "default_branch", repository);
	const privateRepo = repo.private === true && repo.visibility === "private";
	if (!sameName(textIn(repo, "full_name", repository), repository) || !privateRepo) {
		throw new Error(`Cannot verify the private repository ${repository} for target ${branch}.`);
	}
	if (!validDefaultForTarget(production, branch)) {
		throw new Error(`${repository}: target ${branch} must not be the default branch.`);
	}
	const commit = readBranchTip(gh, repository, branch);
	if (!FULL_COMMIT.test(commit) || (expectedCommit !== undefined && commit !== expectedCommit)) {
		throw new Error(`${repository}: cannot confirm the revision of target ${branch}.`);
	}
	const rule = readRepositoryRule(gh, repository, commit);
	const problem = targetRuleProblem(rule);
	if (problem) {
		throw new Error(`${repository} at ${branch}: ${problem}`);
	}
	return { rule, commit };
}

export function checkTargetBranch(gh: Exec, repository: string, targetBranch: string): void {
	checkedTarget(gh, repository, targetBranch);
}
