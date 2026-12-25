import type { IssueView, Prerequisite } from "../loop/world.ts";
import { asksTheOwner } from "./answers.ts";
import type { CommentOnGitHub } from "./comments.ts";
import { issueLinked, renderDocument, withOrigin } from "./documents.ts";
import { hiddenDataIn, hiddenLine } from "./hidden-line.ts";
import { sameName } from "./names.ts";
import type { Origin } from "./origin.ts";
import { FACT_OF_THE_PREREQUISITES, type TemplateFiles } from "./templates.ts";

const KIND_OF_THE_PREREQUISITES_LINE = "prerequisites";
const INPUT_THAT_IS_NO_COMMENT = "review";

const faultsOf = (prerequisites: readonly Prerequisite[]) => prerequisites.flatMap(({ fault }) => fault ?? []);

function faultsAskedIn({ login, body }: CommentOnGitHub, writer: string): readonly unknown[] {
	if (!sameName(login, writer) || !asksTheOwner(body)) {
		return [];
	}
	const faults = hiddenDataIn(KIND_OF_THE_PREREQUISITES_LINE, body)?.faults;
	return Array.isArray(faults) ? faults : [];
}

export function asksAboutThesePrerequisites(writer: string, prerequisites: readonly Prerequisite[]) {
	return (comment: CommentOnGitHub) => {
		const asked = faultsAskedIn(comment, writer);
		return faultsOf(prerequisites).every((fault) => asked.includes(fault));
	};
}

type Read = { readonly comments: readonly CommentOnGitHub[]; readonly view: Pick<IssueView, "inputs"> };

export function answerToAFault({ comments, view }: Read, writer: string, fault: string): string | undefined {
	const asked = comments.filter((comment) => faultsAskedIn(comment, writer).includes(fault)).map(({ at }) => at);
	const firstAskedAt = Math.min(Number.POSITIVE_INFINITY, ...asked);
	const answers = view.inputs.filter(({ kind, at }) => kind !== INPUT_THAT_IS_NO_COMMENT && at > firstAskedAt);
	return answers[0]?.id;
}

type Question = {
	readonly asked: readonly Prerequisite[];
	readonly origin: Origin;
	readonly repository: string;
};

export function prerequisitesComment(files: TemplateFiles, question: Question, parts: readonly string[]): string {
	const { asked, origin, repository } = question;
	const lines = asked.map(({ name, says }) => `- ${issueLinked(repository, name)} ${says}.`);
	const body = renderDocument(files, "owner-needed.prerequisites", {
		facts: { [FACT_OF_THE_PREREQUISITES]: lines.join("\n") },
	});
	return withOrigin([body, ...parts, hiddenLine(KIND_OF_THE_PREREQUISITES_LINE, { faults: faultsOf(asked) })], origin);
}
