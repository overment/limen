import { COMPLAINT_FILES } from "../extension/record.ts";
import { outcomesOf, ROLES } from "../extension/roles.ts";
import { SANDBOX_NAMES } from "../extension/sandbox-settings.ts";
import { oneObjectOrItsFault } from "../github/api-json.ts";
import { BUILD_ID, complaintForFeedback, feedbackRepository, knownOutcome, machineAlias } from "../host/friction.ts";

export const MOST_RECORDS = 2_000;
export const MOST_BYTES = 8_192;
const MOST_GROUPS = 50;
const MOST_EXCERPTS = 3;
const EXCERPT_LENGTH = 160;
const positive = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const time = (n: unknown): n is number => positive(n) && n <= 8_640_000_000_000_000;
type Window = { readonly from: number; readonly until: number };

function readRow(text: string) {
	if (text.length > MOST_BYTES || Buffer.byteLength(text) > MOST_BYTES) {
		return undefined;
	}
	const row = oneObjectOrItsFault(text);
	if (typeof row === "string" || (row.schema !== 1 && row.schema !== 0)) {
		return undefined;
	}
	return row;
}

function factsOf(text: string) {
	const row = readRow(text);
	if (!row) {
		return undefined;
	}
	const { repository, issue, attempt, endedAt, machine, build, outcome } = row;
	if (!feedbackRepository(repository) || !positive(issue) || !positive(attempt) || !time(endedAt)) {
		return undefined;
	}
	const handoff = row.schema === 0;
	if (machine !== null && (typeof machine !== "string" || !machineAlias(machine))) {
		return undefined;
	}
	if (build !== null && (typeof build !== "string" || !BUILD_ID.test(build))) {
		return undefined;
	}
	const role = ROLES.find((name) => name === row.role);
	const sandbox = SANDBOX_NAMES.find((name) => name === row.sandbox);
	if (!role || !sandbox || typeof outcome !== "string" || !knownOutcome(role, outcome)) {
		return undefined;
	}
	if (handoff !== (machine === null) || (handoff && (build !== null || !outcomesOf(role).includes(outcome)))) {
		return undefined;
	}
	const repair = row.checksFailedRepair ?? false;
	if (typeof repair !== "boolean" || (repair && role === "reviewer")) {
		return undefined;
	}
	const day = new Date(endedAt).toISOString().split("T")[0];
	const source = handoff ? "local-handoff" : "ended-mark";
	const cohort = { repository: repository.toLowerCase(), role, machine, build, sandbox, day, source };
	return { cohort, issue, attempt, endedAt, outcome, repair, lines: row.untrustedComplaints };
}

export function parseFriction(text: string) {
	const facts = factsOf(text);
	if (!facts) {
		return undefined;
	}
	const { lines, ...identity } = facts;
	if (
		!Array.isArray(lines) ||
		lines.length > COMPLAINT_FILES.length ||
		(identity.cohort.source === "local-handoff" && lines.length > 0)
	) {
		return undefined;
	}
	const complaints = [];
	for (const value of lines) {
		const line = complaintForFeedback(value);
		if (!line) {
			return undefined;
		}
		complaints.push(line);
	}
	return { ...identity, complaints };
}

type Report = NonNullable<ReturnType<typeof parseFriction>>;
type Group = Report["cohort"] & { signal: string; attempts: Report[]; reports: number; untrustedExcerpts: string[] };
const order = (a: string, b: string) => (a < b ? -1 : Number(a > b));

function signalsOf({ complaints, outcome, repair }: Report) {
	const signals = [];
	if (complaints.length) {
		signals.push("complaint");
	}
	if (repair) {
		signals.push("checks-failed-repair");
	}
	if (["blocked", "request-changes", "died", "stopped", "publication-failed"].includes(outcome)) {
		signals.push(outcome);
	}
	return signals;
}

function issueCounts(attempts: readonly Report[]) {
	const byIssue = Map.groupBy(attempts, (row) => JSON.stringify([row.cohort.repository, row.issue]));
	const repeatedIssues = [...byIssue.values()].filter((rows) => rows.length >= 2).length;
	return { issues: byIssue.size, repeatedIssues };
}

function coverageOf(rows: readonly Report[]) {
	const feedback = rows.filter((row) => row.cohort.source === "ended-mark");
	const withComplaints = feedback.filter((row) => row.complaints.length > 0);
	return {
		finalFeedbackAttempts: feedback.length,
		handoffOnlyAttempts: rows.length - feedback.length,
		attemptsWithComplaints: feedback.length ? withComplaints.length : null,
		complaintLines: feedback.length ? withComplaints.reduce((sum, row) => sum + row.complaints.length, 0) : null,
	};
}

