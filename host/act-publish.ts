import { statSync } from "node:fs";
import { join } from "node:path";
import { RESULT_FILE } from "../extension/record.ts";
import { cloudflarePreview } from "../github/cloudflare-preview.ts";
import { commentOfARun } from "../github/comments.ts";
import { commentOnIssue } from "../github/gh.ts";
import type { Handoff } from "../github/handoff.ts";
import { isKnowledgeMaintenance, sameName } from "../github/names.ts";
import { originOfDocument } from "../github/origin.ts";
import {
	endsWithAQuestionToTheOwner,
	type FinishedRun,
	opensAPullRequest,
	type PublicationStep,
	planPublication,
	runPublication,
} from "../github/publication.ts";
import { partsThatAskTheOwner } from "./act-owner.ts";
import {
	commentOfFailedPublication,
	type EndOfARun,
	endOfThePublication,
	endThatIsWritten,
	labelAndReleaseTheLock,
	lineOf,
	lockMovedForTheEnd,
	type Pushed,
} from "./end-of-a-run.ts";
import { messageOf } from "./error-facts.ts";
import type { LocalRunHere } from "./machine.ts";
import {
	headUnderLiveLock,
	openForPublication,
	type Publication,
	pullRequestsOf,
	requireRecoveredPullRequest,
	unfinishedIssue,
	WRONG_TIP,
} from "./pr-create.ts";
import { stopProcessTree } from "./process.ts";
import { pullComments, pullReviews } from "./pull-inputs.ts";
import { pushAndRemember } from "./push.ts";
import { confirmRecordedTarget } from "./target-guard.ts";
import { type ActionOf, localRunOf, runInTheView, type TickState } from "./tick-state.ts";

type FactsOfThePlan = Pick<FinishedRun, "review" | "preview" | "openPullRequest" | "questionToTheOwner"> & {
	readonly closed?: readonly number[];
	readonly listedHead?: string;
};

function factsOfThePlan(publication: Publication, handoff: Handoff): FactsOfThePlan {
	const { tick, end } = publication;
	if (end.review) {
		const preview = handoff.role === "reviewer" ? cloudflarePreview(tick.host, end.review) : undefined;
		return { review: end.review, preview };
	}
	if (endsWithAQuestionToTheOwner(handoff)) {
		return { questionToTheOwner: partsThatAskTheOwner(tick.host, tick.read) };
	}
	if (!opensAPullRequest(handoff)) {
		return {};
	}
	return pullRequestsOf(publication);
}

function reviewedBy(tick: TickState, pullRequest: number, run: string): boolean {
	const { reviewerLogin, markAuthor } = tick.host;
	const reviewer = reviewerLogin ?? markAuthor;
	return pullReviews(tick.host, tick.read.issue.number, pullRequest).some(
		(review) => sameName(review.login, reviewer) && originOfDocument(review.body)?.run === run,
	);
}

function withoutWhatIsDone(tick: TickState, run: string, pullRequest: number | undefined, steps: PublicationStep[]) {
	const { host, read } = tick;
	const previous =
		pullRequest === undefined
			? undefined
			: commentOfARun(pullComments(host, read.issue.number, pullRequest), host.markAuthor, run);
	const remaining = steps
		.filter((step) => step.kind !== "open-pull-request")
		.filter((step) => {
			if (step.kind === "review") {
				return !reviewedBy(tick, step.pullRequest, run);
			}
			return step.kind !== "comment-on-pull-request" || !previous;
		});
	return { steps: remaining, commentId: previous?.id };
}

type Writes = { readonly problem: string } | { readonly pullRequest?: number };
type Documents = Writes & { readonly asks: boolean; readonly mark: EndOfARun["mark"] };

const NO_HANDOFF_AND_NO_PROBLEM = "the run left no handoff";

function documentsOf(publication: Publication, handoff: Handoff, facts: FactsOfThePlan): Writes {
	const { tick, end, local } = publication;
	const { host, read } = tick;
	try {
		const plan = planPublication(host.templates, handoff, {
			repository: host.repository,
			issue: { number: read.issue.number, title: read.issue.title },
			origin: end.origin,
			code: { repository: host.repository, head: end.code.branch, base: end.code.base },
			commit: end.code.head,
			baseCommit: local.facts.base,
			knowledgeMaintenance: local.facts.knowledgeMaintenance || isKnowledgeMaintenance(read.issue.labels),
			mark: lineOf(end.mark),
			...facts,
		});
		const create = plan.find((step) => step.kind === "open-pull-request");
		const closed = facts.closed ?? [];
		const opened = create && openForPublication(publication, create, closed);
		const number = opened?.number ?? facts.openPullRequest;
		const strict = host.taskOwnerId || host.targetBranch;
		if (strict && create && !number) {
			return { problem: "No verified pull request number for the builder handoff" };
		}
		const existing = opened?.recovered || strict ? number : facts.openPullRequest;
		const { steps, commentId } = withoutWhatIsDone(tick, end.mark.run, existing, plan);
		const recovering = strict || opened?.recovered || local.facts.prCreateAttempted;
		const beforeWrite = () => {
			if (recovering && number !== undefined) {
				requireRecoveredPullRequest(publication, closed, number);
			} else if (host.targetBranch && end.review) {
				confirmRecordedTarget(host, local.facts);
			}
		};
		const problem = runPublication(host.gh, host.repository, steps, number, beforeWrite, commentId);
		if (problem) {
			return { problem };
		}
		return number ? { pullRequest: number } : {};
	} catch (error) {
		return { problem: `the publication stopped: ${messageOf(error)}` };
	}
}

