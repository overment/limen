import { isUtf8 } from "node:buffer";
import { constants, lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { openWithNoLinkOn } from "./open-no-link.ts";
import { MOST_WORK_INDEX_BYTES, OVER_FILE, RESULT_FILE, WORK_INDEX_FILE } from "./record.ts";
import { watchGeneration } from "./watch-lock.ts";

export const WORK_INDEX = "/work/index.md";
const OPEN = openWithNoLinkOn(process.platform);
const MOST_BYTES_WITH_ENVELOPE = 8192;
const unavailable = () => new Error(`${WORK_INDEX} unavailable. No current observation confirmed.`);

async function entryOf(path: string): Promise<unknown> {
	const file = await OPEN(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const info = await file.stat();
		if (!info.isFile() || info.nlink > 1 || !info.size || info.size > MOST_BYTES_WITH_ENVELOPE) {
			throw unavailable();
		}
		const bytes = Buffer.alloc(info.size + 1);
		const { bytesRead } = await file.read(bytes);
		if (bytesRead !== info.size || !isUtf8(bytes)) {
			throw unavailable();
		}
		return JSON.parse(bytes.toString("utf8", 0, bytesRead));
	} finally {
		await file.close();
	}
}

function confirmed(entry: unknown, record: string, now: number) {
	if (!entry || typeof entry !== "object") {
		return undefined;
	}
	const fields: Record<string, unknown> = { ...entry };
	const { text, scope, watch, from, until } = fields;
	const run = dirname(record);
	if (
		typeof text === "string" &&
		typeof from === "number" &&
		typeof until === "number" &&
		Number.isSafeInteger(from) &&
		Number.isSafeInteger(until) &&
		from <= now &&
		now < until &&
		scope === basename(run) &&
		typeof watch === "string" &&
		watchGeneration(dirname(run))?.id === watch &&
		lstatSync(join(record, WORK_INDEX_FILE)).isFile() &&
		![RESULT_FILE, OVER_FILE].some((name) => lstatSync(join(record, name), { throwIfNoEntry: false }))
	) {
		return text;
	}
	return undefined;
}

export async function readWorkIndex(record: string, now = Date.now): Promise<Buffer> {
	try {
		const entry = await entryOf(join(record, WORK_INDEX_FILE));
		const text = confirmed(entry, record, now());
		if (text && Buffer.byteLength(text) <= MOST_WORK_INDEX_BYTES) {
			return Buffer.from(text);
		}
	} catch {
		throw unavailable();
	}
	throw unavailable();
}
