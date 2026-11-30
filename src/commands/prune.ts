import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, readlink, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { retainedGroupJob } from "../job/group-cabinet.ts";
import { isTerminal } from "../job/job.ts";
import { worktreeLock } from "../job/publication.ts";
import { appendLimenLog } from "../job/record.ts";
import {
	deleteBranch,
	type GitWorktree,
	limenRoot,
	listWorktrees,
	localBranches,
	pruneWorktrees,
	unlandedBranches,
	workspaceRepository,
} from "../project/git.ts";
import { retireWindow } from "../project/limits.ts";
import { STARTUP_GRACE_MS, startingJob } from "../runtime/reap.ts";

export async function pruneCommand(args: readonly string[], cwd: string): Promise<void> {
	const retire = args.includes("--retire"),
		dryRun = args.includes("--dry-run");
	if (args.some((value) => value !== "--retire" && value !== "--dry-run")) {
		throw new Error("prune accepts no arguments, --retire, or --retire --dry-run");
	}
	if (dryRun && !retire) {
		throw new Error("prune --dry-run requires --retire");
	}
	if (!retire) {
		const lines = await pruneFinishedWorktrees(limenRoot(cwd));
		for (const line of lines) {
			console.log(pruneLine(line));
		}
		const removals = lines.filter((line) => !line.kept);
		console.log(
			removals.length === 0
				? "no finished worktrees"
				: `pruned ${removals.length} finished worktree${removals.length === 1 ? "" : "s"}`,
		);
		return;
	}
	const { ids, branches, held } = await retireFinishedJobs(limenRoot(cwd), dryRun);
	const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
	if (dryRun) {
		for (const id of ids) {
			console.log(`would retire ${id}`);
		}
		console.log(
			`would retire ${plural(ids.length, "job record", "job records")}, delete ${plural(branches, "landed branch", "landed branches")}, keep ${plural(held, "branch", "branches")} a worktree holds`,
		);
		return;
	}
	await writeFile(`${limenRoot(cwd)}/.limen/retire-armed`, `${new Date().toISOString()}\n`);
	console.log(ids.length === 0 ? "no finished jobs to retire" : `retired ${plural(ids.length, "job", "jobs")}`);
	if (branches) {
		console.log(`deleted ${plural(branches, "landed branch", "landed branches")}`);
	}
}

/** The automatic retire pass runs at most once in this time for each plant. */
const RETIRE_EVERY_MS = 60 * 60_000;
/**
 * The automatic retire pass that a job's setup starts (F977): at most once an hour for each plant, it retires the
 * records `prune --retire` would that ended longer ago than the retire window. It writes one line to the job's log: what
 * it retired, or why it did nothing. Two passes that overlap are safe: each takes a record or branch only once. It
 * retires nothing until one manual `limen prune --retire` armed the plant: every plant on a seat runs the same Limen, and
 * the first pass in an old plant deletes years of records, so that first pass is the owner's act.
 */
