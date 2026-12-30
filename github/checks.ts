import { type Exec, succeeded } from "../host/exec.ts";
import type { ChecksOfAFastTrack, ChecksVerdict } from "../loop/world.ts";
import { type Fields, fieldsOf, listOf, parseJson, readObject, textOrEmpty } from "./api-json.ts";
import { saysNotFound } from "./contents-api.ts";

export type CheckOnACommit = {
	readonly checkRun?: number;
	readonly suite?: number;
	readonly name: string;
	readonly verdict: ChecksVerdict;
	readonly status: string;
	readonly conclusion: string;
	readonly summary: string;
	readonly link: string;
};

const CONCLUSIONS_OF_A_FAILED_CHECK = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"];
const STATES_OF_A_FAILED_STATUS = ["failure", "error"];
const STATUS_OF_A_FINISHED_CHECK = "completed";
const STATE_OF_A_PENDING_STATUS = "pending";
const ON_ONE_PAGE = 100;
const BETWEEN_THE_TITLE_AND_THE_SUMMARY = "\n\n";

const verdictOfOne = (failed: boolean, pending: boolean): ChecksVerdict => {
	if (failed) {
		return "failed";
	}
	return pending ? "pending" : "passed";
};

export function checkRunOf(value: unknown): CheckOnACommit {
	const run = fieldsOf(value, "a check run");
	const output: Fields = typeof run.output === "object" && run.output !== null ? { ...run.output } : {};
	const failed = CONCLUSIONS_OF_A_FAILED_CHECK.includes(String(run.conclusion));
	const suite: Fields = typeof run.check_suite === "object" && run.check_suite !== null ? { ...run.check_suite } : {};
	const said = [textOrEmpty(output, "title"), textOrEmpty(output, "summary")].filter((text) => text.trim());
	return {
		...(typeof run.id === "number" && Number.isSafeInteger(run.id) ? { checkRun: run.id } : {}),
		...(typeof suite.id === "number" ? { suite: suite.id } : {}),
		name: textOrEmpty(run, "name"),
		verdict: verdictOfOne(failed, run.status !== STATUS_OF_A_FINISHED_CHECK),
		status: textOrEmpty(run, "status"),
		conclusion: textOrEmpty(run, "conclusion"),
		summary: said.join(BETWEEN_THE_TITLE_AND_THE_SUMMARY),
		link: textOrEmpty(run, "html_url"),
	};
}

export function statusOf(value: unknown): CheckOnACommit {
	const status = fieldsOf(value, "a status");
	const failed = STATES_OF_A_FAILED_STATUS.includes(String(status.state));
	const pending = status.state === STATE_OF_A_PENDING_STATUS;
	return {
		name: textOrEmpty(status, "context"),
		verdict: verdictOfOne(failed, pending),
		status: pending ? STATE_OF_A_PENDING_STATUS : STATUS_OF_A_FINISHED_CHECK,
		conclusion: pending ? "" : textOrEmpty(status, "state"),
		summary: textOrEmpty(status, "description"),
		link: textOrEmpty(status, "target_url"),
	};
}

type ChecksRead = { readonly runs: readonly CheckOnACommit[]; readonly status: Fields };

function readChecks(gh: Exec, repository: string, head: string) {
	const path = `repos/${repository}/commits/${head}/check-runs?per_page=${ON_ONE_PAGE}`;
	const answer = succeeded(gh({ argv: ["api", "--paginate", "--slurp", path] }), "the read of the check runs");
	const pages = listOf(parseJson(answer, "the check runs"), "pages");
	const runs = pages.flatMap((page) => listOf(fieldsOf(page, "a page of check runs").check_runs, "the check runs"));
	const status = readObject(gh, `repos/${repository}/commits/${head}/status?per_page=${ON_ONE_PAGE}`, "the status");
	return { runs: runs.map(checkRunOf), status, raw: runs };
}

const eachCheckOf = ({ runs, status }: ChecksRead): CheckOnACommit[] => [
	...runs,
	...listOf(status.statuses, "the statuses").map(statusOf),
];

