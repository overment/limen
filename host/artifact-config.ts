import { objectAt, textAt, wholeNumberAbove0, wrong } from "./config-fields.ts";

export type ArtifactRecipe = {
	readonly command: string;
	readonly toolchainDigest?: string;
	readonly timeoutMs: number;
	readonly keep: number;
};
export type ArtifactRecipes = Readonly<Record<string, ArtifactRecipe>>;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MOST_MS_OF_A_TIMER = 2 ** 31 - 1;

export type MergeCheck = Pick<ArtifactRecipe, "command" | "timeoutMs">;
export type MergeChecks = Readonly<Record<string, MergeCheck>>;

function entries(value: unknown, field: string, repositories: readonly string[], sandbox: string) {
	const names = objectAt(value, field, repositories);
	if (sandbox === "none" || !Object.keys(names).length) {
		throw wrong(field, "needs a sandbox and at least one listed repository");
	}
	return Object.entries(names);
}

function commandOf(fields: Readonly<Record<string, unknown>>, field: string): MergeCheck {
	const { command } = fields;
	if (typeof command !== "string" || !command.trim() || command.includes("\0")) {
		throw wrong(`${field}.command`, "must be a nonblank shell command with no NUL");
	}
	const timeoutMs =
		"timeoutMs" in fields ? wholeNumberAbove0(fields.timeoutMs, `${field}.timeoutMs`) : DEFAULT_TIMEOUT_MS;
	if (timeoutMs > MOST_MS_OF_A_TIMER) {
		throw wrong(`${field}.timeoutMs`, `must not exceed ${MOST_MS_OF_A_TIMER}`);
	}
	return { command, timeoutMs };
}

export function mergeChecks(value: unknown, repositories: readonly string[], sandbox: string): MergeChecks {
	const checks: Record<string, MergeCheck> = {};
	for (const [name, entry] of entries(value, "mergeCheck", repositories, sandbox)) {
		const field = `mergeCheck.${name}`;
		checks[name.toLowerCase()] = commandOf(objectAt(entry, field, ["command", "timeoutMs"]), field);
	}
	return checks;
}

export function artifactRecipes(value: unknown, repositories: readonly string[], sandbox: string): ArtifactRecipes {
	const recipes: Record<string, ArtifactRecipe> = {};
	for (const [name, entry] of entries(value, "baseArtifacts", repositories, sandbox)) {
		const field = `baseArtifacts.${name}`;
		const fields = objectAt(entry, field, ["command", "toolchainDigest", "timeoutMs", "keep"]);
		const { command, timeoutMs } = commandOf(fields, field);
		const keep = wholeNumberAbove0(fields.keep, `${field}.keep`);
		const identity =
			"toolchainDigest" in fields
				? { toolchainDigest: textAt(fields.toolchainDigest, `${field}.toolchainDigest`, /^(?!0{64}$)[a-f0-9]{64}$/) }
				: {};
		recipes[name.toLowerCase()] = { command, ...identity, keep, timeoutMs };
	}
	return recipes;
}
