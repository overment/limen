import { appendFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askScout, type ScoutMessage, type ScoutTokens, type Send } from "./local-scout-chat.ts";
import { type LocalScoutGrant, MOST_SCOUT_MS } from "./local-scout-grant.ts";
import { takeSlot } from "./local-scout-slots.ts";
import { type ScoutFiles, useScoutTool } from "./local-scout-tools.ts";
import type { Events } from "./pi-api.ts";
import { LOCAL_SCOUT_USAGE_FILE, type RunRecord } from "./record.ts";
import { type RunScout, runScout, type ScoutEvent, type ScoutReply } from "./scout-child.ts";
import { dispatchScouts, type ScoutTask as Task } from "./scout-dispatch.ts";
import {
	type Batch,
	requestResult,
	type ScoutEnd,
	type ScoutInterruption,
	type ScoutMetrics,
	TOOL_KINDS,
} from "./scout-metrics.ts";
import { experimental, type ScoutTrial } from "./scout-trial.ts";

export type ScoutPlace = ScoutFiles & {
	readonly record: RunRecord;
	readonly slots?: string;
	readonly run?: RunScout;
	readonly trial?: ScoutTrial | undefined;
};
export type ScoutStatus = "complete" | "cut" | "timeout" | "busy" | "unavailable" | "stopped";
type Report = {
	readonly status: ScoutStatus;
	readonly reason: ScoutEnd;
	readonly sourceBytes: number;
	readonly text: string;
	readonly toolCalls: number;
	readonly tokens: ScoutTokens;
};
type Progress = {
	readonly allowed: Map<string, string>;
	tokens: ScoutTokens;
	readonly seen: Set<string>;
	readonly answerBy: number;
	readonly metrics: ScoutMetrics;
};
type Session = {
	readonly place: ScoutPlace;
	readonly signal: AbortSignal;
	readonly metrics: ScoutMetrics;
	readonly interruption: () => ScoutInterruption | undefined;
	readonly send: Send | undefined;
};

const MOST_REPORT_BYTES = 8192;
const MOST_RECORDED_BYTES = 2048;
const SLOT_GRACE_MS = 15_000;
const CALLS_LEFT_AT_THE_NOTICE = 5;
const SHARE_OF_THE_TIME_TO_SEARCH = 0.65;
const NO_TOKENS: ScoutTokens = { input: 0, output: 0, cacheRead: 0 };
const NO_CONTROL_CHARACTERS = /[^\P{Cc}\t\n]/gu;

function firstBytes(text: string, limit: number) {
	const bytes = Buffer.from(text);
	let end = Math.min(limit, bytes.length);
	while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
		end--;
	}
	return bytes.toString("utf8", 0, end);
}
const added = (one: ScoutTokens, two: ScoutTokens): ScoutTokens => ({
	input: one.input + two.input,
	output: one.output + two.output,
	cacheRead: one.cacheRead + two.cacheRead,
});

async function resultOfCall(
	grant: LocalScoutGrant,
	place: ScoutPlace,
	call: Extract<ScoutEvent, { type: "execute" }>,
	progress: Progress,
	signal: AbortSignal,
): Promise<string> {
	if (progress.allowed.get(call.id) !== call.name || !progress.allowed.delete(call.id)) {
		return "No tool calls are left. Answer now with what you have.";
	}
	const left = grant.maxToolCalls - progress.metrics.tools.length;
	const notice = left <= CALLS_LEFT_AT_THE_NOTICE ? `\n[${left} tool calls left. Prepare the answer.]` : "";
	const same = `${call.name} ${call.args}`;
	if (progress.seen.has(same)) {
		return `You already made this call. Use its result or answer.${notice}`;
	}
	progress.seen.add(same);
	return `${await useScoutTool(place, call.name, call.args, signal)}${notice}`;
}

const asked = ({ question, start }: Task) => (start ? `${question}\n\nStart in: ${start}` : question);

