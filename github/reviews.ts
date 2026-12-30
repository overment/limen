import type { Exec } from "../host/exec.ts";
import type { Input, ReviewOnHead } from "../loop/world.ts";
import { fieldsOf, isAnApp, loginOf, numberIn, readPages, textIn, textOrEmpty } from "./api-json.ts";
import { sameName } from "./names.ts";
import type { InputText } from "./read.ts";
import { mayWrite, type Permission } from "./triggers.ts";

export type Review = {
	readonly id: number;
	readonly login: string;
	readonly isBot: boolean;
	readonly state: string;
	readonly conflictingState?: true;
	readonly commit: string;
	readonly at: number;
	readonly body: string;
};
type WhoseReviewCounts = {
	readonly reviewer: string | undefined;
	readonly author: string;
	readonly permissionOf: (login: string) => Permission;
};

export const APPROVED = "APPROVED";
export const CHANGES_REQUESTED = "CHANGES_REQUESTED";
const STATES_THAT_DECIDE = [APPROVED, CHANGES_REQUESTED];
const REVIEWS_ON_ONE_PAGE = 100;

function reviewOf(value: unknown, ignoredIds: Set<number>): Review[] {
	const what = "a review";
	const fields = fieldsOf(value, what);
	const state = textIn(fields, "state", what);
	if (!STATES_THAT_DECIDE.includes(state)) {
		if (typeof fields.id === "number") {
			ignoredIds.add(fields.id);
		}
		return [];
	}
	return [
		{
			id: numberIn(fields, "id", what),
			login: loginOf(fields.user, "the author of a review"),
			isBot: isAnApp(fields.user, "the author of a review"),
			state,
			commit: textIn(fields, "commit_id", what),
			at: Date.parse(textIn(fields, "submitted_at", what)),
			body: textOrEmpty(fields, "body"),
		},
	];
}

export function readReviews(gh: Exec, repository: string, pullRequest: number): Review[] {
	const path = `repos/${repository}/pulls/${pullRequest}/reviews?per_page=${REVIEWS_ON_ONE_PAGE}`;
	const ignoredIds = new Set<number>();
	const rows = readPages(gh, path, "the review read").flatMap((row) => reviewOf(row, ignoredIds));
	return rows.map((row) => (ignoredIds.has(row.id) ? { ...row, conflictingState: true } : row));
}

function counts(review: Review, who: WhoseReviewCounts): boolean {
	if (who.reviewer !== undefined && sameName(review.login, who.reviewer)) {
		return true;
	}
	const aPersonWhoMayWrite = !review.isBot && mayWrite(who.permissionOf(review.login));
	return !sameName(review.login, who.author) && aPersonWhoMayWrite;
}

function decisionsOf(reviews: readonly Review[], head: string, who: WhoseReviewCounts) {
	const counted = reviews.filter((review) => counts(review, who));
	const changesRequested = counted.filter((review) => review.state === CHANGES_REQUESTED);
	const latestRequest = Math.max(...changesRequested.map((review) => review.at));
	const approvals = counted.filter((review) => review.state === APPROVED);
	const approvedOnHead = approvals.some((review) => review.commit === head && review.at >= latestRequest);
	const earlierApprovals = approvals
		.filter((review) => review.commit !== head && !review.conflictingState && review.at > latestRequest)
		.map((review) => ({ commit: review.commit, byReviewer: byTheReviewer(review, who) }));
	return { approvedOnHead, earlierApprovals, changesRequested };
}

export function approvedOnHead(reviews: readonly Review[], head: string, who: WhoseReviewCounts): boolean {
	return decisionsOf(reviews, head, who).approvedOnHead;
}

export type BlockingReview = Pick<Review, "id" | "at" | "commit">;

export type ReviewFacts = {
	readonly blockingReview?: BlockingReview;
	readonly approvedOnHead: boolean;
	readonly earlierApprovals: readonly { readonly commit: string; readonly byReviewer: boolean }[];
	readonly reviewOnHead: ReviewOnHead | undefined;
	readonly inputs: readonly Input[];
	readonly texts: readonly InputText[];
};

const VERDICT_OF_A_STATE: Readonly<Record<string, ReviewOnHead>> = {
	[APPROVED]: "approved",
	[CHANGES_REQUESTED]: "changes-requested",
};

const byTheReviewer = (review: Review, who: WhoseReviewCounts) =>
	who.reviewer !== undefined && sameName(review.login, who.reviewer);

function reviewOnHeadOf(reviews: readonly Review[], head: string, who: WhoseReviewCounts) {
	const onHead = reviews.filter((review) => byTheReviewer(review, who) && review.commit === head);
	const newest = [...onHead].sort((a, b) => a.at - b.at).at(-1);
	const reviewOnHead = newest ? VERDICT_OF_A_STATE[newest.state] : undefined;
	if (!newest?.isBot || newest.conflictingState || newest.state !== CHANGES_REQUESTED) {
		return { reviewOnHead };
	}
	const { id, at, commit } = newest;
	const unique = reviews.filter((review) => review.id === id).length === 1;
	const latest = onHead.every((review) => review === newest || review.at < at);
	if (!unique || !latest || !Number.isSafeInteger(id) || id <= 0 || !Number.isSafeInteger(at) || at <= 0) {
		return { reviewOnHead };
	}
	return { reviewOnHead, blockingReview: { id, at, commit } };
}

export function reviewFactsOf(reviews: readonly Review[], head: string, who: WhoseReviewCounts): ReviewFacts {
	const { changesRequested, ...approvals } = decisionsOf(reviews, head, who);
	const inputs = changesRequested.map(
		(review): Input => ({
			id: `review-${review.id}`,
			kind: "review",
			at: review.at,
			byTheReviewer: byTheReviewer(review, who),
		}),
	);
	const texts = changesRequested.map(
		(review): InputText => ({
			id: `review-${review.id}`,
			author: review.login,
			at: review.at,
			body: review.body,
			review: { commit: review.commit },
		}),
	);
	return {
		...approvals,
		...reviewOnHeadOf(reviews, head, who),
		inputs,
		texts,
	};
}
