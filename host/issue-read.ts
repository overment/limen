import { readObject } from "../github/api-json.ts";
import type { CommentOnGitHub } from "../github/comments.ts";
import {
	type IssueRead,
	issueAndCommentsUnchanged,
	issueStateAndLabels,
	readForRoleQuestion,
	readIssue,
} from "../github/read.ts";
import type { Host } from "./tick-state.ts";

function observeIssue<T>(host: Host, read: () => T): T {
	try {
		return read();
	} catch (error) {
		host.denyWorkIndex?.(host.repository);
		throw error;
	}
}

export function readIssueForTick(host: Host, issue: number, aLockHoldsIt: boolean): IssueRead {
	return observeIssue(host, () =>
		readIssue(host.gh, host.repository, issue, host.markAuthor, aLockHoldsIt, host.taskOwnerId),
	);
}

export function readRoleQuestion(host: Host, issue: number, place: string) {
	return observeIssue(host, () => readForRoleQuestion(host, issue, place));
}

export function readIssueAtMerge(host: Host, issue: number) {
	return observeIssue(host, () => {
		const fields = readObject(host.gh, `repos/${host.repository}/issues/${issue}`, `the issue #${issue}`);
		return issueStateAndLabels(fields, issue);
	});
}

export function issueStillMatches(
	host: Host,
	read: IssueRead,
	matchesPostedComment?: (comment: CommentOnGitHub) => boolean,
): boolean {
	return observeIssue(host, () =>
		issueAndCommentsUnchanged(host.gh, host.repository, read, matchesPostedComment, host),
	);
}