export async function retireOldJobs(jobDir: string, root: string): Promise<void> {
	const [start, stamp] = [Date.now(), `${root}/.limen/last-retire`];
	const window = retireWindow(root);
	const last = (await stat(stamp).catch(() => undefined))?.mtimeMs ?? 0;
	if (typeof window === "string") {
		return appendLimenLog(jobDir, `retire: off: ${window}`);
	}
	if (!existsSync(`${root}/.limen/retire-armed`)) {
		const days = +(window / 86_400_000).toFixed(2);
		return appendLimenLog(jobDir, `retire: not armed: run limen prune --retire once to start the ${days} d retire`);
	}
	if (start - last < RETIRE_EVERY_MS) {
		const minutes = Math.round((start - last) / 60_000);
		return appendLimenLog(jobDir, `retire: skipped: the last pass started ${minutes} min ago`);
	}
	await writeFile(stamp, `${new Date(start).toISOString()}\n${basename(jobDir)}\n`);
	const age = `ended over ${+(window / 86_400_000).toFixed(2)} d ago with the branch landed or deleted`;
	const line = await retireFinishedJobs(root, false, start - window).then(
		({ ids, branches }) =>
			ids.length === 0
				? `retire: nothing to retire: no done, failed or stopped record outside an open group ${age}`
				: `retire: retired ${ids.length} records ${age}, deleted ${branches} landed branches: ${ids.join(" ")}`,
		(error: unknown) => `retire failed: ${error instanceof Error ? error.message.trim() : String(error)}`,
	);
	await appendLimenLog(jobDir, `${line} (${((Date.now() - start) / 1000).toFixed(1)} s)`);
}
/** Ended records with a landed or deleted branch, outside an open group; with `endedBefore`, only those ended earlier. */
async function retireFinishedJobs(
	root: string,
	dryRun: boolean,
	endedBefore = Number.POSITIVE_INFINITY,
): Promise<{ readonly ids: readonly string[]; readonly branches: number; readonly held: number }> {
	const jobsRoot = `${root}/.limen/jobs`,
		finished: { id: string; repository: string; branch: string }[] = [],
		repositories = new Map<string, string>();
	for (const id of (await jobIds(jobsRoot)).sort()) {
		const jobDir = `${jobsRoot}/${id}`;
		const [state, branch, repo, ended] = await Promise.all([
			text(`${jobDir}/state`),
			text(`${jobDir}/branch`),
			text(`${jobDir}/repo`),
			endedAt(jobDir),
		]);
		if (!isTerminal(state) || ended >= endedBefore || (await retainedGroupJob(jobDir))) {
			continue;
		}
		try {
			const repository = !branch ? root : (repositories.get(repo) ?? (repo ? workspaceRepository(root, repo) : root));
			if (branch) {
				repositories.set(repo, repository);
			}
			finished.push({ id, repository, branch });
		} catch {}
	}
	// A failed landed check throws: retiring nothing must not read as nothing to retire.
	const unlanded = new Map<string, ReadonlySet<string>>();
	for (const repository of new Set(finished.map((job) => job.repository))) {
		const own = finished.filter((job) => job.repository === repository && job.branch);
		unlanded.set(
			repository,
			await unlandedBranches(
				repository,
				own.map((job) => job.branch),
			),
		);
	}
	const retired = finished.filter((job) => !unlanded.get(job.repository)?.has(job.branch));
	// Branches go before records: a record names the finished worktree that may still hold its branch.
	const landed = new Map(retired.filter((job) => job.branch).map((job) => [`${job.repository}\0${job.branch}`, job]));
	const results = await deleteLandedBranches(root, [...landed.values()], dryRun);
	const taken = dryRun ? retired : await takeRecords(root, retired);
	return {
		ids: taken.map((job) => job.id),
		branches: results.filter((result) => !result.kept).length,
		held: results.filter((result) => result.checkout).length,
	};
}

/** When a record ended: its `finished-at`, else when its state last changed. */
async function endedAt(jobDir: string): Promise<number> {
	return (
		Date.parse(await text(`${jobDir}/finished-at`)) ||
		((await stat(`${jobDir}/state`).catch(() => undefined))?.mtimeMs ?? 0)
	);
}
/**
 * Moves each record out of the jobs folder in one rename, then deletes it: a pass cut short leaves no half record, and
 * the next pass deletes what it left. Returns the records this call moved; one another pass took first is not among them.
 */
