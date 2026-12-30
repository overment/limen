import { outcomeOf, type RoleOfAnIssue, whatTheOutcomeDoes } from "../extension/roles.ts";
import { FULL_COMMIT } from "../host/build.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, firstLineOf, isATimeOut } from "../host/exec.ts";
import type { ReviewPreview } from "./cloudflare-preview.ts";
import {
	commentFor,
	type Issue,
	pullRequestCommentFor,
	pullRequestFor,
	reviewEndedComment,
	reviewFor,
	waitingCommentFor,
} from "./documents.ts";
import { type Action, type Actor, type Branch, ghCommandFor, runGhCommand } from "./gh.ts";
import { type Handoff, type Opens, type TaskHandoff, waitsForOtherIssues } from "./handoff.ts";
import { knowledgeOfRun } from "./knowledge-record.ts";
import type { Origin } from "./origin.ts";
import { type EndedMark, endedMarkLine } from "./run-mark.ts";
import { taskMemoryOfSummary } from "./task-memory.ts";
import type { TemplateFiles } from "./templates.ts";

export type FinishedRun = {
	readonly repository: string;
	readonly issue: Issue;
	readonly origin: Origin;
	readonly code: Branch;
	readonly commit: string;
	readonly baseCommit: string;
	readonly knowledgeMaintenance?: boolean;
	readonly mark: EndedMark;
	readonly review?: { readonly pullRequest: number; readonly commit: string };
	readonly preview?: ReviewPreview | undefined;
	readonly openPullRequest?: number;
	readonly questionToTheOwner?: readonly string[];
};
type CommentThatNamesThePullRequest = {
	readonly kind: "comment-that-names-the-pull-request";
	readonly actor: Actor;
	readonly issue: number;
	readonly bodyFor: (pullRequest: number | undefined, commentId?: number) => string;
};
export type PublicationStep = Action | CommentThatNamesThePullRequest;

const does = (handoff: Handoff) => whatTheOutcomeDoes(handoff.role, outcomeOf(handoff.role, handoff));
type ReadyHandoff = Extract<TaskHandoff, { outcome: Opens<RoleOfAnIssue> }>;
export const opensAPullRequest = (handoff: Handoff): handoff is ReadyHandoff =>
	does(handoff).publishesAPullRequest === true;
export const endsWithAQuestionToTheOwner = (handoff: Handoff) =>
	does(handoff).asksTheOwner === true && waitsForOtherIssues(handoff).length === 0;
function pullRequests(templates: TemplateFiles, handoff: Handoff, run: FinishedRun): Action[] {
	if (!opensAPullRequest(handoff)) {
		return [];
	}
	const code: Action[] =
		run.openPullRequest === undefined
			? [
					{
						kind: "open-pull-request",
						actor: "builder",
						branch: run.code,
						...pullRequestFor(templates, run.issue, run.origin, run.repository),
					},
				]
			: [];
	const head = run.code.head;
	const at = { repository: run.repository, commit: run.commit };
	const body = pullRequestCommentFor(templates, run.issue, handoff, run.origin, at);
	return [...code, { kind: "comment-on-pull-request", actor: "builder", head, body }];
}

function report(templates: TemplateFiles, handoff: Handoff, run: FinishedRun, footer?: string): PublicationStep[] {
	const issue = run.issue.number;
	if (handoff.role !== "reviewer") {
		const commit = FULL_COMMIT.test(run.commit) ? { commit: run.commit } : {};
		const question = endsWithAQuestionToTheOwner(handoff) ? (run.questionToTheOwner ?? []) : [];
		const updated = run.openPullRequest !== undefined;
		const issues = waitsForOtherIssues(handoff);
		const waits = issues.length > 0 ? { waitsFor: issues } : {};
		const bodyFor = (number = run.openPullRequest, commentId?: number) => {
			const knowledge = knowledgeOfRun(run, handoff, number);
			const mark = endedMarkLine({ ...run.mark, ...commit, ...knowledge, ...waits });
			const parts = [...question, mark, ...(footer ? [footer] : [])];
			if (issues.length > 0) {
				const wait = { repository: run.repository, base: run.code.base, issues };
				return waitingCommentFor(templates, handoff, run.origin, wait, parts);
			}
			const pull = number === undefined ? undefined : { number, updated, repository: run.repository, commentId };
			return commentFor(templates, handoff, run.issue, run.origin, pull, parts);
		};
		if (opensAPullRequest(handoff)) {
			return [{ kind: "comment-that-names-the-pull-request", actor: "builder", issue, bodyFor }];
		}
		return [{ kind: "comment", actor: "builder", issue, body: bodyFor() }];
	}
	if (run.review === undefined) {
		throw new Error("A reviewer run finished, but the run names no pull request under review.");
	}
	const at = { repository: run.repository, commit: run.review.commit };
	const review = reviewFor(templates, handoff, run.origin, at);
	const knowledge = knowledgeOfRun(run, handoff, run.review.pullRequest);
	const mark = endedMarkLine({ ...run.mark, ...knowledge });
	const body = reviewEndedComment(templates, handoff, run.origin, at, run.review.pullRequest, [mark], run.preview);
	return [
		{ kind: "review", actor: "reviewer", ...run.review, ...review },
		{ kind: "comment", actor: "builder", issue, body },
	];
}