function interrupted(
	trial: ScoutTrial | undefined,
	caller: unknown,
	deadline: AbortSignal,
): ScoutInterruption | undefined {
	if (trial && !trial.current()) {
		return "stopped";
	}
	if (caller instanceof AbortSignal && caller.aborted) {
		return "cancelled";
	}
	return deadline.aborted ? "timeout" : undefined;
}

function reportOf(progress: Progress, reason: ScoutEnd, text = ""): Report {
	const clean = text.replace(NO_CONTROL_CHARACTERS, "");
	const statuses = {
		answer: "complete",
		empty: "cut",
		"token-limit": "cut",
		"turn-limit": "cut",
		busy: "busy",
		stopped: "stopped",
		cancelled: "stopped",
		timeout: "timeout",
		unavailable: "unavailable",
	} as const;
	return {
		status: statuses[reason],
		reason,
		sourceBytes: Buffer.byteLength(clean),
		text: firstBytes(clean, MOST_REPORT_BYTES),
		toolCalls: progress.metrics.tools.length,
		tokens: progress.tokens,
	};
}

function toolsAllowed(progress: Progress, grant: LocalScoutGrant) {
	if (progress.metrics.tools.length >= grant.maxToolCalls) {
		progress.metrics.searchLimit = "tools";
	} else if (performance.now() >= progress.answerBy) {
		progress.metrics.searchLimit = "time";
	}
	return progress.metrics.searchLimit === "none";
}

const answerReason = (text: string) => (text ? "answer" : "empty");

async function explore(grant: LocalScoutGrant, task: Task, session: Session): Promise<Report> {
	const { place, metrics, interruption, send } = session;
	const exited = new AbortController();
	const signal = AbortSignal.any([session.signal, exited.signal]);
	const answerBy = performance.now() + grant.timeoutMs * SHARE_OF_THE_TIME_TO_SEARCH;
	const progress: Progress = { allowed: new Map(), tokens: NO_TOKENS, seen: new Set(), answerBy, metrics };
	const pattern = Boolean(place.trial?.ripgrep);
	let final: Report | undefined;
	let lastRequest = false;
	let pending: Promise<ScoutReply> | undefined;
	const request = async (messages: readonly ScoutMessage[]) => {
		if (lastRequest || metrics.requests.length > grant.maxToolCalls) {
			return undefined;
		}
		progress.allowed.clear();
		lastRequest = !toolsAllowed(progress, grant);
		const start = Date.now();
		const answer = await askScout(grant, messages, !lastRequest, signal, send, pattern).catch(() => undefined);
		const after = interruption();
		metrics.requests.push(requestResult(start, answer, after));
		if (!answer || after) {
			return undefined;
		}
		progress.tokens = added(progress.tokens, answer.tokens);
		return lastRequest ? { ...answer, calls: [] } : answer;
	};
	const receive = async (event: ScoutEvent): Promise<ScoutReply> => {
		if (interruption() || signal.aborted) {
			return undefined;
		}
		switch (event.type) {
			case "request":
				pending = request(event.messages);
				return pending;
			case "message_end":
				if (event.stopReason === "stop" || event.stopReason === "length") {
					const reason = event.stopReason === "length" ? "token-limit" : answerReason(event.text);
					final = reportOf(progress, reason, event.text);
				}
				return undefined;
			case "tool_execution_start":
				progress.allowed.delete(event.toolCallId);
				if (toolsAllowed(progress, grant)) {
					metrics.tools.push(TOOL_KINDS.find((kind) => kind === event.toolName) ?? "other");
					progress.allowed.set(event.toolCallId, event.toolName);
				}
				return undefined;
			case "execute":
				pending = resultOfCall(grant, place, event, progress, signal);
				return pending;
		}
	};
	const run = place.run ?? runScout;
	const ok = await run({ grant, question: asked(task), record: place.record, pattern, receive, signal }).catch(
		() => false,
	);
	exited.abort();
	await pending?.catch(() => undefined);
	const stopped = interruption();
	return ok && final && !stopped ? final : reportOf(progress, stopped ?? "unavailable");
}

