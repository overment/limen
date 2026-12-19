import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { commitOfTheCopy } from "../host/build.ts";
import { messageOf } from "../host/error-facts.ts";
import { firstLineOf } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { liveWatchOf } from "../host/lock-file.ts";
import { drainFileIn, readRunsFolder, runsToDrain } from "../host/machine.ts";
import { processPresence } from "../host/process.ts";
import { releasePaths } from "../host/release-path.ts";
import { managedRelease, previousRelease } from "./release.ts";
import {
	gitOfTheCopy,
	type NewestVersion,
	pinnedSource,
	pinProblem,
	type UpdateFacts,
	versionAt,
	whyTheCopyCannotMove,
} from "./update.ts";
import { legacyDotRuns } from "./update-legacy.ts";
import { newVersionResult } from "./update-new-version.ts";

type Rollback = { readonly repository: string; readonly current: string; readonly previous: string };
export type SwitchFacts = UpdateFacts & { readonly rollback?: Rollback };

function unclosedWork(runs: string): string | undefined {
	const { pending, uncertain } = legacyDotRuns(runs);
	const records = readRunsFolder(runs);
	const unknown = records.runs.find(({ facts }) => facts.pid <= 0 || processPresence(facts.pid) === "unknown");
	const open = uncertain[0] ?? pending[0]?.folder.root ?? records.others[0]?.name ?? unknown?.name;
	const name = open ?? runsToDrain(runs)[0]?.folder.root;
	return name && `Cannot confirm that all work is closed: ${name}. Recover it before switching versions.`;
}

function lastFastForward(facts: UpdateFacts, { current, previous }: Rollback) {
	const git = gitOfTheCopy(facts);
	const path = git(["rev-parse", "--git-path", "logs/refs/heads/main"]);
	if (path.status !== 0 || !path.stdout.trim()) {
		return false;
	}
	const file = resolve(facts.copy, path.stdout.trim());
	if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
		return false;
	}
	const log = readFileSync(file, "utf8");
	const last = log.split("\n").at(-2) ?? "";
	const entry = /^([0-9a-f]{40}) ([0-9a-f]{40}) [^\t]+ <[^>]*> \d+ [+-]\d{4}\t(.+)$/.exec(last);
	return (
		log.endsWith("\n") &&
		entry?.[1] === previous &&
		entry[2] === current &&
		entry[3] === `merge ${current}: Fast-forward` &&
		git(["merge-base", "--is-ancestor", previous, current]).status === 0
	);
}

function rollbackSourceProblem(facts: UpdateFacts, pair: Rollback, expected: string) {
	const git = gitOfTheCopy(facts);
	const origin = git(["remote", "get-url", "origin"]);
	if (origin.status !== 0 || !pinnedSource(git, origin.stdout.trim(), pair.repository)) {
		return "Rollback needs the main branch and the named GitHub origin.";
	}
	const head = commitOfTheCopyNow(facts);
	const tracked = git(["rev-parse", "--verify", "refs/remotes/origin/main"]);
	if (head !== expected || tracked.status !== 0 || tracked.stdout.trim() !== pair.current) {
		return "HEAD or local origin/main does not match the reviewed rollback.";
	}
	return whyTheCopyCannotMove(facts, expected, true);
}

export function rollbackProblem(facts: UpdateFacts, pair: Rollback, draining: boolean): string | undefined {
	try {
		const { runs } = limenPlacesOf(facts);
		const drain = lstatSync(drainFileIn(runs), { throwIfNoEntry: false });
		if (draining ? !drain?.isFile() : drain !== undefined) {
			return "Rollback requires its own drain. Check the existing .drain and the watch.";
		}
		const problem = rollbackSourceProblem(facts, pair, pair.current);
		if (problem) {
			return problem;
		}
		if (managedRelease(facts) && facts.copy !== releasePaths(facts).anchor) {
			previousRelease(facts, pair.current, pair.previous, pair.repository);
			return unclosedWork(runs);
		}
		if (pair.current === pair.previous || !lastFastForward(facts, pair)) {
			return "The latest main reflog entry does not prove this exact update. No rollback is available.";
		}
		return unclosedWork(runs);
	} catch (error) {
		return `Cannot verify rollback: ${messageOf(error)}`;
	}
}

export function checkedRollback(facts: UpdateFacts, pair: Rollback, stopped: boolean) {
	try {
		if (!commitOfTheCopy(facts.program("git"), facts.copy)) {
			return "Rollback needs a Git checkout at the package root.";
		}
		const problem = rollbackProblem(facts, pair, stopped);
		if (problem) {
			return problem;
		}
		const version = versionAt(gitOfTheCopy(facts), pair.previous);
		if (version?.commit !== pair.previous) {
			return "The previous commit is not available locally.";
		}
		const check = newVersionResult(facts, version);
		if (check.status !== "pass") {
			return check.detail;
		}
		const changed = rollbackProblem(facts, pair, stopped);
		if (stopped && liveWatchOf(limenPlacesOf(facts).runs) !== undefined) {
			return "A watch holds the runs folder again.";
		}
		return changed ?? { version, detail: check.detail };
	} catch (error) {
		return `Cannot check rollback: ${messageOf(error)}`;
	}
}

export function moveTo(facts: SwitchFacts, target: string, restore = false): string | undefined {
	const argv = facts.rollback || restore ? ["reset", "--keep", target] : ["merge", "--ff-only", target];
	try {
		const answer = gitOfTheCopy(facts)(argv);
		if (answer.status === 0) {
			return undefined;
		}
		return `git ${argv.join(" ")} failed (exit ${answer.status}): ${firstLineOf(answer.stderr || answer.stdout)}`;
	} catch (error) {
		return messageOf(error);
	}
}

function commitOfTheCopyNow(facts: UpdateFacts): string | undefined {
	const answer = gitOfTheCopy(facts)(["rev-parse", "--verify", "HEAD^{commit}"]);
	return answer.status === 0 ? answer.stdout.trim() : undefined;
}

export function beforeSwitch(facts: SwitchFacts, target: NewestVersion) {
	try {
		if (facts.rollback) {
			const checked = checkedRollback(facts, facts.rollback, true);
			if (typeof checked === "string" || checked.version.commit !== target.commit) {
				return { whyNot: typeof checked === "string" ? checked : "The rollback target changed." };
			}
			return { old: facts.rollback.current };
		}
		const old = commitOfTheCopyNow(facts);
		return { old, whyNot: whyTheCopyCannotMove(facts, old) ?? pinProblem(facts, target.commit) };
	} catch (error) {
		return { whyNot: messageOf(error) };
	}
}

function recoveryProblem(facts: SwitchFacts, target: string) {
	if (facts.rollback) {
		return rollbackSourceProblem(facts, facts.rollback, target);
	}
	if (commitOfTheCopyNow(facts) !== target) {
		return "HEAD changed since the switch.";
	}
	return whyTheCopyCannotMove(facts, target, true) ?? pinProblem(facts, target);
}

export function restoreCopy(facts: SwitchFacts, target: string, old: string): string | undefined {
	try {
		const { runs } = limenPlacesOf(facts);
		const problem = recoveryProblem(facts, target) ?? unclosedWork(runs);
		if (problem || liveWatchOf(runs) !== undefined) {
			return problem ?? "A watch still holds the runs folder.";
		}
		return moveTo(facts, old, true);
	} catch (error) {
		return messageOf(error);
	}
}
