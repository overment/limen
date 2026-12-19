import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { ENGINE_OUTPUT_FILE } from "../extension/record.ts";
import { type Activity, activityOf } from "./pi-activity.ts";
import {
	createBudget,
	extractContent,
	fields,
	nonBlank,
	privateTool,
	promptTextOf,
	systemContentOf,
	type TextBudget,
	type ToolTrace,
	type TraceMessage,
	takeText,
	toolInput,
	toolPayload,
} from "./pi-content.ts";
import { type ScanEvidence, usageEvent } from "./pi-event.ts";

const MOST_OUTPUT_BYTES = 256 * 1024 * 1024;
const MOST_LINES = 100_000;
const MOST_EVENT_BYTES = 1024 * 1024;
const BYTES_PER_READ = 256 * 1024;
const NEWLINE = 10;
const TOKENS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
const MOST_RESPONSES = 128;
const MOST_TOOLS = 256;

type Count = (typeof TOKENS)[number] | "modelCalls" | "toolCalls" | "toolFailures";
type Breakdown = Readonly<Record<(typeof TOKENS)[number], number>>;
type Estimate = Omit<Breakdown, "totalTokens"> & { readonly total: number; readonly fromProvider: boolean };
export type Response = {
	readonly provider: string;
	readonly model: string;
	readonly start: number;
	readonly end: number;
	readonly status: "unknown" | "ok" | "error";
	readonly tokens: Breakdown;
	readonly estimate?: Estimate;
	readonly stopReason?: string;
	readonly errorMessage?: string;
	readonly input?: readonly TraceMessage[];
	readonly output?: unknown;
};
export type PiUsage = ScanEvidence &
	Partial<Record<Count, number | undefined>> & {
		clipped?: true;
		activity?: Activity;
		responses?: Response[];
		tools?: ToolTrace[];
		systemPrompt?: string;
		userPrompt?: string;
		finalOutput?: unknown;
	};
type MutableTool = { -readonly [K in keyof ToolTrace]: ToolTrace[K] };
type Capture = TextBudget & {
	lastTime: number | undefined;
	pendingMessages: TraceMessage[];
	startedTools: Map<string, { name: string; input?: unknown }>;
	endedTools: Map<string, { entry: MutableTool; durationMs: number }>;
};
type ResponseDetails = {
	readonly stopReason?: string | undefined;
	readonly errorMessage?: string | undefined;
	readonly input?: readonly TraceMessage[] | undefined;
	readonly output?: unknown;
};

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

function responseStatus(message: Record<string, unknown>, eventError: unknown): Response["status"] {
	const { stopReason, errorMessage } = message;
	if (stopReason === "error" || stopReason === "aborted" || nonBlank(errorMessage) || nonBlank(eventError)) {
		return "error";
	}
	return stopReason === "stop" || stopReason === "length" || stopReason === "toolUse" ? "ok" : "unknown";
}

const estimated = (part: unknown, tokens: number): part is number =>
	typeof part === "number" &&
	Number.isFinite(part) &&
	part >= 0 &&
	part <= Number.MAX_SAFE_INTEGER &&
	(tokens > 0 || part === 0);

function estimateOf(cost: unknown, tokens: Breakdown): Estimate | undefined {
	if (!fields(cost)) {
		return undefined;
	}
	const { input, output, cacheRead, cacheWrite, total } = cost;
	if (
		!estimated(input, tokens.input) ||
		!estimated(output, tokens.output) ||
		!estimated(cacheRead, tokens.cacheRead) ||
		!estimated(cacheWrite, tokens.cacheWrite) ||
		!estimated(total, tokens.totalTokens) ||
		total === 0
	) {
		return undefined;
	}
	return Math.abs(input + output + cacheRead + cacheWrite - total) <= 4 * Number.EPSILON * total
		? { input, output, cacheRead, cacheWrite, total, fromProvider: cost.totalFromProvider === true }
		: undefined;
}

function responseOf(
	message: Record<string, unknown>,
	usage: Record<string, unknown> | undefined,
	eventError: unknown,
	details: ResponseDetails,
): Response | undefined {
	const { provider, model, timestamp, durationMs } = message;
	if (typeof provider !== "string" || provider.length > 64 || typeof model !== "string" || model.length > 128) {
		return undefined;
	}
	if (!usage || !count(timestamp) || !count(durationMs) || !count(timestamp + durationMs)) {
		return undefined;
	}
	const { input, output, cacheRead, cacheWrite, totalTokens } = usage;
	if (!count(input) || !count(output) || !count(cacheRead) || !count(cacheWrite) || !count(totalTokens)) {
		return undefined;
	}
	if (input + output + cacheRead + cacheWrite !== totalTokens) {
		return undefined;
	}
	const tokens = { input, output, cacheRead, cacheWrite, totalTokens };
	const estimate = estimateOf(usage.cost, tokens);
	return {
		provider,
		model,
		start: timestamp,
		end: timestamp + durationMs,
		status: responseStatus(message, eventError),
		tokens,
		...(estimate ? { estimate } : {}),
		...(details.stopReason ? { stopReason: details.stopReason } : {}),
		...(details.errorMessage ? { errorMessage: details.errorMessage } : {}),
		...(details.input ? { input: details.input } : {}),
		...(details.output !== undefined ? { output: details.output } : {}),
	};
}

