import { timeWithOffset } from "./clock.ts";

type Print = (line: string) => void;
type WatchLog = { readonly print: Print; readonly endOfTick: () => void };

const FIRST_TICK_OF_A_LINE = 1;

const withTheTimeOnEachLine = (time: string, message: string) =>
	message
		.split("\n")
		.map((line) => `${time} ${line}`)
		.join("\n");

export function watchLogOf(write: Print, now: () => number): WatchLog {
	let ticksInARowBefore = new Map<string, number>();
	let ticksInARowNow = new Map<string, number>();
	const say = (message: string) => write(withTheTimeOnEachLine(timeWithOffset(now()), message));
	return {
		print(message) {
			const before = ticksInARowBefore.get(message);
			ticksInARowNow.set(message, (before ?? 0) + FIRST_TICK_OF_A_LINE);
			if (before === undefined) {
				say(message);
			}
		},
		endOfTick() {
			for (const [message, ticks] of ticksInARowBefore) {
				if (ticks > FIRST_TICK_OF_A_LINE && !ticksInARowNow.has(message)) {
					say(`Not in this tick, after ${ticks} ticks in a row: ${message}`);
				}
			}
			ticksInARowBefore = ticksInARowNow;
			ticksInARowNow = new Map();
		},
	};
}
