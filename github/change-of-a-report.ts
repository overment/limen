import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import { type Fields, fieldsOf, numberIn, readObject, readPages, textIn } from "./api-json.ts";
import { textAboveTheOrigin } from "./documents.ts";
import { branchName, sameName } from "./names.ts";
import { originOfDocument } from "./origin.ts";
import type { RunReport } from "./published-lessons.ts";
import { readReviews } from "./reviews.ts";

export type PullOfATask = {
	readonly number: number;
	readonly state: "open" | "merged" | "not-merged";
	readonly commit?: string;
};
export type ChangeOfAReport =
	| { readonly state: "merged"; readonly pullRequest: number; readonly commit: string }
	| { readonly state: "not-merged"; readonly pullRequest: number }
	| { readonly state: "open"; readonly pullRequest: number }
	| { readonly state: "no-pull-request" }
	| { readonly state: "task-is-open" }
	| { readonly state: "unknown"; readonly why: string };

const WHAT = "a pull request of the task";

function isFromThisRepository(pull: Fields, repository: string): boolean {
	const { repo } = fieldsOf(pull.head, WHAT);
	return repo !== null && sameName(textIn(fieldsOf(repo, WHAT), "full_name", WHAT), repository);
}

function pullOf(fields: Fields): PullOfATask {
	const number = numberIn(fields, "number", WHAT);
	if (typeof fields.merged_at !== "string") {
		return { number, state: textIn(fields, "state", WHAT) === "open" ? "open" : "not-merged" };
	}
	const commit = textIn(fields, "merge_commit_sha", WHAT);
	if (!FULL_COMMIT.test(commit)) {
		throw new Error(`GitHub names no full merge commit of #${number}`);
	}
	return { number, state: "merged", commit };
}

export function pullsOfATask(gh: Exec, repository: string, issue: number): PullOfATask[] {
	const [owner = ""] = repository.split("/");
	const path = `repos/${repository}/pulls?state=all&per_page=100&head=${owner}:${branchName(issue)}`;
	return readPages(gh, path, "the pull requests of a task")
		.map((value) => fieldsOf(value, WHAT))
		.filter((pull) => isFromThisRepository(pull, repository))
		.map(pullOf);
}

function changeIn({ number, state, commit }: PullOfATask): ChangeOfAReport {
	if (state === "merged" && commit !== undefined) {
		return { state, pullRequest: number, commit };
	}
	return state === "open" ? { state, pullRequest: number } : { state: "not-merged", pullRequest: number };
}

export function changeAmong(pulls: readonly PullOfATask[], named: number | undefined): ChangeOfAReport {
	const own = pulls.find(({ number }) => number === named);
	if (named !== undefined && own === undefined) {
		return { state: "unknown", why: `GitHub lists no pull request #${named} from the branch of this task` };
	}
	if (own?.state === "merged") {
		return changeIn(own);
	}
	const later = pulls.filter(({ number }) => number >= (named ?? 0));
	const merged = later.filter(({ state }) => state === "merged");
	if (merged.length > 1) {
		const numbers = merged.map(({ number }) => `#${number}`).join(", ");
		return {
			state: "unknown",
			why: `${numbers} merged from the branch of this task, and the report names none of them`,
		};
	}
	const pull = merged[0] ?? later.find(({ state }) => state === "open") ?? own ?? later[0];
	return pull ? changeIn(pull) : { state: "no-pull-request" };
}

export const isAnOpenTask = (gh: Exec, repository: string, issue: number) =>
	textIn(readObject(gh, `repos/${repository}/issues/${issue}`, `the issue #${issue}`), "state", "an issue") === "open";

type ReviewOfAReport = { readonly commit: string; readonly text: string };

export function reviewOfAReport(
	gh: Exec,
	repository: string,
	pulls: readonly PullOfATask[],
	{ run }: Pick<RunReport, "run">,
	markAuthor: string,
): ReviewOfAReport | undefined {
	for (const { number } of pulls) {
		const review = readReviews(gh, repository, number).find(
			({ body, isBot, login }) => originOfDocument(body)?.run === run && (isBot || sameName(login, markAuthor)),
		);
		if (review) {
			return { commit: review.commit, text: textAboveTheOrigin(review.body) };
		}
	}
	return undefined;
}
