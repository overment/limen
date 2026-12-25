import { issuesNamedIn } from "../extension/prerequisites.ts";
import { ROLES, type Role } from "../extension/roles.ts";
import { FULL_COMMIT } from "../host/build.ts";
import type { RunMark } from "../loop/world.ts";
import type { CommentOnGitHub } from "./comments.ts";
import { hiddenDataIn, hiddenLine } from "./hidden-line.ts";
import { parseRunId, sameName } from "./names.ts";

const CAUSES_OF_A_DEATH = ["no-tool-call"] as const;
export type CauseOfADeath = (typeof CAUSES_OF_A_DEATH)[number];
export type ChecksRepair = { readonly head: string; readonly checks: readonly string[] };
export type MarkLine = {
	readonly run: string;
	readonly role: Role;
	readonly machine: string;
	readonly state: "claimed" | "ended";
	readonly outcome: string;
	readonly sawUpTo: number;
	readonly lastSeen: number;
	readonly endedAt: number | null;
	readonly build?: string;
	readonly cause?: CauseOfADeath;
	readonly publicationFailed?: true;
	readonly commit?: string;
	readonly checksRepair?: ChecksRepair;
	readonly waitsFor?: readonly number[];
};
export type EndedMark = MarkLine & { readonly state: "ended"; readonly endedAt: number };

const KIND_OF_THE_MARK_LINE = "run";
const STATE_OF_A_MARK_ON_GITHUB = "ended";

export const endedMarkLine = (mark: EndedMark) => hiddenLine(KIND_OF_THE_MARK_LINE, mark);

const KEY_OF_A_CHECK = /^[0-9a-f]{12}$/;

export function checksRepairIn(value: unknown): { readonly checksRepair?: ChecksRepair } {
	if (typeof value !== "object" || value === null || !("head" in value) || !("checks" in value)) {
		return {};
	}
	const { head, checks } = value;
	if (typeof head !== "string" || !FULL_COMMIT.test(head) || !Array.isArray(checks)) {
		return {};
	}
	const keys = checks.filter((key) => typeof key === "string" && KEY_OF_A_CHECK.test(key));
	return keys.length === checks.length ? { checksRepair: { head, checks: keys } } : {};
}

function markFrom(fields: Readonly<Record<string, unknown>>): EndedMark | undefined {
	const { run, machine, state, outcome, sawUpTo, lastSeen, endedAt, build } = fields;
	const role = ROLES.find((candidate) => candidate === fields.role);
	const texts = typeof run === "string" && typeof machine === "string" && typeof outcome === "string";
	const numbers = typeof sawUpTo === "number" && typeof lastSeen === "number";
	const cause = CAUSES_OF_A_DEATH.find((known) => known === fields.cause);
	if (!texts || !numbers || typeof endedAt !== "number" || !role || state !== STATE_OF_A_MARK_ON_GITHUB) {
		return undefined;
	}
	const built = typeof build === "string" ? { build } : {};
	const failed = fields.publicationFailed === true ? ({ publicationFailed: true } as const) : {};
	const commit = typeof fields.commit === "string" && FULL_COMMIT.test(fields.commit) ? { commit: fields.commit } : {};
	const repair = checksRepairIn(fields.checksRepair);
	const waitsFor = issuesNamedIn(fields.waitsFor);
	const waits = waitsFor ? { waitsFor } : {};
	const optional = { ...built, ...failed, ...commit, ...(cause ? { cause } : {}), ...repair, ...waits };
	return { run, role, machine, state, outcome, sawUpTo, lastSeen, endedAt, ...optional };
}

export function runMarkOf(comment: string): EndedMark | undefined {
	const fields = hiddenDataIn(KIND_OF_THE_MARK_LINE, comment);
	return fields && markFrom(fields);
}

export type MarkOnGitHub = { readonly commentId: number; readonly mark: RunMark };

export function marksIn(comments: readonly CommentOnGitHub[], markAuthor: string): MarkOnGitHub[] {
	const firstOfEachAttempt = new Map<number, MarkOnGitHub>();
	for (const comment of comments.filter((each) => sameName(each.login, markAuthor))) {
		const mark = runMarkOf(comment.body);
		const attempt = mark ? parseRunId(mark.run)?.attempt : undefined;
		if (mark && attempt !== undefined && !firstOfEachAttempt.has(attempt)) {
			firstOfEachAttempt.set(attempt, { commentId: comment.id, mark: { ...mark, attempt } });
		}
	}
	return [...firstOfEachAttempt.values()].sort((a, b) => a.mark.attempt - b.mark.attempt);
}
