import { createHash } from "node:crypto";
import { outcomesOf, ROLES, type Role } from "../extension/roles.ts";
import type { ScoutOffer } from "../extension/scout-trial.ts";
import { withoutSecrets } from "../github/without-secrets.ts";
import { OUTCOMES_THAT_THE_LOOP_WRITES } from "../loop/world.ts";
import { scoutSpans, scoutTotals } from "./local-scout-trace.ts";
import type { LocalScoutUsage } from "./local-scout-usage.ts";
import type { PiUsage } from "./pi-usage.ts";
import { type Measurement, traceDimensions } from "./trace-dimensions.ts";

export type Attempt = {
	readonly measurement?: Measurement;
	readonly repository?: string;
	readonly issue: number;
	readonly issueTitle?: string;
	readonly run?: string;
	readonly build?: string;
	readonly attempt: number;
	readonly role: Role;
	readonly machine: string;
	readonly started: number | undefined;
	readonly endedAt: number | null;
	readonly model: string | undefined;
	readonly outcome: string;
	readonly summary?: string;
};

const ENGINE_LABEL = /^([a-zA-Z0-9_.-]{1,64})\/([a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,127}) \S+$/;
const TRACE_HEX_DIGITS = 32;
const SPAN_HEX_DIGITS = 16;
const INTERNAL_SPAN = 1;
const STATUS_UNSET = 0;
const STATUS_OK = 1;
const STATUS_ERROR = 2;
const RESPONSE_STATUS = { unknown: STATUS_UNSET, ok: STATUS_OK, error: STATUS_ERROR };
const NAME = "limen.attempt";
const NANOS_PER_MS = 1_000_000n;
const MOST_TITLE_CHARS = 256;
const MOST_SUMMARY_CHARS = 16_000;

const positive = (n: number | null | undefined): n is number =>
	typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const unixNanos = (ms: number) => String(BigInt(ms) * NANOS_PER_MS);
const attribute = (key: string, stringValue: string) => ({ key, value: { stringValue } });
const metadataKey = (name: string) => `langfuse.trace.metadata.${name}`;
const metadata = (name: string, value: string) => attribute(metadataKey(name), value);

const scrubText = (text: string, secrets: readonly string[], limit?: number) => {
	const clean = withoutSecrets(text, secrets);
	return limit !== undefined && clean.length > limit ? clean.slice(0, limit) : clean;
};

function scrubValue(value: unknown, secrets: readonly string[]): unknown {
	if (typeof value === "string") {
		return withoutSecrets(value, secrets);
	}
	if (Array.isArray(value)) {
		return value.map((item) => scrubValue(item, secrets));
	}
	if (typeof value === "object" && value !== null) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrubValue(item, secrets)]));
	}
	return value;
}

const jsonOf = (value: unknown, secrets: readonly string[]) => JSON.stringify(scrubValue(value, secrets));

const PI_COUNTS = [
	["modelCalls", "piModelCalls"],
	["input", "piInputTokens"],
	["output", "piOutputTokens"],
	["cacheRead", "piCacheReadTokens"],
	["cacheWrite", "piCacheWriteTokens"],
	["totalTokens", "piTotalTokens"],
	["toolCalls", "piToolCalls"],
	["toolFailures", "piToolFailures"],
] as const;

function countsOf(usage: PiUsage) {
	return PI_COUNTS.flatMap(([field, name]) => {
		const count = usage[field];
		if (count === undefined || !Number.isSafeInteger(count) || count < 0) {
			return [];
		}
		return [{ key: metadataKey(name), value: { intValue: String(count) } }];
	});
}

