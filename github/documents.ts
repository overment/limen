import { whatTheOutcomeDoes } from "../extension/roles.ts";
import type { ReviewPreview } from "./cloudflare-preview.ts";
import type { BuilderHandoff, Handoff, ReviewerHandoff } from "./handoff.ts";
import { inertAfterALabel, inertText } from "./inert-text.ts";
import { type Origin, originLine, originOfDocument } from "./origin.ts";
import { FACT_OF_THE_ENGINE_ERROR, render, type TemplateFiles, type Values } from "./templates.ts";
import { withoutSecrets } from "./without-secrets.ts";

type NamedIssue = { readonly number: number; readonly title: string };
type CommitTarget = { readonly repository: string; readonly commit: string };
const LONGEST_ISSUE_TITLE_IN_A_TITLE = 90;
const REPOSITORY = /^[A-Za-z0-9-]+\/(?!\.\.?$)[\w.-]+$/;
const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

const knownTarget = (repository: string, commit: string) => REPOSITORY.test(repository) && FULL_COMMIT.test(commit);

export function inlineCode(name: string): string {
	const ticks = name.match(/`+/g) ?? [];
	const fence = "`".repeat(1 + Math.max(0, ...ticks.map((tick) => tick.length)));
	const pad = ticks.length > 0 ? " " : "";
	return `${fence}${pad}${name}${pad}${fence}`;
}

const linkedName = (name: string, url: string) => `[${inlineCode(name)}](${url})`;

const branchNamed = (repository: string, branch: string, commit: string) =>
	knownTarget(repository, commit)
		? linkedName(branch, `https://github.com/${repository}/tree/${commit}`)
		: "unconfirmed";

export function fileNamed(repository: string, commit: string, path: string, label = path): string {
	if (!knownTarget(repository, commit)) {
		return "unconfirmed";
	}
	const encoded = path.split("/").map(encodeURIComponent).join("/").replaceAll("(", "%28").replaceAll(")", "%29");
	return linkedName(label, `https://github.com/${repository}/blob/${commit}/${encoded}`);
}

const issueUrlOf = (repository: string, issue: number): string | undefined =>
	REPOSITORY.test(repository) && Number.isSafeInteger(issue) && issue > 0
		? `https://github.com/${repository}/issues/${issue}`
		: undefined;

const AN_ISSUE_OF_A_REPOSITORY = /^([^#]*)#(\d+)$/;

export function issueLinked(repository: string, name: string): string {
	const [, named = "", number] = AN_ISSUE_OF_A_REPOSITORY.exec(name) ?? [];
	const url = number === undefined ? undefined : issueUrlOf(named || repository, Number(number));
	return url === undefined ? name : `[${name}](${url})`;
}

const BREAKS_A_LINK_TEXT = /[`[\]\\]/g;
const START_OF_A_URL = /:\/\//g;
const URL_THAT_IS_NO_URL = ":&#47;&#47;";
const asEntity = (character: string) => `&#${character.codePointAt(0)};`;

export const oneLine = (text: string) => text.trim().replaceAll(/\s+/g, " ");

export function issueNamed(repository: string, issue: NamedIssue): string {
	const title = oneLine(issue.title);
	const url = issueUrlOf(repository, issue.number);
	if (title === "" || url === undefined) {
		return `#${issue.number}`;
	}
	const text = inertAfterALabel(title.replace(BREAKS_A_LINK_TEXT, asEntity)).replace(
		START_OF_A_URL,
		URL_THAT_IS_NO_URL,
	);
	return `#${issue.number}: [${text}](${url})`;
}

const WORD_JOINER = "\u2060";
const MARK_BEFORE_A_NAME_OR_A_NUMBER = /([#@])(?=[A-Za-z0-9])|\b(GH-)(?=\d)/gi;
const TRAILING_SEPARATORS = /[\s,:;—–-]+$/;
const DIGITS_OF_A_SHORT_COMMIT = 7;

export const titleThatActsOnNothing = (title: string) =>
	title.replace(MARK_BEFORE_A_NAME_OR_A_NUMBER, (mark) => `${mark}${WORD_JOINER}`);

export function shortTitle(title: string, limit: number): string {
	if (title.length <= limit) {
		return title;
	}
	const prefix = title.slice(0, limit - 1);
	const space = title[limit - 1] === " " ? -1 : prefix.lastIndexOf(" ");
	const cut = (space > 0 ? prefix.slice(0, space) : prefix).replace(TRAILING_SEPARATORS, "");
	return `${cut || prefix.trimEnd()}…`;
}

export function commitNamed(repository: string, commit: string | undefined): string {
	const sha = commit?.trim() ?? "";
	if (!sha) {
		return "";
	}
	const short = sha.slice(0, DIGITS_OF_A_SHORT_COMMIT);
	return knownTarget(repository, sha)
		? linkedName(short, `https://github.com/${repository}/commit/${sha}`)
		: "unconfirmed";
}

const issueFacts = (issue: NamedIssue): Record<string, string> => ({
	"issue.number": String(issue.number),
	"issue.title": shortTitle(titleThatActsOnNothing(oneLine(issue.title)), LONGEST_ISSUE_TITLE_IN_A_TITLE),
});

type PullRequestOfTheComment = {
	readonly repository: string;
	readonly number: number;
	readonly updated: boolean;
	readonly commentId?: number | undefined;
};

export const pullRequestNamed = (repository: string, number: number) =>
	`[#${number}](https://github.com/${repository}/pull/${number})`;

function pullRequestLinkFacts({ repository, number, updated, commentId }: PullRequestOfTheComment) {
	const anchor = commentId && Number.isSafeInteger(commentId) && commentId > 0 ? `#issuecomment-${commentId}` : "";
	return {
		"pull-request.link": pullRequestNamed(repository, number),
		"pull-request.state": updated ? "updated" : "open",
		"pull-request.handoff": `https://github.com/${repository}/pull/${number}${anchor}`,
	};
}

export type Issue = { readonly number: number; readonly title: string };
export const NOTHING_REPORTED = "Nothing reported.";
export const LONGEST_PUBLISHED_TEXT = 12_000;
export const CUT_NOTE = "(Cut here. The whole text is in the record of the run.)";
const COMMENT_WHEN_THE_PULL_REQUEST_NUMBER_IS_UNKNOWN = "comment.builder.ready.unlinked";
const RULE_ABOVE_THE_ORIGIN = "---";

function publishedSummary(handoff: Handoff): string {
	const text = withoutSecrets(handoff.summary).trim();
	if (!text) {
		return NOTHING_REPORTED;
	}
	const cut = [...text].length > LONGEST_PUBLISHED_TEXT;
	const kept = cut ? [...text].slice(0, LONGEST_PUBLISHED_TEXT).join("").trimEnd() : text;
	return inertText(cut ? `${kept}\n\n${CUT_NOTE}` : kept);
}

export function renderDocument(files: TemplateFiles, document: string, values: Values): string {
	const template = files.documents.get(document);
	if (template === undefined) {
		throw new Error(`No template exists for the document "${document}".`);
	}
	return render(template, values);
}

export const withOrigin = (parts: readonly string[], origin: Origin): string =>
	[...parts.filter((part) => part.trim()), `${RULE_ABOVE_THE_ORIGIN}\n${originLine(origin)}`].join("\n\n");

export function textAboveTheOrigin(document: string): string {
	const lines = document.trimEnd().split("\n");
	const withNoOrigin = originOfDocument(document) === undefined ? lines : lines.slice(0, -1);
	const withNoRule = withNoOrigin.at(-1) === RULE_ABOVE_THE_ORIGIN ? withNoOrigin.slice(0, -1) : withNoOrigin;
	return withNoRule.join("\n").trim();
}

export function pullRequestFor(files: TemplateFiles, issue: Issue, origin: Origin, repository: string) {
	const values = { facts: issueFacts(issue) };
	return {
		title: oneLine(renderDocument(files, "pull-request.title", values)),
		body: withOrigin(
			[`Closes ${issueNamed(repository, issue)}`, renderDocument(files, "pull-request", values)],
			origin,
		),
	};
}

const handoffBody = (files: TemplateFiles, document: string, facts: Values["facts"], handoff: Handoff) =>
	renderDocument(files, document, { facts, summary: publishedSummary(handoff) });

const commitFacts = (at: CommitTarget) => ({ "run.commit": commitNamed(at.repository, at.commit) });

export function pullRequestCommentFor(
	files: TemplateFiles,
	issue: Issue,
	handoff: BuilderHandoff,
	origin: Origin,
	at: CommitTarget,
): string {
	const facts = { ...issueFacts(issue), ...commitFacts(at) };
	return withOrigin([handoffBody(files, "pull-request-comment", facts, handoff)], origin);
}

export function commentFor(
	files: TemplateFiles,
	handoff: BuilderHandoff,
	issue: Issue,
	origin: Origin,
	pullRequest?: PullRequestOfTheComment,
	partsThatCodeAdds: readonly string[] = [],
): string {
	const { role, outcome } = handoff;
	const opensAPullRequest = whatTheOutcomeDoes(role, outcome).publishesAPullRequest === true;
	const linked =
		pullRequest &&
		REPOSITORY.test(pullRequest.repository) &&
		Number.isSafeInteger(pullRequest.number) &&
		pullRequest.number > 0;
	const document =
		opensAPullRequest && !linked ? COMMENT_WHEN_THE_PULL_REQUEST_NUMBER_IS_UNKNOWN : `comment.${role}.${outcome}`;
	const facts = { ...issueFacts(issue), "run.outcome": outcome, ...(linked ? pullRequestLinkFacts(pullRequest) : {}) };
	const body = opensAPullRequest
		? renderDocument(files, document, { facts })
		: handoffBody(files, document, facts, handoff);
	return withOrigin([body, ...partsThatCodeAdds], origin);
}

type Wait = { readonly repository: string; readonly base: string; readonly issues: readonly number[] };

export function waitingCommentFor(
	files: TemplateFiles,
	handoff: BuilderHandoff,
	origin: Origin,
	{ repository, base, issues }: Wait,
	partsThatCodeAdds: readonly string[],
): string {
	const links = issues.map((issue) => issueLinked(repository, `#${issue}`)).join(", ");
	const facts = { "run.prerequisites": links, "run.base": base };
	return withOrigin([handoffBody(files, "comment.builder.waits", facts, handoff), ...partsThatCodeAdds], origin);
}

export function reviewFor(files: TemplateFiles, handoff: ReviewerHandoff, origin: Origin, at: CommitTarget) {
	const facts = { "run.outcome": handoff.verdict, ...commitFacts(at) };
	const body = handoffBody(files, `review.${handoff.verdict}`, facts, handoff);
	return { event: handoff.verdict, body: withOrigin([body], origin) };
}

const factOfTheIssueNumber = (issue: Issue) => ({ "issue.number": String(issue.number) });

type Question = { readonly issue: Issue; readonly reason: string; readonly origin: Origin };

export function ownerNeededComment(files: TemplateFiles, question: Question, parts: readonly string[]): string {
	const values = { facts: { ...factOfTheIssueNumber(question.issue), "loop.reason": oneLine(question.reason) } };
	return withOrigin([renderDocument(files, "owner-needed", values), ...parts], question.origin);
}

const GITHUB_REFUSED_A_PUSH_FOR_A_WORKFLOW_FILE = /refusing to allow .+ to create or update workflow/;

type Recovery = CommitTarget & {
	readonly branch: string;
	readonly base: string;
	readonly baseCommit: string;
	readonly writer: string;
};

export function publicationFailedComment(
	files: TemplateFiles,
	question: Question & { readonly recovery?: Recovery | undefined },
	parts: readonly string[],
): string {
	const facts = { ...factOfTheIssueNumber(question.issue), "publication.reason": oneLine(question.reason) };
	if (question.recovery) {
		const { repository, branch, base, baseCommit, writer, commit } = question.recovery;
		const target = {
			...facts,
			"run.repository": repository,
			"run.branch": branchNamed(repository, branch, commit),
			"run.base": branchNamed(repository, base, baseCommit),
			"run.writer": writer,
			...commitFacts({ repository, commit }),
		};
		const document = renderDocument(files, "publication-failed.pull-request", { facts: target });
		return withOrigin([document, ...parts], question.origin);
	}
	const refusedForAWorkflowFile = GITHUB_REFUSED_A_PUSH_FOR_A_WORKFLOW_FILE.test(question.reason);
	const document = refusedForAWorkflowFile ? "publication-failed.workflow-file" : "publication-failed";
	return withOrigin([renderDocument(files, document, { facts }), ...parts], question.origin);
}

type OverALimitOfARun = { readonly run: string; readonly limit: string; readonly reason: string };

type Parts = readonly string[];

export function runOverLimitComment(files: TemplateFiles, over: OverALimitOfARun, origin: Origin, parts: Parts) {
	const facts = { "run.name": over.run, "run.limit": over.limit, "loop.reason": oneLine(over.reason) };
	return withOrigin([renderDocument(files, "run-over-limit", { facts }), ...parts], origin);
}

export const runStoppedComment = (files: TemplateFiles, run: string, origin: Origin, parts: Parts) =>
	withOrigin([renderDocument(files, "run-stopped", { facts: { "run.name": run } }), ...parts], origin);

export type DeathOfARun = { readonly run: string; readonly reason: string; readonly error: readonly string[] };

export function runDiedComment(files: TemplateFiles, death: DeathOfARun, origin: Origin, parts: Parts): string {
	const facts = {
		"run.name": death.run,
		"loop.reason": oneLine(death.reason),
		[FACT_OF_THE_ENGINE_ERROR]: death.error.join("\n"),
	};
	const error = death.error.length > 0 ? [renderDocument(files, "engine-error", { facts })] : [];
	return withOrigin([renderDocument(files, "run-died", { facts }), ...error, ...parts], origin);
}

export function reviewEndedComment(
	files: TemplateFiles,
	handoff: ReviewerHandoff,
	origin: Origin,
	at: CommitTarget,
	pullRequest: number,
	partsThatCodeAdds: readonly string[],
	preview?: ReviewPreview,
): string {
	const facts = { "run.outcome": handoff.verdict, "pull-request.link": pullRequestNamed(at.repository, pullRequest) };
	const body = renderDocument(files, `comment.reviewer.${handoff.verdict}`, { facts });
	const link = preview
		? renderDocument(files, "review-preview", {
				facts: { ...commitFacts(at), "preview.url": preview.url, "preview.source": preview.source },
			})
		: "";
	return withOrigin([body, link, ...partsThatCodeAdds], origin);
}
