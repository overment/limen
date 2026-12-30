import { renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fetchedBasesIn } from "../extension/guide-boundary.ts";
import { FETCHED_BASES_FILE, openRunRecord } from "../extension/record.ts";
import { shellQuoted } from "../extension/sandbox-plan.ts";
import { messageOf } from "./error-facts.ts";
import { errorOfATimeLimit, isATimeOut, succeeded } from "./exec.ts";
import { waitForTheLockOfTheLocalCopy } from "./lock-file.ts";
import type { LocalRunHere } from "./machine.ts";
import type { Host, TickState } from "./tick-state.ts";
import { REMOTE } from "./workspace.ts";

export const MOST_MS_FOR_THE_BASES_OF_A_TICK = 15_000;
const LEAST_MS_FOR_ONE_BASE = 5000;
export const TRY_AGAIN_AFTER_A_FAILURE_MS = 5 * 60_000;
const MOST_WAIT_FOR_THE_LOCAL_COPY_MS = 500;
const BUNDLE = "base.bundle";
const NOTHING_TO_SAY = "";

type HostOfABase = Pick<Host, "git" | "cloneUrl" | "localCopy" | "baseFailures" | "timeForBases" | "now">;

type CheckoutOfARun = { readonly defaultBranch: string; readonly folders: readonly string[] };

export function lineOfTheNewestBase({ defaultBranch: branch, folders: [code = ""] }: CheckoutOfARun): string {
	const command = `git fetch ${shellQuoted(join(dirname(code), BUNDLE))} +refs/heads/${branch}:refs/remotes/${REMOTE}/${branch}`;
	return `- If ${branch} moves while you work, this command brings its newest commits: \`${command}\`. Its file exists only after such a move. Whether you merge ${REMOTE}/${branch} is your choice.`;
}

function bundleTheNewestBase(
	host: HostOfABase,
	copy: string,
	{ facts, folder }: LocalRunHere,
	polled: string,
	end: number,
): string {
	const lock = waitForTheLockOfTheLocalCopy(copy, MOST_WAIT_FOR_THE_LOCAL_COPY_MS);
	if (typeof lock === "string") {
		throw new Error(lock);
	}
	const git = (...argv: string[]) => {
		const timeoutMs = Math.ceil(end - performance.now());
		if (timeoutMs <= 0) {
			throw errorOfATimeLimit("the time for the bases of a tick is over");
		}
		return succeeded(host.git({ argv, cwd: copy, environment: { GIT_DIR: copy }, timeoutMs }), `git ${argv[0]}`).trim();
	};
	try {
		const reference = `refs/heads/${facts.defaultBranch}`;
		const newest = () => git("for-each-ref", "--format=%(objectname)", reference);
		if (newest() !== polled) {
			git("fetch", "--quiet", "--no-tags", "--no-auto-maintenance", host.cloneUrl, `+${reference}:${reference}`);
		}
		const commit = newest();
		const record = openRunRecord(folder.record);
		git("bundle", "create", "--quiet", record.path(BUNDLE), reference, `^${facts.base}`);
		record.replaceWhole(FETCHED_BASES_FILE, JSON.stringify([...fetchedBasesIn(folder.record), commit]));
		renameSync(record.path(BUNDLE), join(folder.work, BUNDLE));
		return commit;
	} finally {
		lock.release();
	}
}

export function offerTheNewestBase(host: HostOfABase, polled: TickState["newestBase"], local: LocalRunHere): string {
	const { facts, folder } = local;
	const branch = facts.defaultBranch;
	const time = host.timeForBases ?? { leftMs: MOST_MS_FOR_THE_BASES_OF_A_TICK };
	const failed = host.baseFailures.get(branch);
	const waits = time.leftMs < LEAST_MS_FOR_ONE_BASE || (failed !== undefined && host.now() < failed.nextTryAt);
	if (facts.review || !host.localCopy || polled?.branch !== branch || waits) {
		return NOTHING_TO_SAY;
	}
	const start = performance.now();
	try {
		if (polled.commit === (fetchedBasesIn(folder.record).at(-1) ?? facts.base)) {
			return NOTHING_TO_SAY;
		}
		const commit = bundleTheNewestBase(host, host.localCopy.folder, local, polled.commit, start + time.leftMs);
		host.baseFailures.delete(branch);
		return `its ${BUNDLE} holds ${branch} at ${commit.slice(0, 7)}`;
	} catch (error) {
		const why = isATimeOut(error) ? "Git did not end in time" : messageOf(error);
		host.baseFailures.set(branch, { why, nextTryAt: host.now() + TRY_AGAIN_AFTER_A_FAILURE_MS });
		return failed?.why === why ? NOTHING_TO_SAY : `no bundle of the newest ${branch}: ${why}`;
	} finally {
		time.leftMs -= performance.now() - start;
	}
}
