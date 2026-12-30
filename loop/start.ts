import { sameName } from "../github/names.ts";
import { handledInput, newestSeen, questionBeforeStart } from "./budget.ts";
import type { Action, FixOfAPullRequest, IssueView, Limits, MachineView, ReviewOfAPullRequest } from "./world.ts";

export type WantsAStart = {
	readonly kind: "wants-a-start";
	readonly issue: number;
	readonly attempt: number;
	readonly oldestUnseen: number;
	readonly review?: ReviewOfAPullRequest;
	readonly fix?: FixOfAPullRequest;
	readonly afterOtherWork?: true;
};
type Waits = { readonly kind: "waits"; readonly issue: number; readonly reason: string };
type NoStart = { readonly kind: "nothing" } | Waits | Extract<Action, { kind: "ask-owner" | "update-branch" }>;
export type StartDecision = NoStart | WantsAStart;

export const NOTHING: StartDecision = { kind: "nothing" };

export function inputsNoRunHandled(issue: IssueView) {
	const seen = newestSeen(issue.runs.filter(handledInput));
	return issue.inputs.filter((input) => input.at > seen);
}

export const servesThePlace = (issue: IssueView, machine: MachineView) =>
	issue.place !== undefined && machine.places.includes(issue.place);

export const definesItsEngine = (issue: Pick<IssueView, "engines">, machine: Pick<MachineView, "engines">) =>
	(issue.engines ?? []).every((name) => machine.engines?.some((profile) => sameName(profile, name)));

export function whyNoStartHere(issue: IssueView, machine: MachineView): StartDecision | undefined {
	if (!servesThePlace(issue, machine)) {
		return NOTHING;
	}
	const { number, engines = [] } = issue;
	if (engines.length > 1) {
		const reason = "the issue has more than one engine label";
		return { kind: "ask-owner", issue: number, reason, conflictingEngines: engines };
	}
	return definesItsEngine(issue, machine) ? undefined : NOTHING;
}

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
	const notHere = whyNoStartHere(issue, machine);
	if (notHere) {
		return notHere;
	}
	const oldestUnseen = Math.min(...unseen.map((input) => input.at));
	const attempt = issue.runs.length + 1;
	return { kind: "wants-a-start", issue: issue.number, attempt, oldestUnseen };
}

const place = ({ afterOtherWork }: WantsAStart) => (afterOtherWork ? 1 : 0);
const oldestInputFirst = (a: WantsAStart, b: WantsAStart) =>
	place(a) - place(b) || a.oldestUnseen - b.oldestUnseen || a.issue - b.issue;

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