function recordResponse(
	totals: PiUsage,
	message: Record<string, unknown>,
	usage: Record<string, unknown> | undefined,
	eventError: unknown,
	details: ResponseDetails,
) {
	if (!totals.modelCalls) {
		totals.responses = [];
	}
	if (!totals.responses) {
		return;
	}
	const response = responseOf(message, usage, eventError, details);
	if (!response || totals.responses.length === MOST_RESPONSES) {
		delete totals.responses;
		return;
	}
	totals.responses.push(response);
}

function sum(previous: number | undefined, value: unknown): number | undefined {
	if (previous === undefined || typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
		return undefined;
	}
	const total = previous + value;
	return Number.isSafeInteger(total) ? total : undefined;
}

function recordToolEnd(totals: PiUsage, capture: Capture, event: Record<string, unknown>) {
	const failure = typeof event.isError === "boolean" ? Number(event.isError) : undefined;
	totals.toolFailures = sum(totals.toolCalls ? totals.toolFailures : 0, failure);
	totals.toolCalls = (totals.toolCalls ?? 0) + 1;
	const id = typeof event.toolCallId === "string" && event.toolCallId ? event.toolCallId : undefined;
	const started = id ? capture.startedTools.get(id) : undefined;
	if (id) {
		capture.startedTools.delete(id);
	}
	if (!totals.tools) {
		totals.tools = [];
	}
	if (totals.tools.length >= MOST_TOOLS) {
		return;
	}
	const durationMs = count(event.durationMs) ? event.durationMs : 0;
	const entry: MutableTool = {
		...(id ? { id } : {}),
		start: capture.lastTime ?? -1,
		end: capture.lastTime !== undefined ? capture.lastTime + durationMs : -1,
		isError: event.isError === true,
		...toolPayload(capture, event, started),
	};
	totals.tools.push(entry);
	if (id) {
		capture.endedTools.set(id, { entry, durationMs });
	}
}

function recordToolResult(capture: Capture, message: Record<string, unknown>) {
	const id = typeof message.toolCallId === "string" && message.toolCallId ? message.toolCallId : undefined;
	const matched = id ? capture.endedTools.get(id) : undefined;
	const privateCall = privateTool(matched?.entry.name) || privateTool(message.toolName);
	if (privateCall && matched) {
		delete matched.entry.input;
		delete matched.entry.output;
	}
	const previous = matched?.entry.output;
	const content = previous !== undefined || privateCall ? previous : extractContent(capture, message.content);
	if (id && matched) {
		if (count(message.timestamp)) {
			const durationMs = count(message.durationMs) ? message.durationMs : matched.durationMs;
			matched.entry.end = message.timestamp;
			matched.entry.start = Math.max(0, message.timestamp - durationMs);
			capture.lastTime = message.timestamp;
		}
		if (content !== undefined) {
			matched.entry.output = content;
		}
		capture.endedTools.delete(id);
	}
	capture.pendingMessages.push({
		role: "tool",
		...(nonBlank(message.toolName) ? { name: message.toolName.slice(0, 128) } : {}),
		...(id ? { toolCallId: id } : {}),
		...(typeof message.isError === "boolean" ? { isError: message.isError } : {}),
		content,
	});
}

function recordPromptMessage(
	totals: PiUsage,
	capture: Capture,
	role: "system" | "user",
	message: Record<string, unknown>,
) {
	const content = role === "system" ? systemContentOf(capture, message) : extractContent(capture, message.content);
	const text = promptTextOf(content);
	if (nonBlank(text)) {
		if (role === "system" && totals.systemPrompt === undefined) {
			totals.systemPrompt = text;
		}
		if (role === "user" && totals.userPrompt === undefined) {
			totals.userPrompt = text;
		}
	}
	if (content !== undefined) {
		capture.pendingMessages.push({ role, content });
	}
}

