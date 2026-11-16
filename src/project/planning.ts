import { readFileSync } from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";

/** Where planning files live: committed to Git (the default), or private in the canonical project root. */
export type PlanningSource = "committed" | "private";

/** The project setting is local cabinet state in `.limen/planning-source`, never a copy of planning files. */
export function planningSource(root: string): PlanningSource {
	return parsePlanningSource(readIfPresent(`${root}/.limen/planning-source`)?.trim() ?? "committed");
}

/** A job keeps the source recorded at spawn, even after the project setting changes. */
export function recordedPlanningSource(jobDir: string): PlanningSource {
	return parsePlanningSource(readIfPresent(`${jobDir}/planning-source`)?.trim() ?? "committed");
}

export function parsePlanningSource(value: string): PlanningSource {
	if (value !== "committed" && value !== "private") {
		throw new Error("planning source must be committed or private");
	}
	return value;
}

/** The job record this job's environment names in `root`, when that record names `checkout` as its worktree. */
export function ownJobDir(root: string, checkout: string): string | undefined {
	const id = process.env.LIMEN_JOB_ID;
	if (process.env.LIMEN_JOB !== "1" || !id || !/^[A-Za-z0-9._-]+$/.test(id)) {
		return;
	}
	const jobDir = `${root}/.limen/jobs/${id}`;
	const worktree = readIfPresent(`${jobDir}/worktree`)?.trim();
	return worktree && resolve(worktree) === resolve(checkout) ? jobDir : undefined;
}

/** Inside a job's own worktree, the recorded planning source and workspace repository from its job record in `root`. */
export function inheritedPlanning(
	root: string,
	checkout: string,
): { source: PlanningSource; repo?: string } | undefined {
	const jobDir = ownJobDir(root, checkout);
	if (!jobDir) {
		return;
	}
	const repo = readIfPresent(`${jobDir}/repo`)?.trim();
	return { source: recordedPlanningSource(jobDir), ...(repo ? { repo } : {}) };
}

/** Return the absolute path of a readable planning file inside the canonical root. Reject `..` and symlink escapes before the read. */
export async function privatePlanningFile(root: string, path: string): Promise<string> {
	const file = await findPlanningFile(root, path);
	if (!file) {
		throw new Error(`private planning file ${path} is not in ${root}`);
	}
	return file;
}

/**
 * The absolute path of a readable planning file inside `root`, or undefined when there is none, also when `root` itself
 * is gone (a pruned job worktree); an escape throws.
 */
async function findPlanningFile(root: string, path: string): Promise<string | undefined> {
	const absolute = resolve(root, path);
	if (path.split(/[\\/]/).includes("..") || !inside(resolve(root), absolute)) {
		throw new Error(`private planning path must be inside canonical root: ${path}`);
	}
	const [canonicalRoot, file] = await Promise.all([existingPath(root), existingPath(absolute)]);
	if (!canonicalRoot || !file) {
		return;
	}
	if (!inside(canonicalRoot, file)) {
		throw new Error(`private planning path escapes canonical root: ${path}`);
	}
	const info = await stat(file);
	if (!info.isFile() || !(info.mode & 0o444)) {
		throw new Error(`private planning file is not readable: ${path}`);
	}
	await readFile(file, "utf8");
	return absolute;
}

/** The real path of `path`, or undefined when it does not exist. */
function existingPath(path: string): Promise<string | undefined> {
	return realpath(path).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT" || error.code === "ENOTDIR") {
			return undefined;
		}
		throw error;
	});
}

/**
 * Read every `Ticket:` pointer in order. A pointer is a token that ends in `.md` once the quote marks, backticks and
 * sentence punctuation around it are removed; any other word after `Ticket:` is prose (`Ticket: the F1556 work`).
 */
export function ticketPointers(task: string): Array<{ path: string; pointer: string }> {
	return [...task.matchAll(/\bTicket:\s+(\S+)/g)].flatMap(([pointer, token]) => {
		const path = token?.replace(/^[(['"`‘“]+/, "").replace(/[.,;:!?)\]'"`’”]+$/, "");
		return path?.endsWith(".md") ? [{ path, pointer }] : [];
	});
}

/** The one line spawn and continue give when a ticket is in none of the places they looked in. */
export function missingTicket(path: string, places: readonly string[]): string {
	return `Ticket: ${path} is not in ${[...new Set(places)].join(" or ")}; commit it on the spawning branch or land it first`;
}

/** A checkout other than the plant that spawns a job, and where the job reads a ticket found there for its whole life. */
export type SpawningCheckout = { readonly root: string; readonly lasting: (path: string) => string | undefined };

/**
 * Check each `Ticket:` path in the task and replace it with an absolute path the job can read. A relative pointer
 * resolves in the spawning checkout first, then in the plant; an absolute one only in the root that holds it. The
 * escape checks apply to every root. A ticket in the spawning checkout counts only where `lasting` gives it a path.
 */
export async function privatePlanningTask(plant: string, task: string, checkout?: SpawningCheckout): Promise<string> {
	let result = task;
	for (const { pointer, path } of ticketPointers(task)) {
		const roots = [checkout?.root, plant].filter(
			(root): root is string => root !== undefined && (!isAbsolute(path) || inside(resolve(root), path)),
		);
		if (roots.length === 0) {
			await findPlanningFile(plant, path); // an absolute pointer outside every root: throws the escape error
		}
		let absolute: string | undefined;
		for (const root of roots) {
			const file = await findPlanningFile(root, path);
			absolute = file && root === checkout?.root ? checkout.lasting(relative(root, file)) : file;
			if (absolute) {
				break;
			}
		}
		if (!absolute) {
			throw new Error(missingTicket(path, roots));
		}
		result = result.replace(pointer, pointer.replace(path, absolute));
	}
	return result;
}

/** System-prompt lines for a session that reads private planning from the canonical root. */
export function privatePlanningGuidance(root: string): string {
	return [
		`Planning source: private. Read canonical planning in ${root}; do not copy, link, stage or commit it. Planning-commit instructions apply only to committed mode. Product-code Git requirements are unchanged.`,
		`Vision (read-only): ${root}/spec/vision.md`,
		`Board (read-only): ${root}/spec/build.md`,
		"",
	].join("\n");
}

function inside(base: string, file: string): boolean {
	const path = relative(base, file);
	return path !== "" && path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

function readIfPresent(file: string): string | undefined {
	try {
		return readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") {
			return;
		}
		throw error;
	}
}
