import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lineOfANote, type Note, notesInTheRecord } from "../extension/notes.ts";
import { ISSUE_TEXT_FILE, NOTES_FILE, openRunRecord, type RunRecord } from "../extension/record.ts";
import { fieldsOf, parseJson, textIn } from "../github/api-json.ts";
import type { IssueRead, IssueText } from "../github/read.ts";
import { timeWithZone } from "./clock.ts";
import { messageOf } from "./error-facts.ts";
import type { LocalRunHere } from "./machine.ts";
import type { Host } from "./tick-state.ts";
import type { IssuesOfThisTick } from "./watch-reads.ts";

type TextOfTheIssue = Pick<IssueText, "title" | "body">;
type Print = (line: string) => void;
type HostOfTheNotes = Pick<Host, "repository" | "machine" | "now">;

const INPUT_THAT_IS_A_NOTE = "comment";

export function writeTheIssueTextOfTheRun(record: RunRecord, { title, body }: TextOfTheIssue): void {
	record.replaceWhole(ISSUE_TEXT_FILE, `${JSON.stringify({ title, body }, null, 2)}\n`);
}

function issueTextOfTheRun(recordDir: string): TextOfTheIssue | undefined {
	const path = join(recordDir, ISSUE_TEXT_FILE);
	if (!existsSync(path)) {
		return undefined;
	}
	const fields = fieldsOf(parseJson(readFileSync(path, "utf8"), path), path);
	return { title: textIn(fields, "title", path), body: typeof fields.body === "string" ? fields.body : "" };
}

function notesOfNewComments(read: IssueRead, sawUpTo: number, noted: ReadonlySet<string>): Note[] {
	return read.view.inputs
		.filter((input) => input.kind === INPUT_THAT_IS_A_NOTE && input.at > sawUpTo && !noted.has(input.id))
		.flatMap((input) => read.texts.get(input.id) ?? [])
		.map((text) => ({
			heading: `Comment by ${text.author} on the issue, at ${timeWithZone(text.at)}`,
			text: text.body.trim(),
			input: text.id,
			at: text.at,
		}));
}

function notesOfAnEdit(has: TextOfTheIssue | undefined, now: TextOfTheIssue, readAt: number): Note[] {
	if (!has) {
		return [];
	}
	const seen = `Code read it at ${timeWithZone(readAt)}, and it does not know who changed it.`;
	const title: Note[] =
		now.title === has.title ? [] : [{ heading: `The issue has a new title. ${seen}`, text: now.title }];
	const noText = "The issue has no text now.";
	const body: Note[] =
		now.body === has.body ? [] : [{ heading: `The issue has a new body. ${seen}`, text: now.body.trim() || noText }];
	return [...title, ...body];
}

function noteWhatIsNewFor(host: HostOfTheNotes, read: IssueRead, local: LocalRunHere): number {
	const recordDir = local.folder.record;
	const lock = read.lock;
	if (!lock) {
		return 0;
	}
	const noted = new Set(notesInTheRecord(recordDir).flatMap((note) => note?.input ?? []));
	const comments = notesOfNewComments(read, lock.data.sawUpTo, noted);
	const edits = notesOfAnEdit(issueTextOfTheRun(recordDir), read.issue, host.now());
	const notes = [...comments, ...edits];
	if (notes.length === 0) {
		return 0;
	}
	appendFileSync(join(recordDir, NOTES_FILE), notes.map(lineOfANote).join(""));
	if (edits.length > 0) {
		writeTheIssueTextOfTheRun(openRunRecord(recordDir), read.issue);
	}
	return notes.length;
}

function getsNotes(host: HostOfTheNotes, read: IssueRead | undefined, local: LocalRunHere): read is IssueRead {
	const { facts } = local;
	const aLiveBuilderRunOfTheRepository =
		facts.repository === host.repository && facts.review === undefined && local.processAlive && !local.hasResult;
	const holdsItsLock = read?.lock?.data.run === facts.run && read.lock.data.machine === host.machine;
	return aLiveBuilderRunOfTheRepository && holdsItsLock;
}

export function noteWhatIsNew(
	host: HostOfTheNotes,
	runsHere: readonly LocalRunHere[],
	issues: IssuesOfThisTick,
	print: Print,
): void {
	for (const local of runsHere) {
		const read = issues.get(local.facts.issue);
		if (!getsNotes(host, read, local)) {
			continue;
		}
		const ofTheRun = `${host.repository}#${local.facts.issue}`;
		try {
			const written = noteWhatIsNewFor(host, read, local);
			if (written > 0) {
				print(`${ofTheRun}: wrote ${written} note(s) for ${local.facts.run}`);
			}
		} catch (error) {
			print(`${ofTheRun}: no note is written for ${local.facts.run} in this tick: ${messageOf(error)}`);
		}
	}
}

const reviewsAreInTheView = (read: IssueRead) => read.view.landing !== undefined;
const mayMissAnInput = (read: IssueRead) => read.view.missesACountedComment === true || !reviewsAreInTheView(read);

export function sawUpToWithTheNotes(read: IssueRead, local: LocalRunHere | undefined, sawUpTo: number): number {
	if (!local || local.notesGot === 0 || local.facts.review !== undefined || mayMissAnInput(read)) {
		return sawUpTo;
	}
	const got = new Set(
		notesInTheRecord(local.folder.record)
			.slice(0, local.notesGot)
			.flatMap((note) => note?.input ?? []),
	);
	const newer = read.view.inputs.filter((input) => input.at > sawUpTo);
	const theRunGot = newer.filter((input) => input.kind === INPUT_THAT_IS_A_NOTE && got.has(input.id));
	const oldestThatItDidNotGet = Math.min(
		Number.POSITIVE_INFINITY,
		...newer.filter((input) => !theRunGot.includes(input)).map((input) => input.at),
	);
	return Math.max(sawUpTo, ...theRunGot.filter((input) => input.at < oldestThatItDidNotGet).map((input) => input.at));
}

export const issuesWhoseRunGotNotes = (host: Host, runsHere: readonly LocalRunHere[]) =>
	runsHere
		.filter((local) => local.facts.repository === host.repository && local.notesGot > 0 && !local.facts.review)
		.map((local) => local.facts.issue);