function summaryOf(
	run: Attempt,
	{ host, repository: cleanRepo }: ReturnType<typeof traceDimensions>["identity"],
	outcome: string,
	usage: PiUsage,
	secrets: readonly string[],
) {
	const { issue, issueTitle, role, attempt, summary } = run;
	const cleanTitle = issueTitle ? scrubText(issueTitle, secrets, MOST_TITLE_CHARS) : undefined;
	const traceName = cleanRepo
		? `${cleanRepo}#${issue} · ${role} ${attempt}: ${outcome}`
		: `${role} ${attempt}: ${outcome}`;
	const input = jsonOf(
		{
			...(cleanRepo ? { repository: cleanRepo, issue } : {}),
			...(cleanTitle ? { issueTitle: cleanTitle } : {}),
			role,
			attempt,
			host,
			...(usage.userPrompt !== undefined ? { prompt: usage.userPrompt } : {}),
			...(usage.systemPrompt !== undefined ? { system: usage.systemPrompt } : {}),
		},
		secrets,
	);
	const counts = PI_COUNTS.flatMap(([field]) => {
		const n = usage[field];
		return n !== undefined && Number.isSafeInteger(n) && n >= 0 ? [[field, n]] : [];
	});
	const output = jsonOf(
		{
			outcome,
			...Object.fromEntries(counts),
			...(summary ? { summary: scrubText(summary, secrets, MOST_SUMMARY_CHARS) } : {}),
			...(usage.finalOutput !== undefined ? { finalOutput: usage.finalOutput } : {}),
		},
		secrets,
	);
	return [
		attribute("langfuse.trace.name", traceName),
		attribute("langfuse.observation.type", "agent"),
		attribute("langfuse.trace.input", input),
		attribute("langfuse.trace.output", output),
		attribute("langfuse.observation.input", input),
		attribute("langfuse.observation.output", output),
	];
}

type Parent = { readonly traceId: string; readonly spanId: string };

function generations(parent: Parent, session: string, run: Attempt, usage: PiUsage, secrets: readonly string[]) {
	const { started, endedAt } = run;
	const { responses } = usage;
	const [, provider, model] = ENGINE_LABEL.exec(run.model ?? "") ?? [];
	if (!responses || !positive(started) || !positive(endedAt) || !provider || !model) {
		return [];
	}
	const matches = (r: (typeof responses)[number]) =>
		r.provider === provider && r.model === model && r.start >= started && r.end <= endedAt;
	if (responses.length !== usage.modelCalls || !responses.every(matches)) {
		return [];
	}
	type Counted = (typeof responses)[number];
	const details = (parts: Counted["tokens"] | NonNullable<Counted["estimate"]>) =>
		JSON.stringify({
			input: parts.input,
			output: parts.output,
			input_cached_tokens: parts.cacheRead,
			input_cache_creation: parts.cacheWrite,
			total: "totalTokens" in parts ? parts.totalTokens : parts.total,
		});
	return responses.map(({ start, end, status, tokens, estimate, stopReason, errorMessage, input, output }, index) => {
		const digest = createHash("sha256").update(`${parent.traceId}:response:${index}`).digest("hex");
		const cleanError = errorMessage ? scrubText(errorMessage, secrets, 2000) : undefined;
		return {
			traceId: parent.traceId,
			parentSpanId: parent.spanId,
			spanId: digest.slice(0, SPAN_HEX_DIGITS),
			name: "limen.response",
			kind: INTERNAL_SPAN,
			startTimeUnixNano: unixNanos(start),
			endTimeUnixNano: unixNanos(end),
			status: { code: RESPONSE_STATUS[status], ...(cleanError ? { message: cleanError } : {}) },
			attributes: [
				attribute("session.id", session),
				attribute("langfuse.observation.type", "generation"),
				attribute("langfuse.observation.model.name", model),
				attribute("langfuse.observation.usage_details", details(tokens)),
				...(estimate
					? [
							attribute("langfuse.observation.cost_details", details(estimate)),
							attribute(
								"langfuse.observation.metadata.costSource",
								estimate.fromProvider ? "pi-provider-reported" : "pi-estimate",
							),
						]
					: []),
				...(input && input.length > 0 ? [attribute("langfuse.observation.input", jsonOf(input, secrets))] : []),
				...(output !== undefined ? [attribute("langfuse.observation.output", jsonOf(output, secrets))] : []),
				...(stopReason
					? [attribute("langfuse.observation.metadata.stopReason", scrubText(stopReason, secrets, 64))]
					: []),
				...(cleanError ? [attribute("langfuse.observation.metadata.errorMessage", cleanError)] : []),
			],
		};
	});
}

