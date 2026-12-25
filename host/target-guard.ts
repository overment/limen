import { branchName } from "../github/names.ts";
import { pullRequestsOfTheRun, readPullRequest } from "../github/pull-requests.ts";
import { checkedTarget } from "../github/target-branch.ts";
import type { LocalRunFacts } from "./run-folder.ts";
import type { Host } from "./tick-state.ts";

type Target = Pick<Host, "gh" | "repository" | "markAuthor" | "targetBranch">;

export function confirmTarget(
	host: Target,
	issue: number,
	expected?: { readonly pullRequest: number; readonly commit: string },
	baseCommit?: string,
) {
	const { gh, repository, markAuthor: writer, targetBranch } = host;
	if (!targetBranch) {
		return;
	}
	checkedTarget(gh, repository, targetBranch, baseCommit);
	const run = { issue, writer, branch: branchName(issue), base: targetBranch, targetBranch };
	const listed = pullRequestsOfTheRun(gh, repository, run);
	if (!expected) {
		return;
	}
	const { pullRequest, commit } = expected;
	if (listed.openPullRequest !== pullRequest || listed.listedHead !== commit) {
		throw new Error(`Cannot confirm pull request #${pullRequest} at ${commit} targeting ${targetBranch}.`);
	}
	const fresh = readPullRequest(gh, repository, pullRequest, targetBranch, run);
	if (!fresh.open || fresh.merged || fresh.head !== commit) {
		throw new Error(`Pull request #${pullRequest} is no longer open at ${commit}.`);
	}
}

export function confirmRecordedTarget(host: Target, facts: LocalRunFacts) {
	if (host.targetBranch !== facts.targetBranch || (facts.targetBranch && facts.defaultBranch !== facts.targetBranch)) {
		throw new Error(`The target of ${facts.run} changed. Keep the checkout and restore its routing before retrying.`);
	}
	confirmTarget(host, facts.issue, facts.review);
}
