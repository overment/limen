import { createHash } from "node:crypto";
import { withoutSecrets } from "../github/without-secrets.ts";
import type { LocalScoutUsage } from "./local-scout-usage.ts";

type Parent = { readonly traceId: string; readonly spanId: string };
type Metrics = NonNullable<LocalScoutUsage["metrics"]>;

const INTERNAL_SPAN = 1;
const STATUS_OK = 1;
const STATUS_ERROR = 2;
const SPAN_HEX_DIGITS = 16;
const NANOS_PER_MS = 1_000_000n;
const WITH_A_REPORT = new Set(["complete", "cut"]);
const NO_COST = { input: 0, output: 0, input_cached_tokens: 0, total: 0 };

const unixNanos = (ms: number) => String(BigInt(ms) * NANOS_PER_MS);
const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const totalOf = (scouts: readonly LocalScoutUsage[], count: "input" | "output" | "cacheRead" | "toolCalls") =>
	scouts.reduce((sum, scout) => sum + scout[count], 0);

export function scoutTotals(scouts: readonly LocalScoutUsage[]) {
	if (!scouts.length) {
		return [];
	}
	const counts = {
		localScouts: scouts.length,
		localScoutsWithReport: scouts.filter(({ status }) => WITH_A_REPORT.has(status)).length,
		localScoutToolCalls: totalOf(scouts, "toolCalls"),
		localInputTokens: totalOf(scouts, "input"),
		localOutputTokens: totalOf(scouts, "output"),
		localCacheReadTokens: totalOf(scouts, "cacheRead"),
	};
	return Object.entries(counts).map(([name, count]) => ({
		key: `langfuse.trace.metadata.${name}`,
		value: { intValue: String(count) },
	}));
}

function metadata(fields: Readonly<Record<string, string | number | boolean | undefined>>) {
	return Object.entries(fields).flatMap(([key, value]) =>
		value === undefined ? [] : [attribute(`langfuse.observation.metadata.${key}`, String(value))],
	);
}

function measurements({ metrics, report }: LocalScoutUsage) {
	if (!metrics) {
		return [];
	}
	const { requests, tools, batch, afterBatch, repeatOf, reportBytes, sourceBytes } = metrics;
	const recordedBytes = Buffer.byteLength(report);
	const queues = requests.flatMap(({ queueMs }) => (queueMs === undefined ? [] : [queueMs]));
	const queueMs = queues.length && queues.length === requests.length ? queues.reduce((a, b) => a + b, 0) : undefined;
	return metadata({
		scoutBatch: batch,
		scoutId: metrics.scoutId,
		background: metrics.background,
		afterBatch,
		repeatOf,
		exactRepeat: repeatOf > 0,
		afterReturn: afterBatch > 0,
		modelCalls: requests.length,
		modelWaitMs: requests.reduce((sum, call) => sum + call.end - call.start, 0),
		serverQueueMs: queueMs,
		queueSamples: queues.length,
		endReason: metrics.reason,
		searchLimit: metrics.searchLimit,
		toolKinds: [...new Set(tools)].join(",") || "none",
		sourceBytes,
		reportBytes,
		recordedBytes,
		reportClipped: reportBytes < sourceBytes,
		recordClipped: recordedBytes < reportBytes,
	});
}

function requestSpans(parent: Parent, session: string, requests: Metrics["requests"]) {
	return requests.map(({ start, end, finish, queueMs, tokens }, index) => {
		const digest = createHash("sha256").update(`${parent.spanId}:request:${index}`).digest("hex");
		const failed = ["timeout", "cancelled", "stopped", "unavailable", "content_filter"].includes(finish);
		return {
			traceId: parent.traceId,
			parentSpanId: parent.spanId,
			spanId: digest.slice(0, SPAN_HEX_DIGITS),
			name: "limen.local-scout.request",
			kind: INTERNAL_SPAN,
			startTimeUnixNano: unixNanos(start),
			endTimeUnixNano: unixNanos(end),
			status: { code: failed ? STATUS_ERROR : STATUS_OK },
			attributes: [
				attribute("session.id", session),
				attribute("langfuse.observation.type", "span"),
				...metadata({
					turn: index + 1,
					finishReason: finish,
					clientWaitMs: end - start,
					serverQueueMs: queueMs,
					inputTokens: tokens?.input,
					outputTokens: tokens?.output,
					cacheReadTokens: tokens?.cacheRead,
				}),
			],
		};
	});
}

export function scoutSpans(
	parent: Parent,
	session: string,
	leadModel: string | undefined,
	scouts: readonly LocalScoutUsage[],
	secrets: readonly string[],
) {
	const clean = (text: string) => withoutSecrets(text, secrets);
	return scouts.flatMap((scout, index) => {
		const { input, output, cacheRead } = scout;
		const usage = { input, output, input_cached_tokens: cacheRead, total: input + output + cacheRead };
		const digest = createHash("sha256").update(`${parent.traceId}:local-scout:${index}`).digest("hex");
		const generation = {
			traceId: parent.traceId,
			parentSpanId: parent.spanId,
			spanId: digest.slice(0, SPAN_HEX_DIGITS),
			name: "limen.local-scout",
			kind: INTERNAL_SPAN,
			startTimeUnixNano: unixNanos(scout.start),
			endTimeUnixNano: unixNanos(scout.end),
			status: { code: WITH_A_REPORT.has(scout.status) ? STATUS_OK : STATUS_ERROR },
			attributes: [
				attribute("session.id", session),
				attribute("langfuse.observation.type", "generation"),
				attribute("langfuse.observation.model.name", clean(scout.model)),
				attribute("langfuse.observation.usage_details", JSON.stringify(usage)),
				attribute("langfuse.observation.cost_details", JSON.stringify(NO_COST)),
				attribute("langfuse.observation.metadata.costSource", "local"),
				...metadata({
					engine: scout.engine,
					scoutVariant: scout.variant ?? "unknown",
					trial: scout.variant === "guided" ? "brief" : undefined,
					leadModel: clean(leadModel ?? "unknown"),
				}),
				...measurements(scout),
				attribute("langfuse.observation.metadata.reasoningEffort", clean(scout.reasoningEffort)),
				attribute("langfuse.observation.metadata.scoutStatus", clean(scout.status)),
				attribute("langfuse.observation.metadata.toolCalls", String(scout.toolCalls)),
				attribute("langfuse.observation.input", JSON.stringify(clean(scout.question))),
				attribute("langfuse.observation.output", JSON.stringify(clean(scout.report))),
			],
		};
		return [generation, ...requestSpans(generation, session, scout.metrics?.requests ?? [])];
	});
}
