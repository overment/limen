import { FULL_COMMIT } from "../host/build.ts";
import type { Exec } from "../host/exec.ts";
import {
	type Fields,
	fieldsOf,
	labelNamesOf,
	loginOf,
	numberIn,
	readObject,
	readPages,
	textIn,
	textOrEmpty,
} from "./api-json.ts";
import { branchName, REVIEW_LABEL, sameName } from "./names.ts";

export type ListedPullRequest = {
	readonly number: number;
	readonly head: string;
	readonly branch: string;
	readonly fromThisRepository: boolean;
	readonly toTheDefaultBranch: boolean;
	readonly author: string;
	readonly labels: readonly string[];
	readonly change: string;
};
type PullRequestNow = {
	readonly open: boolean;
	readonly merged: boolean;
	readonly head: string;
	readonly mergeState: string;
	readonly base: string | undefined;
	readonly defaultBase?: string;
};

const PULL_REQUESTS_ON_ONE_PAGE = 100;
const FILES_ON_ONE_PAGE = 100;
const STATE_BEFORE_GITHUB_COMPUTED_IT = "unknown";

const partOf = (fields: Fields, name: string, what: string) => fieldsOf(fields[name], `the ${name} of ${what}`);

export function hasExpectedBase(base: string, defaultBranch: string, targetBranch?: string): boolean {
	if (targetBranch === undefined) {
		return base === defaultBranch;
	}
	return defaultBranch.length > 0 && !sameName(targetBranch, defaultBranch) && base === targetBranch;
}

function listedPullRequestOf(value: unknown, repository: string, targetBranch?: string) {
	const what = "a pull request of the list";
	const fields = fieldsOf(value, what);
	const head = partOf(fields, "head", what);
	const base = partOf(fields, "base", what);
	const headRepository = head.repo === null ? undefined : partOf(head, "repo", what);
	const target = partOf(base, "repo", what);
	const defaultBranch = textIn(target, "default_branch", what);
	const labels = labelNamesOf(fields);
	const sha = textIn(head, "sha", what);
	const baseBranch = textIn(base, "ref", what);
	const number = numberIn(fields, "number", what);
	const state = textIn(fields, "state", what);
	if (!Number.isSafeInteger(number) || number <= 0 || (state !== "open" && state !== "closed")) {
		throw new Error(`invalid number or state of ${what}`);
	}
	return {
		number,
		state,
		base: baseBranch,
		target: textIn(target, "full_name", what),
		head: sha,
		branch: textIn(head, "ref", what),
		fromThisRepository: headRepository !== undefined && sameName(textIn(headRepository, "full_name", what), repository),
		toTheDefaultBranch: hasExpectedBase(baseBranch, defaultBranch, targetBranch),
		author: loginOf(fields.user, `the user of ${what}`),
		labels,
		change: JSON.stringify([sha, textIn(fields, "updated_at", what), [...labels].sort()]),
	};
}

type RunOfAnIssue = { readonly issue: number; readonly writer: string };

export const isThePullRequestOfTheRun = (listed: ListedPullRequest, { issue, writer }: RunOfAnIssue) =>
	listed.branch === branchName(issue) &&
	listed.fromThisRepository &&
	listed.toTheDefaultBranch &&
	sameName(listed.author, writer);

export const conflictsWithTarget = (listed: ListedPullRequest, issue: number) =>
	listed.fromThisRepository && listed.branch === branchName(issue) && !listed.toTheDefaultBranch;

type Publication = RunOfAnIssue & {
	readonly branch: string;
	readonly base: string;
	readonly targetBranch?: string | undefined;
};

