import { isDeepStrictEqual } from "node:util";
import { branchName, readLabels, sameName } from "../github/names.ts";
import { ISSUE_LABELS_IN_THE_POLL, type PollEvidence } from "../github/poll.ts";
import { APPROVED, CHANGES_REQUESTED, type Review } from "../github/reviews.ts";
import { publication } from "./nearby-work.ts";
import {
	isPictureCommit,
	linksOf,
	type PictureSource,
	pathsOf,
	pictureProof,
	usablePicturePoll,
} from "./project-picture.ts";

type ReviewSnapshot = {
	readonly repositoryId: number;
	readonly observedAt: number;
	readonly pullRequest: number;
	readonly head: string;
	readonly complete: boolean;
	readonly rows: readonly Review[];
};

export type AdvisorySource = PictureSource & {
	readonly reviewerLogin: string | undefined;
	readonly reviews: ReviewSnapshot | undefined;
};

const MOST_REVIEW_ROWS = 256;
const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const fresh = ({ work, repositoryId, current, base }: AdvisorySource, now: number) =>
	usablePicturePoll(work, repositoryId, current, base, now);
const unavailable = { status: "unavailable" } as const;

type Published = {
	readonly issue: number;
	readonly pullRequest: number;
	readonly reviewCount: number;
	readonly head: string;
	readonly paths: ReadonlySet<string>;
};

function publications(source: AdvisorySource, evidence: PollEvidence) {
	const { work, host, checkout, files } = source;
	const published = new Map<number, Published>();
	for (const { number: issue } of work.poll.issues) {
		const candidates = work.poll.pullRequests.filter((pull) => pull.branch === branchName(issue));
		const [pull] = candidates;
		if (!pull) {
			continue;
		}
		const { head } = publication(issue, work, evidence, host, checkout);
		const paths = pathsOf(source, issue, head);
		if (candidates.length !== 1 || !head || !paths) {
			return undefined;
		}
		published.set(issue, { issue, pullRequest: pull.number, reviewCount: pull.reviewCount, head, paths });
	}
	return files?.size === published.size ? published : undefined;
}

function updatedByPollTime(updatedAt: string, observedAt: number) {
	const updated = Date.parse(updatedAt);
	if (!positive(updated) || updated > observedAt) {
		return false;
	}
	const iso = new Date(updated).toISOString();
	return updatedAt === iso || updatedAt === iso.replace(".000Z", "Z");
}

function project(source: AdvisorySource, evidence: PollEvidence) {
	const { work, current, repositoryId, base } = source;
	const { poll, observedAt } = work;
	if (
		evidence.repeated.size ||
		poll.pullRequests.some(
			(pull) =>
				pull.conflictingRows ||
				pull.disputedObservation ||
				!Number.isSafeInteger(pull.reviewCount) ||
				pull.reviewCount < 0,
		)
	) {
		return undefined;
	}
	const revisions = new Map<number, { change: string; updatedAt: string }>();
	for (const { number, change, updatedAt } of [...poll.issues, ...poll.pullRequests]) {
		if (!positive(number) || revisions.has(number) || !change || !updatedByPollTime(updatedAt, observedAt)) {
			return undefined;
		}
		revisions.set(number, { change, updatedAt });
	}
	const labels = new Map<number, ReturnType<typeof readLabels>>();
	for (const issue of poll.issues) {
		if (issue.labels.length >= ISSUE_LABELS_IN_THE_POLL) {
			return undefined;
		}
		labels.set(issue.number, readLabels(issue.labels));
	}
	const links = linksOf(source, new Set(labels.keys()));
	const published = publications(source, evidence);
	const own = published?.get(current);
	const subject = labels.get(current);
	if (!links || !published || !own || !subject) {
		return undefined;
	}
	return { repositoryId, base, revisions, subject, links, labels, published, own };
}

