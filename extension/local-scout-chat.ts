import type { IncomingMessage } from "node:http";
import { type RequestOptions, request } from "node:https";
import { type LocalScoutGrant, MOST_SCOUT_MS } from "./local-scout-grant.ts";
import { PATTERN_TOOLS, SCOUT_TOOLS } from "./local-scout-tools.ts";
import { FINISHES, type ScoutFinish } from "./scout-metrics.ts";

type Reply = Pick<IncomingMessage, "statusCode" | "headers" | "on" | "destroy">;
export type Send = (
	options: RequestOptions,
	receive: (reply: Reply) => void,
) => {
	once(event: "error" | "close", handler: () => void): void;
	setHeader(name: string, value: string): void;
	end(body: string): void;
};
export type ScoutCall = { readonly id: string; readonly name: string; readonly arguments: string };
type WireCall = { readonly id: string; readonly type: "function"; readonly function: Omit<ScoutCall, "id"> };
export type ScoutMessage =
	| { readonly role: "system" | "user"; readonly content: string }
	| { readonly role: "assistant"; readonly content: string; readonly tool_calls: readonly WireCall[] }
	| { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };
export type ScoutTokens = { readonly input: number; readonly output: number; readonly cacheRead: number };
export type ScoutAnswer = {
	readonly text: string;
	readonly calls: readonly ScoutCall[];
	readonly finish: ScoutFinish;
	readonly hasUsage: boolean;
	readonly queueMs?: number;
	readonly tokens: ScoutTokens;
};

export const POOL_PORT = 8011;
const MOST_HEADER_BYTES = 8192;
const MOST_RESPONSE_BYTES = 2 * 1024 * 1024;
const MOST_TOOL_MESSAGE_BYTES = 256 * 1024;
export const MOST_OUTPUT_TOKENS = 131_072;
const MOST_CALLS_IN_ONE_ANSWER = 32;

const fieldsOf = (value: unknown): Record<string, unknown> =>
	value && typeof value === "object" && !Array.isArray(value) ? { ...value } : {};

const countOf = (value: unknown): number =>
	typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

function callsOf(value: unknown): readonly ScoutCall[] | undefined {
	if (value === undefined || value === null) {
		return [];
	}
	if (!Array.isArray(value) || value.length > MOST_CALLS_IN_ONE_ANSWER) {
		return undefined;
	}
	const calls = value.flatMap((entry) => {
		const { id, function: called } = fieldsOf(entry);
		const { name, arguments: text } = fieldsOf(called);
		return typeof id === "string" && typeof name === "string" && typeof text === "string"
			? [{ id, name, arguments: text }]
			: [];
	});
	return calls.length === value.length ? calls : undefined;
}

function queueOf(value: unknown) {
	const ms = fieldsOf(fieldsOf(value).request_latency).queue_to_start_ms;
	return typeof ms === "number" && Number.isFinite(ms) && ms >= 0 && ms <= MOST_SCOUT_MS ? { queueMs: ms } : {};
}

function tokensOf(value: unknown) {
	const usage = fieldsOf(value);
	const prompt = countOf(usage.prompt_tokens);
	const cacheRead = Math.min(prompt, countOf(fieldsOf(usage.prompt_tokens_details).cached_tokens));
	const output = countOf(usage.completion_tokens);
	return {
		tokens: { input: prompt - cacheRead, output, cacheRead },
		hasUsage: usage.prompt_tokens === prompt && usage.completion_tokens === output,
	};
}

function answerOf(bytes: Buffer, key: string): ScoutAnswer | undefined {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (text.includes(key)) {
			return undefined;
		}
		const whole = fieldsOf(JSON.parse(text));
		const [choice] = Array.isArray(whole.choices) ? whole.choices : [];
		const { message, finish_reason } = fieldsOf(choice);
		const { role, content, tool_calls } = fieldsOf(message);
		const calls = callsOf(tool_calls);
		if (whole.error || role !== "assistant" || !calls || JSON.stringify(message).includes(key)) {
			return undefined;
		}
		if (calls.length && Buffer.byteLength(JSON.stringify({ content, tool_calls })) > MOST_TOOL_MESSAGE_BYTES) {
			return undefined;
		}
		return {
			text: typeof content === "string" ? content.trim() : "",
			calls,
			finish: FINISHES.find((reason) => reason === finish_reason) ?? "unknown",
			...queueOf(whole.metrics),
			...tokensOf(whole.usage),
		};
	} catch {
		return undefined;
	}
}

function receiveAnswer(reply: Reply, key: string, end: (answer?: ScoutAnswer) => void): void {
	reply.on("error", () => end());
	const type = reply.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
	if (reply.statusCode !== 200 || type !== "application/json" || reply.headers["content-encoding"]) {
		reply.destroy();
		end();
		return;
	}
	const chunks: Buffer[] = [];
	let size = 0;
	reply.on("data", (chunk: Buffer) => {
		size += chunk.length;
		if (size > MOST_RESPONSE_BYTES) {
			reply.destroy();
			end();
			return;
		}
		chunks.push(chunk);
	});
	reply.on("end", () => end(answerOf(Buffer.concat(chunks), key)));
}

export function askScout(
	grant: LocalScoutGrant,
	messages: readonly ScoutMessage[],
	mayUseTools: boolean,
	signal: AbortSignal,
	send: Send = request,
	patternSearch = false,
): Promise<ScoutAnswer | undefined> {
	const body = JSON.stringify({
		model: grant.model,
		messages,
		tools: patternSearch ? PATTERN_TOOLS : SCOUT_TOOLS,
		tool_choice: mayUseTools ? "auto" : "none",
		reasoning_effort: grant.reasoningEffort,
		temperature: 0,
		stream: false,
		max_tokens: MOST_OUTPUT_TOKENS,
	});
	const options: RequestOptions = {
		hostname: grant.address,
		port: POOL_PORT,
		servername: grant.serverName,
		rejectUnauthorized: true,
		agent: false,
		maxHeaderSize: MOST_HEADER_BYTES,
		method: "POST",
		path: "/v1/chat/completions",
		headers: {
			Host: `${grant.serverName}:${POOL_PORT}`,
			"Content-Type": "application/json",
			"Content-Length": Buffer.byteLength(body),
		},
		signal,
	};
	return new Promise((resolve) => {
		const end = (answer?: ScoutAnswer) => resolve(answer);
		const outgoing = send(options, (reply) => receiveAnswer(reply, grant.key, end));
		outgoing.once("error", () => end());
		outgoing.once("close", () => end());
		outgoing.setHeader("Authorization", `Bearer ${grant.key}`);
		outgoing.end(body);
	});
}
