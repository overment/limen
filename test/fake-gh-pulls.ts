import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Answer, Call } from "../host/exec.ts";
import {
	type Api,
	authorOf,
	branchHead,
	type FakeGitHub,
	type FakePullRequest,
	type FakeUser,
	failed,
	fieldOf,
	ok,
	okText,
	secondsOnly,
} from "./fake-gh.ts";
import { closeIssue } from "./fake-gh-issues.ts";

export type FakeReview = {
	readonly id: number;
	readonly user: FakeUser;
	readonly state: string;
	readonly commit_id: string;
	readonly submitted_at: string;
	readonly body: string;
};
export type FakeAnnotation = {
	readonly path: string;
	readonly start_line: number;
	readonly annotation_level: "notice" | "warning" | "failure";
	readonly message: string;
	readonly title?: string;
};
export type FakeCheck = {
	readonly id?: number;
	readonly annotations?: readonly FakeAnnotation[];
	readonly status: string;
	readonly conclusion: string | null;
	readonly name?: string;
	readonly check_suite?: { readonly id: number };
	readonly output?: { readonly title: string | null; readonly summary: string | null };
	readonly html_url?: string;
};

const LINE_THAT_CLOSES_AN_ISSUE = /^Closes #(\d+)(?![\d])/m;
const HEAD_MOVED = "Head branch was modified. Review and try the merge again.";
const NOT_MERGEABLE = "Pull Request is not mergeable";
const SECOND_MS = 1000;

export const headOf = (pull: FakePullRequest, bare: string) =>
	pull.mergedHead ?? pull.reportedHead ?? branchHead(bare, pull.head) ?? "";

export const verified = {
	branch: "main",
	base: "b".repeat(40),
	tree: "c".repeat(40),
	confirm: () => undefined,
	mergedAt: () => undefined,
};

const previewOf = (pull: FakePullRequest) => String(pull.number).padStart(40, "a");
const baseOf = (pull: FakePullRequest, bare: string) => pull.reportedBase ?? branchHead(bare, pull.base);

function pullJsonOf(github: FakeGitHub, pull: FakePullRequest, bare: string) {
	const computed = pull.mergeableState !== "unknown";
	return {
		number: pull.number,
		state: pull.state,
		merged: pull.mergedHead !== undefined,
		draft: pull.draft === true,
		mergeable: computed ? pull.mergeableState !== "dirty" : null,
		mergeable_state: pull.mergeableState,
		...(github.previewTree && { merge_commit_sha: previewOf(pull), commits: pull.commitCount ?? 1 }),
		head: { ref: pull.head, sha: headOf(pull, bare), repo: { full_name: github.repository } },
		base: {
			ref: pull.base,
			sha: baseOf(pull, bare) ?? "",
			repo: { full_name: github.repository, default_branch: github.defaultBranch ?? "main" },
		},
		user: { login: pull.author, type: pull.author.endsWith("[bot]") ? "Bot" : "User" },
		labels: pull.labels.map((name) => ({ name })),
		updated_at: pull.updated_at,
		body: pull.body,
		title: pull.title,
	};
}

const slurped = (call: Call, items: unknown[]) => ok(call.argv.includes("--slurp") ? [items] : items);

function merge(api: Api, pull: FakePullRequest, bare: string): Answer {
	const { call, github } = api;
	if (pull.state !== "open" || pull.draft || pull.mergeableState !== "clean") {
		return failed(NOT_MERGEABLE, 405);
	}
	const head = headOf(pull, bare);
	if (fieldOf(call.argv, "sha", call.stdin) !== head) {
		return failed(HEAD_MOVED, 409);
	}
	github.mergeIntoBase(pull);
	Object.assign(pull, {
		state: "closed",
		mergedHead: head,
		mergedWith: fieldOf(call.argv, "merge_method", call.stdin),
	});
	pull.updated_at = secondsOnly(github.now());
	const [, issue] = LINE_THAT_CLOSES_AN_ISSUE.exec(pull.body) ?? [];
	if (issue && github.issues.get(Number(issue))?.state === "open") {
		closeIssue(github, Number(issue), "completed", call);
	}
	return ok({ sha: pull.mergeCommit ?? `merge-of-${head}`, merged: true, message: "Pull Request successfully merged" });
}

