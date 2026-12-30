import { dirname, join } from "node:path";

export const FIXED_PROMPT_FILE = "AGENTS.override.md";
const CHECKOUT_FOLDER = "code";
const RUN_HOME_FOLDER = "home";
const RUN_TEMP_FOLDER = "tmp";

type WorkFolder = {
	readonly work: string;
	readonly fixedPrompt: string;
	readonly home: string;
	readonly temp: string;
};

export const artifactsOf = (work: string, commit: string) => join(work, "base-artifacts", commit);
export const checkoutOf = (work: string) => join(work, CHECKOUT_FOLDER);

export function workFolderOf(code: string): WorkFolder {
	const work = dirname(code);
	return {
		work,
		fixedPrompt: join(work, FIXED_PROMPT_FILE),
		home: join(work, RUN_HOME_FOLDER),
		temp: join(work, RUN_TEMP_FOLDER),
	};
}
