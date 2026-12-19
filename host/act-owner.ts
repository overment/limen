import { whatTheOutcomeDoes } from "../extension/roles.ts";
import {
	budgetQuestionFor,
	budgetQuestionLine,
	LINE_OF_A_QUESTION_TO_THE_OWNER,
	mergeByHandComment,
	questionLimitLine,
} from "../github/answers.ts";
import { createLock, deleteLock, shaOfLock } from "../github/claim.ts";
import { permissionsLookedUpOnce } from "../github/comments.ts";
import { commitNamed, ownerNeededComment, pullRequestNamed, renderDocument, withOrigin } from "../github/documents.ts";
import { changeLabels, commentOnIssue, ensureLabels } from "../github/gh.ts";
import { NEEDS_OWNER_LABEL } from "../github/names.ts";
import { ID_OF_THE_ISSUE_AS_INPUT, type IssueRead } from "../github/read.ts";
import { mayWrite } from "../github/triggers.ts";
import { INPUTS_THAT_GIVE_A_NEW_BUDGET, runsAtTheLimit } from "../loop/budget.ts";
import type { RunMark } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import { issueStillMatches, readIssueForTick } from "./issue-read.ts";
import { latestPublishedBuilderEnd } from "./previous-handoff.ts";
import { type ActionOf, type Host, loopOrigin, type TickState } from "./tick-state.ts";

function requesterOf(host: Host, read: IssueRead): string | undefined {
	const newest = read.view.inputs.filter((input) => INPUTS_THAT_GIVE_A_NEW_BUDGET.includes(input.kind)).at(-1);
	const text = newest && read.texts.get(newest.id);
	if (!newest || !text || text.byABot) {
		return undefined;
	}
	if (newest.id !== ID_OF_THE_ISSUE_AS_INPUT) {
		return text.author;
	}
	return mayWrite(permissionsLookedUpOnce(host.gh, host.repository)(text.author)) ? text.author : undefined;
}

function personToMention(host: Host, read: IssueRead): string | undefined {
	try {
		return requesterOf(host, read);
	} catch {
		return undefined;
	}
}

const MENTION_OF_A_QUESTION = "mention";
export const MENTION_OF_A_MERGE_BY_HAND = "mention.merge-by-hand";
type Mention = typeof MENTION_OF_A_QUESTION | typeof MENTION_OF_A_MERGE_BY_HAND;

export function partsThatAskTheOwner(host: Host, read: IssueRead, document: Mention = MENTION_OF_A_QUESTION): string[] {
	const person = personToMention(host, read);
	const values = { facts: { "owner.login": person ?? "" } };
	const mention = person === undefined ? [] : [renderDocument(host.templates, document, values).trim()];
	return [...mention, LINE_OF_A_QUESTION_TO_THE_OWNER];
}

const UNCONFIRMED = "unconfirmed";

function builderSource({ host, read }: TickState, head: string, reviewedAt: number): string {
	const end = latestPublishedBuilderEnd(host, read);
	if (!end || end.mark.commit !== head || !whatTheOutcomeDoes("builder", end.mark.outcome).publishesAPullRequest) {
		return UNCONFIRMED;
	}
	const { mark, commentId, at } = end;
	const { endedAt, sawUpTo } = mark;
	if (!Number.isSafeInteger(at) || !Number.isSafeInteger(endedAt) || !Number.isSafeInteger(sawUpTo)) {
		return UNCONFIRMED;
	}
	if (sawUpTo < reviewedAt || sawUpTo > at || at <= reviewedAt) {
		return UNCONFIRMED;
	}
	if (endedAt === null || endedAt <= reviewedAt || endedAt < sawUpTo) {
		return UNCONFIRMED;
	}
	const url = `https://github.com/${host.repository}/issues/${read.issue.number}#issuecomment-${commentId}`;
	return `\`${mark.run}\` (${mark.outcome}), [comment-${commentId}](${url})`;
}

function sameHeadEvidence(tick: TickState): string {
	const { host, read } = tick;
	const pull = read.view.landing?.pullRequest;
	const head = pull && FULL_COMMIT.test(pull.head) ? pull.head : UNCONFIRMED;
	const facts = {
		"pull-request.link": pull ? pullRequestNamed(host.repository, pull.number) : UNCONFIRMED,
		"pull-request.head": commitNamed(host.repository, head),
		"review.source": UNCONFIRMED,
		"builder.source": UNCONFIRMED,
	};
	const review = read.blockingReview;
	if (review && review.pullRequest === pull?.number && review.commit === head && head !== UNCONFIRMED) {
		const url = `https://github.com/${host.repository}/pull/${pull.number}#pullrequestreview-${review.id}`;
		facts["review.source"] = `[review-${review.id}](${url})`;
		facts["builder.source"] = builderSource(tick, head, review.at);
	}
	return renderDocument(host.templates, "owner-needed.same-head", { facts });
}

