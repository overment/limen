import { readComments } from "../github/comments.ts";
import { appReviews, builderComments } from "../github/owner-task.ts";
import { readPullRequest } from "../github/pull-requests.ts";
import { readReviews } from "../github/reviews.ts";
import type { Host } from "./tick-state.ts";

export function readPullForIssue(host: Host, issue: number, number: number) {
	return readPullRequest(host.gh, host.repository, number, host.targetBranch, { issue, writer: host.markAuthor });
}

function checkPullTarget(host: Host, issue: number, pull: number) {
	if (host.targetBranch !== undefined) {
		const now = readPullForIssue(host, issue, pull);
		if (!now.open || now.merged) {
			throw new Error(`pull request #${pull} is no longer open`);
		}
	}
}

export function pullReviews(host: Host, issue: number, pull: number) {
	if (host.taskOwnerId) {
		return appReviews(host, issue, pull, host.reviewerLogin);
	}
	checkPullTarget(host, issue, pull);
	return readReviews(host.gh, host.repository, pull);
}

export function pullComments(host: Host, issue: number, pull: number) {
	if (host.taskOwnerId) {
		return builderComments(host, issue, pull);
	}
	checkPullTarget(host, issue, pull);
	return readComments(host.gh, host.repository, pull);
}
