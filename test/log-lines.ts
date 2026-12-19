export const TIME_AT_THE_START_OF_A_LOG_LINE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d /;

export function withoutItsTime(written: string): string {
	return written
		.split("\n")
		.map((line) => {
			if (!TIME_AT_THE_START_OF_A_LOG_LINE.test(line)) {
				throw new Error(`A line of the watch log has no time with its zone: ${JSON.stringify(line)}`);
			}
			return line.replace(TIME_AT_THE_START_OF_A_LOG_LINE, "");
		})
		.join("\n");
}
