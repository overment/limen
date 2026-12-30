import type { ScoutAnswer, ScoutTokens } from "./local-scout-chat.ts";

export const FINISHES = ["stop", "length", "tool_calls", "content_filter", "unknown"] as const;
export const INTERRUPTIONS = ["timeout", "cancelled", "stopped", "unavailable"] as const;
export const ENDINGS = ["answer", "empty", "token-limit", "turn-limit", "busy", ...INTERRUPTIONS] as const;
export const SEARCH_LIMITS = ["tools", "time", "none"] as const;
export const TOOL_KINDS = ["read_file", "list_folder", "find_files", "search_text", "ripgrep", "other"] as const;
export type ScoutEnd = (typeof ENDINGS)[number];
export type ScoutFinish = (typeof FINISHES)[number];
export type ScoutInterruption = (typeof INTERRUPTIONS)[number];
export type ScoutRequest = {
	readonly start: number;
	readonly end: number;
	readonly finish: ScoutFinish | ScoutInterruption;
	readonly queueMs?: number;
	readonly tokens?: ScoutTokens;
};
export type Batch = {
	readonly batch: number;
	readonly afterBatch: number;
	readonly repeatOf: number;
	readonly scoutId?: number;
	readonly background?: boolean;
};
export type ScoutMetrics = {
	readonly requests: ScoutRequest[];
	readonly tools: (typeof TOOL_KINDS)[number][];
	searchLimit: (typeof SEARCH_LIMITS)[number];
};

export function requestResult(
	start: number,
	answer: ScoutAnswer | undefined,
	interruption?: ScoutInterruption,
): ScoutRequest {
	const end = Date.now();
	if (interruption || !answer) {
		return { start, end, finish: interruption ?? "unavailable" };
	}
	return {
		start,
		end,
		finish: answer.finish,
		...(answer.queueMs !== undefined ? { queueMs: answer.queueMs } : {}),
		...(answer.hasUsage ? { tokens: answer.tokens } : {}),
	};
}

export function delegationHistory() {
	let batch = 0;
	let scoutId = 0;
	let afterBatch = 0;
	const prior = new Map<string, number>();
	return (tasks: readonly { readonly question: string; readonly start: string }[], background: boolean) => {
		const number = ++batch;
		return tasks.map((task) => {
			const key = JSON.stringify([task.question, task.start]);
			return {
				task,
				batch: { batch: number, afterBatch, repeatOf: prior.get(key) ?? 0, scoutId: ++scoutId, background },
				returned() {
					afterBatch = Math.max(afterBatch, number);
					prior.set(key, Math.max(prior.get(key) ?? 0, number));
				},
			};
		});
	};
}
