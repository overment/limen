import { createHash } from "node:crypto";
import { type TimelineIssue, timelineEvents } from "./timeline-events.ts";

type Fact = TimelineIssue["facts"][number];
type Timed = Extract<Fact, { at: number }>;
type Interval = Extract<Timed, { interval: number }>;
type Outcome = Extract<Timed, { kind: "reviewed" | "published" | "failed" }>;
type Review = Extract<Outcome, { kind: "reviewed" }>;
type Merge = Extract<Timed, { kind: "merged" }>;

function elapsed(facts: readonly Interval[], begin: Interval["kind"], end: Interval["kind"]) {
	const starts = facts.filter((fact) => fact.kind === begin);
	const ends = new Map(facts.filter((fact) => fact.kind === end).map((fact) => [fact.interval, fact.at]));
	if (!starts.length || starts.length !== ends.size) {
		return null;
	}
	let through = 0;
	let total = 0;
	for (const start of starts) {
		const until = ends.get(start.interval);
		if (until === undefined || until < (start.lastObserved ?? start.at)) {
			return null;
		}
		total += Math.max(0, until - Math.max(through, start.at));
		through = Math.max(through, until);
	}
	return total;
}

function lastOutcome(facts: readonly Fact[], outcomes: readonly Outcome[]) {
	const end = outcomes.at(-1);
	if (!end || facts.some((f) => "attempt" in f && f.attempt !== null && f.attempt > end.attempt)) {
		return null;
	}
	for (const [index, outcome] of outcomes.entries()) {
		const prior = outcomes[index - 1];
		if (prior && (prior.attempt >= outcome.attempt || prior.at >= outcome.at)) {
			return null;
		}
	}
	return end;
}

function reviewTail(facts: readonly Fact[], outcomes: readonly Outcome[], last: Review, changed: boolean | undefined) {
	const end = lastOutcome(facts, outcomes);
	if (!end) {
		return "unknown";
	}
	if (last.verdict === "request-changes") {
		if (end === last) {
			return "changes-requested";
		}
		if (end.kind === "published" && "pr" in end && end.pr === last.pr && end.attempt === last.attempt + 1) {
			return "republished";
		}
		return "unknown";
	}
	if (end !== last) {
		return "unknown";
	}
	if (changed !== undefined) {
		return changed ? "approved-after-change" : "approved-on-same-revision";
	}
	const prior = outcomes.slice(0, -1);
	const builder = prior.at(-1);
	if (prior.length !== last.attempt - 1 || prior.some((f) => f.role === "reviewer")) {
		return "unknown";
	}
	if (builder?.kind === "published" && "pr" in builder && builder.pr === last.pr && builder.head === last.head) {
		return "approved-first-pass";
	}
	return "unknown";
}

function latestReview(reviews: readonly Review[]) {
	const last = reviews.at(-1);
	if (!last || reviews.some((f) => f !== last && (f.at === last.at || f.attempt > last.attempt))) {
		return null;
	}
	return last;
}

function lastReviewLanding(reviews: readonly Review[], merge: Merge | undefined) {
	const last = latestReview(reviews);
	if (!last || !merge || last.pr !== merge.pr || last.at >= merge.at) {
		return null;
	}
	return last.head === merge.head ? "same-revision" : "different-revision";
}

function approvalToMergeMs(reviews: readonly Review[], merge: Merge | undefined, failed: ReadonlySet<number>) {
	if (!merge) {
		return null;
	}
	const last = latestReview(reviews.filter((f) => f.pr === merge.pr && f.at <= merge.at));
	if (!last || last.at >= merge.at || failed.has(last.attempt)) {
		return null;
	}
	if (last.verdict !== "approve" || last.head !== merge.head) {
		return null;
	}
	return merge.at - last.at;
}

function changeRequestRevisions(reviews: readonly Review[], failed: ReadonlySet<number>) {
	const usable = reviews.filter((review) => !failed.has(review.attempt));
	if (!usable.length) {
		return null;
	}
	const requests = usable.filter((review) => review.verdict === "request-changes");
	const revisions = Map.groupBy(requests, ({ pr, head }) => `${pr}:${head}`);
	return {
		changeRequests: requests.length,
		distinctRevisions: revisions.size,
		repeatedRevisions: [...revisions.values()].filter((group) => group.length > 1).length,
	};
}

function matchedCorrections(outcomes: readonly Outcome[], requests: readonly Review[], failed: ReadonlySet<number>) {
	const byAttempt = new Map(outcomes.map((f) => [f.attempt, f]));
	const matches = [];
	for (const request of requests) {
		const builder = byAttempt.get(request.attempt + 1);
		const review = byAttempt.get(request.attempt + 2);
		if (builder?.kind !== "published" || !("pr" in builder) || review?.kind !== "reviewed") {
			continue;
		}
		if (failed.has(request.attempt) || failed.has(review.attempt)) {
			continue;
		}
		if (request.pr !== builder.pr || builder.pr !== review.pr || builder.head !== review.head) {
			continue;
		}
		if (request.at < builder.at && builder.at < review.at) {
			matches.push({ review, changed: request.head !== review.head, elapsedMs: review.at - request.at });
		}
	}
	return matches;
}

