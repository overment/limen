import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, type FSWatcher, readFileSync, realpathSync, statSync, watch } from "node:fs";
import { basename, dirname, relative, resolve } from "node:path";
import { ownJobDir } from "./planning.ts";
export type GitWorktree = {
	readonly path: string;
	readonly branch?: string;
	readonly detached: boolean;
	readonly locked?: boolean;
	/** Git would drop this entry on `git worktree prune`: its folder is gone. */
	readonly prunable?: boolean;
};
type GitResult = { readonly stdout: string; readonly stderr: string; readonly status: number };
export function repoRoot(cwd: string): string {
	const result = git(cwd, ["rev-parse", "--show-toplevel"]);
	if (result.status !== 0) {
		if (result.stderr.includes("not a git repository")) {
			throw new Error(
				`not inside a Limen project: ${cwd}; run this command from your project repository or Limen workspace.`,
			);
		}
		throw new Error(result.stderr.trim() || result.stdout.trim() || "git rev-parse failed");
	}
	return result.stdout.trim();
}
export function workspaceRoot(cwd: string): string | undefined {
	const root = resolve(cwd);
	return existsSync(`${root}/.agents/limen`) && !isGitRepository(root) ? root : undefined;
}
/**
 * The plant of the caller's own job when `checkout` is that job's worktree: the environment names the job, and the job's
 * record in that plant names this checkout. The job's identity decides, not the Git layout: a hand-made linked worktree
 * is a plant of its own, and an environment of another plant's job names no record for this checkout.
 */
export function ownJobPlant(checkout: string): string | undefined {
	const context = process.env.LIMEN_CONTEXT_ROOT;
	return context && ownJobDir(context, checkout) ? context : undefined;
}
/** The plant whose `.limen/jobs` this folder answers to: a group's, a workspace, a job's own worktree's, or the checkout. */
export function limenRoot(cwd: string): string {
	if (process.env.LIMEN_GROUP_ID) {
		const root = process.env.LIMEN_CONTEXT_ROOT;
		const id = process.env.LIMEN_GROUP_ID;
		if (!root || !/^[A-Za-z0-9-]+$/.test(id)) {
			throw new Error("group routing context is incomplete");
		}
		const run = JSON.parse(readFileSync(`${root}/.limen/groups/${id}/run.json`, "utf8")) as {
			root: string;
			members: { id: string; team: string }[];
		};
		if (
			run.root !== root ||
			!run.members.some((member) => member.id === process.env.LIMEN_JOB_ID && member.team === process.env.LIMEN_TEAM_ID)
		) {
			throw new Error("group identity does not match the canonical cabinet");
		}
		return root;
	}
	const workspace = workspaceRoot(cwd);
	if (workspace) {
		return workspace;
	}
	const checkout = repoRoot(cwd);
	return ownJobPlant(checkout) ?? checkout;
}
export function isGitRepository(cwd: string): boolean {
	return git(cwd, ["rev-parse", "--show-toplevel"]).status === 0;
}
/** The Git folder a primary checkout shares with its worktrees; undefined outside a Git repository. */
export function gitCommonDir(cwd: string): string | undefined {
	const result = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
	return result.status === 0 ? result.stdout.trim() : undefined;
}
export function workspaceRepository(workspace: string, name: string): string {
	if (!name || basename(name) !== name || name === "." || name === "..") {
		throw new Error("--repo must name one immediate child repository");
	}
	const repository = resolve(workspace, name);
	if (repoRoot(repository) !== repository) {
		throw new Error(`--repo ${JSON.stringify(name)} must be a Git repository directly below the workspace`);
	}
	return repository;
}
export function branchExists(cwd: string, branch: string): boolean {
	requireGit(cwd, ["check-ref-format", "--branch", branch]);
	return git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).status === 0;
}
/**
 * Branches with commits not in HEAD by ancestry or patch-id (`git cherry` semantics), in five Git
 * processes per repository however many branches. Missing branches are absent: nothing to land.
 * Upstream patches are read from HEAD since the oldest unlanded commit; a cherry-pick is committed later.
 * Any Git failure rejects with Git's message.
 */
