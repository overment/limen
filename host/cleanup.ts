import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { promisify } from "node:util";
import { LOCAL_RUN_FILE, OVER_FILE, RESULT_FILE } from "../extension/record.ts";
import { outcomeOf } from "../extension/roles.ts";
import { readHandoff } from "../github/handoff.ts";
import { branchName, runId } from "../github/names.ts";
import type { RunMark } from "../loop/world.ts";
import { FULL_COMMIT } from "./build.ts";
import { REPOSITORY_NAME } from "./config.ts";
import type { RunInTheFolder } from "./machine.ts";
import { processesOfTheUser, processPresence } from "./process.ts";
import { type LocalRunFacts, localRunFrom, localRunText, MOST_LOCAL_BYTES, matchesRunFolder } from "./run-folder.ts";

export const KEEP_ENDED_MS = 7 * 24 * 60 * 60 * 1000;
const SCAN_EVERY_MS = 60 * 60 * 1000;
const run = promisify(execFile);
type Attempt = Pick<RunInTheFolder, "folder" | "facts">;
type Print = (line: string) => void;

function file(record: string, name: string, limit: number) {
	const path = join(record, name);
	const info = lstatSync(path);
	if (!info.isFile() || info.nlink !== 1 || info.size > limit) {
		throw Error("Unverifiable record");
	}
	return readFileSync(path, "utf8");
}

function identity(path: string, device: number) {
	const info = lstatSync(path);
	if (!info.isDirectory() || info.dev !== device) {
		throw Error("Not a local directory");
	}
	return `${info.dev}:${info.ino}:${info.birthtimeMs}`;
}

function closed(root: string, { folder, facts }: Attempt, now: number) {
	const { repository, issue, attempt, pid, started, review } = facts;
	const role = review ? "reviewer" : "builder";
	if (
		!REPOSITORY_NAME.test(repository) ||
		![issue, attempt, pid, started].every((n) => Number.isSafeInteger(n) && n > 0) ||
		facts.run !== runId({ repository: repository.split("/")[1] ?? "", issue, role, attempt }) ||
		facts.branch !== branchName(issue) ||
		facts.pushing ||
		!matchesRunFolder(basename(folder.root), facts) ||
		dirname(folder.root) !== root ||
		!lstatSync(root).isDirectory() ||
		processPresence(pid) !== "gone"
	) {
		return undefined;
	}
	const device = lstatSync(root).dev;
	const id = [identity(folder.root, device), identity(folder.record, device)];
	if (
		lstatSync(join(folder.record, ".retirement"), { throwIfNoEntry: false }) ||
		readdirSync(folder.root).some((name) => name.startsWith(".retiring-"))
	) {
		throw Error("Interrupted retirement");
	}
	const text = file(folder.record, OVER_FILE, 25);
	const end = Date.parse(text.trim());
	if (!(started <= end && end <= now && text === `${new Date(end).toISOString()}\n`)) {
		return undefined;
	}
	const current = localRunFrom(file(folder.record, LOCAL_RUN_FILE, MOST_LOCAL_BYTES), LOCAL_RUN_FILE);
	if (localRunText(current) !== localRunText(facts)) {
		return undefined;
	}
	return { end, device, id: id.join("/") };
}

function published({ folder, facts }: Attempt, mark: RunMark, machine: string, end: number) {
	const handoff = readHandoff(file(folder.record, RESULT_FILE, 1024 * 1024));
	const head = facts.review?.commit ?? mark.commit;
	return (
		mark.state === "ended" &&
		mark.endedAt !== null &&
		mark.endedAt >= facts.started &&
		mark.endedAt <= end &&
		!mark.publicationFailed &&
		mark.machine === machine &&
		mark.run === facts.run &&
		mark.attempt === facts.attempt &&
		mark.role === (facts.review ? "reviewer" : "builder") &&
		handoff.role === mark.role &&
		mark.outcome === outcomeOf(handoff.role, handoff) &&
		head === facts.pushed &&
		FULL_COMMIT.test(head) &&
		(facts.branchOnRemote || head === facts.base)
	);
}

