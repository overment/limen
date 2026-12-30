export type PollSize = { readonly issues: number; readonly pulls: number };

const FULL = { issues: 100, pulls: 40 };
const CONNECTIONS_FOR_ONE_POINT = 146;
const CONNECTIONS_PER_ISSUE = 2;
const MIN_PULL_ROOM = 12;

export function pollSize(
	previous: PollSize | undefined,
	read: PollSize,
	wantsPulls: boolean,
	wantsIssues: boolean,
): PollSize {
	if (
		!previous ||
		(wantsIssues && read.issues > 0 && read.issues >= previous.issues) ||
		(wantsPulls && read.pulls > 0 && read.pulls >= previous.pulls)
	) {
		return FULL;
	}
	const issuesLeft = previous.issues - read.issues;
	const pullsLeft = previous.pulls - read.pulls;
	const pulls = wantsPulls ? Math.min(FULL.pulls, Math.max(MIN_PULL_ROOM, pullsLeft)) : 1;
	const issues = Math.floor((CONNECTIONS_FOR_ONE_POINT - (wantsPulls ? pulls : 0)) / CONNECTIONS_PER_ISSUE);
	const pages = Math.max(1, Math.ceil(issuesLeft / FULL.issues), Math.ceil(pullsLeft / FULL.pulls));
	if (issuesLeft > issues + (pages - 1) * FULL.issues) {
		return FULL;
	}
	return { issues, pulls };
}