function reviewerHistory(source: AdvisorySource, own: Published) {
	const { reviews, reviewerLogin, host } = source;
	if (
		!reviewerLogin ||
		/\s/.test(reviewerLogin) ||
		sameName(reviewerLogin, host.markAuthor) ||
		reviews?.complete !== true ||
		reviews.repositoryId !== source.repositoryId ||
		reviews.observedAt !== source.work.observedAt ||
		reviews.pullRequest !== own.pullRequest ||
		reviews.head !== own.head ||
		!Array.isArray(reviews.rows) ||
		reviews.rows.length > MOST_REVIEW_ROWS
	) {
		return undefined;
	}
	const unique = new Map<number, Omit<Review, "body">>();
	for (const row of reviews.rows) {
		const { id, commit: sha, at, state, login, isBot } = row;
		if (
			!positive(id) ||
			!isPictureCommit(sha) ||
			!positive(at) ||
			at > reviews.observedAt ||
			row.conflictingState ||
			(state !== APPROVED && state !== CHANGES_REQUESTED) ||
			(sameName(login, reviewerLogin) && isBot !== true)
		) {
			return undefined;
		}
		const verdict = { id, commit: sha, at, state, login, isBot };
		if (unique.has(id) && !isDeepStrictEqual(unique.get(id), verdict)) {
			return undefined;
		}
		unique.set(id, verdict);
	}
	if (unique.size > own.reviewCount) {
		return undefined;
	}
	const history = [...unique.values()].filter((row) => sameName(row.login, reviewerLogin)).sort((a, b) => a.at - b.at);
	return history.some((row, i) => row.at === history[i + 1]?.at) ? undefined : history;
}

function factsOf(source: AdvisorySource, evidence: PollEvidence) {
	const picture = project(source, evidence);
	if (!picture) {
		return undefined;
	}
	const history = reviewerHistory(source, picture.own);
	if (!history) {
		return undefined;
	}
	const { host, checkout, reviewerLogin, work } = source;
	return {
		...picture,
		history,
		reviewerLogin,
		writer: host.markAuthor,
		repository: host.repository,
		defaultBranch: checkout.defaultBranch,
		observedAt: work.observedAt,
	};
}

function questionsOf(facts: NonNullable<ReturnType<typeof factsOf>>) {
	const { subject, own, published, history, links, labels, repositoryId, base } = facts;
	const questions = [];
	for (const { from, to } of links) {
		if (from === own.issue && labels.get(to)?.needsOwner) {
			questions.push({
				trigger: "held-dependency" as const,
				issue: to,
				next: "Which parts of the approved outcome are independent of this owner decision? Leave the hold in place.",
			});
		}
	}
	for (const { issue, pullRequest, head, paths } of [...published.values()].sort((a, b) => a.issue - b.issue)) {
		if (issue === own.issue) {
			continue;
		}
		const sharedPaths = [...paths].filter((path) => own.paths.has(path)).length;
		if (sharedPaths) {
			questions.push({
				trigger: "shared-paths" as const,
				issue,
				pullRequest,
				head,
				sharedPaths,
				next: "Compare the two diffs against the base before proposing an edit order. Overlap is not a conflict verdict.",
			});
		}
	}
	const previous = history.at(-2);
	const latest = history.at(-1);
	if (previous?.state === CHANGES_REQUESTED && latest?.state === CHANGES_REQUESTED && latest.commit === own.head) {
		questions.push({
			trigger: "repeated-rejection" as const,
			previous: { id: previous.id, commit: previous.commit },
			latest: { id: latest.id, commit: latest.commit },
			next: "Compare the two counterexamples. What implementation change and in-budget check would distinguish them?",
		});
	}
	if (subject.stop || !questions.length) {
		return { status: "quiet" } as const;
	}
	const { issue, pullRequest, head } = own;
	return {
		status: "advice",
		repositoryId,
		issue,
		pullRequest,
		base,
		head,
		needsOwner: subject.needsOwner,
		questions,
	} as const;
}

export function coordinatorAdvice(currentSource: () => AdvisorySource | undefined, clock: () => number) {
	try {
		const source = currentSource();
		const now = clock();
		if (!source || !fresh(source, now)) {
			return unavailable;
		}
		const proof = pictureProof(source);
		if (!proof) {
			return unavailable;
		}
		const facts = factsOf(source, proof.evidence);
		if (!facts || source !== currentSource()) {
			return unavailable;
		}
		const checked = clock();
		if (checked < now || !fresh(source, checked) || !proof.stillCurrent()) {
			return unavailable;
		}
		if (!isDeepStrictEqual(facts, factsOf(source, proof.evidence))) {
			return unavailable;
		}
		return questionsOf(facts);
	} catch {
		return unavailable;
	}
}
