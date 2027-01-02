import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GIT_TIME_LIMIT_MS, variablesThatKeepGitInTheCheckout, withoutLocalGitVariables } from "./git-environment.ts";
import { BOUNDARY_FILE, FETCHED_BASES_FILE } from "./record.ts";
import type { Role } from "./roles.ts";
import { isProjectSkill } from "./skills.ts";

export type GuideBoundary = {
	readonly branch: string;
	readonly base: string;
	readonly start: string;
	readonly ruleFile: string;
	readonly guidesOfEveryRun: readonly string[];
	readonly fetchedBases?: readonly string[];
};

const READS_THE_REAL_HISTORY = { GIT_NO_REPLACE_OBJECTS: "1" };
const TEXTS = ["branch", "base", "start", "ruleFile"] as const;

export const isAGuide = (path: string) => path.endsWith(".md");
export const protectedGuide = (paths: readonly string[], path: string) => paths.includes(path) || isProjectSkill(path);

export function readBoundary(recordDir: string): GuideBoundary | undefined {
	const path = join(recordDir, BOUNDARY_FILE);
	if (!existsSync(path)) {
		return undefined;
	}
	const fields: Partial<Record<string, unknown>> = JSON.parse(readFileSync(path, "utf8"));
	const [branch, base, start, ruleFile] = TEXTS.map((name) => fields[name]);
	const { guidesOfEveryRun } = fields;
	const texts =
		typeof branch === "string" && typeof base === "string" && typeof start === "string" && typeof ruleFile === "string";
	if (!texts || !Array.isArray(guidesOfEveryRun) || !guidesOfEveryRun.every((each) => typeof each === "string")) {
		throw new Error(`${path} does not hold the guides that this run may change.`);
	}
	return { branch, base, start, ruleFile, guidesOfEveryRun };
}

export function fetchedBasesIn(recordDir: string): readonly string[] {
	const path = join(recordDir, FETCHED_BASES_FILE);
	const commits: unknown = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : [];
	if (!Array.isArray(commits) || !commits.every((each) => typeof each === "string")) {
		throw new Error(`${path} does not list the base commits that the host fetched.`);
	}
	return commits;
}

function mayChange(role: Role, { ruleFile, guidesOfEveryRun }: GuideBoundary, path: string): boolean {
	const protectedPath = protectedGuide(guidesOfEveryRun, path);
	if (role === "maintainer") {
		return path !== ruleFile && (protectedPath || isAGuide(path));
	}
	return !protectedPath;
}

function pathsThatDifferFrom(commit: string, branch: string, checkout: string): ReadonlySet<string> | string {
	const env = {
		...withoutLocalGitVariables(),
		...variablesThatKeepGitInTheCheckout(checkout),
		...READS_THE_REAL_HISTORY,
	};
	const argv = ["diff", "--name-only", "--no-renames", "--no-ext-diff", "-z", commit, `refs/heads/${branch}`, "--"];
	const git = spawnSync("git", argv, { cwd: checkout, env, timeout: GIT_TIME_LIMIT_MS, encoding: "utf8" });
	const reason = (git.stderr ?? "").trim().split("\n")[0] || git.error?.message || "no reason given";
	return git.status === 0
		? new Set(git.stdout.split("\0").filter(Boolean))
		: `Git could not compare ${branch} with ${commit} (${reason}).`;
}

export type ChangeOutsideTheRole = { readonly path: string; readonly mayFollowFromTheTask: boolean };

export function changesOutsideTheRole(
	role: Role,
	boundary: GuideBoundary,
	checkout: string,
): readonly ChangeOutsideTheRole[] {
	const sinceTheStart = pathsThatDifferFrom(boundary.start, boundary.branch, checkout);
	const fromTheBase = pathsThatDifferFrom(boundary.base, boundary.branch, checkout);
	if (typeof sinceTheStart === "string" || typeof fromTheBase === "string") {
		const problems = [sinceTheStart, fromTheBase].filter((each) => typeof each === "string");
		return problems.map((path) => ({ path, mayFollowFromTheTask: false }));
	}
	const changesMoreThanTheGuides = [...fromTheBase].some((path) => !protectedGuide(boundary.guidesOfEveryRun, path));
	const mayFollowFromTheTask = role === "builder" && changesMoreThanTheGuides;
	const outside = [...sinceTheStart].filter((path) => fromTheBase.has(path) && !mayChange(role, boundary, path));
	const bases = outside.length > 0 ? (boundary.fetchedBases ?? []) : [];
	const fromEachFetchedBase = bases
		.map((commit) => pathsThatDifferFrom(commit, boundary.branch, checkout))
		.filter((paths) => typeof paths !== "string");
	return outside
		.filter((path) => fromEachFetchedBase.every((paths) => paths.has(path)))
		.map((path) => ({ path, mayFollowFromTheTask }));
}

const whereItGoesBackTo = ({ start, base, fetchedBases = [] }: GuideBoundary) =>
	`as it was at ${start}, the start of this run, or as it is at ${[base, ...fetchedBases].join(" or ")} if you merged the base`;

export function questionAboutTheGuides(boundary: GuideBoundary, listed: readonly string[]): string {
	return [
		"finish did not end the run. A run with the role maintainer changes the guides and project skills, and this run changed:",
		...listed,
		`Keep only a correction that your own change makes necessary: a guide names something that you renamed or removed, or a check of the project fails without it. Put everything else in these files back ${whereItGoesBackTo(boundary)}, and commit that. Say in your summary what you corrected, why, and what else the guides should say. Then call finish again. It asks this once for each guide.`,
	].join("\n");
}

const WHAT_A_ROLE_MAY_CHANGE: Partial<Record<Role, string>> = {
	builder:
		"A run with the role maintainer changes the guides and project skills. A builder may only correct one that its own change makes wrong, and this branch changes nothing else:",
	maintainer: "A maintainer changes guides and nothing else, and this run changed:",
};
const WHO_CHANGES_IT: Partial<Record<Role, string>> = {
	builder: "Say in your summary what the guides should say.",
	maintainer: "Say in your summary what else needs a change. A builder changes code, and the owner the rule file.",
};

export function refusalOfTheChanges(role: Role, boundary: GuideBoundary, listed: readonly string[]): string {
	return [
		`finish did not end the run. ${WHAT_A_ROLE_MAY_CHANGE[role]}`,
		...listed,
		`Put each one back ${whereItGoesBackTo(boundary)}, commit that, then call finish again. ${WHO_CHANGES_IT[role]} If you cannot, call finish with the outcome blocked.`,
	].join("\n");
}
