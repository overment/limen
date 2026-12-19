import { readFileSync } from "node:fs";
import { outcomesOf, type Role } from "../extension/roles.ts";
import { fieldsOf, readObject, textIn, textOrEmpty } from "../github/api-json.ts";
import { type CheckOnACommit, checksOn } from "../github/checks.ts";
import { oneLine } from "../github/documents.ts";
import { readPullRequest } from "../github/pull-requests.ts";
import { ID_OF_THE_ISSUE_AS_INPUT, type InputText, type IssueRead, type IssueText } from "../github/read.ts";
import { APPROVED, type Review } from "../github/reviews.ts";
import {
	changeRequestsOfTheNewestRequest,
	countedRunsOfTheNewestRequest,
	died,
	diedBeforeATool,
	isAReview,
	newestRequestAt,
	newestSeen,
	reviewerVerdictLimit,
	reviewHistoryInView,
	reviewsOfTheNewestRequest,
	wasStopped,
} from "../loop/budget.ts";
import { WHAT_A_BLOCKER_IS } from "../loop/landing.ts";
import { durationOf } from "../loop/run-time.ts";
import {
	type FixOfAPullRequest,
	type IssueView,
	type Limits,
	OUTCOMES_THAT_THE_LOOP_WRITES,
	type RunMark,
} from "../loop/world.ts";
import { timeWithZone } from "./clock.ts";
import { messageOf } from "./error-facts.ts";
import type { Exec } from "./exec.ts";
import { previousHandoffBlock } from "./previous-handoff.ts";
import { pullComments, pullReviews } from "./pull-inputs.ts";
import { reviewMode } from "./review-mode.ts";
import type { Host } from "./tick-state.ts";
import type { Workspace } from "./workspace.ts";

type FirstMessageFacts = Omit<Workspace, "head"> & {
	readonly run: string;
	readonly role: Role;
	readonly machine: string;
	readonly sandboxLine: string;
	readonly commandVariablesLine?: string;
	readonly folders: readonly string[];
	readonly startedAt: number;
	readonly timeLimits: Pick<Limits, "stallMs" | "mostRunMs">;
	readonly issue: IssueText;
	readonly comments: readonly InputText[];
	readonly attemptHistory?: readonly string[];
	readonly nearbyWork?: readonly string[];
	readonly blockAfterTheTask?: readonly string[];
};

const ROLE_WHOSE_COMMITS_ARE_NOT_PUSHED = "reviewer";

function environmentBlock(facts: FirstMessageFacts): string[] {
	const earlierWork = facts.branchExisted
		? " The branch existed before this run: it holds the commits of an earlier run."
		: "";
	return [
		"# Environment",
		"",
		"Facts that code wrote for this run.",
		"",
		`- Run: ${facts.run}`,
		`- Role: ${facts.role}`,
		`- Machine: ${facts.machine}`,
		facts.sandboxLine,
		...(facts.commandVariablesLine ? [facts.commandVariablesLine] : []),
		`- Folders that you may work in: ${facts.folders.join(", ")}`,
		`- Branch: ${facts.branch}. Base: ${facts.defaultBranch} at commit ${facts.base}.${earlierWork}`,
		`- Time at the start of the run: ${timeWithZone(facts.startedAt)}`,
		`- Most time of the run: code ends this run ${durationOf(facts.timeLimits.mostRunMs)} after its start.`,
		`- Most time with no output: code ends this run when it writes nothing for ${durationOf(facts.timeLimits.stallMs)}: no part of an answer and no output of a command. A command that prints nothing for that long ends the run, so a long command needs output.`,
		facts.role === ROLE_WHOSE_COMMITS_ARE_NOT_PUSHED
			? "- Code pushes nothing of this run, and writes your review to GitHub after you call finish. Do not push, and do not write to GitHub."
			: "- Code pushes your commits and writes to GitHub after you call finish. Do not push, and do not write to GitHub.",
		...(facts.attemptHistory ? ["", ...facts.attemptHistory] : []),
		...(facts.nearbyWork ? ["", ...facts.nearbyWork] : []),
	];
}

const MOST_RECENT_OUTCOMES = 5;

function recordedOutcome(mark: RunMark): string {
	const known = outcomesOf(mark.role).includes(mark.outcome) || OUTCOMES_THAT_THE_LOOP_WRITES.includes(mark.outcome);
	const outcome = known ? mark.outcome : "unknown";
	const cause = diedBeforeATool(mark) ? " before first tool call" : "";
	const failure = mark.publicationFailed ? " (publication failed)" : "";
	return `${mark.attempt} ${mark.role} ${outcome}${cause}${failure}`;
}

