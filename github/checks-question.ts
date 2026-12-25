import { hash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { FailedCheck, QuestionAboutChecks } from "../loop/world.ts";
import { asksTheOwner } from "./answers.ts";
import type { CommentOnGitHub } from "./comments.ts";
import { commitNamed, inlineCode, pullRequestNamed, renderDocument, withOrigin } from "./documents.ts";
import { hiddenDataIn, hiddenLine } from "./hidden-line.ts";
import { sameName } from "./names.ts";
import type { Origin } from "./origin.ts";
import { FACT_OF_THE_FAILED_CHECKS, type TemplateFiles } from "./templates.ts";

const KIND_OF_THE_CHECKS_LINE = "failed-checks";
const MOST_CHECKS_IN_A_QUESTION = 10;
const PAGE_ON_GITHUB = /^https:\/\/github\.com\/[\w./?=&#%-]+$/;
const DOCUMENT_OF: Readonly<Record<QuestionAboutChecks["why"], string>> = {
	"outside-the-code": "owner-needed.checks-outside",
	"repaired-with-no-new-commit": "owner-needed.checks-repaired",
};

function dataOf({ pullRequest, head, checks }: QuestionAboutChecks) {
	const each = checks.map(({ key, conclusion, checkRun }) => JSON.stringify([key, conclusion, checkRun ?? null]));
	return { pullRequest, head, checks: hash("sha256", each.sort().join("\n")) };
}

export function asksAboutTheseChecks(writer: string, asked: QuestionAboutChecks) {
	const data = dataOf(asked);
	return ({ login, body }: CommentOnGitHub) =>
		sameName(login, writer) &&
		asksTheOwner(body) &&
		isDeepStrictEqual(hiddenDataIn(KIND_OF_THE_CHECKS_LINE, body), data);
}

function lineOfACheck({ name, link, conclusion, words, whyNoWords }: FailedCheck): string {
	const named = PAGE_ON_GITHUB.test(link) ? `[${inlineCode(name)}](${link})` : inlineCode(name);
	const why =
		words.length > 0
			? `The reason on GitHub: ${words.map(inlineCode).join(" · ")}`
			: `The reason is unknown: ${inlineCode(whyNoWords ?? "")}`;
	return `- ${named} (${inlineCode(conclusion)}). ${why}`;
}

function linesOfTheChecks(checks: readonly FailedCheck[]): string {
	const rest = checks.length - MOST_CHECKS_IN_A_QUESTION;
	const listed = checks.slice(0, MOST_CHECKS_IN_A_QUESTION).map(lineOfACheck);
	const more = rest > 0 ? [`- and ${rest} more failed checks`] : [];
	return listed.length > 0 ? [...listed, ...more].join("\n") : "- GitHub names no failed check.";
}

type Question = { readonly asked: QuestionAboutChecks; readonly origin: Origin; readonly repository: string };

export function failedChecksComment(files: TemplateFiles, question: Question, parts: readonly string[]): string {
	const { asked, origin, repository } = question;
	const facts = {
		"pull-request.link": pullRequestNamed(repository, asked.pullRequest),
		"pull-request.head": commitNamed(repository, asked.head),
		[FACT_OF_THE_FAILED_CHECKS]: linesOfTheChecks(asked.checks),
	};
	const body = renderDocument(files, DOCUMENT_OF[asked.why], { facts });
	return withOrigin([body, ...parts, hiddenLine(KIND_OF_THE_CHECKS_LINE, dataOf(asked))], origin);
}