export function planPublication(templates: TemplateFiles, handoff: Handoff, run: FinishedRun): PublicationStep[] {
	if (handoff.role !== run.origin.role) {
		throw new Error(`The handoff is from a ${handoff.role}, but the run is a ${run.origin.role} run.`);
	}
	const leavesCommits = handoff.role !== "reviewer" && FULL_COMMIT.test(run.commit);
	const memory = leavesCommits ? taskMemoryOfSummary(handoff.summary) : undefined;
	const ordinary = memory ? { ...handoff, summary: memory.report } : handoff;
	return [...pullRequests(templates, ordinary, run), ...report(templates, ordinary, run, memory?.footer)];
}

const NUMBER_AT_THE_END_OF_A_PULL_REQUEST_URL = /^https:\/\/\S+\/pull\/(\d+)$/;

export function pullRequestNumberIn(answerOfPrCreate: string): number | undefined {
	const lastLine = answerOfPrCreate.trim().split("\n").at(-1)?.trim() ?? "";
	const [, number] = NUMBER_AT_THE_END_OF_A_PULL_REQUEST_URL.exec(lastLine) ?? [];
	return number === undefined ? undefined : Number(number);
}

export type Creation = Extract<Action, { kind: "open-pull-request" }>;
type DocumentStep = Exclude<PublicationStep, Creation>;
type Created = { readonly opened: number | undefined } | { readonly problem: string; readonly mayRetry: boolean };

const TRANSIENT_CREATE_ERROR =
	/GraphQL: (?:Something went wrong|Internal Server Error|An error occurred while executing your query)|\bHTTP (?:500|502|503|504)\b|\b(?:i\/o timeout|connection reset by peer|unexpected EOF)\b/i;
const DENIED_CREATE = /\bHTTP 4\d\d\b|forbidden|denied|not accessible|unauthorized|permission|validation failed/i;

export function createPullRequest(gh: Exec, step: Creation): Created {
	const command = ghCommandFor(step, step.branch.repository);
	try {
		const answer = runGhCommand(gh, command);
		if (answer.status === 0) {
			return { opened: pullRequestNumberIn(answer.stdout) };
		}
		const text = `${answer.stderr}\n${answer.stdout}`;
		const mayRetry = TRANSIENT_CREATE_ERROR.test(text) && !DENIED_CREATE.test(text);
		return { problem: `gh pr create failed: ${firstLineOf(text)}`, mayRetry };
	} catch (error) {
		return { problem: `gh pr create failed: ${messageOf(error)}`, mayRetry: isATimeOut(error) };
	}
}

const HANDOFF_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/([1-9]\d*)#issuecomment-([1-9]\d*)$/i;

function postedHandoff(stdout: string, repository: string, opened: number | undefined) {
	const line = stdout.trim().split("\n").at(-1)?.trim() ?? "";
	const [, repo, pull, comment] = HANDOFF_URL.exec(line) ?? [];
	const number = Number(pull);
	if (repo?.toLowerCase() !== repository.toLowerCase() || !Number.isSafeInteger(number)) {
		return undefined;
	}
	if (opened !== undefined && opened !== number) {
		return undefined;
	}
	return { number, commentId: Number(comment) };
}

export function actionOf(step: PublicationStep, opened: number | undefined, commentId?: number): Action {
	if (step.kind === "comment-on-pull-request" && opened !== undefined) {
		return { ...step, pullRequest: opened };
	}
	if (step.kind !== "comment-that-names-the-pull-request") {
		return step;
	}
	return { kind: "comment", actor: step.actor, issue: step.issue, body: step.bodyFor(opened, commentId) };
}

export function runPublication(
	gh: Exec,
	repository: string,
	steps: readonly DocumentStep[],
	opened?: number,
	beforeWrite?: () => void,
	recoveredCommentId?: number,
): string | undefined {
	let pointer = { number: opened, commentId: recoveredCommentId };
	for (const step of steps) {
		const command = ghCommandFor(actionOf(step, pointer.number, pointer.commentId), repository);
		beforeWrite?.();
		const answer = runGhCommand(gh, command);
		if (answer.status !== 0) {
			return `gh ${command.argv.slice(0, 2).join(" ")} failed: ${firstLineOf(answer.stderr || answer.stdout)}`;
		}
		if (step.kind === "comment-on-pull-request") {
			pointer = postedHandoff(answer.stdout, repository, opened) ?? pointer;
		}
	}
	return undefined;
}
