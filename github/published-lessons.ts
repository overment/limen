import type { KnowledgeProposal } from "../extension/knowledge-proposal.ts";
import type { Role } from "../extension/roles.ts";
import type { CommentOfAnIssue } from "./comments.ts";
import { hiddenDataIn } from "./hidden-line.ts";
import { markOfAPublishedRun, publishedKnowledge } from "./knowledge-record.ts";
import { sameName } from "./names.ts";

export type RunReport = {
	readonly run: string;
	readonly role: Role;
	readonly issue: number;
	readonly comment: number;
	readonly at: number;
	readonly pullRequest?: number;
	readonly base?: string;
	readonly head?: string;
	readonly lesson?: KnowledgeProposal;
	readonly requestedChanges: boolean;
};
type ReportsOfRuns = {
	readonly reports: readonly RunReport[];
	readonly fromGuideTasks: readonly string[];
	readonly unreadable: readonly { readonly issue: number; readonly comment: number }[];
};

const VERDICT_THAT_REQUESTS_CHANGES = "request-changes";
const claimsAnObservation = (body: string) => hiddenDataIn("run", body)?.knowledge !== undefined;

export function reportsIn(
	comments: readonly CommentOfAnIssue[],
	repository: string,
	markAuthor: string,
): ReportsOfRuns {
	const reports: RunReport[] = [];
	const fromGuideTasks: string[] = [];
	const unreadable: { issue: number; comment: number }[] = [];
	const read = new Set<string>();
	const byTheWriter = comments.filter((comment) => sameName(comment.login, markAuthor));
	for (const comment of byTheWriter.sort((a, b) => a.id - b.id)) {
		const { issue, id, at, body } = comment;
		const source = { repository, issue, markAuthor };
		const mark = markOfAPublishedRun(comment, source);
		const observed = publishedKnowledge(comment, source);
		if (!observed && claimsAnObservation(body)) {
			unreadable.push({ issue, comment: id });
		}
		if (!mark || read.has(mark.run)) {
			continue;
		}
		read.add(mark.run);
		if (observed?.maintenance) {
			fromGuideTasks.push(mark.run);
			continue;
		}
		const lesson = observed?.untrustedProposal;
		const requestedChanges = mark.outcome === VERDICT_THAT_REQUESTS_CHANGES;
		if (!lesson && !requestedChanges) {
			continue;
		}
		const pullRequest = observed?.pullRequest ?? undefined;
		reports.push({
			run: mark.run,
			role: mark.role,
			issue,
			comment: id,
			at,
			...(pullRequest === undefined ? {} : { pullRequest }),
			...(observed ? { base: observed.base, head: observed.head } : {}),
			...(lesson ? { lesson } : {}),
			requestedChanges,
		});
	}
	return { reports, fromGuideTasks, unreadable };
}