function toolSpans(parent: Parent, session: string, run: Attempt, usage: PiUsage, secrets: readonly string[]) {
	const { started, endedAt } = run;
	const { tools } = usage;
	if (!tools || tools.length === 0 || !positive(started) || !positive(endedAt)) {
		return [];
	}
	return tools.flatMap((tool, index) => {
		if (
			!positive(tool.start) ||
			!positive(tool.end) ||
			tool.start < started ||
			tool.end > endedAt ||
			tool.end < tool.start
		) {
			return [];
		}
		const digest = createHash("sha256").update(`${parent.traceId}:tool:${index}`).digest("hex");
		const name = scrubText(tool.name, secrets, 128);
		return [
			{
				traceId: parent.traceId,
				parentSpanId: parent.spanId,
				spanId: digest.slice(0, SPAN_HEX_DIGITS),
				name,
				kind: INTERNAL_SPAN,
				startTimeUnixNano: unixNanos(tool.start),
				endTimeUnixNano: unixNanos(tool.end),
				status: { code: tool.isError ? STATUS_ERROR : STATUS_OK },
				attributes: [
					attribute("session.id", session),
					attribute("langfuse.observation.type", "tool"),
					attribute("langfuse.observation.metadata.toolName", name),
					...(tool.id ? [attribute("langfuse.observation.metadata.toolCallId", scrubText(tool.id, secrets, 160))] : []),
					attribute("langfuse.observation.metadata.isError", String(tool.isError)),
					...(tool.input !== undefined ? [attribute("langfuse.observation.input", jsonOf(tool.input, secrets))] : []),
					...(tool.output !== undefined
						? [attribute("langfuse.observation.output", jsonOf(tool.output, secrets))]
						: []),
				],
			},
		];
	});
}

function outcomeOf({ role, outcome }: Attempt) {
	if (outcomesOf(role).includes(outcome)) {
		return { outcome, code: STATUS_OK };
	}
	const known = OUTCOMES_THAT_THE_LOOP_WRITES.includes(outcome) || outcome === "publication-failed";
	return { outcome: known ? outcome : "unknown", code: STATUS_ERROR };
}

export function traceOf(
	repositoryId: number | undefined,
	run: Attempt,
	usage: PiUsage = {},
	secrets: readonly string[] = [],
	scouts: readonly LocalScoutUsage[] = [],
	offer?: ScoutOffer,
): string | undefined {
	const { issue, issueTitle, attempt, role, started, endedAt } = run;
	if (
		!positive(repositoryId) ||
		!positive(issue) ||
		!positive(attempt) ||
		!positive(endedAt) ||
		!ROLES.includes(role)
	) {
		return undefined;
	}
	const session = `github:${repositoryId}:${issue}`;
	const hash = createHash("sha256").update(`${session}:${role}:${attempt}`).digest("hex");
	const { outcome, code } = outcomeOf(run);
	const [, provider, model] = ENGINE_LABEL.exec(run.model ?? "") ?? [];
	const parent = {
		traceId: hash.slice(0, TRACE_HEX_DIGITS),
		spanId: hash.slice(TRACE_HEX_DIGITS, TRACE_HEX_DIGITS + SPAN_HEX_DIGITS),
	};
	const responses = generations(parent, session, run, usage, secrets);
	const tools = toolSpans(parent, session, run, usage, secrets);
	const inside = scouts.filter(({ start, end }) => started && endedAt && start >= started && end <= endedAt);
	const localScouts = scoutSpans(parent, session, model, inside, secrets);
	const dimensions = traceDimensions(run, usage, responses.length, tools.length, secrets);
	const span = {
		...parent,
		name: NAME,
		kind: INTERNAL_SPAN,
		startTimeUnixNano: unixNanos(positive(started) && started <= endedAt ? started : endedAt),
		endTimeUnixNano: unixNanos(endedAt),
		status: { code },
		attributes: [
			attribute("session.id", session),
			...dimensions.agent,
			...(issueTitle ? [metadata("issueTitle", scrubText(issueTitle, secrets, MOST_TITLE_CHARS))] : []),
			...(provider && model ? [metadata("provider", provider), metadata("model", model)] : []),
			...summaryOf(run, dimensions.identity, outcome, usage, secrets),
			metadata("outcome", outcome),
			...countsOf(usage),
			...(offer ? [metadata("scoutOffer", offer)] : []),
			...scoutTotals(inside),
		],
	};
	const resource = { attributes: [attribute("service.name", "limen")] };
	const children = [...responses, ...tools, ...localScouts].map((child) => ({
		...child,
		attributes: [...child.attributes, ...dimensions.child],
	}));
	const spans = [span, ...children];
	const scopeSpans = [{ scope: { name: "limen" }, spans }];
	return JSON.stringify({ resourceSpans: [{ resource, scopeSpans }] });
}