const STATE_OF_AN_EVENT: Readonly<Record<string, string>> = {
	APPROVE: "APPROVED",
	REQUEST_CHANGES: "CHANGES_REQUESTED",
	COMMENT: "COMMENTED",
};

function submitReview({ call, github }: Api, pull: FakePullRequest): Answer {
	const user = authorOf(call, github);
	const state = STATE_OF_AN_EVENT[fieldOf(call.argv, "event", call.stdin) ?? ""];
	const commit = fieldOf(call.argv, "commit_id", call.stdin);
	if (!state || !commit) {
		return failed("Validation Failed: event and commit_id are needed", 422);
	}
	if (user.login === pull.author && state !== "COMMENTED") {
		return failed("Unprocessable Entity: Can not approve your own pull request", 422);
	}
	const at = secondsOnly(Math.max(github.now(), Date.parse(pull.updated_at) + SECOND_MS));
	const id = nextReviewId(github);
	pull.reviews.push({
		id,
		user,
		state,
		commit_id: commit,
		submitted_at: at,
		body: fieldOf(call.argv, "body", call.stdin) ?? "",
	});
	pull.updated_at = at;
	return ok({ id, state, commit_id: commit });
}

function onePullRequest(api: Api, number: number, rest: string, bare: string): Answer | undefined {
	const { method, call, github } = api;
	const pull = github.pullRequests.find((candidate) => candidate.number === number);
	if (!pull) {
		return failed("Not Found", 404);
	}
	if (method === "PUT" && rest === "/update-branch") {
		if (fieldOf(call.argv, "expected_head_sha", call.stdin) !== headOf(pull, bare)) {
			return failed(HEAD_MOVED, 422);
		}
		return pull.state === "open" && pull.mergeableState === "behind"
			? ok({ message: "Accepted" })
			: failed(NOT_MERGEABLE, 422);
	}
	if (method === "PUT" && rest === "/merge") {
		return merge(api, pull, bare);
	}
	if (method === "POST" && rest === "/reviews") {
		return submitReview(api, pull);
	}
	if (method !== "GET") {
		return undefined;
	}
	if (rest === "") {
		const answer = ok(pullJsonOf(github, pull, bare));
		if (pull.mergeableState === "unknown") {
			pull.mergeableState = pull.computesTo;
		}
		return answer;
	}
	if (rest.startsWith("/reviews")) {
		return slurped(call, pull.reviews);
	}
	return rest.startsWith("/files")
		? slurped(
				call,
				pull.files.map((file) => (typeof file === "string" ? { filename: file, previous_filename: null } : file)),
			)
		: undefined;
}

function annotationsOfACheck({ method, path, github }: Api): Answer | undefined {
	const [, id] =
		new RegExp(`^repos/${github.repository}/check-runs/(\\d+)/annotations\\?per_page=50$`).exec(path) ?? [];
	if (method !== "GET" || id === undefined) {
		return undefined;
	}
	const check = [...github.checks.values()].flat().find((candidate) => candidate.id === Number(id));
	return check ? ok(check.annotations ?? []) : failed("Not Found", 404);
}