function groupsOf(rows: Report[]) {
	const groups = new Map<string, Group>();
	for (const row of rows) {
		for (const signal of signalsOf(row)) {
			const key = JSON.stringify([row.cohort, signal]);
			const group: Group = groups.get(key) ?? {
				...row.cohort,
				signal,
				attempts: [],
				reports: 0,
				untrustedExcerpts: [],
			};
			group.attempts.push(row);
			if (signal === "complaint") {
				group.reports += row.complaints.length;
				const samples = row.complaints.map((line) => Array.from(line).slice(0, EXCERPT_LENGTH).join(""));
				group.untrustedExcerpts = [...new Set([...group.untrustedExcerpts, ...samples])].sort().slice(0, MOST_EXCERPTS);
			}
			groups.set(key, group);
		}
	}
	return [...groups.entries()]
		.sort(([a, x], [b, y]) => y.attempts.length - x.attempts.length || y.reports - x.reports || order(a, b))
		.map(([, { attempts, ...group }]) => ({ ...group, attempts: attempts.length, ...issueCounts(attempts) }));
}

export type BuildPair = { readonly before: string; readonly after: string };

function comparisonOf(rows: Report[], pair: BuildPair) {
	const counts = (build: string) => {
		const observed = rows.filter((row) => row.cohort.build === build);
		if (!observed.length) {
			return { build, observedAttempts: 0, bySignal: null, issuesBySignal: null };
		}
		const signals = new Map<string, Report[]>();
		for (const row of observed) {
			for (const signal of signalsOf(row)) {
				const attempts = signals.get(signal) ?? [];
				attempts.push(row);
				signals.set(signal, attempts);
			}
		}
		const sorted = [...signals].sort(([a], [b]) => order(a, b));
		const bySignal = Object.fromEntries(sorted.map(([signal, attempts]) => [signal, attempts.length]));
		const issuesBySignal = Object.fromEntries(sorted.map(([signal, attempts]) => [signal, issueCounts(attempts)]));
		return { build, observedAttempts: observed.length, bySignal, issuesBySignal };
	};
	return { before: counts(pair.before), after: counts(pair.after) };
}

export function selectionFault(window: Window, pair?: BuildPair) {
	if ((window.from !== 0 && !time(window.from)) || !time(window.until) || window.from >= window.until) {
		return "invalid-window";
	}
	if (pair && (!BUILD_ID.test(pair.before) || !BUILD_ID.test(pair.after) || pair.before === pair.after)) {
		return "invalid-builds";
	}
	return undefined;
}

export function frictionSummary(records: readonly string[], window: Window, pair?: BuildPair) {
	const empty = {
		observedAttempts: 0,
		coverage: null,
		comparison: null,
		groups: [] as ReturnType<typeof groupsOf>,
		eligibleAttempts: null,
		duplicates: 0,
		conflicts: 0,
		invalid: 0,
		excluded: 0,
		omittedGroups: 0,
	};
	const fault = selectionFault(window, pair);
	if (fault) {
		return { ...empty, state: fault };
	}
	if (records.length > MOST_RECORDS) {
		return { ...empty, state: "over-limit" };
	}
	const attempts = new Map<string, Map<string, Report>>();
	let invalid = 0;
	let duplicates = 0;
	for (const text of records) {
		const report = parseFriction(text);
		if (!report) {
			invalid++;
			continue;
		}
		const key = JSON.stringify([report.cohort.repository, report.issue, report.attempt]);
		const copies = attempts.get(key) ?? new Map<string, Report>();
		const fingerprint = JSON.stringify(report);
		if (copies.has(fingerprint)) {
			duplicates++;
		}
		copies.set(fingerprint, report);
		attempts.set(key, copies);
	}
	const unique = [...attempts.values()].flatMap((copies) => (copies.size === 1 ? [...copies.values()] : []));
	const inside = unique.filter((row) => row.endedAt >= window.from && row.endedAt < window.until);
	const groups = groupsOf(inside);
	return {
		state: "observed",
		observedAttempts: inside.length,
		coverage: coverageOf(inside),
		comparison: pair ? comparisonOf(inside, pair) : null,
		eligibleAttempts: null,
		duplicates,
		invalid,
		conflicts: attempts.size - unique.length,
		excluded: unique.length - inside.length,
		omittedGroups: Math.max(0, groups.length - MOST_GROUPS),
		groups: groups.slice(0, MOST_GROUPS),
	};
}
