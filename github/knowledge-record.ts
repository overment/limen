import { isFreeText, type KnowledgeProposal, MOST_PROPOSAL_BYTES } from "../extension/knowledge-proposal.ts";
import { outcomesOf } from "../extension/roles.ts";
import { FULL_COMMIT } from "../host/build.ts";
import { repositoryName } from "../host/tick-state.ts";
import { oneObjectOrItsFault } from "./api-json.ts";
import { type CommentOnGitHub, originByTheWriter } from "./comments.ts";
import { type Handoff, publicProposal } from "./handoff.ts";
import { hiddenDataIn } from "./hidden-line.ts";
import { inertText } from "./inert-text.ts";
import { parseRunId, runId, sameName } from "./names.ts";
import type { FinishedRun } from "./publication.ts";
import { type EndedMark, runMarkOf } from "./run-mark.ts";
import { withoutSecrets } from "./without-secrets.ts";

const SCHEMA = 1;
const MOST_GROWTH_BY_ESCAPES = 4;
const MOST_ENCODED_CHARACTERS = 4 * Math.ceil((MOST_GROWTH_BY_ESCAPES * MOST_PROPOSAL_BYTES) / 3);
const encode = (data: KnowledgeProposal) => Buffer.from(JSON.stringify(data)).toString("base64");

function publishedForm(given: KnowledgeProposal | undefined): KnowledgeProposal | undefined {
	const proposal = isFreeText(given) ? given : publicProposal(given);
	return isFreeText(proposal) ? { freeText: inertText(withoutSecrets(proposal.freeText)) } : proposal;
}

export function knowledgeOfRun(run: FinishedRun, handoff: Handoff, pullRequest?: number) {
	const proposal = publishedForm(handoff.proposal);
	const maintenance = run.knowledgeMaintenance === true;
	if (!proposal && !maintenance) {
		return {};
	}
	const head = handoff.role === "reviewer" ? run.review?.commit : run.commit;
	return {
		knowledge: {
			schema: SCHEMA,
			repository: run.repository,
			issue: run.issue.number,
			pullRequest: pullRequest ?? null,
			base: run.baseCommit,
			head: head ?? null,
			maintenance,
			...(proposal ? { untrustedProposalBase64: encode(proposal) } : {}),
		},
	};
}

function decode(value: unknown) {
	if (typeof value !== "string" || value.length > MOST_ENCODED_CHARACTERS) {
		return undefined;
	}
	const data = oneObjectOrItsFault(Buffer.from(value, "base64").toString("utf8"));
	const proposal = isFreeText(data) ? data : publicProposal(data);
	return proposal && encode(proposal) === value ? proposal : undefined;
}

type Source = { readonly repository: string; readonly issue: number; readonly markAuthor: string };

export function markOfAPublishedRun(comment: CommentOnGitHub, source: Source): EndedMark | undefined {
	const { repository, issue, markAuthor } = source;
	const origin = originByTheWriter(comment, markAuthor);
	const mark = runMarkOf(comment.body);
	if (
		!mark ||
		mark.publicationFailed ||
		!outcomesOf(mark.role).includes(mark.outcome) ||
		origin?.run !== mark.run ||
		origin.role !== mark.role ||
		origin.machine !== mark.machine
	) {
		return undefined;
	}
	const named = parseRunId(mark.run);
	if (
		named?.issue !== issue ||
		named.role !== mark.role ||
		!sameName(named.repository, repositoryName(repository)) ||
		!Number.isSafeInteger(named.attempt) ||
		named.attempt < 1 ||
		runId(named) !== mark.run
	) {
		return undefined;
	}
	return mark;
}

export function publishedKnowledge(comment: CommentOnGitHub, source: Source) {
	const { repository, issue } = source;
	const mark = markOfAPublishedRun(comment, source);
	if (!mark) {
		return undefined;
	}
	const value = hiddenDataIn("run", comment.body)?.knowledge;
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const data: Record<string, unknown> = { ...value };
	const { schema, base, head, pullRequest, maintenance, untrustedProposalBase64 } = data;
	if (schema !== SCHEMA || data.repository !== repository || data.issue !== issue || typeof maintenance !== "boolean") {
		return undefined;
	}
	if (typeof base !== "string" || !FULL_COMMIT.test(base) || typeof head !== "string" || !FULL_COMMIT.test(head)) {
		return undefined;
	}
	if (
		pullRequest !== null &&
		(typeof pullRequest !== "number" || !Number.isSafeInteger(pullRequest) || pullRequest < 1)
	) {
		return undefined;
	}
	if (mark.role !== "reviewer" ? head !== mark.commit : pullRequest === null) {
		return undefined;
	}
	const untrustedProposal = decode(untrustedProposalBase64);
	if (!untrustedProposal && (!maintenance || untrustedProposalBase64 !== undefined)) {
		return undefined;
	}
	return { repository, issue, run: mark.run, role: mark.role, pullRequest, base, head, maintenance, untrustedProposal };
}