function contentsAndCommits({ method, path, call, github }: Api): Answer | undefined {
	const prefix = `repos/${github.repository}`;
	const [, file] = new RegExp(`^${prefix}/contents/(.+)$`).exec(path) ?? [];
	if (file !== undefined && method === "GET") {
		const text = github.repositoryFiles.get(file);
		const inTheFolder = [...github.repositoryFiles.keys()].filter((path) => path.startsWith(`${file}/`));
		if (text === undefined && inTheFolder.length > 0) {
			return ok(inTheFolder.map((path) => ({ type: "file", path })));
		}
		return text === undefined
			? failed("Not Found", 404)
			: ok({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
	}
	const [, sha, part] = new RegExp(`^${prefix}/commits/([^/]+)/(check-runs|status)`).exec(path) ?? [];
	const checks = github.checks.get(sha ?? "") ?? [];
	if (part === "check-runs") {
		const runs = checks.map(({ annotations, ...run }) => run);
		const page = { total_count: runs.length, check_runs: runs };
		return ok(call.argv.includes("--slurp") ? [page] : page);
	}
	const status = github.combinedStatuses.get(sha ?? "") ?? { state: "pending", statuses: [] };
	return part === "status" ? ok(status) : undefined;
}

function deleteBranch({ method, path, github }: Api, bare: string): Answer | undefined {
	const [, branch] = new RegExp(`^repos/${github.repository}/git/refs/heads/(.+)$`).exec(path) ?? [];
	if (method !== "DELETE" || branch === undefined) {
		return undefined;
	}
	const loose = join(bare, "refs", "heads", branch);
	if (!existsSync(loose)) {
		return failed("Reference does not exist", 422);
	}
	rmSync(loose);
	github.deletedBranches.push(branch);
	return okText();
}

export function pullApi(api: Api, bare: string): Answer | undefined {
	const { method, path, call, github } = api;
	if (github.previewTree && method === "GET" && path.startsWith(`repos/${github.repository}/git/commits/`)) {
		const pull = github.pullRequests.find((member) => previewOf(member) === path.split("/").at(-1));
		if (pull) {
			const parents = [{ sha: baseOf(pull, bare) }, { sha: headOf(pull, bare) }];
			return ok({ sha: previewOf(pull), parents, tree: { sha: github.previewTree(pull) } });
		}
	}
	const ref = `repos/${github.repository}/git/ref/heads/`;
	if (method === "GET" && path.startsWith(ref)) {
		const branch = path.slice(ref.length);
		const sha = branchHead(bare, branch);
		return sha ? ok({ ref: `refs/heads/${branch}`, object: { type: "commit", sha } }) : failed("Not Found", 404);
	}
	const prefix = `repos/${github.repository}/pulls`;
	if (method === "GET" && path.startsWith(`${prefix}?`)) {
		const params = new URLSearchParams(path.split("?")[1]);
		const head = params.get("head");
		const state = params.get("state") ?? "open";
		const owner = github.repository.split("/")[0];
		const pulls = github.pullRequests.filter(
			(pull) => (state === "all" || pull.state === state) && (!head || head === `${owner}:${pull.head}`),
		);
		return slurped(
			call,
			pulls.map((pull) => pullJsonOf(github, pull, bare)),
		);
	}
	const [, number, rest = ""] = new RegExp(`^${prefix}/(\\d+)(/.*)?$`).exec(path) ?? [];
	if (number !== undefined) {
		return onePullRequest(api, Number(number), rest, bare);
	}
	return annotationsOfACheck(api) ?? contentsAndCommits(api) ?? deleteBranch(api, bare);
}

type ReviewGiven = Omit<FakeReview, "submitted_at" | "id" | "body"> & { readonly body?: string };

const nextReviewId = (github: FakeGitHub) =>
	1 + Math.max(0, ...github.pullRequests.flatMap((pull) => pull.reviews.map((review) => review.id)));

export function reviewOn(github: FakeGitHub, number: number, review: ReviewGiven): void {
	const pull = github.pullRequests.find((candidate) => candidate.number === number);
	if (pull) {
		const now = secondsOnly(Math.max(github.now(), Date.parse(pull.updated_at) + SECOND_MS));
		pull.reviews.push({ body: "", ...review, id: nextReviewId(github), submitted_at: now });
		pull.updated_at = now;
	}
}
