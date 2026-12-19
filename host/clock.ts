const MINUTE_MS = 60_000;
const HOUR_MINUTES = 60;
const LENGTH_OF_DATE_AND_TIME = 19;

const twoDigits = (value: number) => String(value).padStart(2, "0");

export function timeWithOffset(ms: number): string {
	const offsetMinutes = -new Date(ms).getTimezoneOffset();
	const local = new Date(ms + offsetMinutes * MINUTE_MS).toISOString().slice(0, LENGTH_OF_DATE_AND_TIME);
	const sign = offsetMinutes < 0 ? "-" : "+";
	const hours = twoDigits(Math.floor(Math.abs(offsetMinutes) / HOUR_MINUTES));
	return `${local}${sign}${hours}:${twoDigits(Math.abs(offsetMinutes) % HOUR_MINUTES)}`;
}

export const timeWithZone = (ms: number, zone = Intl.DateTimeFormat().resolvedOptions().timeZone): string =>
	`${timeWithOffset(ms)} (${zone})`;
