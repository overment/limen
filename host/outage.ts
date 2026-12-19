import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STATUS_FILE } from "../extension/record.ts";
import { backoffOfTheStep } from "../loop/budget.ts";
import { durationOf } from "../loop/run-time.ts";
import { timeWithZone } from "./clock.ts";

type ExitOfAnEngine = number | null;
type LocalRun = { readonly repository: string; readonly run: string };
const keyOf = ({ repository, run }: LocalRun) => `${repository}:${run}`;

export type Outage = {
	readonly engineExited: (local: LocalRun, exit: ExitOfAnEngine) => void;
	readonly exitOf: (local: LocalRun) => ExitOfAnEngine | undefined;
	readonly localRunEnded: (local: LocalRun, beforeATool: boolean, now: number) => string;
	readonly pausedAt: (now: number) => boolean;
	readonly lineWhenThePauseIsOver: (now: number) => string | undefined;
};

const FAILURES_IN_A_ROW_THAT_PAUSE_THE_MACHINE = 2;
const NO_PAUSE = 0;
const NOTHING_TO_SAY = "";
export const PAUSE_IS_OVER =
	"This machine starts runs again: its pause after runs that ended before their first tool call is over.";

export function toolCallsIn(recordDir: string): number | undefined {
	const path = join(recordDir, STATUS_FILE);
	if (!existsSync(path)) {
		return 0;
	}
	try {
		const status: unknown = JSON.parse(readFileSync(path, "utf8"));
		const tools = typeof status === "object" && status !== null && "tools" in status ? status.tools : undefined;
		return typeof tools === "number" ? tools : undefined;
	} catch {
		return undefined;
	}
}

export function outageMemoryOf(backoffMs: readonly number[]): Outage {
	const exits = new Map<string, ExitOfAnEngine>();
	let failuresInARow = 0;
	let pauses = 0;
	let pausedUntil = NO_PAUSE;
	const pausedAt = (now: number) => now < pausedUntil;
	function pauseFrom(run: string, now: number): string {
		pauses += 1;
		const wait = backoffOfTheStep(backoffMs, pauses);
		pausedUntil = now + wait;
		const until = `for ${durationOf(wait)}, until ${timeWithZone(pausedUntil)}`;
		const why = `${failuresInARow} runs in a row here ended with an error before their first tool call, the last of them ${run}`;
		return `this machine starts no run ${until}: ${why}. Only this watch pauses. Each death counts toward its request limit`;
	}
	return {
		engineExited: (local, exit) => void exits.set(keyOf(local), exit),
		exitOf: (local) => exits.get(keyOf(local)),
		pausedAt,
		localRunEnded(local, beforeATool, now) {
			exits.delete(keyOf(local));
			if (!beforeATool) {
				failuresInARow = 0;
				pauses = 0;
				return NOTHING_TO_SAY;
			}
			failuresInARow += 1;
			const pausesNow = failuresInARow >= FAILURES_IN_A_ROW_THAT_PAUSE_THE_MACHINE && !pausedAt(now);
			return pausesNow ? pauseFrom(local.run, now) : NOTHING_TO_SAY;
		},
		lineWhenThePauseIsOver(now) {
			if (pausedUntil === NO_PAUSE || pausedAt(now)) {
				return undefined;
			}
			pausedUntil = NO_PAUSE;
			return PAUSE_IS_OVER;
		},
	};
}
