import { dirname, join, relative, resolve, sep } from "node:path";
import { guardOf, type PathGuard } from "./path-guard.ts";
import type { PiToolFactories } from "./pi-tools.ts";
import type { RunRecord } from "./record.ts";

export const PROJECT_SKILLS = ".agents/skills";
export const isProjectSkill = (path: string) => path === PROJECT_SKILLS || path.startsWith(`${PROJECT_SKILLS}/`);
export const limenSkills = (work: string) => join(work, "skills");
export const baseSkills = (work: string) => join(work, "project-skills");
export type SkillSource = "limen" | "checkout" | "base";

export function skillPathsOf(code: string, sources: readonly SkillSource[] = []): string[] {
	const work = dirname(code);
	const folders = { limen: limenSkills(work), checkout: join(code, PROJECT_SKILLS), base: baseSkills(work) };
	return sources.map((source) => folders[source]);
}

export function logSkillCollisions(
	{ loadSkills }: PiToolFactories,
	record: RunRecord,
	code: string,
	sources: readonly SkillSource[] = [],
): void {
	if (!sources.length) {
		return;
	}
	if (!loadSkills) {
		throw new Error("This engine cannot report skill collisions. It needs loadSkills.");
	}
	const skillPaths = skillPathsOf(code, sources);
	const result = loadSkills({ cwd: dirname(code), agentDir: record.dir, skillPaths, includeDefaults: false });
	for (const { collision } of result.diagnostics) {
		if (collision) {
			record.log(`Skill collision: ${JSON.stringify(collision)}`);
		}
	}
}

const inside = (path: string, root: string) => path === root || path.startsWith(`${root}${sep}`);

export function readGuard(code: string, fixedPrompt: string, sources: readonly SkillSource[] = []): PathGuard {
	const work = dirname(code);
	const project = join(code, PROJECT_SKILLS);
	const folders = skillPathsOf(code, sources);
	const guard = guardOf([code, fixedPrompt, ...folders], "the read tool");
	const hasProject = sources.includes("checkout") || sources.includes("base");
	const snapshot = baseSkills(work);
	const pinned = guardOf([snapshot], "the read tool");
	function check(path: string) {
		const skill = hasProject && inside(path, project);
		const root = skill ? project : (folders.find((folder) => inside(path, folder)) ?? code);
		const parts = relative(root, path).split(sep);
		if (inside(path, root) && parts.some((part) => part.startsWith("."))) {
			throw new Error(`${path} is hidden from the read tool.`);
		}
		return skill ? pinned(join(snapshot, ...parts)) : undefined;
	}
	return (path) => {
		const fromBase = check(resolve(path));
		if (fromBase) {
			return fromBase;
		}
		const real = guard(path);
		return check(real) ?? real;
	};
}
