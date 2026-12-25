import { lstatSync } from "node:fs";
import { join } from "node:path";

export const LOCAL_GIT_VARIABLES = [
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	"GIT_CONFIG",
	"GIT_CONFIG_PARAMETERS",
	"GIT_CONFIG_COUNT",
	"GIT_OBJECT_DIRECTORY",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_IMPLICIT_WORK_TREE",
	"GIT_GRAFT_FILE",
	"GIT_INDEX_FILE",
	"GIT_NO_REPLACE_OBJECTS",
	"GIT_REPLACE_REF_BASE",
	"GIT_PREFIX",
	"GIT_SHALLOW_FILE",
	"GIT_COMMON_DIR",
] as const;

export const GIT_TIME_LIMIT_MS = 15_000;

const isLocalGitVariable = (name: string) => LOCAL_GIT_VARIABLES.some((local) => local === name);

export function withoutLocalGitVariables(
	environment: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string | undefined> {
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !isLocalGitVariable(name)));
}

export function variablesThatKeepGitInTheCheckout(checkout: string): Record<string, string> {
	const git = join(checkout, ".git");
	return lstatSync(git, { throwIfNoEntry: false })?.isDirectory() ? { GIT_COMMON_DIR: git } : {};
}
