import { fieldsOf, listOf, textIn } from "../github/api-json.ts";
import type { Answer, Call } from "../host/exec.ts";
import {
	type Api,
	authorOf,
	type FakeGitHub,
	type FakeIssue,
	failed,
	nextNumberOfAnIssueOrAPullRequest,
	OWNER,
	ok,
	okText,
	secondsOnly,
	valueAfter,
} from "./fake-gh.ts";

const REASONS_OF_GH_ISSUE_CLOSE: Readonly<Record<string, string>> = {
	completed: "completed",
	"not planned": "not_planned",
};

const slurped = (call: Call, items: unknown[]) => ok(call.argv.includes("--slurp") ? [items] : items);

function summaryOfTheSubIssuesThatGitHubSends(github: FakeGitHub, issue: FakeIssue) {
	const subIssues = [...github.issues.values()].filter((other) => other.parent === issue.number);
	const completed = subIssues.filter((other) => other.state === "closed").length;
	const percent = subIssues.length === 0 ? 0 : Math.floor((completed * 100) / subIssues.length);
	return { total: subIssues.length, completed, percent_completed: percent };
}

const issueUrl = (github: FakeGitHub, number: number) =>
	`https://api.github.com/repos/${github.repository}/issues/${number}`;

export function issueJsonOf(github: FakeGitHub, issue: FakeIssue) {
	const { parent, events, blockedBy, hiddenLinks, closingCommit, ...fields } = issue;
	return {
		...fields,
		labels: issue.labels.map((name) => ({ name })),
		comments: github.comments.filter((comment) => comment.issue === issue.number).length,
		sub_issues_summary: summaryOfTheSubIssuesThatGitHubSends(github, issue),
		...(parent === undefined ? {} : { parent_issue_url: issueUrl(github, parent) }),
	};
}

export function eventsApi({ method, path, call, github }: Api): Answer | undefined {
	const [, ofEvents] = new RegExp(`^repos/${github.repository}/issues/(\\d+)/events(\\?.*)?$`).exec(path) ?? [];
	const withEvents = method === "GET" ? github.issues.get(Number(ofEvents)) : undefined;
	return withEvents && slurped(call, withEvents.events);
}

const NEW_ISSUE_IN_A_FAKE = "a new issue of the fake GitHub";

function newIssue({ call, github }: Api): Answer {
	const fields = fieldsOf(JSON.parse(call.stdin ?? "{}"), NEW_ISSUE_IN_A_FAKE);
	const issue = github.addIssue({
		number: nextNumberOfAnIssueOrAPullRequest(github),
		title: textIn(fields, "title", NEW_ISSUE_IN_A_FAKE),
		body: textIn(fields, "body", NEW_ISSUE_IN_A_FAKE),
		labels: listOf(fields.labels, NEW_ISSUE_IN_A_FAKE).map(String),
		user: authorOf(call, github),
		created_at: secondsOnly(github.now()),
	});
	return ok(issueJsonOf(github, issue));
}

export function issuesApi(api: Api): Answer | undefined {
	const { method, path, call, github } = api;
	const prefix = `repos/${github.repository}/issues`;
	if (method === "POST" && path === prefix) {
		return newIssue(api);
	}
	const label =
		method === "GET" && path.startsWith(`${prefix}?labels=`) ? new URLSearchParams(path.split("?")[1]) : undefined;
	const named = label?.get("labels");
	return named
		? slurped(
				call,
				[...github.issues.values()]
					.filter(({ labels }) => labels.includes(named))
					.map((issue) => issueJsonOf(github, issue)),
			)
		: undefined;
}

export function closeIssue(github: FakeGitHub, number: number, reason: string, by: Call | undefined): boolean {
	const issue = github.issues.get(number);
	if (!issue) {
		return false;
	}
	const now = secondsOnly(github.now());
	issue.state = "closed";
	issue.state_reason = reason;
	issue.closed_at = now;
	issue.updated_at = now;
	issue.closed_by = by ? authorOf(by, github) : OWNER;
	return true;
}

export function closeIssueCommand(call: Call, github: FakeGitHub): Answer {
	const reason = REASONS_OF_GH_ISSUE_CLOSE[valueAfter(call.argv, "--reason") ?? "completed"];
	if (!reason) {
		return failed(`invalid argument "${valueAfter(call.argv, "--reason")}" for "-r, --reason" flag`);
	}
	if (!closeIssue(github, Number(call.argv[2]), reason, call)) {
		return failed("issue not found");
	}
	return okText(`✓ Closed issue ${github.repository}#${call.argv[2]}\n`);
}
