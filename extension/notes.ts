import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ResultContent, SettleEvent } from "./pi-api.ts";
import { NOTES_FILE, NOTES_GOT_FILE, type RunRecord } from "./record.ts";

export const FIRST_LINE_OF_A_NOTE = "Note from Limen, not tool output:";
export type Note = {
	readonly heading: string;
	readonly text: string;
	readonly input?: string;
	readonly at?: number;
};
type NotesGot = { readonly notes: number; readonly newest?: number };
type Notes = {
	attachTo(result: ResultContent): ResultContent | undefined;
	beforeTheTurnSettles(event: SettleEvent): object | undefined;
	theModelAnswers(): void;
};

const END_OF_A_LINE = "\n";

export const lineOfANote = (note: Note) => `${JSON.stringify(note)}${END_OF_A_LINE}`;

const isAnObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null;

function noteIn(line: string): Note | undefined {
	try {
		const fields: unknown = JSON.parse(line);
		if (!isAnObject(fields)) {
			return undefined;
		}
		const { heading, text, input, at } = fields;
		if (typeof heading !== "string" || typeof text !== "string") {
			return undefined;
		}
		const ofAnInput = typeof input === "string" && typeof at === "number" ? { input, at } : {};
		return { heading, text, ...ofAnInput };
	} catch {
		return undefined;
	}
}

export function notesInTheRecord(recordDir: string): (Note | undefined)[] {
	const path = join(recordDir, NOTES_FILE);
	if (!existsSync(path)) {
		return [];
	}
	const linesThatAreWhole = readFileSync(path, "utf8").split(END_OF_A_LINE).slice(0, -1);
	return linesThatAreWhole.map(noteIn);
}

export function notesGotIn(recordDir: string): number {
	const path = join(recordDir, NOTES_GOT_FILE);
	if (!existsSync(path)) {
		return 0;
	}
	try {
		const fields: unknown = JSON.parse(readFileSync(path, "utf8"));
		const notes = isAnObject(fields) ? fields.notes : undefined;
		return typeof notes === "number" && Number.isInteger(notes) && notes > 0 ? notes : 0;
	} catch {
		return 0;
	}
}

const blockOfANote = (note: Note) => `${FIRST_LINE_OF_A_NOTE}\n${note.heading}\n\n${note.text}`;

export function openNotes(record: RunRecord, theRunIsOpen: () => boolean): Notes {
	let given = 0;
	let got = 0;
	const giveTheUnread = (): string[] => {
		if (!theRunIsOpen() || !record.stillExists()) {
			return [];
		}
		const all = notesInTheRecord(record.dir);
		const unread = all.slice(given);
		given = all.length;
		const notes = unread.flatMap((note) => note ?? []);
		if (unread.length > 0) {
			const notRead = unread.length - notes.length;
			record.log(`gave ${notes.length} note(s)${notRead > 0 ? `; ${notRead} line(s) hold no note` : ""}`);
		}
		return notes.map(blockOfANote);
	};
	return {
		attachTo(result) {
			const blocks = giveTheUnread();
			if (blocks.length === 0) {
				return undefined;
			}
			return { content: [...(result.content ?? []), ...blocks.map((text) => ({ type: "text", text }))] };
		},
		beforeTheTurnSettles(event) {
			const blocks = event.outcome === "completed" ? giveTheUnread() : [];
			if (blocks.length === 0) {
				return undefined;
			}
			const message = { type: "custom_message", customType: "limen", content: blocks.join("\n\n"), display: false };
			return { entries: [...(event.entries ?? []), message], continue: true };
		},
		theModelAnswers() {
			if (got === given || !theRunIsOpen() || !record.stillExists()) {
				return;
			}
			got = given;
			const times = notesInTheRecord(record.dir)
				.slice(0, got)
				.flatMap((note) => note?.at ?? []);
			const newest = times.length > 0 ? { newest: Math.max(...times) } : {};
			const whatTheModelGot: NotesGot = { notes: got, ...newest };
			record.replaceWhole(NOTES_GOT_FILE, `${JSON.stringify(whatTheModelGot)}\n`);
		},
	};
}
