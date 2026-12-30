import { isDeepStrictEqual } from "node:util";
import { outcomesOf } from "../extension/roles.ts";
import {
	answersTheOwner,
	asksTheOwner,
	budgetQuestionFor,
	newestQuestionAsksToMergeByHand,
	newestQuestionBudget,
} from "../github/answers.ts";
import type { CommentOnGitHub } from "../github/comments.ts";
import type { Opens } from "../github/handoff.ts";
import { NEEDS_OWNER_LABEL, parseRunId, sameName } from "../github/names.ts";
import { type MarkOnGitHub, marksIn } from "../github/run-mark.ts";
import { repositoryName } from "../host/tick-state.ts";
import { died, handledInput, isAReview, newestSeen } from "../loop/budget.ts";
import type { QuestionBudget, RunMark } from "../loop/world.ts";
import type { unclaimedIssues } from "./inbox-runs.ts";

export type HeldIssue = {
	readonly id: number;
	readonly number: number;
	readonly labels: readonly string[];
	readonly commentCount: number;
	readonly updatedAt: string;
	readonly comments: readonly (CommentOnGitHub & { readonly input: boolean })[];
};

export type Observation = {
	readonly repository: string;
	readonly repositoryId: number;
	readonly observedAt: number;
	readonly issues: readonly HeldIssue[];
	readonly unclaimed: ReturnType<typeof unclaimedIssues> | null;
	readonly legacy: { readonly runs: number; readonly trees: number } | null;
};

const nextDecision = {
	"change-requests": "Whether to change the approach or scope",
	"reviewer-verdicts": "Whether to continue review",
	"total-runs": "Whether to continue the request",
	"merge-by-hand": "Whether to merge by hand",
	blocked: "How to resolve the block",
	"publication-failed": "How to recover publication",
	question: "Owner decision in the linked question",
	unconfirmed: "Question needs verification on the issue",
};

type Kind = keyof typeof nextDecision;
type Item = {
	readonly repository: string;
	readonly issue: number;
	readonly link: string;
	readonly waitMs: number | null;
	readonly budget: QuestionBudget | null;
	readonly kind: Kind;
	readonly next: string;
	readonly attemptsOnRecord: number | null;
	readonly reviewerAttemptsOnRecord: number | null;
	readonly readyBuilderHandoff: { readonly outcome: Opens<"builder">; readonly attempt: number } | null;
	readonly questionCommit: string | null;
};

const positive = (n: number) => Number.isSafeInteger(n) && n > 0;
const MAX_ITEMS = 100;
export const INBOX_FRESHNESS_MS = 120_000;

function historyOf(repository: string, writer: string, { number, comments }: HeldIssue) {
	const marks = marksIn(comments, writer);
	const reported = comments
		.filter((c) => sameName(c.login, writer))
		.flatMap((c) => c.body.match(/^<!-- limen-run /gm) ?? []);
	if (reported.length !== marks.length) {
		return undefined;
	}
	const valid = marks.every(({ mark }, index) => {
		const named = parseRunId(mark.run);
		return (
			named?.issue === number &&
			named.role === mark.role &&
			named.attempt === index + 1 &&
			sameName(named.repository, repositoryName(repository)) &&
			Number.isSafeInteger(mark.sawUpTo) &&
			mark.sawUpTo >= 0
		);
	});
	return valid ? marks : undefined;
}

function latestQuestion(writer: string, { comments }: HeldIssue, now: number) {
	if (
		new Set(comments.map((c) => c.id)).size !== comments.length ||
		comments.some(
			(c) =>
				!positive(c.id) ||
				!positive(c.at) ||
				c.at > now ||
				(!c.isBot && sameName(c.login, writer)) ||
				(c.isBot && c.input),
		)
	) {
		return undefined;
	}
	const questions = comments
		.filter((c) => sameName(c.login, writer) && asksTheOwner(c.body))
		.sort((a, b) => a.at - b.at);
	const latest = questions.at(-1);
	if (!latest || questions.at(-2)?.at === latest.at || comments.some((c) => c.input && c.at === latest.at)) {
		return undefined;
	}
	return latest;
}