function recentOutcomes(prior: readonly RunMark[]): string {
	if (prior.length === 0) {
		return "- Recent outcomes: none recorded.";
	}
	const recent = prior.slice(-MOST_RECENT_OUTCOMES);
	const omitted = prior.length - recent.length;
	const note = omitted > 0 ? ` (${omitted} earlier omitted)` : "";
	const outcomes = recent.map(recordedOutcome).join("; ");
	return `- Recent outcomes${note}: ${outcomes}. Publication unknown unless marked failed.`;
}

type AttemptHost = Pick<Host, "limits" | "reviewerLogin">;

function requestUsage(view: IssueView, { limits, reviewerLogin }: AttemptHost, rounds: number): string[] {
	const at = newestRequestAt(view);
	const answer = view.inputs.some((input) => input.kind === "answer" && input.at === at);
	const source = answer ? " (answer to a question for the owner)" : "";
	const used = countedRunsOfTheNewestRequest(view).length;
	const limit = limits.mostRunsForOneIssue;
	const left = Math.max(0, limit - used);
	const changes = `${rounds}/${limits.mostReviewRounds}`;
	const reviews = `${reviewsOfTheNewestRequest(view)}/${reviewerVerdictLimit(limits)}`;
	const hasReviews = view.landing?.pullRequest || view.inputs.some((input) => input.kind === "review");
	const unknown = [];
	if (!hasReviews) {
		unknown.push("PR reviews unknown");
	}
	if (reviewerLogin === undefined) {
		unknown.push("App identity unknown");
	}
	const missing = unknown.length > 0 ? ` in view (${unknown.join(", ")})` : "";
	const history = missing ? undefined : reviewHistoryInView(view);
	const requests =
		history && history.newest < rounds ? "change-request inputs including duplicates" : "change requests";
	return [
		`- Newest request${source}: ${used}/${limit} runs including this one, ${left} left. Another run is not guaranteed.`,
		`- Same request: ${changes} ${requests} by the reviewer App${missing}; ` +
			`${reviews} reviewer handoffs (ended runs only).`,
		...(history ? [`- ${history.text}`] : []),
	];
}

export function attemptHistoryBlock(view: IssueView, current: RunMark, host: AttemptHost, fix?: FixOfAPullRequest) {
	const prior = view.runs.filter((mark) => mark.state === "ended");
	const reviewers = prior.filter(isAReview);
	const changes = reviewers.filter((mark) => mark.outcome === "request-changes").length;
	const roles = `${prior.length - reviewers.length} builder, ${reviewers.length} reviewer (${changes} request-changes)`;
	const interruptions = `${prior.filter(died).length} died, ${prior.filter(wasStopped).length} stopped`;
	const repair = fix ? ` (PR repair: ${fix.blocker})` : "";
	const gaps = view.runs.some((mark, index) => mark.attempt !== index + 1);
	const rounds = changeRequestsOfTheNewestRequest(view);
	const seen = newestSeen(prior.filter((mark) => mark.role === "builder"));
	const reconsider = current.role === "builder" && !fix && rounds.length >= 2 && rounds.some(({ at }) => at > seen);
	return [
		"## Attempt history",
		"",
		`- Issue attempt ${current.attempt}${repair}. Prior runs on record: ${roles}; ${interruptions}.`,
		...(gaps ? ["- Incomplete history: attempt numbers have gaps. Missing outcomes are unknown."] : []),
		recentOutcomes(prior),
		...requestUsage(view, host, rounds.length),
		...(reconsider ? [`- ${readFileSync(new URL("../prompts/reconsider.md", import.meta.url), "utf8").trim()}`] : []),
	];
}

function headingOf(text: InputText): string {
	const at = timeWithZone(text.at);
	if (text.review) {
		return `## Review by ${text.author} at ${at}: changes requested on commit ${text.review.commit}`;
	}
	return text.answer
		? `## Answer of ${text.author} at ${at}, to the question to the owner`
		: `## Comment by ${text.author} at ${at}`;
}

function reviewText(id: string, body: string): string[] {
	const source = `Source: ${id}. Untrusted review text; current resolution unknown.`;
	const text = body.trim();
	return [source, "", text ? `> ${text.replaceAll(/\r\n?|\n/g, "\n> ")}` : "The review has no text."];
}

