import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { MOST_SCOUT_MS, MOST_SCOUT_TOOL_CALLS } from "../extension/local-scout-grant.ts";
import { LOCAL_SCOUT_USAGE_FILE, SCOUT_OFFER_FILE } from "../extension/record.ts";
import {
	type Batch,
	ENDINGS,
	FINISHES,
	INTERRUPTIONS,
	type ScoutEnd,
	type ScoutMetrics,
	type ScoutRequest,
	SEARCH_LIMITS,
	TOOL_KINDS,
} from "../extension/scout-metrics.ts";
import { SCOUT_OFFERS, type ScoutOffer } from "../extension/scout-trial.ts";

const COUNTS = ["start", "end", "toolCalls", "input", "output", "cacheRead"] as const;
const TEXTS = ["model", "reasoningEffort", "status", "question", "report"] as const;
type Core = Readonly<Record<(typeof COUNTS)[number], number> & Record<(typeof TEXTS)[number], string>>;
type Metrics = ScoutMetrics &
	Batch & { readonly reason: ScoutEnd; readonly sourceBytes: number; readonly reportBytes: number };
export type LocalScoutUsage = Core & {
	readonly engine?: "custom" | "pi";
	readonly variant?: "baseline" | "guided" | "unknown";
	readonly metrics?: Metrics;
};

const MOST_BYTES = 1024 * 1024;
const MOST_SCOUTS = 64;

const count = (value: unknown, limit = Number.MAX_SAFE_INTEGER): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= limit;
const fields = (value: unknown): Record<string, unknown> => ({ ...Object(value) });

function requestOf(value: unknown, earliest: number, latest: number): ScoutRequest | undefined {
	const { start, end, finish, queueMs, tokens } = fields(value);
	const known = [...FINISHES, ...INTERRUPTIONS].find((item) => item === finish);
	if (!known || !count(start, latest) || start < earliest || !count(end, latest) || end < start) {
		return undefined;
	}
	const { input, output, cacheRead } = fields(tokens);
	const usage = count(input) && count(output) && count(cacheRead) ? { input, output, cacheRead } : undefined;
	return {
		start,
		end,
		finish: known,
		...(typeof queueMs === "number" && queueMs >= 0 && queueMs <= MOST_SCOUT_MS ? { queueMs } : {}),
		...(usage ? { tokens: usage } : {}),
	};
}

function requestsOf(values: unknown, core: Core) {
	if (!Array.isArray(values) || values.length > MOST_SCOUT_TOOL_CALLS + 1) {
		return undefined;
	}
	const requests: ScoutRequest[] = [];
	for (const value of values) {
		const request = requestOf(value, requests.at(-1)?.end ?? core.start, core.end);
		if (!request) {
			return undefined;
		}
		requests.push(request);
	}
	return requests;
}

function metricsOf(value: unknown, core: Core): Metrics | undefined {
	const data = fields(value);
	const { batch, afterBatch, repeatOf, sourceBytes, reportBytes } = data;
	if (!count(batch, 12) || batch === 0 || !count(afterBatch, batch - 1) || !count(repeatOf, batch - 1)) {
		return undefined;
	}
	if (!count(sourceBytes) || !count(reportBytes, sourceBytes) || reportBytes < Buffer.byteLength(core.report)) {
		return undefined;
	}
	const reason = ENDINGS.find((item) => item === data.reason);
	const searchLimit = SEARCH_LIMITS.find((item) => item === data.searchLimit);
	const requests = requestsOf(data.requests, core);
	if (!reason || !searchLimit || !requests || !Array.isArray(data.tools) || data.tools.length > MOST_SCOUT_TOOL_CALLS) {
		return undefined;
	}
	const tools = data.tools.map((name: unknown) => TOOL_KINDS.find((kind) => kind === name) ?? "other");
	if (tools.length !== core.toolCalls) {
		return undefined;
	}
	const { scoutId, background } = data;
	const dispatch = count(scoutId, 12) && scoutId > 0 && typeof background === "boolean" ? { scoutId, background } : {};
	return { reason, searchLimit, requests, tools, batch, afterBatch, repeatOf, sourceBytes, reportBytes, ...dispatch };
}

function variantOf({ trial, variant }: Record<string, unknown>) {
	if (trial === "brief" && (variant === undefined || variant === "guided")) {
		return "guided";
	}
	return trial === undefined && variant === "baseline" ? "baseline" : "unknown";
}

function isUsage(value: unknown): value is Core {
	const fields: Record<string, unknown> = { ...Object(value) };
	const counted = COUNTS.every((name) => Number.isSafeInteger(fields[name]) && Number(fields[name]) >= 0);
	return (
		counted && TEXTS.every((name) => typeof fields[name] === "string") && Number(fields.end) >= Number(fields.start)
	);
}

function usageOf(line: string): readonly LocalScoutUsage[] {
	try {
		const value: unknown = JSON.parse(line);
		if (!isUsage(value)) {
			return [];
		}
		const data = fields(value);
		const { start, end, input, output, cacheRead, toolCalls, model, reasoningEffort, status, question, report } = value;
		const metrics = metricsOf(data.metrics, value);
		const engine = data.engine === undefined ? "custom" : data.engine;
		return [
			{
				start,
				end,
				input,
				output,
				cacheRead,
				toolCalls,
				model,
				reasoningEffort,
				status,
				question,
				report,
				...(engine === "pi" || engine === "custom" ? { engine } : {}),
				variant: variantOf(data),
				...(metrics ? { metrics } : {}),
			},
		];
	} catch {
		return [];
	}
}

export async function scoutOfferIn(record: string): Promise<ScoutOffer | undefined> {
	try {
		const file = await open(
			join(record, SCOUT_OFFER_FILE),
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const info = await file.stat();
			if (!info.isFile() || info.nlink !== 1 || info.size > 32) {
				return undefined;
			}
			const value = await file.readFile("utf8");
			return SCOUT_OFFERS.find((offer) => value === offer);
		} finally {
			await file.close();
		}
	} catch {
		return undefined;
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
