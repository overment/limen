import { isDeepStrictEqual } from "node:util";
import { ROLE_WHEN_NONE_IS_NAMED } from "../extension/roles.ts";
import { type Exec, succeeded } from "../host/exec.ts";
import type { Input, IssueView, QuestionBudget } from "../loop/world.ts";
import { answersTheOwner, newestQuestionAsksToMergeByHand, newestQuestionBudget } from "./answers.ts";
import {
	type Fields,
	fieldsOf,
	isAnApp,
	labelNamesOf,
	loginOf,
	numberIn,
	parseJson,
	textIn,
	textOrEmpty,
} from "./api-json.ts";
import type { BlockingIssue } from "./blocked-by.ts";
import type { Lock } from "./claim.ts";
import {
	type CommentOnGitHub,
	collaboratorsLookedUpOnce,
	inputKindOf,
	permissionsLookedUpOnce,
	readComments,
	timeOf,
} from "./comments.ts";
import { type FastLabel, fastLabelOf, readStopLabel, type StopLabel } from "./label-events.ts";
import { assignmentForRoleQuestion, faultOfTheLabels, isRoleLabel, readLabels } from "./names.ts";
import { ownerTask } from "./owner-task.ts";
import type { BlockingReview } from "./reviews.ts";
import { type MarkOnGitHub, marksIn } from "./run-mark.ts";

export type IssueText = {
	readonly number: number;
	readonly title: string;
	readonly body: string;
	readonly labels: readonly string[];
	readonly at: number;
};

export function issueStateAndLabels(fields: Fields, number: number) {
	const received = numberIn(fields, "number", "the issue");
	if (received !== number) {
		throw new Error(`The read of issue #${number} returned #${received}.`);
	}
	if (fields.state !== "open" && fields.state !== "closed") {
		throw new Error(`The issue #${number} has no recognized state.`);
	}
	return { open: fields.state === "open", labels: labelNamesOf(fields) };
}

function issueFrom(gh: Exec, repository: string, number: number) {
	const stdout = succeeded(gh({ argv: ["api", `repos/${repository}/issues/${number}`] }), "the issue read");
	const what = "the issue";
	const fields = fieldsOf(parseJson(stdout, what), what);
	const { open, labels } = issueStateAndLabels(fields, number);
	const issue: IssueText = {
		number,
		title: textIn(fields, "title", what),
		body: textOrEmpty(fields, "body"),
		labels,
		at: timeOf(fields, what),
	};
	return {
		issue,
		open,
		author: loginOf(fields.user, "the author of the issue"),
		authorIsABot: isAnApp(fields.user, "the author of the issue"),
	};
}

export type InputText = {
	readonly id: string;
	readonly author: string;
	readonly at: number;
	readonly body: string;
	readonly review?: { readonly commit: string };
	readonly answer?: boolean;
	readonly byABot?: boolean;
};
export function commentInputs(gh: Exec, repository: string, comments: readonly CommentOnGitHub[], writer: string) {
	const permissionOf = permissionsLookedUpOnce(gh, repository);
	const isACollaborator = collaboratorsLookedUpOnce(gh, repository);
	const isAnAnswer = answersTheOwner(comments, writer);
	const inputs: Input[] = [];
	const texts: InputText[] = [];
	for (const comment of comments) {
		const id = `comment-${comment.id}`;
		const kind = inputKindOf(comment, permissionOf, isACollaborator);
		if (kind) {
			const answer = isAnAnswer(comment);
			const asksForARun = kind === "request" ? ({ asksForARun: true } as const) : {};
			inputs.push({ id, kind: answer ? "answer" : kind, at: comment.at, ...asksForARun });
			texts.push({ id, author: comment.login, at: comment.at, body: comment.body, ...(answer ? { answer } : {}) });
		}
	}
	return { inputs, texts };
}

export type IssueRead = {
	readonly view: IssueView;
	readonly blockedBy?: readonly BlockingIssue[];
	readonly questionBudget?: QuestionBudget;
	readonly blockingReview?: BlockingReview & { readonly pullRequest: number };
	readonly issue: IssueText;
	readonly texts: ReadonlyMap<string, InputText>;
	readonly marks: readonly MarkOnGitHub[];
	readonly comments: readonly CommentOnGitHub[];
	readonly commentsInTheList: number;
	readonly listIsShort?: true;
	readonly lock?: Lock;
	readonly stop?: StopLabel;
	readonly fastLabel?: FastLabel;
};

