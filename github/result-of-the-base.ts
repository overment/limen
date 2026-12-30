import { type Exec, errorOfATimeLimit } from "../host/exec.ts";
import type { CheckOnACommit } from "./checks.ts";
import { type ChecksOfACommit, checksOfCommits } from "./checks-of-commits.ts";

export type ResultOfTheBase = {
	readonly commit: string;
	readonly newerCommits: number;
	readonly allRead: boolean;
	readonly passed: readonly CheckOnACommit[];
	readonly failed: readonly CheckOnACommit[];
	readonly withNoResult: readonly CheckOnACommit[];
};

export const MOST_COMMITS_READ_FOR_A_RESULT = 10;
export const MOST_MS_OF_ALL_READS_OF_THE_BASE = 10_000;
const CONCLUSION_OF_A_CHECK_THAT_PASSED = "success";
const CONCLUSION_OF_A_CHECK_THAT_SOMEBODY_ENDED = "cancelled";
const ONLY_JOB_OF_AN_OLDER_WAKE = "wake";
const JOBS_OF_EACH_WAKE = ["review", "find"];

export function withOneTimeLimit(gh: Exec): Exec {
	const end = performance.now() + MOST_MS_OF_ALL_READS_OF_THE_BASE;
	return (call) => {
		const left = Math.ceil(end - performance.now());
		if (left <= 0) {
			throw errorOfATimeLimit("No time is left to read the checks of the base branch.");
		}
		return gh({ ...call, timeoutMs: Math.min(left, call.timeoutMs ?? left) });
	};
}

const isOfTheWakeOfLimen =
	(checks: readonly CheckOnACommit[]) =>
	({ suite }: CheckOnACommit): boolean => {
		if (suite === undefined) {
			return false;
		}
		const jobs = checks.filter((check) => check.suite === suite).map(({ name }) => name);
		return (
			jobs.every((job) => job === ONLY_JOB_OF_AN_OLDER_WAKE) || JOBS_OF_EACH_WAKE.every((job) => jobs.includes(job))
		);
	};

const passed = ({ conclusion }: CheckOnACommit) => conclusion === CONCLUSION_OF_A_CHECK_THAT_PASSED;
const failed = ({ verdict, conclusion }: CheckOnACommit) =>
	verdict === "failed" && conclusion !== CONCLUSION_OF_A_CHECK_THAT_SOMEBODY_ENDED;

function endsOf({ checks }: ChecksOfACommit) {
	const isOfTheWake = isOfTheWakeOfLimen(checks);
	const ofTheProject = checks.filter((check) => !isOfTheWake(check));
	return {
		passed: ofTheProject.filter(passed),
		failed: ofTheProject.filter(failed),
		withNoResult: ofTheProject.filter((check) => !passed(check) && !failed(check)),
	};
}

export function newestResultOf(
	gh: Exec,
	repository: string,
	commitsFromTheTip: readonly string[],
): ResultOfTheBase | undefined {
	const read = checksOfCommits(gh, repository, commitsFromTheTip.slice(0, MOST_COMMITS_READ_FOR_A_RESULT));
	const namesWithANewerResult = new Set<string>();
	let newestThatWorks: ResultOfTheBase | undefined;
	for (const [newerCommits, checks] of read.entries()) {
		const { commit, allRead } = checks;
		const ends = endsOf(checks);
		const stillFailed = ends.failed.filter(({ name }) => !namesWithANewerResult.has(name));
		if (stillFailed.length > 0) {
			return { commit, newerCommits, allRead, ...ends, failed: stillFailed };
		}
		const stillRuns = ends.withNoResult.some(({ verdict }) => verdict === "pending");
		if (ends.failed.length === 0 && ends.passed.length > 0 && allRead && !stillRuns) {
			newestThatWorks ??= { commit, newerCommits, allRead, ...ends };
		}
		for (const { name } of [...ends.passed, ...ends.failed]) {
			namesWithANewerResult.add(name);
		}
	}
	return newestThatWorks;
}
