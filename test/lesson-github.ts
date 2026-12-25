import assert from "node:assert/strict";
import { readHandoff } from "../github/handoff.ts";
import { actionOf, planPublication } from "../github/publication.ts";
import { loadTemplates } from "../github/templates.ts";
import type { Exec } from "../host/exec.ts";
import { failed, ok } from "./fake-gh.ts";

export const REPOSITORY = "octo/ferry";
export const WRITER = "limen-builder-worlds[bot]";
const REVIEWER = "limen-reviewer-worlds[bot]";
const A_TIME = "2026-01-02T03:04:05Z";
const templates = loadTemplates();

type PublishedRun = {
	readonly issue: number;
	readonly base: string;
	readonly head: string;
	readonly proposal?: unknown;
	readonly role?: "builder" | "reviewer";
	readonly attempt?: number;
	readonly pullRequest?: number | null;
	readonly outcome?: string;
	readonly summary?: string;
	readonly maintenance?: boolean;
};
type Task = { readonly number: number; readonly body: string; readonly state?: string; readonly login?: string };
type PullChange = { readonly state: "open" | "closed"; readonly merged?: string };

export const pullRequestOf = (issue: number) => issue + 100;

function documentsOf({ issue, base, head, proposal, ...published }: PublishedRun) {
	const role = published.role ?? "builder";
	const outcome = published.outcome ?? (role === "reviewer" ? "approve" : "ready");
	const said = role === "reviewer" ? { outcome: "ready", verdict: outcome } : { outcome };
	const run = `ferry-${issue}-${role}-${published.attempt ?? 1}`;
	const summary = published.summary ?? "Done.";
	const handoff = readHandoff(JSON.stringify({ role, ...said, summary, proposal }));
	const pullRequest = published.pullRequest === null ? undefined : (published.pullRequest ?? pullRequestOf(issue));
	const steps = planPublication(templates, handoff, {
		repository: REPOSITORY,
		origin: { run, role, machine: "studio", sandbox: "fake", model: "fake" },
		mark: { run, role, machine: "studio", state: "ended", outcome, sawUpTo: 1, lastSeen: 2, endedAt: 3 },
		issue: { number: issue, title: `Task ${issue}` },
		code: { repository: REPOSITORY, head: `run/${issue}`, base: "main" },
		baseCommit: base,
		commit: head,
		knowledgeMaintenance: published.maintenance === true,
		...(pullRequest === undefined ? {} : { openPullRequest: pullRequest }),
		...(role === "reviewer" && pullRequest ? { review: { pullRequest, commit: head } } : {}),
	}).map((step) => actionOf(step, pullRequest));
	const end = steps.at(-1);
	assert.ok(end?.kind === "comment");
	return { run, end: end.body, review: steps.find((step) => step.kind === "review") };
}

export function lessonGitHub() {
	const comments: { readonly id: number; readonly body: string; readonly [field: string]: unknown }[] = [];
	const tasks: object[] = [];
	const pulls = new Map<number, object[]>();
	const ofAFork = { number: 1, state: "open", merged_at: null, head: { repo: { full_name: "stranger/ferry" } } };
	const reviews = new Map<number, object[]>();
	const answers = new Map<string, unknown>();
	const calls: string[] = [];
	const commentOn = (issue: number, body: string, login = WRITER) => {
		const id = comments.length + 1;
		const created_at = new Date(id * 1000).toISOString();
		const issue_url = `https://api.github.com/repos/${REPOSITORY}/issues/${issue}`;
		comments.push({ id, issue_url, body, created_at, user: { login, type: login === WRITER ? "Bot" : "User" } });
		return id;
	};
	const pull = (issue: number, { state, merged }: PullChange, number = pullRequestOf(issue)) => {
		const landed = { merged_at: merged ? A_TIME : null, merge_commit_sha: merged ?? null };
		const row = { number, state, ...landed, head: { repo: { full_name: REPOSITORY } } };
		pulls.set(issue, [...(pulls.get(issue) ?? []), row]);
	};
	const publish = (published: PublishedRun) => {
		const { run, end, review } = documentsOf(published);
		commentOn(published.issue, end);
		if (review?.kind === "review") {
			const { pullRequest, commit: commit_id, body } = review;
			const state = review.event === "approve" ? "APPROVED" : "CHANGES_REQUESTED";
			const row = { id: comments.length, state, commit_id, body, submitted_at: A_TIME };
			reviews.set(pullRequest, [
				...(reviews.get(pullRequest) ?? []),
				{ ...row, user: { login: REVIEWER, type: "Bot" } },
			]);
		}
		return run;
	};
	const addTask = ({ number, body, state = "open", login = WRITER }: Task) => {
		const labels = [{ name: "Knowledge-Maintenance" }];
		tasks.push({ number, title: `Guides ${number}`, body, state, labels, user: { login, type: "User" } });
	};
	const answerOf = (path: string): unknown => {
		const [, ofBranch] = /^repos\/octo\/ferry\/pulls\?state=all&per_page=100&head=octo:run\/(\d+)$/.exec(path) ?? [];
		const [, reviewed] = /^repos\/octo\/ferry\/pulls\/(\d+)\/reviews\?per_page=100$/.exec(path) ?? [];
		if (path.startsWith("repos/octo/ferry/issues/comments?per_page=100")) {
			return [comments];
		}
		if (path === "repos/octo/ferry/issues?labels=knowledge-maintenance&state=all&per_page=100") {
			return [tasks];
		}
		if (ofBranch) {
			return [[ofAFork, ...(pulls.get(Number(ofBranch)) ?? [])]];
		}
		return reviewed ? [reviews.get(Number(reviewed)) ?? []] : answers.get(path);
	};
	const gh: Exec = ({ argv }) => {
		calls.push(argv.join(" "));
		const answer = answerOf(argv.at(-1) ?? "");
		return answer === undefined ? failed(`no answer for ${argv.join(" ")}`, 404) : ok(answer);
	};
	const bodyOf = (comment: number) => comments[comment - 1]?.body ?? assert.fail(`no comment ${comment}`);
	const issueIs = (issue: number, state: "open" | "closed") =>
		answers.set(`repos/${REPOSITORY}/issues/${issue}`, { state });
	return { gh, calls, answers, answerOf, commentOn, bodyOf, issueIs, pull, publish, addTask };
}