export function issueAndCommentsUnchanged(
	gh: Exec,
	repository: string,
	read: IssueRead,
	matchesPostedComment?: (comment: CommentOnGitHub) => boolean,
	source?: { readonly taskOwnerId?: number | undefined; readonly markAuthor: string },
): boolean {
	const { number } = read.issue;
	const pinned = source?.taskOwnerId
		? ownerTask({ gh, repository, markAuthor: source.markAuthor }, number, source.taskOwnerId)
		: undefined;
	const { issue, open } = pinned ?? issueFrom(gh, repository, number);
	if (open !== read.view.open || !isDeepStrictEqual(issue, read.issue)) {
		return false;
	}
	const comments = pinned?.comments ?? readComments(gh, repository, number);
	if (matchesPostedComment) {
		const posted = comments.pop();
		if (!posted || !matchesPostedComment(posted)) {
			return false;
		}
	}
	return isDeepStrictEqual(comments, read.comments);
}

type Source = {
	readonly gh: Exec;
	readonly repository: string;
	readonly markAuthor: string;
	readonly taskOwnerId?: number | undefined;
};

function issueAndComments(source: Source, number: number) {
	const { gh, repository, taskOwnerId } = source;
	if (taskOwnerId) {
		return ownerTask(source, number, taskOwnerId);
	}
	const issue = issueFrom(gh, repository, number);
	const comments = readComments(gh, repository, number);
	return { ...issue, comments, commentsInTheList: comments.length };
}

export function readForRoleQuestion(source: Source, number: number, place: string): IssueRead | undefined {
	const current = issueAndComments(source, number);
	const { labels } = current.issue;
	const assignment = assignmentForRoleQuestion(labels);
	if (!current.open || assignment?.place !== place || !faultOfTheLabels(labels.filter(isRoleLabel))) {
		return undefined;
	}
	return readFrom(source, current, { ...assignment, role: ROLE_WHEN_NONE_IS_NAMED }, false);
}

export function readIssue(
	gh: Exec,
	repository: string,
	number: number,
	markAuthor: string,
	aLockHoldsIt = false,
	taskOwnerId?: number,
): IssueRead {
	const source = { gh, repository, markAuthor, taskOwnerId };
	const current = issueAndComments(source, number);
	return readFrom(source, current, readLabels(current.issue.labels), !aLockHoldsIt);
}

export const ID_OF_THE_ISSUE_AS_INPUT = "issue";

function readFrom(
	{ gh, repository, markAuthor }: Source,
	{ issue, open, author, authorIsABot, comments, commentsInTheList }: ReturnType<typeof issueAndComments>,
	labels: ReturnType<typeof readLabels>,
	canLand: boolean,
): IssueRead {
	const { number } = issue;
	const ofComments = commentInputs(gh, repository, comments, markAuthor);
	const inputs: Input[] = [...ofComments.inputs];
	const texts = new Map<string, InputText>(ofComments.texts.map((text) => [text.id, text]));
	if (labels.place !== undefined) {
		inputs.push({ id: ID_OF_THE_ISSUE_AS_INPUT, kind: "request", at: issue.at });
		const byABot = authorIsABot ? { byABot: true } : {};
		texts.set(ID_OF_THE_ISSUE_AS_INPUT, { id: ID_OF_THE_ISSUE_AS_INPUT, author, at: issue.at, body: "", ...byABot });
	}
	const marks = marksIn(comments, markAuthor);
	const stop = labels.stop ? readStopLabel(gh, repository, number, comments, markAuthor) : undefined;
	const askedToMergeByHand = newestQuestionAsksToMergeByHand(comments, markAuthor);
	const view: IssueView = {
		number,
		open,
		place: labels.place,
		role: labels.role,
		...(labels.engines.length > 0 ? { engines: labels.engines } : {}),
		needsOwner: labels.needsOwner,
		...(stop ? { stop: { said: stop.said } } : {}),
		...(askedToMergeByHand ? { askedToMergeByHand } : {}),
		inputs: inputs.sort((a, b) => a.at - b.at),
		runs: marks.map(({ mark }) => mark),
	};
	const questionBudget = newestQuestionBudget(comments, markAuthor, repository, number);
	const read = {
		view,
		issue,
		texts,
		marks,
		comments,
		commentsInTheList,
		...(stop ? { stop } : {}),
		...(questionBudget ? { questionBudget } : {}),
	};
	const aLandingCanReadTheLabel = canLand && labels.fast && !labels.stop;
	return aLandingCanReadTheLabel ? { ...read, fastLabel: fastLabelOf(gh, repository, number) } : read;
}
