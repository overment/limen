import { fieldsOf, listOf, parseJson, textIn } from "../github/api-json.ts";
import { MOST_COMMITS_READ_FOR_A_RESULT, newestResultOf, withOneTimeLimit } from "../github/result-of-the-base.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import type { Check, CheckResult } from "./check.ts";
import type { Reading } from "./reading.ts";

const COMMITS_ON_ONE_PAGE = 100;

function firstParentsFrom(gh: Exec, repository: string, tip: string): string[] {
	const what = `the commits of ${tip}`;
	const path = `repos/${repository}/commits?sha=${encodeURIComponent(tip)}&per_page=${COMMITS_ON_ONE_PAGE}`;
	const listed = listOf(parseJson(succeeded(gh({ argv: ["api", path] }), `the read of ${what}`), what), what);
	const commits = listed.map((value) => {
		const fields = fieldsOf(value, "a commit");
		const [parent] = listOf(fields.parents, "the parents of a commit");
		return {
			sha: textIn(fields, "sha", "a commit"),
			parent: parent === undefined ? undefined : textIn(fieldsOf(parent, "a parent"), "sha", "a parent"),
		};
	});
	const found: string[] = [];
	let next = commits[0];
	while (next && found.length < MOST_COMMITS_READ_FOR_A_RESULT) {
		const { sha, parent } = next;
		found.push(sha);
		next = commits.find((commit) => commit.sha === parent);
	}
	return found;
}

function baseResult(reading: Reading, repository: string): CheckResult {
	const read = reading.repository(repository);
	const branch = reading.targetBranch(repository) ?? ("facts" in read ? read.facts.defaultBranch : undefined);
	if (branch === undefined) {
		return { status: "skipped", detail: "The base branch is unknown." };
	}
	try {
		const gh = withOneTimeLimit(reading.gh);
		const commits = firstParentsFrom(gh, repository, reading.targetCommit(repository) ?? branch);
		const result = newestResultOf(gh, repository, commits);
		if (result) {
			return {
				status: "pass",
				detail: `${branch} has check results, the newest at commit ${result.commit}. Each run is told what they say.`,
			};
		}
		const newest = commits.length === 1 ? "newest commit" : `${commits.length} newest commits`;
		return {
			status: "warning",
			detail: `No check result on the ${newest} of ${branch}, so each run is told that the state of ${branch} is unknown. A workflow that a schedule or a person starts does not count. Runs still start.`,
			fix: `To change that, let a workflow test each push to ${branch}.`,
		};
	} catch (error) {
		return { status: "skipped", detail: `The check results of ${branch} could not be read: ${messageOf(error)}` };
	}
}

export const baseCheck = (reading: Reading, repository: string): Check => ({
	id: "base-checks",
	title: "Base checks",
	required: false,
	needs: reading.targetBranch(repository) === undefined ? "reach" : "target",
	run: () => baseResult(reading, repository),
});
