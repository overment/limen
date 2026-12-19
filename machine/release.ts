import { randomUUID } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { FULL_COMMIT } from "../host/build.ts";
import { messageOf } from "../host/error-facts.ts";
import { succeeded } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { readRunsFolder, runsToDrain } from "../host/machine.ts";
import { entryOfCopy, releaseLocation, releasePaths, selectedCopy } from "../host/release-path.ts";
import { readConfig } from "./reading.ts";
import { gitOfTheCopy, pinnedSource, type UpdateFacts, whyTheCopyCannotMove } from "./update.ts";
import { legacyDotRuns } from "./update-legacy.ts";

const MARK = "limen-release";
const PAIR = ".release-pair";
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false });
const gitText = (facts: UpdateFacts, ...args: string[]) =>
	succeeded(gitOfTheCopy(facts)(args), "Release Git check").trim();
const head = (facts: UpdateFacts) => gitText(facts, "rev-parse", "--verify", "HEAD^{commit}");
const origin = (facts: UpdateFacts) => gitText(facts, "remote", "get-url", "origin");

export function managedRelease(facts: UpdateFacts) {
	return facts.platform === "darwin" && releaseLocation(facts, facts.copy) !== undefined;
}

function marked(copy: string, commit: string) {
	const mark = join(copy, ".git", MARK);
	return present(mark)?.isFile() && readFileSync(mark, "utf8") === `${commit}\n`;
}

function verify(facts: UpdateFacts, copy: string, commit: string) {
	const release = { ...facts, copy };
	const { anchor, root } = releasePaths(facts);
	const isRelease = copy === join(root, commit) && marked(copy, commit);
	if ((!isRelease && copy !== anchor) || realpathSync(copy) !== copy || !present(join(copy, ".git"))?.isDirectory()) {
		throw new Error("Unrecognized release directory.");
	}
	if (
		!FULL_COMMIT.test(commit) ||
		head(release) !== commit ||
		origin(release) !== origin(facts) ||
		gitText(release, "symbolic-ref", "HEAD") !== "refs/heads/main" ||
		whyTheCopyCannotMove(release, commit, true)
	) {
		throw new Error("Release source, commit or cleanliness changed.");
	}
	entryOfCopy(copy);
	if (!present(join(copy, "host", "release-path.ts"))?.isFile()) {
		throw new Error("Release does not support immutable updates.");
	}
}

function materialize(facts: UpdateFacts, target: string) {
	const { root } = releasePaths(facts);
	const copy = join(root, target);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	if (realpathSync(root) !== root) {
		throw new Error("The releases folder must not be a link.");
	}
	if (!present(copy)) {
		const stage = mkdtempSync(join(root, ".prepare-"));
		try {
			const git = (...args: string[]) => gitText({ ...facts, copy: stage }, ...args);
			git("init", "-q", "--initial-branch=main");
			git("remote", "add", "origin", origin(facts));
			git("fetch", "-q", "--no-tags", facts.copy, `${target}:refs/remotes/origin/main`);
			git("reset", "--hard", target);
			writeFileSync(join(stage, ".git", MARK), `${target}\n`, { flag: "wx", mode: 0o600 });
			renameSync(stage, copy);
		} finally {
			rmSync(stage, { recursive: true, force: true });
		}
	}
	verify(facts, copy, target);
	return copy;
}

function select(facts: UpdateFacts, from: string, to: string) {
	const { anchor, current } = releasePaths(facts);
	if (selectedCopy(facts, anchor) !== from) {
		throw new Error("Release selection changed during update.");
	}
	if (to === anchor) {
		rmSync(current);
		return;
	}
	const link = `${current}.${randomUUID()}`;
	symlinkSync(to, link);
	try {
		renameSync(link, current);
	} finally {
		rmSync(link, { force: true });
	}
}

export function releaseWorkProblem(facts: UpdateFacts) {
	const { runs } = limenPlacesOf(facts);
	const config = readConfig(facts);
	const legacy = legacyDotRuns(runs);
	if (
		config.kind !== "read" ||
		legacy.pending.length ||
		legacy.uncertain.length ||
		readRunsFolder(runs).others.length
	) {
		return "Cannot verify local work for handover.";
	}
	if (runsToDrain(runs).some((run) => !config.config.repositories.includes(run.facts.repository))) {
		return "Work remains for an unlisted repository. Restore its assignment before handover.";
	}
	return undefined;
}

function prune(facts: UpdateFacts, keep: string[]) {
	const { root } = releasePaths(facts);
	const { runs } = limenPlacesOf(facts);
	if (releaseWorkProblem(facts)) {
		return;
	}
	for (const { facts: run } of runsToDrain(runs)) {
		if (!run.releaseCommit) {
			return;
		}
		keep.push(run.releaseCommit);
	}
	const candidates = readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && FULL_COMMIT.test(entry.name))
		.map(({ name }) => ({ name, time: lstatSync(join(root, name)).mtimeMs }))
		.sort((a, b) => b.time - a.time);
	for (const { name } of candidates.slice(3)) {
		const copy = join(root, name);
		if (!keep.includes(name) && marked(copy, name)) {
			verify(facts, copy, name);
			rmSync(copy, { recursive: true });
		}
	}
}

export function previousRelease(facts: UpdateFacts, current: string, previous: string, repository: string) {
	const { data, anchor, root } = releasePaths(facts);
	const pair = join(data, PAIR);
	if (
		!present(pair)?.isFile() ||
		readFileSync(pair, "utf8") !== `${current} ${previous}\n` ||
		!pinnedSource(gitOfTheCopy(facts), origin(facts), repository) ||
		head(facts) !== current ||
		gitText(facts, "rev-parse", "refs/remotes/origin/main") !== current
	) {
		throw new Error("No matching last successful release switch.");
	}
	gitText(facts, "merge-base", "--is-ancestor", previous, current);
	const copy = head({ ...facts, copy: anchor }) === previous ? anchor : join(root, previous);
	verify(facts, copy, previous);
	return copy;
}

export function verifyActiveRelease(facts: UpdateFacts, commit: string) {
	verify(facts, facts.copy, commit);
	if (selectedCopy(facts, releasePaths(facts).anchor) !== facts.copy) {
		throw new Error("The active release changed. Start again from the launcher.");
	}
}

export function prepareRelease(facts: UpdateFacts, target: string, rollback?: string) {
	const { data } = releasePaths(facts);
	const old = head(facts);
	verifyActiveRelease(facts, old);
	if (!FULL_COMMIT.test(target)) {
		throw new Error("Invalid release commit.");
	}
	const copy = rollback ? previousRelease(facts, old, target, rollback) : materialize(facts, target);
	return {
		old,
		switchTo: () => {
			verify(facts, facts.copy, old);
			verify(facts, copy, target);
			select(facts, facts.copy, copy);
		},
		restore: () => {
			verify(facts, facts.copy, old);
			select(facts, copy, facts.copy);
		},
		finish: (tell: (line: string) => void) => {
			try {
				const pair = join(data, PAIR);
				const temp = `${pair}.${randomUUID()}`;
				writeFileSync(temp, `${target} ${old}\n`, { flag: "wx", mode: 0o600 });
				renameSync(temp, pair);
				prune(facts, [target, old]);
			} catch (error) {
				tell(`Release active. Check rollback evidence and retained copies: ${messageOf(error)}`);
			}
		},
	};
}

export function releaseGuard(facts: UpdateFacts) {
	const { guard, drainReceipt } = releasePaths(facts);
	mkdirSync(guard, { mode: 0o700 });
	return () => {
		rmSync(drainReceipt, { force: true });
		rmdirSync(guard);
	};
}