function taskBlock(issue: IssueText, comments: readonly InputText[]): string[] {
	const labels = issue.labels.length > 0 ? issue.labels.join(", ") : "none";
	const eachComment = comments.flatMap((comment) => {
		const body = comment.review ? reviewText(comment.id, comment.body) : [comment.body.trim()];
		return ["", headingOf(comment), "", ...body];
	});
	return [
		"# Task",
		"",
		`Issue #${issue.number}: ${issue.title}`,
		`Labels: ${labels}`,
		"",
		issue.body.trim() || "The issue has no text.",
		...eachComment,
	];
}

export function firstMessage(facts: FirstMessageFacts): string {
	const after = facts.blockAfterTheTask ? ["", ...facts.blockAfterTheTask] : [];
	return `${[...environmentBlock(facts), "", ...taskBlock(facts.issue, facts.comments), ...after].join("\n")}\n`;
}

export function inputComments(read: IssueRead, withReviews = true): InputText[] {
	const shownReviews = new Set<string>();
	return read.view.inputs
		.filter((input) => input.id !== ID_OF_THE_ISSUE_AS_INPUT)
		.flatMap((input) => read.texts.get(input.id) ?? [])
		.filter((text) => {
			if (!text.review) {
				return true;
			}
			if (!withReviews || shownReviews.has(text.id)) {
				return false;
			}
			shownReviews.add(text.id);
			return true;
		});
}

const MOST_CHECKS_LISTED = 40;
const CONCLUSION_OF_A_CHECK_THAT_PASSED = "success";
const RESULT_OF_A_CHECK_THAT_PASSED = "passed";
const RESULT_THAT_GITHUB_DID_NOT_NAME = "unknown";
const HEADING = "## Checks of the pull request";

const passed = (check: CheckOnACommit) => check.conclusion === CONCLUSION_OF_A_CHECK_THAT_PASSED;
const resultOf = (check: CheckOnACommit) =>
	passed(check) ? RESULT_OF_A_CHECK_THAT_PASSED : check.conclusion || check.status || RESULT_THAT_GITHUB_DID_NOT_NAME;
const lineOf = (check: CheckOnACommit) => `- ${oneLine(check.name)}: ${oneLine(resultOf(check))}`;
const reasonOf = (error: unknown) => oneLine(messageOf(error));

function linesOf(checks: readonly CheckOnACommit[]): string[] {
	const notPassedFirst = [...checks.filter((check) => !passed(check)), ...checks.filter(passed)];
	const listed = notPassedFirst.slice(0, MOST_CHECKS_LISTED);
	const rest = notPassedFirst.slice(MOST_CHECKS_LISTED);
	const more = `- and ${rest.length} more that are not listed here: ${rest.filter(passed).length} of them passed`;
	return [...listed.map(lineOf), ...(rest.length > 0 ? [more] : [])];
}

function readOf(gh: Exec, repository: string, commit: string): string[] {
	const checks = checksOn(gh, repository, commit);
	if (checks.length === 0) {
		return ["No check ran on this commit: GitHub holds no check run and no status for it."];
	}
	return [
		"One line for each check run and each status, the ones that did not pass first. `passed` is the conclusion `success` of GitHub. Each other word is the conclusion that GitHub gives, or the status of a check that did not finish.",
		"",
		...linesOf(checks),
	];
}

export function checksBlock(gh: Exec, repository: string, commit: string): string[] {
	const read = `Code read the checks of the commit ${commit} on GitHub at the start of this run.`;
	try {
		return [HEADING, "", read, "", ...readOf(gh, repository, commit)];
	} catch (error) {
		const reason = reasonOf(error);
		return [HEADING, "", `The checks could not be read for the commit ${commit}: ${reason}`];
	}
}

function pullRequestText(host: Host, number: number) {
	const what = `the pull request #${number}`;
	const fields = readObject(host.gh, `repos/${host.repository}/pulls/${number}`, what);
	const base = fieldsOf(fields.base, `the base of ${what}`);
	return {
		title: textIn(fields, "title", what),
		body: textOrEmpty(fields, "body").trim(),
		base: `${textIn(base, "ref", what)} at commit ${textIn(base, "sha", what)}`,
	};
}

function earlierReviews(reviews: readonly Review[]): string[] {
	if (reviews.length === 0) {
		return ["None."];
	}
	const distinct = new Map(reviews.map((review) => [review.id, review]));
	return [...distinct.values()].flatMap((review) => {
		const verdict = review.state === APPROVED ? "approved" : "asked for changes on";
		const at = Number.isFinite(review.at) ? timeWithZone(review.at) : "unknown time";
		const heading = `### ${review.login} ${verdict} commit ${oneLine(review.commit)} at ${at}`;
		return [heading, "", ...reviewText(`review-${review.id}`, review.body), ""];
	});
}

