import { LOCAL_RUN_FILE, OVER_FILE, SESSION_FOLDER } from "../extension/record.ts";
import { oneObjectOrItsFault } from "../github/api-json.ts";
import { hasRunIdShape, sameName } from "../github/names.ts";
import { REPOSITORY_NAME } from "../host/config.ts";
import { FRICTION_FILE } from "../host/friction.ts";
import { eachLine, type Folder, inFolder, inRunsRoot, namesIn, smallText } from "../host/preview-tree.ts";
import {
	emptyStart,
	type LocalRunFacts,
	localRunFrom,
	MOST_LOCAL_BYTES,
	matchesRunFolder,
	RECORD_FOLDER,
	roleOfALocalRun,
} from "../host/run-folder.ts";
import { MOST_BYTES, selectionFault } from "./friction-summary.ts";
import { optionalFile } from "./local-friction.ts";
import { GENERAL_TEST_PATTERN, openSession, type SessionTime, type TimeByKind, timeByKind } from "./session-time.ts";

type Selection = {
	readonly from: number;
	readonly until: number;
	readonly tests: RegExp;
	readonly repository?: string | undefined;
};
type MeasuredRun = {
	readonly role: string;
	readonly start: string;
	readonly time: TimeByKind;
	readonly incomplete: boolean;
};
type NotMeasured = "outside" | "noEnd" | "unreadable" | "unidentified";
type Reading = MeasuredRun | NotMeasured;

const HOUR_MS = 3_600_000;
const BYTES_OF_OVER = 25;
const SESSION_FILE_END = ".jsonl";
const START_WITH_NO_RECORDED_REASON = "unknown";

function endOf(record: Folder): number | undefined {
	const over = optionalFile(record, OVER_FILE, BYTES_OF_OVER);
	const friction = optionalFile(record, FRICTION_FILE, MOST_BYTES);
	if (!over && !friction) {
		return undefined;
	}
	const fields = friction ? oneObjectOrItsFault(friction.text) : {};
	const ofFriction = typeof fields === "string" ? undefined : fields.endedAt;
	const ends = [Date.parse(over?.text.trim() ?? ""), Number(ofFriction)].filter((end) => end > 0);
	if (ends.length === 0) {
		throw new Error("Invalid local end");
	}
	return Math.max(...ends);
}

function factsOf(record: Folder, name: string): LocalRunFacts {
	const facts = localRunFrom(smallText(record, LOCAL_RUN_FILE, MOST_LOCAL_BYTES).text, LOCAL_RUN_FILE);
	if (!matchesRunFolder(name, facts)) {
		throw new Error("Invalid local identity");
	}
	return facts;
}

function sessionsIn(record: Folder, tests: RegExp): SessionTime[] {
	return inFolder(record, SESSION_FOLDER, (folder) =>
		[...namesIn(folder)]
			.filter((name) => name.endsWith(SESSION_FILE_END))
			.flatMap((name) => {
				const session = openSession(tests);
				eachLine(folder, name, session.read);
				return session.close() ?? [];
			}),
	);
}

function measured(record: Folder, facts: LocalRunFacts, selection: Selection): Reading {
	const sessions = sessionsIn(record, selection.tests);
	if (sessions.length === 0) {
		return "unreadable";
	}
	if (!sessions.some(({ from, until }) => from < selection.until && until >= selection.from)) {
		return "outside";
	}
	const intervals = sessions.flatMap((session) => session.intervals);
	return {
		role: roleOfALocalRun(facts),
		start: facts.startFacts?.trigger ?? START_WITH_NO_RECORDED_REASON,
		time: timeByKind(intervals, selection),
		incomplete: sessions.some((session) => session.incomplete),
	};
}

function readingOf(root: Folder, name: string, selection: Selection): Reading {
	let whenTheReadFails: NotMeasured = "unidentified";
	const certain = (reading: NotMeasured) => {
		whenTheReadFails = reading;
		return reading;
	};
	const read = (record: Folder): Reading => {
		const facts = factsOf(record, name);
		const { repository, from, until } = selection;
		if ((repository && !sameName(repository, facts.repository)) || facts.started >= until) {
			return certain("outside");
		}
		certain("unreadable");
		const end = endOf(record);
		if (end === undefined) {
			return certain("noEnd");
		}
		return end < from ? certain("outside") : measured(record, facts, selection);
	};
	try {
		return inFolder(root, name, (run) => inFolder(run, RECORD_FOLDER, read));
	} catch {
		return emptyStart(root, name) ? "outside" : whenTheReadFails;
	}
}

function hoursOf(runs: readonly MeasuredRun[]) {
	const hours = (ms: (time: TimeByKind) => number) =>
		Number((runs.reduce((sum, { time }) => sum + ms(time), 0) / HOUR_MS).toFixed(3));
	return {
		total: hours((time) => time.tests + time.waiting + time.otherCommands + time.thinkingAndWriting),
		tests: hours((time) => time.tests),
		waiting: hours((time) => time.waiting),
		otherCommands: hours((time) => time.otherCommands),
		thinkingAndWriting: hours((time) => time.thinkingAndWriting),
	};
}

function groupedBy(runs: readonly MeasuredRun[], group: (run: MeasuredRun) => string) {
	const groups = [...Map.groupBy(runs, group)].sort(([a], [b]) => a.localeCompare(b));
	return Object.fromEntries(groups.map(([name, rows]) => [name, { runs: rows.length, hours: hoursOf(rows) }]));
}

function startOfDay(date: string): number {
	const at = Date.parse(date);
	if (new Date(at).toISOString() !== `${date}T00:00:00.000Z`) {
		throw new Error("Invalid date");
	}
	return at;
}

export type Choice = { readonly repository?: string | undefined; readonly tests?: string | undefined };

export async function runTime(root: string, from: string, until: string, { repository, tests }: Choice = {}) {
	const testPattern = tests ?? GENERAL_TEST_PATTERN;
	const window = { from: startOfDay(from), until: startOfDay(until) };
	if (selectionFault(window) || !testPattern || (repository !== undefined && !REPOSITORY_NAME.test(repository))) {
		throw new Error("Invalid selection");
	}
	const selection = { ...window, repository, tests: new RegExp(testPattern) };
	const { result, changed } = await inRunsRoot(root, (folder) =>
		[...namesIn(folder)].filter(hasRunIdShape).map((name) => readingOf(folder, name, selection)),
	);
	const runs = result.filter((reading) => typeof reading !== "string");
	const count = (state: NotMeasured) => result.filter((reading) => reading === state).length;
	return {
		notice: "Hours between the first and the last line of each session. A count under notMeasured is unknown time.",
		from,
		until,
		repository: repository ?? null,
		testPattern,
		runs: runs.length,
		incompleteRuns: runs.filter(({ incomplete }) => incomplete).length,
		notMeasured: {
			noEnd: count("noEnd"),
			unreadable: count("unreadable"),
			unidentified: count("unidentified"),
			runsFolderChanged: changed,
		},
		hours: runs.length ? hoursOf(runs) : null,
		byRole: groupedBy(runs, ({ role }) => role),
		byStart: groupedBy(runs, ({ start }) => start),
	};
}
