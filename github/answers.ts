import { repositoryName } from "../host/tick-state.ts";
import type { MergeByHand, QuestionBudget } from "../loop/world.ts";
import type { CommentOnGitHub } from "./comments.ts";
import { fileNamed, pullRequestNamed, renderDocument, withOrigin } from "./documents.ts";
import { hiddenDataIn, hiddenLine } from "./hidden-line.ts";
import { parseRunId, runId, sameName } from "./names.ts";
import { ORIGIN_RUN_OF_THE_LOOP, type Origin, originOfDocument } from "./origin.ts";
import { runMarkOf } from "./run-mark.ts";
import type { TemplateFiles } from "./templates.ts";

export const LINE_OF_A_QUESTION_TO_THE_OWNER = "<!-- limen-owner-needed -->";

const holdsTheLine = (body: string, wanted: string) => body.split("\n").some((line) => line.trim() === wanted);

export const asksTheOwner = (body: string) => holdsTheLine(body, LINE_OF_A_QUESTION_TO_THE_OWNER);

export const newestQuestionToTheOwner = (comments: readonly CommentOnGitHub[], writer: string) =>
	comments
		.filter((comment) => sameName(comment.login, writer) && asksTheOwner(comment.body))
		.reduce<CommentOnGitHub | undefined>(
			(latest, comment) => (latest === undefined || comment.at >= latest.at ? comment : latest),
			undefined,
		);

export function answersTheOwner(comments: readonly CommentOnGitHub[], writer: string) {
	const byTheWriter = comments.filter((comment) => sameName(comment.login, writer));
	const questions = byTheWriter.filter((comment) => asksTheOwner(comment.body));
	if (questions.length === 0) {
		return () => false;
	}
	const askedAt = Math.max(...questions.map((comment) => comment.at));
	const runThatAsked = questions.flatMap((comment) => originOfDocument(comment.body)?.run ?? []);
	const sawOfTheRunsThatEndedAfterIt = byTheWriter.flatMap((comment) => {
		const mark = comment.at > askedAt ? runMarkOf(comment.body) : undefined;
		return mark && !runThatAsked.includes(mark.run) ? [mark.sawUpTo] : [];
	});
	const theNextRunSawUpTo = Math.min(Number.POSITIVE_INFINITY, ...sawOfTheRunsThatEndedAfterIt);
	return (comment: CommentOnGitHub) => comment.at > askedAt && comment.at <= theNextRunSawUpTo;
}

const KIND_OF_THE_BUDGET_LINE = "budget";

export const budgetQuestionLine = (run: string) => hiddenLine(KIND_OF_THE_BUDGET_LINE, { run });

export function budgetQuestionFor(writer: string, run: string) {
	return (comment: CommentOnGitHub) =>
		sameName(comment.login, writer) &&
		asksTheOwner(comment.body) &&
		hiddenDataIn(KIND_OF_THE_BUDGET_LINE, comment.body)?.run === run;
}

const KIND_OF_THE_LIMIT_LINE = "limit";

export const questionLimitLine = ({ kind, count, limit }: QuestionBudget) =>
	hiddenLine(KIND_OF_THE_LIMIT_LINE, { kind, count, limit });

const isPositiveCount = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function budgetIn(body: string): QuestionBudget | undefined {
	const { kind, count, limit } = hiddenDataIn(KIND_OF_THE_LIMIT_LINE, body) ?? {};
	if (kind !== "total-runs" && kind !== "change-requests" && kind !== "reviewer-verdicts") {
		return undefined;
	}
	if (!isPositiveCount(count) || !isPositiveCount(limit)) {
		return undefined;
	}
	if (count < limit || (kind === "change-requests" && count === limit)) {
		return undefined;
	}
	return { kind, count, limit };
}

export function newestQuestionBudget(
	comments: readonly CommentOnGitHub[],
	writer: string,
	repository: string,
	issue: number,
): QuestionBudget | undefined {
	const newest = newestQuestionToTheOwner(comments, writer);
	if (!newest || originOfDocument(newest.body)?.run !== ORIGIN_RUN_OF_THE_LOOP) {
		return undefined;
	}
	const { body } = newest;
	const budget = budgetIn(body);
	if (!budget) {
		return undefined;
	}
	const expected = [LINE_OF_A_QUESTION_TO_THE_OWNER];
	if (budget.kind === "total-runs") {
		const run = hiddenDataIn(KIND_OF_THE_BUDGET_LINE, body)?.run;
		const named = typeof run === "string" ? parseRunId(run) : undefined;
		if (named?.issue !== issue || !sameName(named.repository, repositoryName(repository))) {
			return undefined;
		}
		if (!isPositiveCount(named.attempt) || named.attempt < budget.count) {
			return undefined;
		}
		expected.push(budgetQuestionLine(runId(named)));
	}
	expected.push(questionLimitLine(budget));
	const lines = body.split(/[\r\n\u2028\u2029]/).filter((line) => line.trimStart().startsWith("<!-- limen-"));
	return lines.join("\n") === expected.join("\n") ? budget : undefined;
}

const KIND_OF_THE_MERGE_BY_HAND_LINE = "merge-by-hand";

type Question = {
	readonly asked: MergeByHand;
	readonly origin: Origin;
	readonly repository: string;
	readonly head: string;
	readonly pathsAtBase?: ReadonlyMap<string, string> | undefined;
};

export function mergeByHandComment(files: TemplateFiles, question: Question, parts: readonly string[]): string {
	const { asked, origin, repository, head, pathsAtBase } = question;
	const link = (path: string) => fileNamed(repository, pathsAtBase?.get(path) ?? head, path);
	const facts = {
		"pull-request.link": pullRequestNamed(repository, asked.pullRequest),
		"pull-request.paths": asked.paths.map(link).join(", "),
	};
	const body = renderDocument(files, "owner-needed.merge-by-hand", { facts });
	return withOrigin([body, ...parts, hiddenLine(KIND_OF_THE_MERGE_BY_HAND_LINE, asked)], origin);
}

export function newestQuestionAsksToMergeByHand(
	comments: readonly CommentOnGitHub[],
	writer: string,
): MergeByHand | undefined {
	const newest = newestQuestionToTheOwner(comments, writer);
	const data = newest && hiddenDataIn(KIND_OF_THE_MERGE_BY_HAND_LINE, newest.body);
	const paths = Array.isArray(data?.paths) ? data.paths.filter((path) => typeof path === "string") : undefined;
	return typeof data?.pullRequest === "number" && paths ? { pullRequest: data.pullRequest, paths } : undefined;
}