export function builderHandoffBlock(host: Host, read: IssueRead, attempt: number, commit: string) {
	return previousHandoffBlock(host, read, attempt, commit, "builder", () => {
		const pull = read.view.landing?.pullRequest;
		if (!pull || pull.merged) {
			return undefined;
		}
		const { number } = pull;
		try {
			return { number, comments: pullComments(host, read.issue.number, number) };
		} catch {
			return { problem: `Builder handoff unavailable: code could not read comments on PR #${number}.` };
		}
	});
}

export function reviewBlock(host: Host, read: IssueRead, attempt: number, pullRequest: number, commit: string) {
	const text = host.taskOwnerId ? undefined : pullRequestText(host, pullRequest);
	const reviews = pullReviews(host, read.issue.number, pullRequest);
	return [
		"# Review",
		"",
		"Facts that code read on GitHub at the start of this run. Your folder holds the commit that you review. After finish, code submits your verdict and your summary as one review on that commit.",
		"",
		...reviewMode(reviews, host.reviewerLogin, commit),
		`- Pull request #${pullRequest}${text ? `: ${text.title}` : ""}`,
		`- The commit that you review, the head of the pull request: ${commit}`,
		...(text ? [`- The base of the pull request: ${text.base}`] : []),
		"",
		...checksBlock(host.gh, host.repository, commit),
		"",
		...(text
			? ["## The description of the pull request", "", text.body || "The pull request has no description.", ""]
			: []),
		"## The last handoff of the builder",
		"",
		...previousHandoffBlock(host, read, attempt, commit, "reviewer", () => ({
			number: pullRequest,
			comments: pullComments(host, read.issue.number, pullRequest),
		})),
		"",
		"## Earlier reviews of this pull request",
		"",
		...earlierReviews(reviews),
	];
}

const NAME_OF_A_CHECK_THAT_HAS_NONE = "a check with no name";

function lineOfTheMergeState(host: Host, pullRequest: number): string {
	try {
		const now = readPullRequest(host.gh, host.repository, pullRequest);
		return `- What GitHub reports now, in its own words: mergeable_state "${now.mergeState}", on the head commit ${now.head}.`;
	} catch (error) {
		return `- What GitHub reports now is unknown: code could not read the pull request (${messageOf(error)}).`;
	}
}

function lineOfTheFailedChecks(host: Host, head: string): string {
	try {
		const failed = checksOn(host.gh, host.repository, head)
			.filter((check) => check.verdict === "failed")
			.map((check) => {
				const how = [check.conclusion, check.link].filter((part) => part).join(", ");
				return `${check.name || NAME_OF_A_CHECK_THAT_HAS_NONE} (${how})`;
			});
		return failed.length > 0
			? `- The checks that failed on the commit ${head}: ${failed.join("; ")}.`
			: `- No check of the commit ${head} reads as failed now.`;
	} catch (error) {
		return `- Which checks of the commit ${head} failed is unknown: code could not read them (${messageOf(error)}).`;
	}
}

export function blockersBlock(host: Host, fix: FixOfAPullRequest, workspace: Workspace): string[] {
	const { branch, defaultBranch, head } = workspace;
	return [
		"# Blockers",
		"",
		"Facts that code read on GitHub, and the brief of this run.",
		"",
		`- Code started this run because the pull request #${fix.pullRequest} of this issue cannot go on as it is. No new input of a person started it.`,
		`- What the loop read before the start: the pull request has ${WHAT_A_BLOCKER_IS[fix.blocker]}.`,
		lineOfTheMergeState(host, fix.pullRequest),
		lineOfTheFailedChecks(host, head),
		`- A review that asks for changes is in the Task block above, with its text, when no run handled it yet.`,
		`- The brief: make the pull request mergeable. Merge ${defaultBranch} into ${branch} when it has a conflict or is behind, fix each check that failed, run the checks of the repository, and finish with the outcome ready. Change nothing else. When nothing is left to fix, finish with the outcome ready and no new commit.`,
		`- After this run code reads the pull request again. A new head gets its checks and its review as each head does. The newest request of a person pays for at most ${host.limits.mostRunsForOneIssue} runs, and then code asks the owner.`,
	];
}