function kindOf(mark: RunMark | undefined, writer: string, read: HeldIssue, budget: QuestionBudget | null): Kind {
	const merge = newestQuestionAsksToMergeByHand(read.comments, writer);
	if (merge && positive(merge.pullRequest)) {
		return "merge-by-hand";
	}
	if (mark?.publicationFailed) {
		return "publication-failed";
	}
	return mark?.outcome === "blocked" ? "blocked" : (budget?.kind ?? "question");
}

function readyBuilderHandoff(kind: Kind, mark: RunMark | undefined): Item["readyBuilderHandoff"] {
	if (kind !== "publication-failed" || !mark || mark.role === "reviewer") {
		return null;
	}
	const { outcome, attempt } = mark;
	return outcome === "ready" || outcome === "ready-fast" ? { outcome, attempt } : null;
}

function supportsBudget(
	budget: QuestionBudget | null,
	writer: string,
	latest: CommentOnGitHub,
	{ comments }: HeldIssue,
	marks: readonly MarkOnGitHub[],
) {
	if (!budget) {
		return !/^\s*<!-- limen-(?:budget|limit)\b/m.test(latest.body);
	}
	if (budget.kind === "change-requests") {
		return true;
	}
	const prior = new Set(comments.filter((c) => c.at <= latest.at && c.id !== latest.id).map((c) => c.id));
	const runs = marks.filter(({ commentId }) => prior.has(commentId)).map(({ mark }) => mark);
	if (budget.kind === "reviewer-verdicts") {
		const verdicts = outcomesOf("reviewer");
		return runs.filter((run) => isAReview(run) && verdicts.includes(run.outcome)).length >= budget.count;
	}
	const counted = runs.filter((run) => died(run) || outcomesOf(run.role).includes(run.outcome));
	const last = counted.at(-1);
	return counted.length >= budget.count && last !== undefined && budgetQuestionFor(writer, last.run)(latest);
}

function itemOf(repository: string, writer: string, read: HeldIssue, now: number): Item | undefined {
	const { number: issue, comments } = read;
	const link = `https://github.com/${repository}/issues/${issue}`;
	const unknown: Item = {
		repository,
		issue,
		link,
		attemptsOnRecord: null,
		reviewerAttemptsOnRecord: null,
		readyBuilderHandoff: null,
		questionCommit: null,
		waitMs: null,
		budget: null,
		kind: "unconfirmed",
		next: nextDecision.unconfirmed,
	};
	const latest = latestQuestion(writer, read, now);
	const marks = historyOf(repository, writer, read);
	if (!latest || !marks) {
		return unknown;
	}
	const budget = newestQuestionBudget([latest], writer, repository, issue) ?? null;
	if (!supportsBudget(budget, writer, latest, read, marks)) {
		return unknown;
	}
	const runs = marks.map(({ mark }) => mark);
	const answers = comments.filter(answersTheOwner(comments, writer)).filter((c) => c.input);
	if (answers.length) {
		const seen = newestSeen(runs.filter(handledInput));
		return answers.some((c) => c.at > seen) ? undefined : unknown;
	}
	const mark = marks.find(({ commentId }) => commentId === latest.id)?.mark;
	const kind = kindOf(mark, writer, read, budget);
	return {
		repository,
		issue,
		link: `${link}#issuecomment-${latest.id}`,
		waitMs: now - latest.at,
		budget,
		kind,
		next: nextDecision[kind],
		attemptsOnRecord: runs.length || null,
		reviewerAttemptsOnRecord: runs.length ? runs.filter(isAReview).length : null,
		readyBuilderHandoff: readyBuilderHandoff(kind, mark),
		questionCommit: mark && mark.role !== "reviewer" ? (mark.commit ?? null) : null,
	};
}

function coversHeldIssues({ repositoryId, issues }: Observation) {
	return (
		positive(repositoryId) &&
		new Set(issues.map((read) => read.number)).size === issues.length &&
		new Set(issues.map((read) => read.id)).size === issues.length &&
		issues.every(
			({ id, number, labels, comments, commentCount }) =>
				positive(id) &&
				positive(number) &&
				labels.some((label) => sameName(label, NEEDS_OWNER_LABEL)) &&
				commentCount === comments.length,
		)
	);
}

