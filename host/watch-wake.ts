type SignalSource = {
	readonly once: (signal: "SIGINT" | "SIGTERM", listener: () => void) => unknown;
};

export function stopOnSignals(source: SignalSource): AbortSignal {
	const controller = new AbortController();
	const stop = () => controller.abort();
	source.once("SIGINT", stop);
	source.once("SIGTERM", stop);
	return controller.signal;
}

export function sleepOrStop(ms: number, stop?: AbortSignal): Promise<void> {
	return new Promise((resolve) => {
		const done = () => {
			clearTimeout(timer);
			stop?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		stop?.addEventListener("abort", done, { once: true });
		if (stop?.aborted) {
			done();
		}
	});
}

type Sleep = (ms: number, stop: AbortSignal) => Promise<void>;
export type ActivityOfATick = "active" | "idle";
type SleepOfTheWatch = {
	readonly wake: () => void;
	readonly untilTheNextTick: (tick: ActivityOfATick, tickMs: number, stop: AbortSignal) => Promise<void>;
};

export const NO_WAKE = () => undefined;

export const MOST_TIMES_OF_THE_TICK_TIME = 4;
const TIMES_OF_THE_TICK_TIME_BY_IDLE_TICKS_IN_A_ROW = [1, 2, MOST_TIMES_OF_THE_TICK_TIME];

const timesOfTheTickTimeAfter = (idleTicksInARow: number) =>
	TIMES_OF_THE_TICK_TIME_BY_IDLE_TICKS_IN_A_ROW[idleTicksInARow] ?? MOST_TIMES_OF_THE_TICK_TIME;

export function sleepThatAWakeEnds(sleep: Sleep): SleepOfTheWatch {
	let wokenSinceTheLastSleep = new AbortController();
	let idleTicksInARow = 0;
	let aWakeStartedTheTick = false;
	return {
		wake: () => wokenSinceTheLastSleep.abort(),
		async untilTheNextTick(tick, tickMs, stop) {
			const idle = tick === "idle" && !aWakeStartedTheTick;
			idleTicksInARow = idle ? idleTicksInARow + 1 : 0;
			const woken = wokenSinceTheLastSleep;
			await sleep(tickMs * timesOfTheTickTimeAfter(idleTicksInARow), AbortSignal.any([stop, woken.signal]));
			aWakeStartedTheTick = woken.signal.aborted;
			wokenSinceTheLastSleep = new AbortController();
		},
	};
}