export async function unlandedBranches(cwd: string, branches: Iterable<string>): Promise<ReadonlySet<string>> {
	const wanted = new Set(branches);
	const tips = new Map<string, string[]>();
	for (const line of requireGit(cwd, ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads"]).stdout.split(
		"\n",
	)) {
		const [oid, ref] = [line.slice(0, line.indexOf(" ")), line.slice(line.indexOf(" ") + " refs/heads/".length)];
		if (wanted.has(ref)) {
			tips.set(oid, [...(tips.get(oid) ?? []), ref]);
		}
	}
	if (!tips.size) {
		return new Set();
	}
	const input = `${[...tips.keys()].join("\n")}\n`;
	const graph: CommitGraph = new Map();
	let oldest = Number.POSITIVE_INFINITY;
	for (const line of requireGit(cwd, ["log", "--format=%H %ct %P", "--stdin"], `${input}^HEAD\n`).stdout.split("\n")) {
		const [oid, time, ...parents] = line.split(" ");
		if (!oid || !time) {
			continue;
		}
		graph.set(oid, { parents, merge: parents.length > 1 });
		oldest = Math.min(oldest, Number(time));
	}
	if (!graph.size) {
		return new Set();
	}
	const oneDay = 86_400; // seconds of slack before the oldest unlanded commit
	const walk = ["log", "--no-merges", `--since=${oldest - oneDay}`, "--stdin"];
	const seen = new Set(
		requireGit(cwd, [...walk, "--format=%H"], `${input}HEAD\n`)
			.stdout.split("\n")
			.filter(Boolean),
	);
	const patchIds = new Map<string, string>();
	for (const line of (await patchIdLines(cwd, walk, `${input}HEAD\n`)).split("\n")) {
		const [patch, oid] = line.split(" ");
		if (patch && oid) {
			patchIds.set(oid, patch);
		}
	}
	const upstream = new Set([...patchIds].filter(([oid]) => !graph.has(oid)).map(([, patch]) => patch));
	const unlanded = new Set<string>();
	for (const [tip, refs] of tips) {
		if (!tipLanded(tip, graph, seen, patchIds, upstream)) {
			for (const ref of refs) {
				unlanded.add(ref);
			}
		}
	}
	return unlanded;
}
/**
 * `git <walk> -p | git patch-id --stable`: the log writes straight into patch-id's stdin, so the patch text, which can
 * pass Node's string limit on a large plant, never enters Node. Returns patch-id's lines.
 */
