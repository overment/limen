const MOST_ISSUES_IN_A_HANDOFF = 8;

export const optionalPrerequisites = {
	type: "array",
	items: { type: "integer", minimum: 1 },
	maxItems: MOST_ISSUES_IN_A_HANDOFF,
	description:
		"Only with the outcome blocked, and only when other issues of this repository must land first: their numbers. Limen asks nobody, waits until their changes are on the base branch and then starts the next run from your branch. Leave out this issue, a parent and work that only overlaps.",
};

const isAnIssueNumber = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function issuesNamedIn(value: unknown): readonly number[] | undefined {
	const named = Array.isArray(value) && value.length > 0 && value.length <= MOST_ISSUES_IN_A_HANDOFF;
	return named && value.every(isAnIssueNumber) ? [...new Set<number>(value)] : undefined;
}

type OutcomeOfAFinish = { readonly named: string; readonly canWait: boolean };

export function faultOfThePrerequisites(outcome: OutcomeOfAFinish, value: unknown): string | undefined {
	const namesNone = value === undefined || value === null || (Array.isArray(value) && value.length === 0);
	if (namesNone) {
		return undefined;
	}
	if (!outcome.canWait) {
		return `finish did not end the run. The outcome ${outcome.named} takes no prerequisites. Leave them out, or finish with the outcome blocked.`;
	}
	return issuesNamedIn(value)
		? undefined
		: `finish did not end the run. The prerequisites are not a list of 1 to ${MOST_ISSUES_IN_A_HANDOFF} issue numbers of this repository, as [12, 15].`;
}