export function pullRequestsOfTheRun(gh: Exec, repository: string, run: Publication) {
	if (run.branch !== branchName(run.issue)) {
		throw new Error(`the branch does not match issue #${run.issue}`);
	}
	if (run.targetBranch !== undefined && run.targetBranch !== run.base) {
		throw new Error(`the recorded base does not match the target branch ${run.targetBranch}`);
	}
	const owner = repository.split("/")[0] ?? "";
	const path = `repos/${repository}/pulls?state=all&per_page=${PULL_REQUESTS_ON_ONE_PAGE}&head=${owner}:${run.branch}`;
	const listed = readPages(gh, path, "the pull requests of a branch").map((value) =>
		listedPullRequestOf(value, repository, run.targetBranch),
	);
	const closed = listed.filter((pull) => pull.state === "closed").map((pull) => pull.number);
	const open = listed.filter((pull) => pull.state === "open");
	if (open.length === 0) {
		return { closed };
	}
	if (run.targetBranch !== undefined) {
		const conflict = open.find((pull) => conflictsWithTarget(pull, run.issue));
		if (conflict) {
			throw new Error(`pull request #${conflict.number} does not match the non-default base ${run.targetBranch}`);
		}
	}
	const matches = open.filter(
		(pull) => isThePullRequestOfTheRun(pull, run) && sameName(pull.target, repository) && pull.base === run.base,
	);
	const [pull] = matches;
	if (!pull) {
		const numbers = open.map((each) => `#${each.number}`).join(", ");
		const base = run.targetBranch ?? "default";
		throw new Error(`pull request ${numbers} does not match the expected author, source branch or ${base} base`);
	}
	if (matches.length > 1) {
		throw new Error(`found ${matches.length} open pull requests for the run branch`);
	}
	return { closed, openPullRequest: pull.number, listedHead: pull.head };
}

export function checkDefaultBase(gh: Exec, repository: string, base: string): void {
	const fields = readObject(gh, `repos/${repository}`, repository);
	if (
		!sameName(textIn(fields, "full_name", repository), repository) ||
		textIn(fields, "default_branch", repository) !== base
	) {
		throw new Error("cannot confirm the expected repository and default branch");
	}
}

type LandingTarget = {
	readonly branch: string;
	readonly base: string;
	readonly reviewLabel: boolean;
	readonly resolution: boolean;
	readonly tree?: string;
	readonly rebase: boolean;
};

function confirmMergeTree(
	gh: Exec,
	fields: Fields,
	pull: ReturnType<typeof listedPullRequestOf>,
	landing: LandingTarget,
) {
	const sha = fields.merge_commit_sha;
	const what = `the test merge of #${pull.number}`;
	if (landing.rebase && fields.commits !== 1) {
		throw Error(`Cannot prove the resulting tree from ${what}`);
	}
	if (sha === null || sha === undefined) {
		return;
	}
	if (typeof sha !== "string" || !FULL_COMMIT.test(sha)) {
		throw Error(`Invalid commit for ${what}`);
	}
	const preview = readObject(gh, `repos/${pull.target}/git/commits/${sha}`, what);
	const parents = preview.parents;
	if (preview.sha !== sha || !Array.isArray(parents) || parents.length !== 2) {
		throw Error(`Cannot identify ${what} and its parents`);
	}
	const base = textIn(fieldsOf(parents[0], what), "sha", what);
	if (
		!FULL_COMMIT.test(base) ||
		fieldsOf(parents[1], what).sha !== pull.head ||
		(base === landing.base && partOf(preview, "tree", what).sha !== landing.tree)
	) {
		throw Error(`The parents or tree of ${what} differ from the checked batch`);
	}
}

function confirmLandingBase(
	gh: Exec,
	fields: Fields,
	pull: ReturnType<typeof listedPullRequestOf>,
	landing: LandingTarget,
	what: string,
) {
	if (
		pull.base !== landing.branch ||
		fields.draft === true ||
		(!landing.resolution && fields.mergeable !== true) ||
		(pull.labels.includes(REVIEW_LABEL) && !landing.reviewLabel)
	) {
		throw Error(`cannot confirm ${what} still matches the landing on ${landing.branch}`);
	}
	if (landing.tree) {
		confirmMergeTree(gh, fields, pull, landing);
	}
}

