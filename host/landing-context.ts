import { setImmediate } from "node:timers/promises";
import { knowledgeOf } from "../extension/knowledge.ts";
import { landingFamily } from "../github/landing-family.ts";
import { pullRequestText } from "../github/pull-requests.ts";
import { withOneTimeLimit } from "../github/result-of-the-base.ts";
import {
	attemptHistoryBlock,
	builderHandoffBlock,
	checksBlock,
	earlierReviews,
	inputComments,
	taskBlock,
} from "./first-message.ts";
import type { Batch } from "./landing-check.ts";
import type { Evidence } from "./landing-integrator.ts";
import { type NearbyCheckout, nearbyWorkBlock } from "./nearby-work.ts";
import { prerequisitesBlock } from "./prerequisites.ts";
import { pullReviews } from "./pull-inputs.ts";
import { fixedPromptOfTheRun } from "./run-folder.ts";
import { sandboxWithTheKnowledge } from "./sandbox-choice.ts";
import { stateOfTheBase } from "./state-of-the-base.ts";
import type { Host, TickState } from "./tick-state.ts";
import type { Ready } from "./watch-batches.ts";
import { remoteHeadsOf } from "./workspace.ts";

function issueContext({ read, nearby, host }: TickState, checkout: NearbyCheckout, pullRequest: number, head: string) {
	const { issue, view } = read;
	const reader = { ...host, gh: withOneTimeLimit(host.gh) };
	const description = pullRequestText(reader.gh, host.repository, pullRequest, {
		head,
		branch: checkout.defaultBranch,
		issue: issue.number,
		writer: host.markAuthor,
	});
	const reviews = pullReviews(reader, issue.number, pullRequest);
	const next = view.runs.reduce((n, mark) => Math.max(n, mark.attempt + 1), 1);
	const handoff = builderHandoffBlock(reader, read, next, head);
	return {
		issue: issue.number,
		task: taskBlock(issue, inputComments(read)).join("\n"),
		attempts: attemptHistoryBlock(view, undefined, host).join("\n"),
		prerequisites: prerequisitesBlock(view).join("\n"),
		blockedBy: read.blockedBy?.map(({ number, state }) => ({ number, state })),
		nearby: nearbyWorkBlock(nearby, host, checkout, issue.number, host.now()).join("\n"),
		description,
		handoff: handoff.join("\n") || "No builder handoff available.",
		reviews: earlierReviews(reviews).join("\n"),
		checks: checksBlock(reader.gh, host.repository, head).join("\n"),
		carriedApproval: view.landing?.pullRequest?.carriedApproval,
	};
}

export async function landingContext(
	host: Host,
	batch: Batch,
	ready: readonly Ready[],
	evidence: Evidence,
	stop: AbortSignal,
) {
	const { repository, git } = host;
	const { branch: defaultBranch, base: commit } = batch;
	const { checkout } = evidence;
	const fixed = fixedPromptOfTheRun(git, checkout, "builder", { repository, defaultBranch, commit });
	if ("fault" in fixed) {
		throw Error("Cannot verify the project text at the landing base");
	}
	const { knowledge } = fixed;
	const grant = () => {
		const sandbox = sandboxWithTheKnowledge(host, knowledge);
		if (!sandbox) {
			throw Error("Required landing knowledge not granted");
		}
		return sandbox;
	};
	const library = knowledge && (await knowledgeOf(grant().hidden, knowledge));
	const initial = library?.initial;
	stop.throwIfAborted();
	const refs = { defaultBranch, remoteHeads: remoteHeadsOf(git, checkout) };
	const candidates = [];
	for (const candidate of evidence.candidates) {
		await setImmediate(undefined, { signal: stop });
		const { head, pullRequest } = candidate;
		const member = ready.find(({ action }) => action.pullRequest === pullRequest && action.head === head);
		if (
			!member ||
			member.action.issue !== member.state.read.issue.number ||
			member.state.host.repository !== repository
		) {
			throw Error("No matching landing assignment");
		}
		const facts = issueContext(member.state, refs, pullRequest, head);
		candidates.push({ ...candidate, ...facts });
	}
	const issues = candidates.map(({ issue }) => issue);
	await setImmediate(undefined, { signal: stop });
	const family = landingFamily(host.gh, repository, issues, batch.repositoryId);
	await setImmediate(undefined, { signal: stop });
	const baseChecks = stateOfTheBase(host, { base: commit, defaultBranch }, checkout);
	const context = { repository, defaultBranch, builderBrief: fixed.text, initial, baseChecks, family, candidates };
	const related = family.relatives.filter((row) => !row.withheld).map((row) => row.number);
	const access = {
		host,
		repositoryId: batch.repositoryId,
		issues: [...new Set([...issues, ...related])],
		libraries: library?.libraries ?? [],
	};
	return { context, access, confirmKnowledge: () => knowledge && grant() };
}
