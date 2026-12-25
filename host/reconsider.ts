import { hash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { newCheckForReview } from "../github/checks.ts";
import { permissionsLookedUpOnce } from "../github/comments.ts";
import { reviewRequestAfter } from "../github/label-events.ts";
import { REVIEW_LABEL } from "../github/names.ts";
import { originOfDocument } from "../github/origin.ts";
import type { IssueRead } from "../github/read.ts";
import { readRepositoryRule } from "../github/repository-rule.ts";
import { reviewFactsOf } from "../github/reviews.ts";
import { checkedTarget } from "../github/target-branch.ts";
import { waitsForALanding } from "../loop/landing.ts";
import type { Reconsideration } from "../loop/world.ts";
import { issueStillMatches } from "./issue-read.ts";
import { latestPublishedBuilderEnd, verifiedReport } from "./previous-handoff.ts";
import { pullComments, pullReviews, readPullForIssue } from "./pull-inputs.ts";
import type { Host, TickState } from "./tick-state.ts";

function proofOf(host: Host, read: IssueRead): Reconsideration | undefined {
	const { gh, repository, reviewerLogin: reviewer, markAuthor: author } = host;
	const { landing } = read.view;
	const pull = landing?.pullRequest;
	const rejected = read.blockingReview;
	if (!pull || !rejected || !reviewer || !landing.reviewerRuns || landing.rule.review === "never") {
		return undefined;
	}
	const { head, number } = pull;
	const exact = rejected.pullRequest === number && rejected.commit === head && /^(?!0{40})[a-f0-9]{40}$/.test(head);
	if (pull.approvedOnHead || !exact) {
		return undefined;
	}
	const prior = read.view.runs.at(-2);
	if (prior?.role !== "reviewer" || prior.outcome !== "request-changes" || prior.state !== "ended") {
		return undefined;
	}
	const end = latestPublishedBuilderEnd(host, read);
	if (!end || end.mark.run !== read.view.runs.at(-1)?.run || end.mark.outcome !== "ready" || end.mark.commit !== head) {
		return undefined;
	}
	const { sawUpTo, endedAt } = end.mark;
	if (!endedAt || sawUpTo < rejected.at || sawUpTo > end.at || end.at <= rejected.at || endedAt <= rejected.at) {
		return undefined;
	}
	const request = reviewRequestAfter(gh, repository, read.issue.number, rejected.at, host.taskOwnerId);
	if (!request || request.at > host.now()) {
		return undefined;
	}
	const check = newCheckForReview(gh, repository, head, rejected.at, request.at);
	if (!check) {
		return undefined;
	}
	const reviews = pullReviews(host, read.issue.number, number);
	const permissionOf = permissionsLookedUpOnce(gh, repository);
	const facts = reviewFactsOf(reviews, head, { reviewer, author, permissionOf });
	const current = facts.blockingReview;
	if (facts.approvedOnHead || current?.id !== rejected.id || current.at !== rejected.at || current.commit !== head) {
		return undefined;
	}
	const original = reviews.find((review) => review.id === current.id);
	if (!original || originOfDocument(original.body)?.run !== prior.run) {
		return undefined;
	}
	const report = verifiedReport(host, read, { number, comments: pullComments(host, read.issue.number, number) });
	if (!report) {
		return undefined;
	}
	const evidence = hash("sha256", JSON.stringify([repository, number, reviews, end, report]));
	return { head, review: rejected.id, check, request, evidence };
}

export function withReconsideration(host: Host, read: IssueRead): IssueRead {
	const { view, issue } = read;
	const { landing } = view;
	const pull = landing?.pullRequest;
	if (!pull || pull.merged || !waitsForALanding(view) || !read.blockingReview || !issue.labels.includes(REVIEW_LABEL)) {
		return read;
	}
	try {
		const reconsider = proofOf(host, read);
		if (reconsider) {
			const next = { ...landing, pullRequest: { ...pull, reconsider } };
			return { ...read, view: { ...view, landing: next } };
		}
	} catch {
		return read;
	}
	return read;
}

export function stillRequested({ host, read }: TickState, expected: Reconsideration) {
	const { gh, repository } = host;
	const number = read.view.landing?.pullRequest?.number;
	if (!number || !issueStillMatches(host, read)) {
		return false;
	}
	const pull = readPullForIssue(host, read.issue.number, number);
	const next = host.targetBranch
		? checkedTarget(gh, repository, host.targetBranch).rule
		: readRepositoryRule(gh, repository);
	const known = pull.mergeState === "clean" || pull.mergeState === "blocked";
	const eligible = pull.open && !pull.merged && pull.head === expected.head && known;
	if (!eligible || next.problem || (!host.taskOwnerId && next.rule.review === "never")) {
		return false;
	}
	return isDeepStrictEqual(proofOf(host, read), expected);
}
