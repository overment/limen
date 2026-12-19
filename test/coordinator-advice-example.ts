import { CHANGES_REQUESTED, readReviews } from "../github/reviews.ts";
import { coordinatorAdvice } from "../host/coordinator-advice.ts";
import { ok } from "./fake-gh.ts";
import { HEAD, pullRequest, R } from "./poll-world.ts";
import { fixture, issues, now, pulls } from "./project-picture-example.ts";

export const reviewerLogin = "limen-reviewer-octo[bot]";
export const earlier = "d".repeat(40);
export const verdicts = [
	{ id: 41, commit_id: earlier, submitted_at: "2026-12-11T08:30:00Z" },
	{ id: 42, commit_id: HEAD, submitted_at: "2026-12-11T08:55:00Z" },
].map((row) => ({ ...row, state: CHANGES_REQUESTED, user: { login: reviewerLogin, type: "Bot" }, body: "" }));

export function example(rows = verdicts, open: readonly unknown[] = issues, reverse = false) {
	const own = pullRequest(18, { headRefName: "run/7", reviews: { totalCount: rows.length } });
	const prs = [own, pulls[1]];
	const { source } = fixture(open, reverse ? prs.toReversed() : prs);
	const reviews = {
		repositoryId: source.repositoryId,
		observedAt: now,
		pullRequest: 18,
		head: HEAD,
		complete: true,
		rows: readReviews(() => ok([rows]), R, 18),
	};
	return { ...source, reviewerLogin, reviews };
}

if (import.meta.main) {
	const snapshot = example();
	console.log(
		JSON.stringify(
			coordinatorAdvice(
				() => snapshot,
				() => now,
			),
			null,
			2,
		),
	);
}
