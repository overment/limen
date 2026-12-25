import { variablesThatKeepGitInTheCheckout } from "../extension/git-environment.ts";
import { openRunRecord } from "../extension/record.ts";
import { isARunBranch } from "../github/names.ts";
import { messageOf } from "./error-facts.ts";
import { type Answer, type Exec, succeeded } from "./exec.ts";
import type { LocalRunHere } from "./machine.ts";
import { isOver, type LocalRunFacts, writeLocalRun } from "./run-folder.ts";
import { confirmRecordedTarget } from "./target-guard.ts";
import { type ActionOf, type Host, localRunOf, type TickState } from "./tick-state.ts";
import { REMOTE } from "./workspace.ts";

type BranchAsCodeKnowsTheRemote = {
	readonly branch: string;
	readonly pushed: string;
	readonly onRemote: boolean;
};

const NO_HOOK_OF_THE_CLONE = ["-c", "core.hooksPath=/dev/null"];
const THE_BRANCH_MUST_NOT_EXIST = "";
const MOST_LINES_OF_A_FAILED_PUSH = 12;
const BETWEEN_THE_LINES_OF_GIT = "; ";

const referenceOf = (branch: string) => `refs/heads/${branch}`;
const inTheCheckout = (code: string) => ({ cwd: code, environment: variablesThatKeepGitInTheCheckout(code) });

export const headOfBranch = (git: Exec, code: string, branch: string) =>
	succeeded(git({ argv: ["rev-parse", referenceOf(branch)], ...inTheCheckout(code) }), "the head of the branch").trim();

function headOnTheRemote(git: Exec, code: string, branch: string): string {
	const argv = ["ls-remote", REMOTE, referenceOf(branch)];
	const listed = succeeded(git({ argv, ...inTheCheckout(code) }), "git ls-remote");
	return listed.split(/\s/)[0] ?? "";
}

export function everyLineOfAFailedPush(answer: Answer): string {
	const lines = (answer.stderr || answer.stdout)
		.split("\n")
		.map((line) => line.trim().replace(/\s+/g, " "))
		.filter(Boolean);
	const last = lines.slice(-MOST_LINES_OF_A_FAILED_PUSH);
	const leftOut = lines.length - last.length;
	const said = leftOut > 0 ? [`(${leftOut} earlier lines left out)`, ...last] : last;
	return said.join(BETWEEN_THE_LINES_OF_GIT) || "no reason given";
}

export function pushWithALease(git: Exec, code: string, head: string, remote: BranchAsCodeKnowsTheRemote): void {
	if (!isARunBranch(remote.branch)) {
		throw new Error(`code pushes with a lease only a run branch, and ${remote.branch} is none`);
	}
	const reference = referenceOf(remote.branch);
	const expected = remote.onRemote ? remote.pushed : THE_BRANCH_MUST_NOT_EXIST;
	const answer = git({
		argv: [
			...NO_HOOK_OF_THE_CLONE,
			"push",
			"--quiet",
			`--force-with-lease=${reference}:${expected}`,
			REMOTE,
			`${head}:${reference}`,
		],
		...inTheCheckout(code),
	});
	if (answer.status !== 0) {
		throw new Error(`git push failed (exit ${answer.status}): ${everyLineOfAFailedPush(answer)}`);
	}
}

type HostThatPushes = Pick<Host, "git" | "pushOnEvents">;

const SAID_ALREADY = "";

function afterAPushWhoseEndCodeDidNotWrite(host: Pick<Host, "git">, local: LocalRunHere): LocalRunFacts {
	const { pushing, ...facts } = local.facts;
	const reachedTheRemote = headOnTheRemote(host.git, local.folder.code, facts.branch) === pushing;
	return reachedTheRemote ? { ...facts, pushed: pushing, branchOnRemote: true } : facts;
}

export function pushAndRemember(host: Host | Pick<Host, "git">, local: LocalRunHere): string | undefined {
	if (local.facts.review) {
		return undefined;
	}
	const { folder } = local;
	const record = openRunRecord(folder.record);
	const remember = (facts: LocalRunFacts) => writeLocalRun(record, facts);
	const head = headOfBranch(host.git, folder.code, local.facts.branch);
	const aPushIsOpen = local.facts.pushing !== undefined;
	const known = aPushIsOpen ? afterAPushWhoseEndCodeDidNotWrite(host, local) : local.facts;
	if (head !== known.pushed) {
		if ("targetBranch" in host) {
			confirmRecordedTarget(host, known);
		} else if (known.targetBranch) {
			throw new Error(`Missing target branch for ${known.run}.`);
		}
		remember({ ...known, pushing: head });
		const remote = { branch: known.branch, pushed: known.pushed, onRemote: known.branchOnRemote };
		pushWithALease(host.git, folder.code, head, remote);
		remember({ ...known, pushed: head, branchOnRemote: true });
	} else if (aPushIsOpen) {
		remember(known);
	}
	return head === local.facts.pushed ? undefined : head;
}

export const branchMovedOf =
	(host: HostThatPushes) =>
	({ facts, folder }: LocalRunHere): boolean => {
		if (!host.pushOnEvents || facts.review) {
			return false;
		}
		try {
			return facts.pushing !== undefined || headOfBranch(host.git, folder.code, facts.branch) !== facts.pushed;
		} catch {
			return true;
		}
	};

export function push(tick: TickState, action: ActionOf<"push">): string {
	const { pushFailures } = tick.host;
	const local = localRunOf(tick, action.run);
	if (!local) {
		return `push ${action.run}: no local run here`;
	}
	if (isOver(local.folder.record)) {
		return `push ${action.run}: the local run is over, so nothing is pushed`;
	}
	try {
		const pushed = pushAndRemember(tick.host, local);
		pushFailures.delete(action.run);
		return pushed ? `pushed ${pushed.slice(0, 7)} of ${action.run}` : SAID_ALREADY;
	} catch (error) {
		const line = `the push of ${action.run} failed: ${messageOf(error)}; the next tick tries again`;
		const said = pushFailures.get(action.run);
		pushFailures.set(action.run, line);
		return said === line ? SAID_ALREADY : line;
	}
}
