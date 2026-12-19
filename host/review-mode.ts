import { sameName } from "../github/names.ts";
import { APPROVED, CHANGES_REQUESTED, type Review } from "../github/reviews.ts";

const fullCommit = (sha: string) => /^(?!0{40}$)[a-f0-9]{40}$/.test(sha);
const initial = ["- Review mode: initial"] as const;

export function reviewMode(reviews: readonly Review[], reviewer: string | undefined, head: string) {
	if (!reviewer || !fullCommit(head)) {
		return initial;
	}
	const own = reviews
		.filter((review) => review.isBot && sameName(review.login, reviewer))
		.sort((a, b) => a.at - b.at || a.id - b.id);
	const last = own.at(-1);
	if (!last) {
		return initial;
	}
	const seen = new Map<number, Review>();
	const rejected = new Set<string>();
	for (const verdict of own) {
		const { id, commit, at, state } = verdict;
		if (!fullCommit(commit) || !Number.isFinite(at) || !Number.isSafeInteger(id) || id <= 0) {
			return initial;
		}
		const prior = seen.get(id);
		if (prior && (prior.commit !== commit || prior.at !== at || prior.state !== state)) {
			return initial;
		}
		seen.set(id, verdict);
		if (state === APPROVED) {
			rejected.clear();
		} else if (state === CHANGES_REQUESTED) {
			rejected.add(commit);
		} else {
			return initial;
		}
	}
	const mode = rejected.size >= 2 ? "convergence" : "re-review";
	return [`- Review mode: ${mode}`, `- Snapshot delta (review-${last.id} to assigned head): ${last.commit}..${head}`];
}