function recordAssistantMessage(
	totals: PiUsage,
	capture: Capture,
	event: Record<string, unknown>,
	message: Record<string, unknown>,
) {
	const usage = fields(message.usage) ? message.usage : undefined;
	const rawError = [message.errorMessage, event.errorMessage].find(nonBlank);
	const errorMessage = rawError ? takeText(capture, rawError) : undefined;
	const stopReason = nonBlank(message.stopReason) ? message.stopReason.slice(0, 64) : undefined;
	const output = extractContent(capture, message.content);
	const input = capture.pendingMessages.length > 0 ? capture.pendingMessages.slice() : undefined;
	capture.pendingMessages.length = 0;
	if (output !== undefined) {
		totals.finalOutput = output;
	} else if (errorMessage) {
		totals.finalOutput = { errorMessage };
	}
	recordResponse(totals, message, usage, event.errorMessage, { stopReason, errorMessage, input, output });
	if (count(message.timestamp) && count(message.durationMs)) {
		capture.lastTime = message.timestamp + message.durationMs;
	}
	for (const token of TOKENS) {
		totals[token] = sum(totals.modelCalls ? totals[token] : 0, usage?.[token]);
	}
	totals.modelCalls = (totals.modelCalls ?? 0) + 1;
}

function recordMessage(
	totals: PiUsage,
	capture: Capture,
	event: Record<string, unknown>,
	message: Record<string, unknown>,
) {
	if (message.customType === "limen-knowledge") {
		return;
	}
	if (message.role === "system" || message.role === "user") {
		recordPromptMessage(totals, capture, message.role, message);
	} else if (message.role === "toolResult") {
		recordToolResult(capture, message);
	} else if (message.role === "assistant") {
		recordAssistantMessage(totals, capture, event, message);
	}
}

function countEvent(totals: PiUsage, capture: Capture, event: Record<string, unknown> | undefined): void {
	if (!event) {
		return;
	}
	if (event.type === "tool_execution_start") {
		if (typeof event.toolCallId === "string" && event.toolCallId && capture.startedTools.size < MOST_TOOLS) {
			capture.startedTools.set(event.toolCallId, {
				name: nonBlank(event.toolName) ? event.toolName.slice(0, 128) : "tool",
				input: toolInput(capture, event.toolName, event.args),
			});
		}
		return;
	}
	if (event.type === "tool_execution_end") {
		recordToolEnd(totals, capture, event);
	} else if (event.type === "message_end" && fields(event.message)) {
		recordMessage(totals, capture, event, event.message);
	}
}

function counterOfLines(totals: PiUsage, activity: ReturnType<typeof activityOf>) {
	const capture: Capture = {
		...createBudget(),
		lastTime: undefined,
		pendingMessages: [],
		startedTools: new Map(),
		endedTools: new Map(),
	};
	const line = Buffer.alloc(MOST_EVENT_BYTES);
	let length = 0;
	let lines = 0;
	return (chunk: Buffer, last: boolean): boolean => {
		let start = 0;
		while (start < chunk.length) {
			const newline = chunk.indexOf(NEWLINE, start);
			const end = newline < 0 ? chunk.length : newline;
			if (length + end - start <= MOST_EVENT_BYTES) {
				chunk.copy(line, length, start, end);
			}
			length += end - start;
			start = end + 1;
			if (newline < 0 && !last) {
				break;
			}
			if (++lines > MOST_LINES) {
				return false;
			}
			const bytes = length <= MOST_EVENT_BYTES ? line.subarray(0, length) : undefined;
			const event = usageEvent(totals, bytes, lines === 1, newline >= 0);
			activity.see(event);
			countEvent(totals, capture, event);
			length = 0;
		}
		if (capture.clipped) {
			totals.clipped = true;
		}
		return true;
	};
}

async function scan(file: FileHandle, signal: AbortSignal): Promise<PiUsage> {
	signal.throwIfAborted();
	const info = await file.stat();
	signal.throwIfAborted();
	if (!info.isFile() || !info.size || info.size > MOST_OUTPUT_BYTES) {
		return {};
	}
	const totals: PiUsage = {};
	const activity = activityOf(totals, MOST_TOOLS);
	const countLines = counterOfLines(totals, activity);
	const buffer = Buffer.alloc(BYTES_PER_READ);
	let remaining = info.size;
	while (remaining > 0) {
		const { bytesRead } = await file.read(buffer, 0, Math.min(remaining, buffer.length));
		signal.throwIfAborted();
		remaining -= bytesRead;
		if (!bytesRead || !countLines(buffer.subarray(0, bytesRead), remaining === 0)) {
			return {};
		}
	}
	activity.finish();
	return totals;
}

export async function piUsageIn(record: string, signal: AbortSignal): Promise<PiUsage> {
	try {
		const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
		const file = await open(join(record, ENGINE_OUTPUT_FILE), flags);
		try {
			return await scan(file, signal);
		} finally {
			await file.close();
		}
	} catch {
		return {};
	}
}
