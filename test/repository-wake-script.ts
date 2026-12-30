import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const WAKE_FOLDER = join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "repository");
export const WAKE_SCRIPT = join(WAKE_FOLDER, "limen-wake.mjs");
export const WAKE_WORKFLOW = join(WAKE_FOLDER, "limen-wake.yml");

export type WakeWorld = {
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly readEvent: () => unknown;
	readonly readRule: () => string;
	readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
	readonly now: () => number;
	readonly sleep: (ms: number) => Promise<void>;
	readonly log: (line: string) => void;
	readonly output: (line: string) => void;
};
type NamesOfTheScript = {
	readonly needsOwnerLabel: string;
	readonly branchPrefix: string;
	readonly questionLine: string;
	readonly markStart: string;
	readonly reviewer: string;
	readonly approve: string;
	readonly ruleFile: string;
	readonly mergeByAPerson: string;
};
type WakeScript = {
	readonly NAMES: NamesOfTheScript;
	readonly find: (world: WakeWorld) => Promise<number>;
	readonly send: (world: WakeWorld) => Promise<number>;
	readonly firstTextLine: (body: string) => string;
	readonly mentionsIn: (body: string) => string[];
	readonly isDue: (since: number, now: number) => boolean;
};

const FUNCTIONS_OF_THE_SCRIPT = ["find", "send", "firstTextLine", "mentionsIn", "isDue"];

function isTheWakeScript(module: unknown): module is WakeScript {
	if (typeof module !== "object" || module === null) {
		return false;
	}
	const exported: Readonly<Record<string, unknown>> = { ...module };
	const names = exported.NAMES;
	const functions = FUNCTIONS_OF_THE_SCRIPT.every((name) => typeof exported[name] === "function");
	return functions && typeof names === "object" && names !== null;
}

export async function loadTheWakeScript(file = WAKE_SCRIPT): Promise<WakeScript> {
	const module: unknown = await import(pathToFileURL(file).href);
	if (!isTheWakeScript(module)) {
		throw new Error(`${file} does not export ${FUNCTIONS_OF_THE_SCRIPT.join(", ")} and NAMES.`);
	}
	return module;
}
