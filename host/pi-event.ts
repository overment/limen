import { isUtf8 } from "node:buffer";
import { createHash } from "node:crypto";
import { fields } from "./pi-content.ts";

export type ScanEvidence = {
	scanPartial?: true;
	piSessionRef?: string;
	piSessionAmbiguous?: true;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sessionRef(header: Record<string, unknown>, source: string) {
	const { version, id, timestamp, cwd } = header;
	if (version !== 3 || typeof id !== "string" || !UUID.test(id) || typeof timestamp !== "string") {
		return undefined;
	}
	const iso = new Date(timestamp).toJSON();
	if (!iso || (timestamp !== iso && timestamp !== iso.replace(".000Z", "Z"))) {
		return undefined;
	}
	if (typeof cwd !== "string" || !cwd.startsWith("/") || cwd.includes("\0")) {
		return undefined;
	}
	if (JSON.stringify(header) !== source.trim()) {
		return undefined;
	}
	return createHash("sha256").update(`limen-pi-session-v1:${id}`).digest("hex").slice(0, 32);
}

function withdrawSession(scan: ScanEvidence) {
	if (scan.piSessionRef) {
		delete scan.piSessionRef;
		scan.piSessionAmbiguous = true;
	}
}

function mayBeTruncated(line: Buffer, terminated: boolean) {
	return !terminated || (line.lastIndexOf("}") !== line.length - 1 && line.includes("{"));
}

export function usageEvent(scan: ScanEvidence, line: Buffer | undefined, first: boolean, terminated: boolean) {
	if (!line) {
		scan.scanPartial = true;
		withdrawSession(scan);
		return;
	}
	const usage = line.includes("message_end") || line.includes("tool_execution_");
	const session = first || (scan.piSessionRef && (line.includes('"session') || line.includes("\\u")));
	const possibleFragment = scan.piSessionRef && mayBeTruncated(line, terminated);
	if (!usage && !session && !possibleFragment) {
		return;
	}
	try {
		const source = line.toString();
		const event: unknown = JSON.parse(source);
		if (!fields(event)) {
			return;
		}
		if (event.type === "session") {
			withdrawSession(scan);
			const ref = first && terminated && isUtf8(line) && sessionRef(event, source);
			if (ref) {
				scan.piSessionRef = ref;
			}
		} else if (usage) {
			return event;
		}
	} catch {
		if (usage || possibleFragment) {
			scan.scanPartial = true;
		}
		if (session) {
			withdrawSession(scan);
		}
	}
}