export function pullRequestText(
	gh: Exec,
	repository: string,
	number: number,
	expected?: RunOfAnIssue & { head: string; branch: string },
) {
	const what = `the pull request #${number}`;
	const fields = readObject(gh, `repos/${repository}/pulls/${number}`, what);
	const base = partOf(fields, "base", what);
	if (expected) {
		const pull = listedPullRequestOf(fields, repository);
		if (
			pull.number !== number ||
			pull.head !== expected.head ||
			pull.base !== expected.branch ||
			pull.state !== "open" ||
			!sameName(pull.target, repository) ||
			!isThePullRequestOfTheRun(pull, expected)
		) {
			throw Error(`Changed ${what} while reading landing context`);
		}
	}
	return {
		title: textIn(fields, "title", what),
		body: textOrEmpty(fields, "body").trim(),
		base: `${textIn(base, "ref", what)} at commit ${textIn(base, "sha", what)}`,
	};
}

export function readPullRequest(
	gh: Exec,
	repository: string,
	number: number,
	targetBranch?: string,
	run?: RunOfAnIssue & { readonly confirmRoute?: true; readonly landing?: LandingTarget },
): PullRequestNow {
	const what = `the pull request #${number}`;
	const fields = readObject(gh, `repos/${repository}/pulls/${number}`, what);
	if (targetBranch !== undefined || run?.confirmRoute) {
		const pull = listedPullRequestOf(fields, repository, targetBranch);
		if (pull.number !== number || !sameName(pull.target, repository) || !pull.toTheDefaultBranch) {
			const expected = targetBranch ? `${targetBranch} as a non-default base` : "the default branch";
			throw new Error(`cannot confirm ${what} targets ${repository}:${expected}`);
		}
		if (run?.landing) {
			confirmLandingBase(gh, fields, pull, run.landing, what);
		}
		if (run && !isThePullRequestOfTheRun(pull, run)) {
			throw new Error(`cannot confirm ${what} belongs to issue #${run.issue}`);
		}
	}
	const base = fields.base;
	const sha = base && typeof base === "object" && "sha" in base && typeof base.sha === "string" ? base.sha : undefined;
	return {
		base: sha,
		...(sha && isDefaultBase(base, repository) && { defaultBase: sha }),
		open: fields.state === "open",
		merged: fields.merged === true,
		head: textIn(partOf(fields, "head", what), "sha", what),
		mergeState: computedState(fields, what),
	};
}

function isDefaultBase(value: unknown, repository: string): boolean {
	const base = fieldsOf(value, "the base");
	if (!base.repo || typeof base.ref !== "string" || !base.ref) {
		return false;
	}
	const repo = fieldsOf(base.repo, "the base repository");
	return base.ref === repo.default_branch && typeof repo.full_name === "string" && sameName(repo.full_name, repository);
}

function computedState(fields: Fields, what: string): string {
	if (fields.draft === true) {
		return "draft";
	}
	if (fields.mergeable === null || typeof fields.mergeable_state !== "string") {
		return STATE_BEFORE_GITHUB_COMPUTED_IT;
	}
	const state = textIn(fields, "mergeable_state", what);
	return state === "behind" && fields.mergeable !== true ? STATE_BEFORE_GITHUB_COMPUTED_IT : state;
}

export function readBranchTip(gh: Exec, repository: string, branch: string): string {
	const what = `the branch ${branch}`;
	const ref = readObject(gh, `repos/${repository}/git/ref/heads/${branch}`, what);
	const target = partOf(ref, "object", what);
	if (ref.ref !== `refs/heads/${branch}` || target.type !== "commit") {
		throw new Error(`GitHub did not return the commit of ${what}.`);
	}
	return textIn(target, "sha", what);
}

export type ChangedPaths = {
	readonly paths: readonly string[];
	readonly atBase: ReadonlyMap<string, string>;
};

export function changedPathsOf(gh: Exec, repository: string, number: number, base: string | undefined): ChangedPaths {
	const files = readPages(gh, `repos/${repository}/pulls/${number}/files?per_page=${FILES_ON_ONE_PAGE}`, "the files");
	const paths: string[] = [];
	const atBase = new Map<string, string>();
	for (const file of files) {
		const { filename, previous_filename: previous, status } = fieldsOf(file, "a file of a pull request");
		if (typeof filename === "string") {
			paths.push(filename);
			if (status === "removed") {
				atBase.set(filename, base ?? "");
			}
		}
		if (typeof previous === "string") {
			paths.push(previous);
			atBase.set(previous, base ?? "");
		}
	}
	return { paths, atBase };
}