function questionComment(tick: TickState, action: ActionOf<"ask-owner">): string {
	const { host, read } = tick;
	const question = { issue: read.issue, reason: action.reason, origin: loopOrigin(tick) };
	const mention = action.mergeByHand ? MENTION_OF_A_MERGE_BY_HAND : MENTION_OF_A_QUESTION;
	const parts = partsThatAskTheOwner(host, read, mention);
	if (action.budgetRun) {
		parts.push(budgetQuestionLine(action.budgetRun));
	}
	if (action.budget) {
		parts.push(questionLimitLine(action.budget));
	}
	if (action.changesRequestedOnHead) {
		return withOrigin([sameHeadEvidence(tick), ...parts], question.origin);
	}
	const pull = read.view.landing?.pullRequest;
	if (action.mergeByHand) {
		const target = pull?.number === action.mergeByHand.pullRequest ? pull : undefined;
		const merge = {
			asked: action.mergeByHand,
			origin: question.origin,
			repository: host.repository,
			head: target?.head ?? UNCONFIRMED,
			pathsAtBase: target?.pathsAtBase,
		};
		return mergeByHandComment(host.templates, merge, parts);
	}
	if (action.fastTrackHold && pull?.fastTrack) {
		const facts = {
			"pull-request.head": commitNamed(host.repository, pull.head),
			"pull-request.link": pullRequestNamed(host.repository, pull.number),
			"fast.by": pull.fastTrack.by,
		};
		const body = renderDocument(host.templates, `owner-needed.${action.fastTrackHold}`, { facts });
		return withOrigin([body, ...parts], question.origin);
	}
	return ownerNeededComment(host.templates, question, parts);
}

function askOnceAtTheLimit(tick: TickState, action: ActionOf<"ask-owner">, last: RunMark): string {
	const { host } = tick;
	const { issue } = action;
	const { run, role, sawUpTo } = last;
	const expiresAt = host.now() + host.limits.leaseMs;
	const data = { run, role, sawUpTo, machine: host.machine, expiresAt, build: host.build };
	const lock = createLock(host.locks, issue, data);
	if (lock.lock === "refused") {
		return `a lock holds #${issue}, so this machine asks nothing`;
	}
	try {
		const read = readIssueForTick(host, issue, true);
		const { view } = read;
		const stillExhausted = runsAtTheLimit(view, host.limits)?.at(-1)?.run === run;
		const changed = `#${issue} changed since this tick read it, so this machine asks nothing`;
		if (!view.open || view.stop || view.needsOwner || view.place !== tick.read.view.place || !stillExhausted) {
			return changed;
		}
		const matchesQuestion = budgetQuestionFor(host.markAuthor, run);
		const asked = read.comments.some(matchesQuestion);
		if (!asked) {
			const comment = questionComment({ ...tick, read }, action);
			if (!issueStillMatches(host, read)) {
				return changed;
			}
			if (shaOfLock(host.locks, issue) !== lock.sha) {
				return `lost the lock of #${issue}, so this machine asks nothing`;
			}
			if (host.now() >= expiresAt) {
				return `the lock of #${issue} expired, so this machine asks nothing`;
			}
			commentOnIssue(host.gh, host.repository, issue, comment);
		}
		const unchanged = issueStillMatches(host, read, asked ? undefined : matchesQuestion);
		if (shaOfLock(host.locks, issue) !== lock.sha || host.now() >= expiresAt) {
			return `lost the lock of #${issue}, so this machine leaves needs-owner unchanged`;
		}
		if (!unchanged) {
			return `#${issue} changed, so this machine leaves needs-owner unchanged`;
		}
		changeLabels(host.gh, host.repository, issue, { add: [NEEDS_OWNER_LABEL], remove: [] });
		return asked ? `restored needs-owner on #${issue}` : `asked the owner on #${issue}: ${action.reason}`;
	} finally {
		deleteLock(host.locks, issue, lock.sha);
	}
}

export function askOwner(tick: TickState, action: ActionOf<"ask-owner">): string {
	const { host, read } = tick;
	ensureLabels(host.gh, host.repository, [NEEDS_OWNER_LABEL]);
	if (action.budgetRun) {
		const last = read.view.runs.find((mark) => mark.run === action.budgetRun);
		if (!last) {
			throw new Error(`The run ${action.budgetRun} is missing from the read of #${action.issue}.`);
		}
		return askOnceAtTheLimit(tick, action, last);
	}
	const comment = questionComment(tick, action);
	changeLabels(host.gh, host.repository, action.issue, { add: [NEEDS_OWNER_LABEL], remove: [] });
	commentOnIssue(host.gh, host.repository, action.issue, comment);
	return `asked the owner on #${action.issue}: ${action.reason}`;
}

export function ownerAnswered(tick: TickState, action: ActionOf<"owner-answered">): string {
	const { host } = tick;
	changeLabels(host.gh, host.repository, action.issue, { add: [], remove: [NEEDS_OWNER_LABEL] });
	return `removed needs-owner from #${action.issue}: a person with write access answered, so a run starts with the answer`;
}