function reviewEvidence(facts: readonly Fact[], events: readonly Timed[]) {
	const outcomes = events.filter((f) => f.kind === "reviewed" || f.kind === "published" || f.kind === "failed");
	const reviews = outcomes.filter((f) => f.kind === "reviewed");
	const requests = reviews.filter((f) => f.verdict === "request-changes");
	const failed = new Set(outcomes.filter((f) => f.kind === "failed").map((f) => f.attempt));
	const matches = matchedCorrections(outcomes, requests, failed);
	const matched = matches.length;
	const elapsedMs = matched ? matches.reduce((total, match) => total + match.elapsedMs, 0) : null;
	const merges = events.filter((f) => f.kind === "merged");
	const merge = merges.length === 1 ? merges[0] : undefined;
	const last = reviews.at(-1);
	return {
		changeRequestRevisions: changeRequestRevisions(reviews, failed),
		correctionCycles: { changeRequests: requests.length, matched, elapsedMs },
		reviewProgress: last
			? {
					changedHeads: matched ? matches.filter((m) => m.changed).length : null,
					repeatedRequests: matched ? matches.filter((m) => m.review.verdict === "request-changes").length : null,
					tail: reviewTail(facts, outcomes, last, matches.find((m) => m.review === last)?.changed),
					lastReviewLanding: lastReviewLanding(reviews, merge),
				}
			: null,
		latestMergedHeadVerdict: verdict(reviews, merge),
		approvalToMergeMs: approvalToMergeMs(reviews, merge, failed),
	};
}

function verdict(observed: readonly Review[], merge: Merge | undefined) {
	if (!merge) {
		return null;
	}
	const reviews = observed.filter((f) => f.pr === merge.pr && f.head === merge.head && f.at <= merge.at);
	const last = latestReview(reviews);
	return last && last.at < merge.at ? last.verdict : null;
}

function milestone(session: string, fact: Timed) {
	const digest = createHash("sha256").update(`${session}:milestone:v1:${fact.key}`).digest("hex");
	return {
		kind: fact.kind,
		occurredAt: new Date(fact.at).toISOString(),
		traceId: digest.slice(0, 32),
		...("attempt" in fact && fact.attempt !== null ? { role: fact.role, attempt: fact.attempt } : {}),
		...("pr" in fact ? { pr: fact.pr } : {}),
		...(fact.kind === "reviewed" ? { verdict: fact.verdict } : {}),
		...(fact.kind === "published" ? { outcome: fact.outcome } : {}),
		...(fact.kind === "failed" ? { cause: fact.cause } : {}),
	};
}

function coverage(facts: readonly Fact[]) {
	const closures = facts.filter((f) => f.kind === "closure");
	const attempts = new Set(facts.filter((f) => f.kind === "attempt").map((f) => f.attempt));
	let visible = 0;
	let notFound = 0;
	let unknown = 0;
	for (const { attempt, readback } of closures) {
		if (attempts.delete(attempt)) {
			visible++;
		} else if (readback === "sampled") {
			notFound++;
		} else {
			unknown++;
		}
	}
	return {
		sampledClosures: closures.length,
		comparable: visible + notFound,
		visible,
		notFound,
		unknown,
		attemptsWithoutClosure: attempts.size,
	};
}

function project({ session, facts }: TimelineIssue) {
	const events = facts
		.filter((f) => f.kind !== "closure" && f.kind !== "attempt")
		.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
	const intervals = events.filter((f) => f.interval !== undefined);
	return {
		session,
		coverage: coverage(facts),
		observed: {
			ownerMs: elapsed(intervals, "owner.wait", "owner.clear"),
			infraMs: elapsed(intervals, "infra.wait", "infra.clear"),
			preparationMs: elapsed(intervals, "preparing", "prepared"),
			...reviewEvidence(facts, events),
		},
		timeline: events.map((f) => milestone(session, f)),
	};
}

export function issueTimeline(text: string) {
	const issues = timelineEvents(text).map(project);
	const totals = coverage([]);
	const groups = { sampled: 0, allVisible: 0, someVisible: 0, noneVisible: 0, indeterminate: 0 };
	for (const { coverage: sample } of issues) {
		totals.sampledClosures += sample.sampledClosures;
		totals.comparable += sample.comparable;
		totals.visible += sample.visible;
		totals.notFound += sample.notFound;
		totals.unknown += sample.unknown;
		totals.attemptsWithoutClosure += sample.attemptsWithoutClosure;
		if (!sample.sampledClosures) {
			continue;
		}
		groups.sampled++;
		if (sample.unknown) {
			groups.indeterminate++;
		} else if (!sample.visible) {
			groups.noneVisible++;
		} else if (sample.notFound) {
			groups.someVisible++;
		} else {
			groups.allVisible++;
		}
	}
	return { coverage: { ...totals, issueGroups: groups }, issues };
}
