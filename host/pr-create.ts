import { openRunRecord } from "../extension/record.ts";
import { type Lock, lockAndBranch } from "../github/claim.ts";
import { type Creation, createPullRequest } from "../github/publication.ts";
import { checkDefaultBase, pullRequestsOfTheRun } from "../github/pull-requests.ts";
import { type EndOfARun, requireLiveLock } from "./end-of-a-run.ts";
import { readIssueForTick } from "./issue-read.ts";
import type { LocalRunHere } from "./machine.ts";
import { readLocalRun, writeLocalRun } from "./run-folder.ts";
import type { TickState } from "./tick-state.ts";

export type Publication = {
	readonly tick: TickState;
	readonly lock: Lock;
	readonly local: LocalRunHere;
	readonly end: EndOfARun;
	readonly observeCreation?: (updated: boolean) => void;
};

export function pullRequestsOf({ tick: { host }, lock, end }: Publication) {
	return pullRequestsOfTheRun(host.gh, host.repository, { issue: lock.issue, writer: host.markAuthor, ...end.code });
}

function afterCreate(publication: Publication, alreadyClosed: readonly number[]) {
	const { closed, openPullRequest } = pullRequestsOf(publication);
	const newlyClosed = closed.find((number) => !alreadyClosed.includes(number));
	if (newlyClosed !== undefined) {
		throw new Error(`pull request #${newlyClosed} was closed during publication`);
	}
	return openPullRequest;
}

function unfinishedIssue({ tick: { host }, lock }: Publication) {
	const read = readIssueForTick(host, lock.issue, true);
	if (!read.view.open || read.stop || read.marks.some(({ mark }) => mark.run === lock.data.run)) {
		throw new Error(
			`issue #${lock.issue} closed, stopped or already holds the end of ${lock.data.run}; the next tick reads it again`,
		);
	}
	return read.view;
}

export function headBeforeFailureComment(publication: Publication) {
	unfinishedIssue(publication);
	return headUnderLiveLock(publication);
}

function beforeRecoveryWrite(publication: Publication, alreadyClosed: readonly number[]) {
	if (unfinishedIssue(publication).needsOwner) {
		throw new Error("the issue now has the label needs-owner");
	}
	const number = afterCreate(publication, alreadyClosed);
	requirePushedHead(publication);
	return number;
}

export function requireRecoveredPullRequest(
	publication: Publication,
	alreadyClosed: readonly number[],
	expected: number,
) {
	const number = beforeRecoveryWrite(publication, alreadyClosed);
	if (number !== expected) {
		const found = number === undefined ? "no open pull request" : `#${number}`;
		throw new Error(`expected pull request #${expected}, but found ${found}`);
	}
}

function headUnderLiveLock(publication: Publication) {
	const {
		tick: { host },
		lock,
		end: { code },
	} = publication;
	const remote = lockAndBranch(host.locks, lock.issue);
	requireLiveLock(host, lock, code, remote.lock);
	return remote.head;
}

export const WRONG_TIP = "the remote branch is not at the pushed commit";

function requirePushedHead(publication: Publication) {
	if (headUnderLiveLock(publication) !== publication.end.code.head) {
		throw new Error(WRONG_TIP);
	}
}

function rememberCreation({ local, end: { code }, observeCreation }: Publication) {
	const { record } = local.folder;
	const facts = readLocalRun(record);
	if (!facts || facts.run !== local.facts.run || facts.pushed !== code.head || !facts.branchOnRemote) {
		throw new Error("no recorded push of the run branch at the expected commit");
	}
	if (facts.prCreateAttempted) {
		throw new Error("a previous publication tried gh pr create and no open pull request was found");
	}
	observeCreation?.(false);
	writeLocalRun(openRunRecord(record), { ...facts, prCreateAttempted: true });
	observeCreation?.(true);
}

export function openForPublication(publication: Publication, create: Creation, alreadyClosed: readonly number[]) {
	const {
		tick: { host },
		end: { code },
	} = publication;
	requirePushedHead(publication);
	rememberCreation(publication);
	const first = createPullRequest(host.gh, create);
	if ("opened" in first) {
		return { number: first.opened, recovered: false };
	}
	const found = afterCreate(publication, alreadyClosed);
	if (found !== undefined) {
		return { number: found, recovered: true };
	}
	if (!first.mayRetry) {
		throw new Error(first.problem);
	}
	checkDefaultBase(host.gh, host.repository, code.base);
	const late = beforeRecoveryWrite(publication, alreadyClosed);
	if (late !== undefined) {
		return { number: late, recovered: true };
	}
	const second = createPullRequest(host.gh, create);
	const number = afterCreate(publication, alreadyClosed);
	if (number === undefined) {
		const problem = "problem" in second ? second.problem : "no open pull request after gh pr create";
		throw new Error(`${problem}; no further create will be attempted`);
	}
	if ("opened" in second && second.opened !== undefined && second.opened !== number) {
		throw new Error(`gh pr create named #${second.opened}, but the open pull request is #${number}`);
	}
	return { number, recovered: true };
}