function gap(before: Observation | undefined, after: Observation | undefined, now: number) {
	if (!before || !after || before.issues === after.issues || !coversHeldIssues(before) || !coversHeldIssues(after)) {
		return "incomplete";
	}
	const { observedAt } = before;
	const { observedAt: checked } = after;
	if (
		!positive(now) ||
		!positive(observedAt) ||
		!positive(checked) ||
		observedAt > checked ||
		checked > now ||
		now - observedAt >= INBOX_FRESHNESS_MS
	) {
		return "stale";
	}
	return before.repositoryId === after.repositoryId && isDeepStrictEqual(before.issues, after.issues)
		? undefined
		: "changed";
}

function singleRead(rows: readonly Observation[], repository: string) {
	const matching = rows.filter((row) => row.repository === repository);
	return matching.length === 1 ? matching[0] : undefined;
}

function aliasesOf(rows: readonly Observation[]) {
	const identities = new Map<number, string>();
	const aliases = new Set<string>();
	for (const row of rows) {
		const prior = identities.get(row.repositoryId);
		if (prior && prior !== row.repository) {
			aliases.add(prior);
			aliases.add(row.repository);
		}
		identities.set(row.repositoryId, row.repository);
	}
	return aliases;
}

function runFindings(first: Observation, second: Observation) {
	const { repository, legacy, unclaimed } = second;
	const counts = legacy && isDeepStrictEqual(legacy, first.legacy) ? legacy : null;
	const waiting = unclaimed && isDeepStrictEqual(unclaimed, first.unclaimed) ? unclaimed : null;
	const warnings = counts && (counts.runs || counts.trees) ? [{ repository, kind: "legacy-refs", ...counts }] : [];
	const issues = (waiting ?? []).map(({ number: issue }) => ({
		repository,
		issue,
		link: `https://github.com/${repository}/issues/${issue}`,
	}));
	return { issues, warnings, complete: counts !== null && waiting !== null };
}

type Failure = { readonly repository: string; readonly reason: string };

export function confirmedInbox(
	repositories: readonly string[],
	writer: string,
	before: readonly Observation[],
	after: readonly Observation[],
	now: number,
) {
	const items: Item[] = [];
	const unclaimed: Pick<Item, "repository" | "issue" | "link">[] = [];
	const warnings = [];
	const failures: Failure[] = [];
	const aliases = aliasesOf([...before, ...after]);
	for (const repository of repositories) {
		const first = singleRead(before, repository);
		const second = singleRead(after, repository);
		const reason = aliases.has(repository) ? "identity conflict" : gap(first, second, now);
		if (reason || !first || !second) {
			failures.push({ repository, reason: reason ?? "incomplete" });
			continue;
		}
		for (const issue of second.issues) {
			const item = itemOf(repository, writer, issue, now);
			if (item) {
				items.push(item);
			}
		}
		const findings = runFindings(first, second);
		if (!findings.complete) {
			failures.push({ repository, reason: "Run or ref inventory incomplete or changed" });
		}
		warnings.push(...findings.warnings);
		unclaimed.push(...findings.issues);
	}
	items.sort(
		(a, b) =>
			(b.waitMs ?? -1) - (a.waitMs ?? -1) || a.repository.localeCompare(b.repository, "en") || a.issue - b.issue,
	);
	const omitted = [items, unclaimed, warnings].reduce((sum, rows) => sum + Math.max(0, rows.length - MAX_ITEMS), 0);
	const complete =
		repositories.length > 0 && !failures.length && !omitted && items.every((item) => item.kind !== "unconfirmed");
	return {
		complete,
		observedAt: now,
		incompleteRepositories: failures.length,
		failures: failures.slice(0, MAX_ITEMS),
		omitted,
		items: items.slice(0, MAX_ITEMS),
		unclaimed: unclaimed.slice(0, MAX_ITEMS),
		warnings: warnings.slice(0, MAX_ITEMS),
	};
}
