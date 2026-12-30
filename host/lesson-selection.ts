import {
	type ChangeOfAReport,
	changeAmong,
	isAnOpenTask,
	type PullOfATask,
	pullsOfATask,
	reviewOfAReport,
} from "../github/change-of-a-report.ts";
import { type CommentOfAnIssue, readCommentsOfEveryIssue } from "../github/comments.ts";
import { answeredIn, type GuideTask, readGuideTasks } from "../github/guide-tasks.ts";
import { sameName } from "../github/names.ts";
import { type RunReport, reportsIn } from "../github/published-lessons.ts";
import { messageOf } from "./error-facts.ts";
import type { Exec } from "./exec.ts";

type LandedOrOver = Extract<ChangeOfAReport, { state: "merged" | "not-merged" | "no-pull-request" }>;
type ReviewText = { readonly text: string; readonly cut?: true };
export type ChosenReport = RunReport & { readonly change: LandedOrOver; readonly review?: ReviewText };
type Waiting = { readonly run: string; readonly issue: number; readonly why: string };
export type LeftOut = {
	readonly fromGuideTasks: readonly string[];
	readonly answered: readonly string[];
	readonly inOpenTasks: readonly { readonly run: string; readonly task: number }[];
	readonly waiting: readonly Waiting[];
	readonly unreadable: readonly { readonly issue: number; readonly comment: number }[];
	readonly forTheNextPass: readonly string[];
};
export type LessonSelection = {
	readonly repository: string;
	readonly chosen: readonly ChosenReport[];
	readonly left: LeftOut;
	readonly openTasks: readonly GuideTask[];
	readonly readBefore: readonly string[];
};
type Source = {
	readonly gh: Exec;
	readonly repository: string;
	readonly markAuthor: string;
	readonly since?: string;
	readonly newestFirst?: boolean;
};

const MOST_REPORTS_IN_ONE_PASS = 40;
const MOST_BYTES_OF_A_REVIEW = 4096;
const CUT_LETTER_AT_THE_END = /\uFFFD+$/;

function boundedReview(text: string): ReviewText {
	const bytes = Buffer.from(text);
	return bytes.length <= MOST_BYTES_OF_A_REVIEW
		? { text }
		: {
				text: bytes.subarray(0, MOST_BYTES_OF_A_REVIEW).toString("utf8").replace(CUT_LETTER_AT_THE_END, ""),
				cut: true,
			};
}

type Pulls = readonly PullOfATask[];

function pullsReadOncePerTask({ gh, repository }: Source): (issue: number) => Pulls {
	const known = new Map<number, Pulls>();
	return (issue) => {
		const pulls = known.get(issue) ?? pullsOfATask(gh, repository, issue);
		known.set(issue, pulls);
		return pulls;
	};
}

function changeOf(source: Source, pulls: Pulls, report: RunReport): ChangeOfAReport {
	const change = changeAmong(pulls, report.pullRequest);
	return change.state === "no-pull-request" && isAnOpenTask(source.gh, source.repository, report.issue)
		? { state: "task-is-open" }
		: change;
}

function whyItWaits(change: Exclude<ChangeOfAReport, LandedOrOver>): string {
	switch (change.state) {
		case "open":
			return `pull request #${change.pullRequest} is open`;
		case "task-is-open":
			return "its task is open and has no pull request";
		case "unknown":
			return change.why;
	}
}

function chosenOrWaiting(
	source: Source,
	pullsOf: (issue: number) => Pulls,
	report: RunReport,
): ChosenReport | { readonly why: string } {
	const { gh, repository, markAuthor } = source;
	try {
		const pulls = pullsOf(report.issue);
		const change = changeOf(source, pulls, report);
		if (change.state === "open" || change.state === "task-is-open" || change.state === "unknown") {
			return { why: whyItWaits(change) };
		}
		const review = report.requestedChanges ? reviewOfAReport(gh, repository, pulls, report, markAuthor) : undefined;
		if (!review) {
			return report.lesson ? { ...report, change } : { why: "GitHub shows no review of this run" };
		}
		return { ...report, head: report.head ?? review.commit, change, review: boundedReview(review.text) };
	} catch (error) {
		return { why: `the read of GitHub failed: ${messageOf(error)}` };
	}
}

function answersOnGitHub(tasks: readonly GuideTask[], comments: readonly CommentOfAnIssue[], source: Source) {
	const inComments = comments
		.filter(({ login }) => sameName(login, source.markAuthor))
		.flatMap(({ body }) => answeredIn(body, source.repository) ?? []);
	const closed = tasks.filter(({ open }) => !open).flatMap(({ answered }) => answered ?? []);
	const answered = [...inComments, ...closed];
	return { runs: new Set(answered.flatMap(({ runs }) => runs)), readAt: answered.map(({ readAt }) => readAt) };
}

export function selectLessons(source: Source): LessonSelection {
	const { gh, repository, markAuthor, since, newestFirst } = source;
	const comments = readCommentsOfEveryIssue(gh, repository, since);
	const tasks = readGuideTasks(gh, repository, markAuthor);
	const { reports, fromGuideTasks, unreadable } = reportsIn(comments, repository, markAuthor);
	const answers = answersOnGitHub(tasks, comments, source);
	const openTasks = tasks.filter(({ open }) => open);
	const taskOf = (run: string) => openTasks.find(({ answered }) => answered?.runs.includes(run))?.number;
	const ofAGuideTask = ({ issue }: RunReport) => tasks.some(({ number }) => number === issue);

	const others = reports.filter((report) => !ofAGuideTask(report) && !answers.runs.has(report.run));
	const inOpenTasks = others.flatMap(({ run }) => {
		const task = taskOf(run);
		return task === undefined ? [] : [{ run, task }];
	});
	const pullsOf = pullsReadOncePerTask(source);
	const chosen: ChosenReport[] = [];
	const waiting: Waiting[] = [];
	const forTheNextPass: string[] = [];
	const unanswered = others.filter(({ run }) => taskOf(run) === undefined).sort((a, b) => a.at - b.at);
	for (const report of newestFirst ? unanswered.reverse() : unanswered) {
		if (chosen.length === MOST_REPORTS_IN_ONE_PASS) {
			forTheNextPass.push(report.run);
			continue;
		}
		const read = chosenOrWaiting(source, pullsOf, report);
		if ("why" in read) {
			waiting.push({ run: report.run, issue: report.issue, why: read.why });
		} else {
			chosen.push(read);
		}
	}
	const left = {
		fromGuideTasks: [...fromGuideTasks, ...reports.filter(ofAGuideTask).map(({ run }) => run)],
		answered: reports.filter(({ run }) => answers.runs.has(run)).map(({ run }) => run),
		inOpenTasks,
		waiting,
		unreadable,
		forTheNextPass,
	};
	const readBefore = [...answers.readAt, ...openTasks.flatMap(({ answered }) => answered?.readAt ?? [])];
	return { repository, chosen, left, openTasks, readBefore };
}