function prepareFailure(publication: Publication, problem: string) {
	const { tick, end, lock } = publication;
	const recovery =
		!end.problem && end.handoff && opensAPullRequest(end.handoff)
			? { ...end.code, baseCommit: publication.local.facts.base }
			: undefined;
	const mark = { ...end.mark, publicationFailed: true } as const;
	const comment = commentOfFailedPublication(tick, problem, end.origin, lineOf(mark), recovery);
	unfinishedIssue(publication);
	const head = recovery && headUnderLiveLock(publication);
	const write = (): Documents => {
		commentOnIssue(tick.host.gh, tick.host.repository, lock.issue, comment);
		return { asks: true, mark, problem };
	};
	return { head, write };
}

function writeTheDocuments(publication: Publication): Documents {
	const { end, local } = publication;
	const { handoff } = end;
	if (!handoff || end.problem !== undefined) {
		return prepareFailure(publication, end.problem ?? NO_HANDOFF_AND_NO_PROBLEM).write();
	}
	let facts: FactsOfThePlan;
	try {
		facts = factsOfThePlan(publication, handoff);
	} catch (error) {
		return prepareFailure(publication, `the publication stopped: ${messageOf(error)}`).write();
	}
	if (facts.openPullRequest !== undefined && facts.listedHead !== end.code.head && !local.facts.prCreateAttempted) {
		const failure = prepareFailure(publication, `the publication stopped: ${WRONG_TIP}`);
		if (failure.head !== end.code.head) {
			return failure.write();
		}
	}
	const opensItsFirstPullRequest = opensAPullRequest(handoff) && facts.openPullRequest === undefined;
	if (opensItsFirstPullRequest) {
		unfinishedIssue(publication);
	}
	const writes = documentsOf(publication, handoff, facts);
	if ("problem" in writes) {
		return prepareFailure(publication, writes.problem).write();
	}
	return { ...writes, asks: endsWithAQuestionToTheOwner(handoff), mark: end.mark };
}

const ENGINE_ENDS_BY_ITSELF_AFTER_ITS_HANDOFF_WITHIN_MS = 5000;

function engineAfterItsHandoff(local: LocalRunHere, run: string, now: number): string | undefined {
	if (!local.processAlive) {
		return undefined;
	}
	const writtenAt = statSync(join(local.folder.record, RESULT_FILE)).mtimeMs;
	const age = Math.floor(writtenAt) === now ? 0 : now - writtenAt;
	const stillEndingByItself = age >= 0 && age < ENGINE_ENDS_BY_ITSELF_AFTER_ITS_HANDOFF_WITHIN_MS;
	if (stillEndingByItself) {
		return `waits for the engine of ${run} to end by itself: its handoff is ${Math.round(age)} ms old`;
	}
	stopProcessTree(local.facts.pid, "SIGKILL");
	return `stopped the engine of ${run}: its handoff is written, so it publishes once the process is gone`;
}

function pushed(tick: TickState, local: LocalRunHere): Pushed {
	try {
		confirmRecordedTarget(tick.host, local.facts);
		const head = local.facts.prCreateAttempted ? undefined : pushAndRemember(tick.host, local);
		return { head: head ?? local.facts.pushed };
	} catch (error) {
		return { problem: `the push of the branch failed: ${messageOf(error)}` };
	}
}

export function publish(tick: TickState, action: ActionOf<"publish">): string {
	const local = localRunOf(tick, action.run);
	const current = runInTheView(tick, action.run);
	if (!local || !current) {
		return `publish ${action.run}: no local run here, or the lock of the issue does not hold it`;
	}
	const written = endThatIsWritten(tick, action.run);
	if (!written && local.facts.review && tick.host.whyNoReviewerRun !== undefined) {
		return [
			`Cannot publish ${action.run}: ${tick.host.whyNoReviewerRun}. Keep ${local.folder.root}.`,
			"Check reviewer App access and the issue lock. With a configured reviewer App the watch retries",
			"the token request on the next tick, even under drain. Do not restart the watch while relying on the drain.",
		].join(" ");
	}
	const engine = engineAfterItsHandoff(local, action.run, tick.host.now());
	if (engine) {
		return engine;
	}
	const lock = lockMovedForTheEnd(tick, action.run);
	if (typeof lock === "string") {
		return `publish ${action.run}: ${lock}`;
	}
	if (written) {
		labelAndReleaseTheLock(tick, lock, written);
		return `released the lock of ${action.run}: it ended ${written.mark.outcome}, and its lock outlived it`;
	}
	const seen = { ...current, sawUpTo: lock.data.sawUpTo };
	const push = pushed(tick, local);
	const end = endOfThePublication(tick, local, seen, push);
	const documents = writeTheDocuments({ tick, end, lock, local });
	labelAndReleaseTheLock(tick, lock, {
		...documents,
		...("head" in push ? { candidate: push.head } : {}),
	});
	tick.host.outage.localRunEnded(local.facts, false, tick.host.now());
	if ("problem" in documents) {
		return `ended ${action.run}: ${end.mark.outcome}, but ${documents.problem}; the label needs-owner is set`;
	}
	return `published ${action.run}: ${end.mark.outcome}`;
}
