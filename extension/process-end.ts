import type { SessionContext, ShutdownEvent } from "./pi-api.ts";
import type { RunRecord } from "./record.ts";

export type EndTheProcess = () => void;

const MODES_THAT_END_WHEN_THE_PROMPT_IS_DONE = ["json", "print"] as const;
const TEARDOWN_OF_PRINT_MODE_MS = 1000;

const endWithTheExitCodeOfPi: EndTheProcess = () => process.exit();

const endsWhenThePromptIsDone = (mode: string | undefined) =>
	MODES_THAT_END_WHEN_THE_PROMPT_IS_DONE.some((candidate) => candidate === mode);

export function endAfterTheTeardownOfPrintMode(
	record: RunRecord,
	end: EndTheProcess = endWithTheExitCodeOfPi,
	teardownMs = TEARDOWN_OF_PRINT_MODE_MS,
) {
	return (event: ShutdownEvent, ctx: SessionContext) => {
		const printModeQuits = event.reason === "quit" && endsWhenThePromptIsDone(ctx.mode);
		if (!printModeQuits) {
			return;
		}
		record.log(`the process ends in ${teardownMs} ms: ${ctx.mode} mode has quit`);
		setTimeout(end, teardownMs).unref();
	};
}