function recordUsage(
	grant: LocalScoutGrant,
	place: ScoutPlace,
	task: Task,
	start: number,
	report: Report,
	metrics: ScoutMetrics,
	batch: Batch,
): void {
	const line = {
		start,
		end: Date.now(),
		engine: "pi",
		model: grant.model,
		reasoningEffort: grant.reasoningEffort,
		...(experimental(place.trial) ? { trial: "brief" } : {}),
		variant: experimental(place.trial) ? "guided" : "baseline",
		metrics: {
			...metrics,
			...batch,
			reason: report.reason,
			sourceBytes: report.sourceBytes,
			reportBytes: Buffer.byteLength(report.text),
		},
		status: report.status,
		toolCalls: report.toolCalls,
		...report.tokens,
		question: firstBytes(task.question, MOST_RECORDED_BYTES),
		report: firstBytes(report.text, MOST_RECORDED_BYTES),
	};
	try {
		appendFileSync(place.record.path(LOCAL_SCOUT_USAGE_FILE), `${JSON.stringify(line)}\n`, { mode: 0o600 });
	} catch {
		place.record.log("The usage of a local scout could not be recorded.");
	}
}

async function scout(
	grant: LocalScoutGrant,
	place: ScoutPlace,
	task: Task,
	caller: unknown,
	batch: Batch,
	send?: Send,
): Promise<Report> {
	const start = Date.now();
	const folder = place.slots ?? join(tmpdir(), `limen-scouts-${process.geteuid?.()}`);
	const free = takeSlot(folder, grant.sharedConcurrency, MOST_SCOUT_MS + SLOT_GRACE_MS);
	const deadline = new AbortController();
	const signals = [deadline.signal];
	if (caller instanceof AbortSignal) {
		signals.push(caller);
	}
	if (place.trial) {
		signals.push(place.trial.signal);
	}
	const signal = AbortSignal.any(signals);
	const timer = setTimeout(() => deadline.abort(), grant.timeoutMs);
	try {
		const metrics: ScoutMetrics = { requests: [], tools: [], searchLimit: "none" };
		const interruption = () => interrupted(place.trial, caller, deadline.signal);
		const session = { place, signal, send, metrics, interruption };
		const report: Report = free
			? await explore(grant, task, session)
			: { status: "busy", reason: "busy", text: "", sourceBytes: 0, toolCalls: 0, tokens: NO_TOKENS };
		recordUsage(grant, place, task, start, report, metrics, batch);
		return report;
	} finally {
		clearTimeout(timer);
		free?.();
	}
}

const MEANING: Readonly<Record<ScoutStatus, string>> = {
	complete: "complete",
	cut: "incomplete: it ran out of its budget",
	timeout: "no report: it ran out of time",
	busy: "no report: the shared local model is busy",
	unavailable: "no report: the local model did not answer",
	stopped: "no report: the scout was stopped",
};

export function scoutAdviceOnce(trial?: ScoutTrial): Events["before_agent_start"] {
	const name = experimental(trial) ? "scout-trial.md" : "local-scout.md";
	const content = readFileSync(new URL(`../prompts/${name}`, import.meta.url), "utf8").trim();
	let given = false;
	return () => {
		if (given || (trial && !trial.current())) {
			return undefined;
		}
		given = true;
		return { message: { customType: "limen-local-scout", content, display: false } };
	};
}

export function localScoutTool(grant: LocalScoutGrant, place: ScoutPlace, send?: Send) {
	return dispatchScouts(grant, place.trial, async (task, signal, batch) => {
		const { status, text } = await scout(grant, place, task, signal, batch, send);
		return [MEANING[status], text].filter(Boolean).join("\n");
	});
}