async function clean(code: string, facts: LocalRunFacts) {
	const git = async (...args: string[]) => {
		const argv = [
			"--no-optional-locks",
			"--no-replace-objects",
			"-c",
			"core.hooksPath=/dev/null",
			"-c",
			"core.fsmonitor=false",
			...args,
		];
		const env = {
			PATH: process.env.PATH,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
		};
		const { stdout, stderr } = await run("git", argv, { cwd: code, env, timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
		if (stderr) {
			throw Error("Git could not verify the checkout");
		}
		return stdout;
	};
	const refs = await git("for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/stash");
	const allowed = new Set([
		`refs/heads/${facts.branch} ${facts.pushed}`,
		`refs/heads/${facts.defaultBranch} ${facts.base}`,
	]);
	if (
		refs
			.trim()
			.split("\n")
			.some((line) => !allowed.has(line))
	) {
		return false;
	}
	const flags = await git("ls-files", "-v", "-z");
	if (flags.split("\0").some((line) => line && !line.startsWith("H "))) {
		return false;
	}
	const status = await git(
		"status",
		"--porcelain=v2",
		"--branch",
		"--untracked-files=normal",
		"--ignore-submodules=none",
	);
	return status === `# branch.oid ${facts.pushed}\n# branch.head ${facts.branch}\n`;
}

async function discard(path: string, device: number, expected: string) {
	const parked = join(dirname(path), `.removing-${randomUUID()}`);
	if (identity(path, device) !== expected) {
		throw Error("Changed target");
	}
	renameSync(path, parked);
	if (identity(parked, device) !== expected) {
		throw Error("Changed target");
	}
	const sameVolume = process.platform === "darwin" ? "-x" : "--one-file-system";
	await run("/bin/rm", ["-rf", sameVolume, "--", parked], { env: {}, timeout: 60_000 });
}

async function removePublished(root: string, local: Attempt, mark: RunMark, machine: string, now: number) {
	const before = closed(root, local, now);
	if (!before || !published(local, mark, machine, before.end)) {
		return false;
	}
	const { work, code } = local.folder;
	const target = identity(work, before.device);
	const checkout = () => [identity(code, before.device), identity(join(code, ".git"), before.device)].join("/");
	const original = checkout();
	if (!(await clean(code, local.facts))) {
		return false;
	}
	const after = closed(root, local, now);
	if (
		after?.id !== before.id ||
		after.end !== before.end ||
		checkout() !== original ||
		!published(local, mark, machine, after.end)
	) {
		return false;
	}
	await discard(work, before.device, target);
	return true;
}

export function cleanup(root: string, machine: string, print: Print, stop?: AbortSignal) {
	let pending = Promise.resolve();
	let nextScan = 0;
	function enqueue(local: Attempt, action: () => Promise<boolean>) {
		pending = pending.then(async () => {
			try {
				if (!(await action())) {
					print(`Kept ${local.facts.run}: check local changes and publication before the seven-day expiry.`);
				}
			} catch {
				print(`Cleanup incomplete for ${local.facts.run}; inspect ${local.folder.root} and its parent.`);
			}
		});
	}
	function finish(local: Attempt, mark: RunMark, now: number) {
		enqueue(local, () => removePublished(root, local, mark, machine, now));
	}
	function expire(runs: readonly RunInTheFolder[], now: number) {
		if (now < nextScan) {
			return;
		}
		nextScan = now + SCAN_EVERY_MS;
		let processes: ReturnType<typeof processesOfTheUser> | undefined;
		for (const local of runs) {
			if (now - local.facts.started < KEEP_ENDED_MS) {
				continue;
			}
			try {
				const state = closed(root, local, now);
				if (!state || now - state.end < KEEP_ENDED_MS) {
					continue;
				}
				processes ??= processesOfTheUser();
				const path = realpathSync(local.folder.root);
				if (
					!processes.processes ||
					processes.processes.some((p) => p.folder === path || p.folder.startsWith(path + sep))
				) {
					continue;
				}
				const target = identity(local.folder.root, state.device);
				enqueue(local, async () => {
					if (stop?.aborted) {
						return true;
					}
					const check = closed(root, local, now);
					if (check?.id !== state.id || check.end !== state.end) {
						return false;
					}
					await discard(local.folder.root, state.device, target);
					return true;
				});
			} catch {
				print(`Skipped expiry for ${local.facts.run}: cannot verify its record.`);
			}
		}
	}
	return { finish, expire, settled: () => pending };
}