async function takeRecords<T extends { readonly id: string }>(root: string, records: readonly T[]): Promise<T[]> {
	const trash = `${root}/.limen/retired`;
	if (records.length > 0) {
		await mkdir(trash, { recursive: true });
	}
	const taken: T[] = [];
	for (const record of records) {
		if (
			await rename(`${root}/.limen/jobs/${record.id}`, `${trash}/${record.id}-${randomUUID()}`).then(
				() => true,
				() => false,
			)
		) {
			taken.push(record);
		}
	}
	for (const name of await readdir(trash).catch(() => [])) {
		await rm(`${trash}/${name}`, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
	}
	return taken;
}
/**
 * One path that prune removed, or that it kept though no job keeps it: the job that recorded it, when one did, and why
 * no job kept it or why it stays.
 */
export type PruneLine = {
	readonly path: string;
	readonly jobDir: string | undefined;
	readonly reason: string;
	readonly kept?: boolean;
};
/** Why prune removes a worktree some job recorded; a job that keeps it never gets here. */
type PruneOwners = Map<string, { readonly jobDir: string; readonly reason: string }>;
export function pruneLine(line: PruneLine): string {
	const job = line.jobDir ? basename(line.jobDir) : "none";
	return `${line.kept ? "kept" : "pruned"} ${line.path} (job ${job}): ${line.reason}`;
}
/**
 * Prunes, writes each line to this job's log and each removal to the log of the job whose worktree went; returns the
 * removals. A kept worktree is kept again at every spawn, so its own log does not hear it each time.
 */
export async function pruneForJob(jobDir: string, root: string, keep: readonly string[]): Promise<number> {
	const lines = await pruneFinishedWorktrees(root, keep);
	for (const each of lines) {
		const line = pruneLine(each);
		await appendLimenLog(jobDir, line);
		if (!each.kept && each.jobDir && each.jobDir !== jobDir) {
			await appendLimenLog(each.jobDir, line).catch(() => {});
		}
	}
	return lines.filter((line) => !line.kept).length;
}
export async function pruneFinishedWorktrees(root: string, keep: readonly string[] = []): Promise<PruneLine[]> {
	const jobsRoot = `${root}/.limen/jobs`;
	const keepPaths = new Set<string>();
	for (const path of keep) {
		keepPaths.add(await resolved(path));
	}
	const { repositories, removals, owners } = await removeUnstartedRecords(root, jobsRoot);
	const use = worktreeUse();
	for (const repository of repositories) {
		removals.push(...(await pruneRepositoryWorktrees(repository, jobsRoot, keepPaths, owners, use)));
	}
	return removals;
}
/**
 * The one rule every removal obeys: a job keeps its record and its worktree while it is starting, running, or in an
 * open group. Starting is a record with no state whose spawner lives or whose startup grace runs. Prune does not ask
 * whether a running job's process lives; the sweep finalizes a dead job first.
 */
async function jobKeeps(jobDir: string, state: string): Promise<boolean> {
	if (state) {
		return !isTerminal(state) || retainedGroupJob(jobDir);
	}
	const startedAt = Date.parse(await text(`${jobDir}/started-at`));
	if ((Number.isFinite(startedAt) && Date.now() - startedAt < STARTUP_GRACE_MS) || (await startingJob(jobDir))) {
		return true;
	}
	return retainedGroupJob(jobDir);
}
type LandedBranch = { readonly repository: string; readonly branch: string };
type BranchUse = { busy?: string; worktrees: Set<string> };
type BranchDecision = { readonly branch: string; readonly kept?: string; readonly checkout?: string };
/**
 * Deletes each landed `limen/*` branch and the finished worktree that holds it, since Git keeps a checked-out branch.
 * The caller has proven every branch landed. A branch stays while a job that names it keeps it, or while a checkout no
 * job recorded holds it. Decides under the worktree lock, as prune does. Returns why each kept branch stays, and the
 * checkout that holds it. A dry run decides the same without the lock and changes nothing.
 */
export async function deleteLandedBranches(
	root: string,
	landed: readonly LandedBranch[],
	dryRun = false,
): Promise<BranchDecision[]> {
	const jobsRoot = `${root}/.limen/jobs`;
	const trashRoots = new Set<string>();
	const decide = async () => {
		const uses = await branchUses(jobsRoot);
		const checkouts = new Map<string, readonly GitWorktree[]>();
		const present = new Map<string, ReadonlySet<string>>();
		const decided: BranchDecision[] = [];
		for (const target of landed) {
			present.set(target.repository, present.get(target.repository) ?? localBranches(target.repository));
			const exists = present.get(target.repository)?.has(target.branch) === true;
			decided.push(await deleteLandedBranch(target, uses.get(target.branch), exists, checkouts, trashRoots, dryRun));
		}
		return decided;
	};
	const results = dryRun ? await decide() : await worktreeLock(jobsRoot, decide);
	for (const trashRoot of trashRoots) {
		await emptyTrash(trashRoot);
	}
	return results;
}
/** Deletes one landed branch and moves the finished worktree that holds it out of reach, or says why it stays. */
async function deleteLandedBranch(
	{ repository, branch }: LandedBranch,
	use: BranchUse | undefined,
	exists: boolean,
	checkouts: Map<string, readonly GitWorktree[]>,
	trashRoots: Set<string>,
	dryRun: boolean,
): Promise<BranchDecision> {
	if (!branch.startsWith("limen/") || use?.busy || !exists) {
		return { branch, kept: use?.busy ? `job ${use.busy} still uses it` : "not a present limen/ branch" };
	}
	if (!checkouts.has(repository)) {
		if (!dryRun) {
			pruneWorktrees(repository);
		}
		// A dry run does not prune, so it skips the entries a prune would drop.
		checkouts.set(
			repository,
			listWorktrees(repository).filter((worktree) => !worktree.prunable),
		);
	}
	const holder = checkouts.get(repository)?.find((worktree) => worktree.branch === branch);
	const path = holder ? await resolved(holder.path) : undefined;
	if (path && (holder?.locked || !use?.worktrees.has(path))) {
		return { branch, kept: `it is checked out at ${path}${holder?.locked ? ", which is locked" : ""}`, checkout: path };
	}
	if (dryRun) {
		return { branch };
	}
	try {
		if (path) {
			trashRoots.add(dirname(path));
			await detach(path);
			pruneWorktrees(repository);
		}
		deleteBranch(repository, branch);
		return { branch };
	} catch (error) {
		return { branch, kept: error instanceof Error ? error.message.trim() : String(error) };
	}
}
/** For each recorded branch: a job that keeps it, and the worktrees its other jobs left. */
async function branchUses(jobsRoot: string): Promise<Map<string, BranchUse>> {
	const uses = new Map<string, BranchUse>();
	for (const id of await jobIds(jobsRoot)) {
		const jobDir = `${jobsRoot}/${id}`;
		const [branch, state, worktree] = await Promise.all([
			text(`${jobDir}/branch`),
			text(`${jobDir}/state`),
			text(`${jobDir}/worktree`),
		]);
		if (!branch) {
			continue;
		}
		const use = uses.get(branch) ?? { worktrees: new Set<string>() };
		uses.set(branch, use);
		if (await jobKeeps(jobDir, state)) {
			use.busy ??= id;
		} else if (worktree) {
			use.worktrees.add(await resolved(worktree));
		}
	}
	return uses;
}
/**
 * Removes each record that never got a state and no longer starts, and says why the worktree it named goes. Names the
 * repositories whose worktrees the prune visits: those of jobs with a state, else the root.
 */
async function removeUnstartedRecords(
	root: string,
	jobsRoot: string,
): Promise<{ repositories: Set<string>; removals: PruneLine[]; owners: PruneOwners }> {
	const repositories = new Set<string>();
	const removals: PruneLine[] = [];
	const owners: PruneOwners = new Map();
	for (const id of await jobIds(jobsRoot)) {
		const jobDir = `${jobsRoot}/${id}`;
		const state = await text(`${jobDir}/state`);
		if (state) {
			const repo = await text(`${jobDir}/repo`);
			repositories.add(repo ? workspaceRepository(root, repo) : root);
			continue;
		}
		if (await jobKeeps(jobDir, state)) {
			continue;
		}
		const tree = await text(`${jobDir}/worktree`);
		if (tree) {
			owners.set(await resolved(tree), { jobDir, reason: "its record never got a state and was removed" });
		}
		await rm(jobDir, { recursive: true, force: true });
		removals.push({ path: jobDir, jobDir, reason: "record never got a state and its spawner is gone" });
	}
	if (repositories.size === 0) {
		repositories.add(root);
	}
	return { repositories, removals, owners };
}
/**
 * Removes the worktrees and leftover folders in the repository's Limen worktree root that no job keeps. It lists them
 * first and reads the job records second, under the worktree lock: a job publishes its record before Git makes its
 * worktree, and a job that reuses a worktree publishes under the same lock. A removal is one rename out of reach there;
 * the slow delete runs after the lock.
 */
async function pruneRepositoryWorktrees(
	repository: string,
	jobsRoot: string,
	keepPaths: ReadonlySet<string>,
	removedOwners: PruneOwners,
	use: (path: string) => Promise<string | undefined>,
): Promise<PruneLine[]> {
	const worktreeRoot = await resolved(`${dirname(repository)}/.${basename(repository)}-limen-worktrees`);
	const candidates = await removalCandidates(repository, worktreeRoot);
	const removals = await worktreeLock(jobsRoot, async () => {
		const { kept, owners } = await worktreeClaims(jobsRoot, keepPaths);
		const detached: PruneLine[] = [];
		for (const [path, registered] of candidates) {
			// A worktree a kept job made inside its own worktree stays with it.
			if ([...kept].some((keptPath) => path === keptPath || path.startsWith(`${keptPath}/`))) {
				continue;
			}
			const owner = owners.get(path) ?? removedOwners.get(path);
			const busy = await use(path);
			if (busy) {
				kept.add(path);
				detached.push({ path, jobDir: owner?.jobDir, reason: busy, kept: true });
				continue;
			}
			if (!(await detach(path))) {
				continue;
			}
			const reason = registered ? "no job records this worktree" : "directory is not a registered Git worktree";
			detached.push({ path, jobDir: owner?.jobDir, reason: owner?.reason ?? reason });
		}
		// Git forgets the moved worktrees before a job can claim their paths again.
		pruneWorktrees(repository);
		return detached;
	});
	await emptyTrash(worktreeRoot);
	return removals;
}
/**
 * Every path prune may remove, parents first, and whether Git registers it: unlocked worktrees under the root, then the
 * root's other folders. Dot entries belong to Limen: removals in progress.
 */
async function removalCandidates(repository: string, worktreeRoot: string): Promise<Map<string, boolean>> {
	const candidates = new Map<string, boolean>();
	const registered = new Set<string>();
	const primary = await resolved(repository);
	for (const worktree of listWorktrees(repository)) {
		const path = await resolved(worktree.path);
		registered.add(path);
		const inRoot = path.startsWith(`${worktreeRoot}/`) && !path.slice(worktreeRoot.length + 1).startsWith(".");
		if (path !== primary && inRoot && !worktree.locked) {
			candidates.set(path, true);
		}
	}
	for (const name of await readdir(worktreeRoot).catch(() => [])) {
		const path = await resolved(resolve(worktreeRoot, name));
		if (!(name.startsWith(".") || registered.has(path))) {
			candidates.set(path, false);
		}
	}
	return new Map([...candidates].sort(([left], [right]) => left.length - right.length));
}
/** The worktrees jobs keep, with `keepPaths`; for each other recorded worktree, the latest record and why it goes. */
async function worktreeClaims(
	jobsRoot: string,
	keepPaths: ReadonlySet<string>,
): Promise<{ kept: Set<string>; owners: PruneOwners }> {
	const kept = new Set(keepPaths);
	const owners: PruneOwners = new Map();
	for (const id of (await jobIds(jobsRoot)).sort()) {
		const jobDir = `${jobsRoot}/${id}`;
		const recorded = await text(`${jobDir}/worktree`);
		if (!recorded) {
			continue;
		}
		const path = await resolved(recorded);
		const state = await text(`${jobDir}/state`);
		if (await jobKeeps(jobDir, state)) {
			kept.add(path);
		} else {
			owners.set(path, { jobDir, reason: `job ${state || "has no state"}` });
		}
	}
	return { kept, owners };
}
/**
 * Why a worktree no job keeps is still in use, or undefined: a process has its working directory in it (a coordinator
 * runs a land check in a finished job's worktree), or a file in it outside `node_modules` and `.git` changed within the
 * quiet window, an hour unless `LIMEN_PRUNE_QUIET_MS` says otherwise. The working directories are read once per prune,
 * and only when a worktree asks. A read that fails keeps every worktree for this prune: an empty or partial list must
 * not read as "no process".
 */
function worktreeUse(): (path: string) => Promise<string | undefined> {
	const set = Number(process.env.LIMEN_PRUNE_QUIET_MS || Number.NaN);
	const [quiet, now] = [set >= 0 ? set : 60 * 60_000, Date.now()];
	let directories: Promise<ReadonlyMap<string, string> | string> | undefined;
	return async (path) => {
		directories ??= workingDirectories();
		const listed = await directories;
		if (typeof listed === "string") {
			return `the process list could not be read (${listed}), so every worktree stays this round`;
		}
		for (const [directory, pid] of listed) {
			if (directory === path || directory.startsWith(`${path}/`)) {
				return `process ${pid} works in it`;
			}
		}
		const changed = quiet > 0 ? await changedSince(path, now - quiet) : undefined;
		return changed && `${relative(path, changed)} changed within the last ${Math.round(quiet / 60_000)} min`;
	};
}
/**
 * Each process's working directory and its pid, as far as this user may see: `lsof` on macOS, `/proc` on Linux. A
 * failed read returns why it failed instead.
 */
async function workingDirectories(): Promise<ReadonlyMap<string, string> | string> {
	const found = new Map<string, string>();
	if (process.platform === "linux") {
		const pids = await readdir("/proc").catch((error: unknown) => String(error));
		if (typeof pids === "string") {
			return pids;
		}
		// A process of another user denies its link; this user's processes are the ones that work in its worktrees.
		for (const pid of pids.filter((name) => /^\d+$/.test(name))) {
			const directory = await readlink(`/proc/${pid}/cwd`).catch(() => "");
			if (directory) {
				found.set(directory, pid);
			}
		}
		return found;
	}
	// One `lsof` call for every process: a pid line, then the cwd line. It exits 1 when some process denies the read or
	// nothing matches; any other end (a timeout, a signal, a missing binary, a full buffer) leaves the list unknown.
	const [output, failed] = await new Promise<[string, string]>((done) =>
		execFile("lsof", ["-w", "-d", "cwd", "-F", "pn"], { timeout: 10_000, maxBuffer: 64 << 20 }, (error, out) => {
			const plain = !error || (error.code === 1 && !error.killed && !error.signal);
			done([String(out ?? ""), plain ? "" : `lsof: ${error.message.split("\n")[0]}`]);
		}),
	);
	if (failed) {
		return failed;
	}
	let pid = "";
	for (const line of output.split("\n")) {
		if (line.startsWith("p")) {
			pid = line.slice(1);
		} else if (line.startsWith("n/")) {
			found.set(line.slice(1), pid);
		}
	}
	return found;
}
/** The first file below `folder`, outside `node_modules` and `.git`, that changed after `since`. */
async function changedSince(folder: string, since: number): Promise<string | undefined> {
	for (const entry of await readdir(folder, { withFileTypes: true }).catch(() => [])) {
		const path = join(folder, entry.name);
		if (entry.name === "node_modules" || entry.name === ".git") {
			continue;
		}
		const found = entry.isDirectory()
			? await changedSince(path, since)
			: ((await lstat(path).catch(() => undefined))?.mtimeMs ?? 0) > since && path;
		if (found) {
			return found;
		}
	}
	return;
}
/** Moves a worktree out of every job's reach in one rename beside it; false when it is gone already. */
function detach(path: string): Promise<boolean> {
	return rename(path, `${dirname(path)}/.pruned-${randomUUID()}`).then(
		() => true,
		() => false,
	);
}
/** Deletes every moved worktree in the folder: this prune's, and any an earlier prune could not finish. */
async function emptyTrash(folder: string): Promise<void> {
	for (const name of await readdir(folder).catch(() => [])) {
		if (name.startsWith(".pruned-")) {
			// A process that still writes there can fail the delete; the next prune tries again.
			await rm(`${folder}/${name}`, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
		}
	}
}

async function jobIds(jobsRoot: string): Promise<string[]> {
	const entries = await readdir(jobsRoot, { withFileTypes: true }).catch((error: unknown) => {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") {
			return [];
		}
		throw error;
	});
	return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}
function resolved(path: string): Promise<string> {
	return realpath(path).then(
		(value) => value,
		() => resolve(path),
	);
}
function text(path: string): Promise<string> {
	return readFile(path, "utf8").then(
		(value) => value.trim(),
		() => "",
	);
}