export const checksOn = (gh: Exec, repository: string, head: string): CheckOnACommit[] =>
	eachCheckOf(readChecks(gh, repository, head));

export function verdictOf(checks: readonly CheckOnACommit[]): ChecksVerdict {
	const failed = checks.some((check) => check.verdict === "failed");
	const pending = checks.some((check) => check.verdict === "pending");
	return verdictOfOne(failed, pending);
}

function verdictOfTheRead({ runs, status }: ChecksRead): ChecksVerdict {
	const ofRuns = verdictOf(runs);
	const statusFailed = STATES_OF_A_FAILED_STATUS.includes(String(status.state));
	const reported = listOf(status.statuses, "the statuses").length > 0;
	const statusPending = reported && status.state === STATE_OF_A_PENDING_STATUS;
	return verdictOfOne(ofRuns === "failed" || statusFailed, ofRuns === "pending" || statusPending);
}

export function newCheckForReview(gh: Exec, repository: string, head: string, after: number, before: number) {
	const read = readChecks(gh, repository, head);
	if (verdictOfTheRead(read) !== "passed") {
		return undefined;
	}
	const ids = new Set<number>();
	let proof: number | undefined;
	for (const value of read.raw) {
		const run = fieldsOf(value, "a check run");
		const { id, status, conclusion } = run;
		if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || ids.has(id) || run.head_sha !== head) {
			return undefined;
		}
		ids.add(id);
		const at = Date.parse(textOrEmpty(run, "completed_at"));
		if (status === "completed" && conclusion === "success" && at > after && at < before) {
			proof = Math.max(proof ?? 0, id);
		}
	}
	return proof;
}

export type HeadWithItsChecks<Verdict> = { readonly verdict: Verdict; readonly checks: readonly CheckOnACommit[] };

export function headWithItsChecks(gh: Exec, repository: string, head: string): HeadWithItsChecks<ChecksVerdict> {
	const read = readChecks(gh, repository, head);
	return { verdict: verdictOfTheRead(read), checks: eachCheckOf(read) };
}

export function fastHeadWithItsChecks(
	gh: Exec,
	repository: string,
	head: string,
): HeadWithItsChecks<ChecksOfAFastTrack> {
	const read = readChecks(gh, repository, head);
	return { verdict: verdictOfAFastTrack(read), checks: eachCheckOf(read) };
}

export const checksOf = (gh: Exec, repository: string, head: string) => headWithItsChecks(gh, repository, head).verdict;

export const checksOrNoCheckOf = (gh: Exec, repository: string, head: string) =>
	fastHeadWithItsChecks(gh, repository, head).verdict;

function verdictOfAFastTrack(read: ChecksRead): ChecksOfAFastTrack {
	const verdict = verdictOfTheRead(read);
	if (verdict !== "passed") {
		return verdict;
	}
	const runSucceeded = read.runs.some((run) => run.conclusion === "success");
	const statusSucceeded = listOf(read.status.statuses, "the statuses").some(
		(status) => fieldsOf(status, "a status").state === "success",
	);
	return runSucceeded || statusSucceeded ? "passed" : "no-check";
}

const WORKFLOWS_FOLDER = ".github/workflows";
const THE_WORKFLOWS_FOLDER = `the folder ${WORKFLOWS_FOLDER}`;

export function repositoryHasWorkflows(gh: Exec, repository: string, commit?: string): boolean {
	const ref = commit ? `?ref=${encodeURIComponent(commit)}` : "";
	const answer = gh({ argv: ["api", `repos/${repository}/contents/${WORKFLOWS_FOLDER}${ref}`] });
	if (saysNotFound(answer)) {
		return false;
	}
	const listed = parseJson(succeeded(answer, `the read of ${THE_WORKFLOWS_FOLDER}`), THE_WORKFLOWS_FOLDER);
	return Array.isArray(listed) && listed.length > 0;
}