async function patchIdLines(cwd: string, walk: readonly string[], input: string): Promise<string> {
	const options = { cwd: resolve(cwd) };
	const ids = spawn(gitBin || "git", ["patch-id", "--stable"], options);
	const patches = [...walk, "-p", "--no-color", "--no-ext-diff", "--format=commit %H"];
	const log = spawn(gitBin || "git", patches, { ...options, stdio: ["pipe", ids.stdin, "pipe"] });
	// The log holds the pipe's write end now; Node closes its copy, so patch-id reads to the log's end.
	ids.stdin.destroy();
	log.stdin.on("error", () => {}).end(input); // a log that dies early reports through its exit
	const [patched, logged] = await Promise.allSettled([exited(ids, "patch-id"), exited(log, "log")]);
	// A dead patch-id kills the log by SIGPIPE, so patch-id's own failure is the cause.
	for (const end of [patched, logged]) {
		if (end.status === "rejected") {
			throw end.reason;
		}
	}
	return patched.status === "fulfilled" ? patched.value : "";
}
/** The child's stdout once it exits 0; Git's message when it does not start, exits non-zero or dies by a signal. */
function exited(child: ChildProcess, name: string): Promise<string> {
	return new Promise((done, fail) => {
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", fail);
		child.on("close", (code, signal) =>
			code === 0
				? done(stdout)
				: fail(new Error(stderr.trim() || `git ${name} ${signal ? `died by ${signal}` : `exited ${code}`}`)),
		);
	});
}
type CommitGraph = Map<string, { readonly parents: readonly string[]; readonly merge: boolean }>;
/** Walks the tip's unlanded commits; false at the first non-merge commit whose patch HEAD does not hold. */
function tipLanded(
	tip: string,
	graph: CommitGraph,
	seen: ReadonlySet<string>,
	patchIds: ReadonlyMap<string, string>,
	upstream: ReadonlySet<string>,
): boolean {
	const stack = [tip];
	const visited = new Set<string>();
	while (stack.length) {
		const oid = stack.pop() as string;
		const commit = graph.get(oid);
		if (!commit || visited.has(oid)) {
			continue;
		}
		visited.add(oid);
		stack.push(...commit.parents);
		if (commit.merge) {
			continue;
		}
		// Unseen means the dated walk missed it: stay unlanded. Seen without a patch id is an empty commit.
		const patch = patchIds.get(oid);
		if (!seen.has(oid) || (patch !== undefined && !upstream.has(patch))) {
			return false;
		}
	}
	return true;
}
export function branchCommit(cwd: string, branch: string): string {
	return requireGit(cwd, ["rev-parse", `refs/heads/${branch}`]).stdout.trim();
}
/** The full ids of the commits that `branch` adds to `base`; none when Git cannot tell. */
export function branchCommits(cwd: string, base: string, branch: string): string[] {
	const result = git(cwd, ["rev-list", `${base}..refs/heads/${branch}`]);
	return result.status === 0 ? result.stdout.split("\n").filter(Boolean) : [];
}
export function commitHasFile(cwd: string, commit: string, path: string): boolean {
	return git(cwd, ["cat-file", "-t", `${commit}:${path}`]).stdout.trim() === "blob";
}
export function listWorktrees(cwd: string): readonly GitWorktree[] {
	const fields = requireGit(cwd, ["worktree", "list", "--porcelain", "-z"]).stdout.split("\0");
	const worktrees: GitWorktree[] = [];
	let path: string | undefined;
	let branch: string | undefined;
	let detached = false;
	let locked = false;
	let prunable = false;
	const finish = () => {
		if (path) {
			worktrees.push({
				path,
				detached,
				...(branch ? { branch } : {}),
				...(locked ? { locked } : {}),
				...(prunable ? { prunable } : {}),
			});
		}
		path = undefined;
		branch = undefined;
		detached = false;
		locked = false;
		prunable = false;
	};
	for (const field of fields) {
		if (field.startsWith("worktree ")) {
			finish();
			path = field.slice("worktree ".length);
		} else if (field.startsWith("branch refs/heads/")) {
			branch = field.slice("branch refs/heads/".length);
		} else if (field === "detached") {
			detached = true;
		} else if (field === "locked" || field.startsWith("locked ")) {
			locked = true;
		} else if (field === "prunable" || field.startsWith("prunable ")) {
			prunable = true;
		}
	}
	finish();
	return worktrees;
}
export function worktreeForBranch(cwd: string, branch: string): GitWorktree | undefined {
	return listWorktrees(cwd).find((worktree) => worktree.branch === branch);
}
export function addNewWorktree(cwd: string, path: string, branch: string): void {
	requireGit(cwd, ["worktree", "add", "-b", branch, path, "HEAD"]);
}
export function addBranchWorktree(cwd: string, path: string, branch: string): void {
	requireGit(cwd, ["worktree", "add", path, branch]);
}
export function addDetachedWorktree(cwd: string, path: string, ref: string): void {
	requireGit(cwd, ["worktree", "add", "--detach", path, ref]);
}
/** Removes a worktree that Git knows, with its uncommitted files. */
export function removeWorktree(cwd: string, path: string): void {
	requireGit(cwd, ["worktree", "remove", "--force", path]);
}
export function pruneWorktrees(cwd: string): void {
	requireGit(cwd, ["worktree", "prune"]);
}
/** Deletes a local branch whatever its merge state; the caller has proven it landed. */
export function deleteBranch(cwd: string, branch: string): void {
	requireGit(cwd, ["branch", "-D", "--", branch]);
}
export function headCommit(cwd: string): string {
	return requireGit(cwd, ["rev-parse", "HEAD"]).stdout.trim();
}
/** Whether HEAD reaches `commit`; an unknown commit reaches nothing. */
export function headReaches(cwd: string, commit: string): boolean {
	return git(cwd, ["merge-base", "--is-ancestor", commit, "HEAD"]).status === 0;
}
/** A full commit SHA for `ref`: a full SHA as given, or a short SHA, branch, tag or other revision that Git resolves. */
export function resolveCommit(cwd: string, ref: string, option: string): string {
	if (/^[0-9a-f]{40}$/.test(ref)) {
		return ref;
	}
	const result = ref.startsWith("-") ? undefined : git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
	if (result?.status !== 0) {
		throw new Error(`${option} ${JSON.stringify(ref)} names no commit in ${cwd}`);
	}
	return result.stdout.trim();
}
export const NO_COMMIT = "this repository has no commit yet; commit once, then spawn.";
export function hasCommit(cwd: string): boolean {
	return git(cwd, ["rev-parse", "--verify", "HEAD"]).status === 0;
}
export function spawnBaseCommit(cwd: string): string {
	const result = git(cwd, ["rev-parse", "--verify", "HEAD"]);
	if (result.status === 0) {
		return result.stdout.trim();
	}
	const branch = git(cwd, ["symbolic-ref", "--quiet", "HEAD"]);
	if (branch.status === 0 && git(cwd, ["show-ref", "--verify", "--quiet", branch.stdout.trim()]).status === 1) {
		throw new Error(NO_COMMIT);
	}
	throw new Error(result.stderr.trim() || result.stdout.trim() || "git rev-parse failed");
}
export function currentBranch(cwd: string): string {
	return requireGit(cwd, ["symbolic-ref", "--short", "HEAD"]).stdout.trim();
}
export function mergeBranch(cwd: string, branch: string): string {
	requireGit(cwd, ["check-ref-format", "--branch", branch]);
	return requireGit(cwd, ["merge", "--no-edit", branch]).stdout.trimEnd();
}
/** Abort a merge that stopped half way; with no merge in progress it does nothing. */
export function abortMerge(cwd: string): void {
	git(cwd, ["merge", "--abort"]);
}
/** Uncommitted paths, untracked files included; `staged` lists the paths whose change is already in the index. */
export function dirtyPaths(cwd: string): { readonly paths: readonly string[]; readonly staged: readonly string[] } {
	const fields = requireGit(cwd, [
		"--no-optional-locks",
		"status",
		"--porcelain",
		"-z",
		"--untracked-files=all",
	]).stdout.split("\0");
	const paths: string[] = [];
	const staged: string[] = [];
	for (let index = 0; index < fields.length; index++) {
		const field = fields[index] ?? "";
		if (field.length < 4) {
			continue;
		}
		paths.push(field.slice(3));
		if (field[0] !== " " && field[0] !== "?") {
			staged.push(field.slice(3));
		}
		// A rename or copy names its source path in the next field.
		if ((field[0] === "R" || field[0] === "C") && fields[index + 1]) {
			paths.push(fields[++index] ?? "");
		}
	}
	return { paths, staged };
}
/** Paths that merging `branch` into HEAD changes: every path the branch changed since their merge base. */
export function mergePaths(cwd: string, branch: string): ReadonlySet<string> {
	return new Set(
		requireGit(cwd, ["diff", "--name-only", "-z", "--no-renames", `HEAD...${branch}`])
			.stdout.split("\0")
			.filter(Boolean),
	);
}
export function commitList(cwd: string, base: string, branch: string): string | undefined {
	const result = git(cwd, ["log", "--oneline", `${base}..${branch}`]);
	return result.status === 0 ? result.stdout.trimEnd() : undefined;
}
/** Those of `paths` (relative to the top of `cwd`'s repository) that are, or hold, a file Git tracks. */
export function trackedPaths(cwd: string, paths: readonly string[]): ReadonlySet<string> {
	const files = requireGit(cwd, ["ls-files", "-z", "--", ...paths]).stdout.split("\0");
	return new Set(paths.filter((path) => files.some((file) => file === path || file.startsWith(`${path}/`))));
}
/** Commits only `paths`, as they are in the working tree, beside whatever else is staged or changed; returns the short SHA. */
export function commitPaths(cwd: string, paths: readonly string[], message: string): string {
	requireGit(cwd, ["add", "-A", "--", ...paths]);
	requireGit(cwd, ["commit", "--quiet", "-m", message, "--", ...paths]);
	return requireGit(cwd, ["rev-parse", "--short", "HEAD"]).stdout.trim();
}
/**
 * A worktree's Git state, read without refreshing its index. `none`: no folder, or a folder that is no Git checkout (no
 * `.git`, or one Git does not accept), so it holds no uncommitted Git work. Any other Git failure reads as dirty.
 */
