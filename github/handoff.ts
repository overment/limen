import { isFreeText, type KnowledgeProposal, readProposal } from "../extension/knowledge-proposal.ts";
import { issuesNamedIn } from "../extension/prerequisites.ts";
import {
	isARoleOfAnIssue,
	type Outcome,
	type OutcomeThat,
	outcomeFieldOf,
	outcomeOf,
	outcomesOf,
	ROLES,
	type Role,
	type RoleOfAnIssue,
	whatTheOutcomeDoes,
} from "../extension/roles.ts";
import { type Fields, fieldsOf } from "./api-json.ts";
import { withoutSecrets } from "./without-secrets.ts";

export type Opens<R extends RoleOfAnIssue> = OutcomeThat<R, "publishesAPullRequest">;
type Report = { readonly summary: string; readonly proposal?: KnowledgeProposal };
type HandoffOfATask<R extends RoleOfAnIssue> = Report & {
	readonly role: R;
	readonly outcome: Outcome<R>;
	readonly prerequisites?: readonly number[];
};
export type BuilderHandoff = HandoffOfATask<"builder">;
export type TaskHandoff = { [R in RoleOfAnIssue]: HandoffOfATask<R> }[RoleOfAnIssue];
export type ReviewerHandoff = Report & {
	readonly role: "reviewer";
	readonly verdict: Outcome<"reviewer">;
};
export type Handoff = TaskHandoff | ReviewerHandoff;

const NOT_A_HANDOFF = "The result of the run is not a handoff:";
const SUMMARY_OF_AN_END_OF_AN_EARLIER_VERSION = "";
const isOutcomeOf = <R extends Role>(role: R, named: string): named is Outcome<R> => outcomesOf(role).includes(named);

function outcomeIn<R extends Role>(role: R, fields: Fields): Outcome<R> {
	const named = outcomeOf(role, fields);
	if (!isOutcomeOf(role, named)) {
		const allowed = outcomesOf(role).join(", ");
		throw new Error(`${NOT_A_HANDOFF} the ${outcomeFieldOf(role)} "${named}" is not one of ${allowed}.`);
	}
	return named;
}

export function publicProposal(value: unknown, secrets: readonly string[] = []): KnowledgeProposal | undefined {
	const { proposal } = readProposal(value);
	if (isFreeText(proposal)) {
		return { freeText: withoutSecrets(proposal.freeText, secrets) };
	}
	const holdsNoSecret = Object.values(proposal ?? {}).every((text) => withoutSecrets(text, secrets) === text);
	return holdsNoSecret ? proposal : undefined;
}

function otherIssuesNamedIn(role: RoleOfAnIssue, fields: Fields, ownIssue: number | undefined) {
	const canWait = whatTheOutcomeDoes(role, outcomeOf(role, fields)).canWaitForIssues === true;
	const others = (issuesNamedIn(fields.prerequisites) ?? []).filter((issue) => issue !== ownIssue);
	return canWait && others.length > 0 ? { prerequisites: others } : {};
}

function taskHandoffIn(role: RoleOfAnIssue, fields: Fields, report: Report): TaskHandoff {
	return role === "builder"
		? { role, outcome: outcomeIn(role, fields), ...report }
		: { role, outcome: outcomeIn(role, fields), ...report };
}

export const waitsForOtherIssues = (handoff: Handoff): readonly number[] =>
	handoff.role === "reviewer" ? [] : (handoff.prerequisites ?? []);

export function readHandoff(
	resultJson: string,
	secretsOfThisMachine: readonly string[] = [],
	ownIssue?: number,
): Handoff {
	const fields = fieldsOf(JSON.parse(resultJson), "The result of the run");
	const role = ROLES.find((candidate) => candidate === fields.role);
	if (!role) {
		throw new Error(`${NOT_A_HANDOFF} the role is ${JSON.stringify(fields.role)}.`);
	}
	const written = typeof fields.summary === "string" ? fields.summary : SUMMARY_OF_AN_END_OF_AN_EARLIER_VERSION;
	const summary = withoutSecrets(written, secretsOfThisMachine);
	const proposal = publicProposal(fields.proposal, secretsOfThisMachine);
	const report = proposal ? { summary, proposal } : { summary };
	return isARoleOfAnIssue(role)
		? { ...taskHandoffIn(role, fields, report), ...otherIssuesNamedIn(role, fields, ownIssue) }
		: { role, verdict: outcomeIn(role, fields), ...report };
}
