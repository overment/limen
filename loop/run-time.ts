import type { Limits, LocalRun } from "./world.ts";

type LimitOfTheTime = "stallMs" | "mostRunMs";
export type OverALimit = { readonly limit: LimitOfTheTime; readonly reason: string };

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;

const counted = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

export const durationOf = (ms: number) =>
	ms % MINUTE_MS === 0 ? counted(ms / MINUTE_MS, "minute") : counted(ms / SECOND_MS, "second");

export function overALimitOfTheTime(local: LocalRun, limits: Limits, now: number): OverALimit | undefined {
	if (now - local.lastOutputAt > limits.stallMs) {
		return { limit: "stallMs", reason: `the engine of the run wrote nothing for ${durationOf(limits.stallMs)}` };
	}
	if (now - local.startedAt > limits.mostRunMs) {
		return { limit: "mostRunMs", reason: `the run took more than ${durationOf(limits.mostRunMs)}` };
	}
	return undefined;
}