export function worktreeState(cwd: string): "clean" | "dirty" | "none" {
	if (!existsSync(`${cwd}/.git`)) {
		return "none";
	}
	const result = git(cwd, ["--no-optional-locks", "status", "--porcelain"]);
	if (result.status === 0) {
		return result.stdout.trim() === "" ? "clean" : "dirty";
	}
	return result.stderr.includes("not a git repository") ? "none" : "dirty";
}
// Without a working watch, a cached clean or dirty answer is read again after this long.
const TREE_RECHECK_MS = 60_000;
export type WorktreeCache = {
	read(tree: string): "clean" | "dirty" | "none";
	close(): void;
};
/**
 * The clean or dirty answer for one worktree, read again only after the worktree or its Git folder changed. Node has a
 * native recursive watch only on macOS and Windows; elsewhere its fallback holds one open watch per file, which keeps
 * the process alive and can use up the system's watch limit. There, and without a watch on both folders, the answer
 * is read again after `recheckMs`.
 */
export function worktreeCache(platform = process.platform, recheckMs = TREE_RECHECK_MS): WorktreeCache {
	const native = platform === "darwin" || platform === "win32";
	let tree = "";
	let answer: "clean" | "dirty" | "none" | undefined;
	let readAt = 0;
	let stale = true;
	let watchers: FSWatcher[] = [];
	let wanted = 0;
	const close = () => {
		for (const watcher of watchers) {
			watcher.close();
		}
		watchers = [];
	};
	const open = (path: string) => {
		close();
		// A linked worktree keeps its index in a Git folder outside the tree; a main checkout's `.git` is inside it.
		const folders = native ? [path, gitFolder(path)].filter((folder) => folder !== undefined) : [];
		wanted = folders.length;
		for (const folder of folders) {
			try {
				const watcher = watch(folder, { recursive: true }, () => {
					stale = true;
				});
				watcher.unref();
				watcher.on("error", () => {
					watcher.close();
					watchers = watchers.filter((other) => other !== watcher);
					stale = true;
				});
				watchers.push(watcher);
			} catch {
				// The slow recheck still answers.
			}
		}
	};
	const read = (path: string) => {
		if (path !== tree) {
			tree = path;
			stale = true;
			open(path);
		}
		const watched = native && watchers.length === wanted;
		if (answer !== undefined && !stale && (watched || Date.now() - readAt < recheckMs)) {
			return answer;
		}
		// A change during the read marks the answer stale again.
		stale = false;
		answer = worktreeState(path);
		readAt = Date.now();
		return answer;
	};
	return { read, close };
}
/** The Git folder of a checkout: `.git` itself, or the folder a linked worktree's `.git` file names. */
function gitFolder(tree: string): string | undefined {
	const dotGit = `${tree}/.git`;
	try {
		if (statSync(dotGit).isDirectory()) {
			return;
		}
		const named = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
		return named ? resolve(tree, named) : undefined;
	} catch {
		return;
	}
}
export function liveDiffstat(cwd: string, branch: string): string {
	const result = git(cwd, ["diff", "--stat", `HEAD...${branch}`]);
	return result.status === 0 ? result.stdout.trim() : `(unavailable: ${result.stderr.trim() || "git diff failed"})`;
}
export function ticketAuthor(
	cwd: string,
	ticket: string,
): { path: string; commit: string; name: string; email: string } {
	const root = repoRoot(cwd);
	const absolute = resolve(realpathSync(cwd), ticket);
	// Git reports the physical root (e.g. /private/var on macOS). Resolve directory
	// aliases too, but leave the filename literal so tracked symlinks keep their identity.
	const parent = dirname(absolute);
	const path = relative(root, resolve(existsSync(parent) ? realpathSync(parent) : parent, basename(absolute)));
	if (!path || path === ".." || path.startsWith("../")) {
		throw new Error("ticket path must be a file inside this repository");
	}
	if (git(root, ["cat-file", "-t", `HEAD:${path}`]).stdout.trim() !== "blob") {
		throw new Error(`ticket author unavailable: ${path} is not a committed file at HEAD`);
	}
	if (requireGit(root, ["rev-parse", "--is-shallow-repository"]).stdout.trim() === "true") {
		throw new Error("ticket author unavailable: shallow history; fetch complete history first");
	}
	// A copy files a new ticket; follow renames, but stop at copies.
	const [commit, name, email] = requireGit(root, [
		"log",
		"--follow",
		"--diff-filter=AC",
		"-1",
		"--format=%H%x00%an%x00%ae",
		"HEAD",
		"--",
		`:(literal)${path}`,
	])
		.stdout.trimEnd()
		.split("\0");
	if (!commit || !name || !email) {
		throw new Error(`ticket author unavailable: no creation author found for ${path}`);
	}
	return { path, commit, name, email };
}
function requireGit(cwd: string, args: readonly string[], input?: string): GitResult {
	const result = git(cwd, args, input);
	if (result.status !== 0) {
		throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args[0]} failed`);
	}
	return result;
}
let gitBin = "";
function git(cwd: string, args: readonly string[], input?: string): GitResult {
	const run = (bin: string) =>
		spawnSync(bin, args, {
			cwd: resolve(cwd),
			encoding: "utf8",
			maxBuffer: Number.POSITIVE_INFINITY,
			...(input === undefined ? {} : { input }),
		});
	const miss = (error: Error | undefined) => !!error && "code" in error && error.code === "ENOENT";
	let result = run(gitBin || "git");
	// ENOENT: try the same binary once more before the absolute-path fallback below.
	if (miss(result.error)) {
		result = run(gitBin || "git");
	}
	if (miss(result.error) && !gitBin) {
		const fallback = ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"].find((path) => existsSync(path));
		if (fallback) {
			gitBin = fallback;
			result = run(fallback);
		}
	} else if (!gitBin && !result.error) {
		gitBin = "git";
	}
	if (result.error) {
		throw miss(result.error) ? new Error("git is not on PATH") : result.error;
	}
	return { stdout: result.stdout ?? "", stderr: result.stderr ?? "", status: result.status ?? 1 };
}
