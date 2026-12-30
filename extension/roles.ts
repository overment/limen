import { optionalProposal } from "./knowledge-proposal.ts";
import { optionalPrerequisites } from "./prerequisites.ts";

export const ROLES = ["builder", "reviewer", "maintainer"] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_WHEN_NONE_IS_NAMED: Role = "builder";

type WhatAnOutcomeDoes = {
	readonly publishesAPullRequest?: true;
	readonly asksTheOwner?: true;
	readonly continuesTheTask?: true;
	readonly canWaitForIssues?: true;
	readonly closesTheTask?: true;
};
type RoleRow = {
	readonly anIssueAsksForIt: boolean;
	readonly outcomeField: "outcome" | "verdict";
	readonly outcomes: Readonly<Record<string, WhatAnOutcomeDoes>>;
	readonly summaryHolds: string;
};

const TABLE = {
	builder: {
		anIssueAsksForIt: true,
		outcomeField: "outcome",
		outcomes: {
			ready: { publishesAPullRequest: true },
			"ready-fast": { publishesAPullRequest: true },
			continue: { continuesTheTask: true },
			blocked: { asksTheOwner: true, canWaitForIssues: true },
			"nothing-to-do": { asksTheOwner: true },
		},
		summaryHolds:
			"Plain Markdown engineering handoff for a reader who was not in this session. Code publishes this verbatim inside a safe envelope.",
	},
	reviewer: {
		anIssueAsksForIt: false,
		outcomeField: "verdict",
		outcomes: { approve: {}, "request-changes": {} },
		summaryHolds:
			"Plain Markdown review verdict and evidence for a reader who was not in this session. Code publishes this verbatim on the pull request review.",
	},
	maintainer: {
		anIssueAsksForIt: true,
		outcomeField: "outcome",
		outcomes: {
			ready: { publishesAPullRequest: true },
			continue: { continuesTheTask: true },
			blocked: { asksTheOwner: true, canWaitForIssues: true },
			"nothing-to-do": { closesTheTask: true },
		},
		summaryHolds:
			"Plain Markdown handoff for the owner, who decides on the guides and was not in this session. Code publishes this verbatim inside a safe envelope.",
	},
} as const satisfies { readonly [R in Role]: RoleRow };

type Table = typeof TABLE;
export type Outcome<R extends Role> = keyof Table[R]["outcomes"] & string;
export type OutcomeThat<R extends Role, F extends keyof WhatAnOutcomeDoes> = {
	[O in Outcome<R>]: Table[R]["outcomes"][O] extends Readonly<Record<F, true>> ? O : never;
}[Outcome<R>];
export type RoleOfAnIssue = { [R in Role]: Table[R]["anIssueAsksForIt"] extends true ? R : never }[Role];
export const isARoleOfAnIssue = (role: Role): role is RoleOfAnIssue => TABLE[role].anIssueAsksForIt;
export const ROLES_THAT_AN_ISSUE_ASKS_FOR = ROLES.filter(isARoleOfAnIssue);
export const ROLE_THAT_CHANGES_THE_GUIDES: RoleOfAnIssue = "maintainer";
const OUTCOME_OF_A_FINISHED_REVIEW = "ready";
export const OUTCOME_OF_A_BUILDER_THAT_ASKS_FOR_NO_REVIEW: Outcome<"builder"> = "ready-fast";

export function whatTheOutcomeDoes(role: Role, outcome: string): WhatAnOutcomeDoes {
	const outcomes: Readonly<Record<string, WhatAnOutcomeDoes>> = TABLE[role].outcomes;
	return outcomes[outcome] ?? {};
}

export const outcomesOf = (role: Role): readonly string[] => Object.keys(TABLE[role].outcomes);
export const outcomeFieldOf = (role: Role) => TABLE[role].outcomeField;

export function finishParameters(role: Role) {
	const { outcomeField, summaryHolds } = TABLE[role];
	const outcome = { outcome: { enum: outcomeField === "outcome" ? outcomesOf(role) : [OUTCOME_OF_A_FINISHED_REVIEW] } };
	const verdict = outcomeField === "verdict" ? { verdict: { enum: outcomesOf(role) } } : {};
	const summary = { summary: { type: "string", description: summaryHolds } };
	const required = { ...outcome, ...verdict, ...summary };
	const canWait = outcomesOf(role).some((name) => whatTheOutcomeDoes(role, name).canWaitForIssues === true);
	const optional = { ...(canWait ? { prerequisites: optionalPrerequisites } : {}), proposal: optionalProposal };
	return { type: "object", properties: { ...required, ...optional }, required: Object.keys(required) };
}

function roleIn<R extends Role>(allowed: readonly R[], name: string | undefined, why: string): R {
	const role = allowed.find((candidate) => candidate === (name || ROLE_WHEN_NONE_IS_NAMED));
	if (!role) {
		throw new Error(`The role "${name}" ${why}. The roles are: ${allowed.join(", ")}.`);
	}
	return role;
}

export const roleNamed = (name: string | undefined): Role => roleIn(ROLES, name, "does not exist");
export const roleOfAnIssueNamed = (name: string | undefined): RoleOfAnIssue =>
	roleIn(
		ROLES_THAT_AN_ISSUE_ASKS_FOR,
		name,
		ROLES.some((role) => role === name) ? "is not one that an issue can ask for" : "does not exist",
	);

export const outcomeOf = (role: Role, handoff: Readonly<Record<string, unknown>>) =>
	String(handoff[TABLE[role].outcomeField] ?? "");
