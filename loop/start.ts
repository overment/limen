import { handledInput, newestSeen, questionBeforeStart } from "./budget.ts";
import type { Action, FixOfAPullRequest, IssueView, Limits, MachineView, ReviewOfAPullRequest } from "./world.ts";

export type WantsAStart = {
	readonly kind: "wants-a-start";
	readonly issue: number;
	readonly attempt: number;
	readonly oldestUnseen: number;
	readonly review?: ReviewOfAPullRequest;
	readonly fix?: FixOfAPullRequest;
};
export type StartDecision = { readonly kind: "nothing" } | Extract<Action, { kind: "ask-owner" }> | WantsAStart;

export const NOTHING: StartDecision = { kind: "nothing" };

export function inputsNoRunHandled(issue: IssueView) {
	const seen = newestSeen(issue.runs.filter(handledInput));
	return issue.inputs.filter((input) => input.at > seen);
}

export const servesThePlace = (issue: IssueView, machine: MachineView) =>
	issue.place !== undefined && machine.places.includes(issue.place);

const INPUT_THAT_ANSWERS_THE_OWNER = "answer";

export const anAnswerWaits = (issue: IssueView) =>
	issue.needsOwner && inputsNoRunHandled(issue).some((input) => input.kind === INPUT_THAT_ANSWERS_THE_OWNER);

export function startOrAsk(issue: IssueView, machine: MachineView, limits: Limits): StartDecision {
	const unseen = inputsNoRunHandled(issue);
	const stoppedByTheOwner = issue.needsOwner && !anAnswerWaits(issue);
	if (unseen.length === 0 || stoppedByTheOwner) {
		return NOTHING;
	}
	const question = questionBeforeStart(issue, limits, unseen);
	if (question) {
		return { kind: "ask-owner", issue: issue.number, ...question };
	}
	if (!servesThePlace(issue, machine)) {
		return NOTHING;
	}
	const oldestUnseen = Math.min(...unseen.map((input) => input.at));
	const attempt = issue.runs.length + 1;
	return { kind: "wants-a-start", issue: issue.number, attempt, oldestUnseen };
}

const oldestInputFirst = (a: WantsAStart, b: WantsAStart) => a.oldestUnseen - b.oldestUnseen || a.issue - b.issue;

export function claimsWithinRoom(starts: readonly WantsAStart[], room: number): Action[] {
	return [...starts]
		.sort(oldestInputFirst)
		.slice(0, room)
		.map((start) => ({
			kind: "claim-and-start",
			issue: start.issue,
			attempt: start.attempt,
			...(start.review ? { review: start.review } : {}),
			...(start.fix ? { fix: start.fix } : {}),
		}));
}
