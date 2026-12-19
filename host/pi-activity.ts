import { createHash } from "node:crypto";
import { fields, nonBlank } from "./pi-content.ts";
import type { PiUsage } from "./pi-usage.ts";

type Call = {
	readonly name: string;
	readonly path?: string;
	readonly range?: string;
	failed?: boolean;
	finishedAt?: number;
};
export type Activity = {
	readonly readPaths: number;
	readonly repeatReads: number;
	readonly repeatRanges: number;
	readonly changedPaths: number;
	readonly firstChangeAt?: number;
};
const whole = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const digest = (value: string) => createHash("sha256").update(value, "utf16le").digest("hex");

function callOf(name: unknown, args: unknown): Call | undefined {
	if (!nonBlank(name) || name.length > 128) {
		return;
	}
	if (name !== "read" && name !== "edit" && name !== "write") {
		return { name };
	}
	if (!fields(args) || !nonBlank(args.path) || args.path.length > 4096 || args.path.includes("\0")) {
		return;
	}
	const path = digest(args.path);
	if (name !== "read") {
		return { name, path };
	}
	const { offset, limit } = args;
	if ((offset !== undefined && !whole(offset)) || (limit !== undefined && !whole(limit))) {
		return;
	}
	return { name, path, range: `${path}:${offset ?? 1}:${limit ?? ""}` };
}

function observe(calls: Map<string, Call>, event: Record<string, unknown>, limit: number) {
	const result =
		event.type === "message_end" && fields(event.message) && event.message.role === "toolResult"
			? event.message
			: undefined;
	const update = event.type === "tool_execution_update";
	if (!result && !update && event.type !== "tool_execution_start" && event.type !== "tool_execution_end") {
		return true;
	}
	const { toolCallId: id, toolName: name, isError } = result ?? event;
	if (!nonBlank(id) || id.length > 256) {
		return false;
	}
	const call = calls.get(id);
	if (event.type === "tool_execution_start") {
		if (call || calls.size >= limit) {
			return false;
		}
		const entry = callOf(name, event.args);
		if (!entry) {
			return false;
		}
		calls.set(id, entry);
		return true;
	}
	if (!call || call.name !== name) {
		return false;
	}
	if (update) {
		const entry = callOf(name, event.args);
		return call.failed === undefined && entry !== undefined && entry.path === call.path && entry.range === call.range;
	}
	return complete(call, isError, result);
}

function complete(call: Call, isError: unknown, result: Record<string, unknown> | undefined) {
	if (typeof isError !== "boolean") {
		return false;
	}
	if (!result) {
		if (call.failed !== undefined) {
			return false;
		}
		call.failed = isError;
		return true;
	}
	if (call.failed !== isError || call.finishedAt !== undefined || !whole(result.timestamp)) {
		return false;
	}
	call.finishedAt = result.timestamp;
	return true;
}

function summarize(calls: Map<string, Call>): Activity | undefined {
	const paths = new Set<string>();
	const ranges = new Set<string>();
	const changed = new Set<string>();
	let reads = 0;
	let first = Infinity;
	for (const call of calls.values()) {
		if (call.failed === undefined || !call.finishedAt) {
			return;
		}
		if (call.failed || !call.path) {
			continue;
		}
		if (call.range) {
			reads++;
			paths.add(call.path);
			ranges.add(call.range);
		} else {
			changed.add(call.path);
			first = Math.min(first, call.finishedAt);
		}
	}
	return {
		readPaths: paths.size,
		repeatReads: reads - paths.size,
		repeatRanges: reads - ranges.size,
		changedPaths: changed.size,
		...(Number.isFinite(first) ? { firstChangeAt: first } : {}),
	};
}

export function activityOf(usage: PiUsage, limit: number) {
	const calls = new Map<string, Call>();
	let valid = true;
	return {
		see(event: Record<string, unknown> | undefined) {
			if (event && valid && usage.piSessionRef && !usage.scanPartial) {
				valid = observe(calls, event, limit);
			}
		},
		finish() {
			if (!valid || !usage.piSessionRef || usage.scanPartial || !calls.size || calls.size !== usage.toolCalls) {
				return;
			}
			const activity = summarize(calls);
			if (activity) {
				usage.activity = activity;
			}
		},
	};
}

export function activityFields(usage: PiUsage, started: number | undefined, endedAt: number | null) {
	if (!usage.activity || usage.scanPartial || !usage.piSessionRef || usage.piSessionAmbiguous) {
		return {};
	}
	const { readPaths, repeatReads, repeatRanges, changedPaths, firstChangeAt } = usage.activity;
	return {
		piActivityReadPaths: readPaths,
		piActivityRepeatReads: repeatReads,
		piActivityRepeatRanges: repeatRanges,
		piActivityChangedPaths: changedPaths,
		piActivityFirstChangeMs:
			whole(started) &&
			whole(endedAt) &&
			firstChangeAt !== undefined &&
			firstChangeAt >= started &&
			firstChangeAt <= endedAt
				? firstChangeAt - started
				: undefined,
	};
}
