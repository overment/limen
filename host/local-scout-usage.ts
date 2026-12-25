import { open } from "node:fs/promises";
import { join } from "node:path";
import { LOCAL_SCOUT_USAGE_FILE } from "../extension/record.ts";

const COUNTS = ["start", "end", "toolCalls", "input", "output", "cacheRead"] as const;
const TEXTS = ["model", "reasoningEffort", "status", "question", "report"] as const;
export type LocalScoutUsage = Readonly<
	Record<(typeof COUNTS)[number], number> & Record<(typeof TEXTS)[number], string>
>;

const MOST_BYTES = 1024 * 1024;
const MOST_SCOUTS = 64;

function isUsage(value: unknown): value is LocalScoutUsage {
	const fields: Record<string, unknown> = { ...Object(value) };
	const counted = COUNTS.every((name) => Number.isSafeInteger(fields[name]) && Number(fields[name]) >= 0);
	return (
		counted && TEXTS.every((name) => typeof fields[name] === "string") && Number(fields.end) >= Number(fields.start)
	);
}

function usageOf(line: string): readonly LocalScoutUsage[] {
	try {
		const value: unknown = JSON.parse(line);
		return isUsage(value) ? [value] : [];
	} catch {
		return [];
	}
}

export async function localScoutsIn(record: string): Promise<readonly LocalScoutUsage[]> {
	try {
		const file = await open(join(record, LOCAL_SCOUT_USAGE_FILE), "r");
		try {
			const info = await file.stat();
			if (!info.isFile() || info.size > MOST_BYTES) {
				return [];
			}
			return (await file.readFile("utf8")).split("\n").flatMap(usageOf).slice(0, MOST_SCOUTS);
		} finally {
			await file.close();
		}
	} catch {
		return [];
	}
}
