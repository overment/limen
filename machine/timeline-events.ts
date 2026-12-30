import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type Fields, oneObjectOrItsFault } from "../github/api-json.ts";

const MAX_LINES = 1024;
const MAX_LINE_BYTES = 1024;
const MAX_ISSUE_LINES = 128;
const MAX_UNIX_MS = 18_446_744_073_709;
export const MAX_TIMELINE_BYTES = MAX_LINES * (MAX_LINE_BYTES + 1);
const SCOPE = ["repositoryId", "issue", "kind"];
const EVENT = [...SCOPE, "v", "id", "occurredAt", "machine", "role", "attempt"];
const LOCAL = ["admitted", "infra.wait", "infra.clear", "preparing", "prepared"] as const;

function requireEvidence(valid: boolean): asserts valid {
	if (!valid) {
		throw new Error("Invalid timeline evidence");
	}
}

function exact(row: Fields, keys: readonly string[]) {
	requireEvidence(Object.keys(row).length === keys.length && keys.every((key) => Object.hasOwn(row, key)));
}

function positive(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function target({ pr, head }: Fields) {
	requireEvidence(positive(pr) && typeof head === "string" && /^(?!0{40}$)[a-f0-9]{40}$/.test(head));
	return { pr, head };
}

function attemptOf({ role, attempt }: Fields) {
	requireEvidence((role === "builder" || role === "reviewer" || role === "maintainer") && positive(attempt));
	return { role, attempt } as const;
}

function attemptEvent(row: Fields) {
	const { kind, outcome, verdict, cause } = row;
	const run = attemptOf(row);
	const key = `${run.role}:${run.attempt}:${kind}`;
	if (kind === "claimed") {
		exact(row, EVENT);
		return { ...run, key, kind } as const;
	}
	if (kind === "failed") {
		exact(row, [...EVENT, "cause"]);
		requireEvidence(cause === "died" || cause === "publication-failed");
		return { ...run, key, kind, cause } as const;
	}
	if (kind === "reviewed") {
		exact(row, [...EVENT, "pr", "head", "verdict"]);
		requireEvidence(run.role === "reviewer" && (verdict === "approve" || verdict === "request-changes"));
		return { ...run, key, kind, verdict, ...target(row) } as const;
	}
	requireEvidence(kind === "published" && run.role !== "reviewer");
	if (outcome === "ready" || outcome === "ready-fast") {
		exact(row, [...EVENT, "pr", "head", "outcome"]);
		return { ...run, key, kind, outcome, ...target(row) } as const;
	}
	exact(row, [...EVENT, "outcome"]);
	requireEvidence(outcome === "blocked" || outcome === "continue" || outcome === "nothing-to-do");
	return { ...run, key, kind, outcome } as const;
}

function eventOf(row: Fields) {
	const { kind, role, attempt, question } = row;
	const unlinked = role === null && attempt === null;
	if (kind === "owner.wait" || kind === "owner.clear") {
		exact(row, [...EVENT, "question"]);
		requireEvidence(positive(question));
		const run = unlinked ? { role: null, attempt: null } : attemptOf(row);
		return { ...run, kind, key: `question:${question}:${kind}`, interval: question } as const;
	}
	if (kind === "merged") {
		exact(row, [...EVENT, "pr", "head"]);
		requireEvidence(unlinked);
		const landing = target(row);
		return { kind, key: `pr:${landing.pr}:merged`, ...landing } as const;
	}
	return attemptEvent(row);
}

function factOf(row: Fields, session: string) {
	const { kind, readback, interval, machine, occurredAt } = row;
	if (kind === "closure" || kind === "attempt") {
		const run = attemptOf(row);
		const key = `${kind}:${run.attempt}`;
		if (kind === "closure") {
			exact(row, [...SCOPE, "role", "attempt", "readback"]);
			requireEvidence(readback === "sampled" || readback === "unknown");
			return { key, kind, ...run, readback } as const;
		}
		exact(row, [...SCOPE, "role", "attempt", "traceId"]);
		const digest = createHash("sha256").update(`${session}:${run.role}:${run.attempt}`).digest("hex");
		requireEvidence(row.traceId === digest.slice(0, 32));
		return { key, kind, ...run } as const;
	}
	const local = LOCAL.find((name) => name === kind);
	if (local) {
		exact(row, [...SCOPE, "at", "interval"]);
		requireEvidence(positive(row.at) && row.at <= MAX_UNIX_MS && positive(interval));
		return { key: `${local}:${interval}`, kind: local, at: row.at, interval } as const;
	}
	requireEvidence(row.v === 1 && typeof machine === "string" && /^[a-zA-Z0-9-]{1,32}$/.test(machine));
	requireEvidence(typeof occurredAt === "string" && typeof kind === "string");
	const at = Date.parse(occurredAt);
	requireEvidence(positive(at) && at <= MAX_UNIX_MS && new Date(at).toISOString() === occurredAt);
	const event = eventOf(row);
	requireEvidence(row.id === `${session}:${event.key}`);
	return { ...event, at };
}

type Fact = ReturnType<typeof factOf> & { readonly lastObserved?: number };

function distinct(rows: readonly Fact[]) {
	const facts = new Map<string, Fact>();
	const roles = new Map<number, string>();
	const questions = new Map<number, number | null>();
	for (const fact of rows) {
		if ("attempt" in fact && fact.attempt !== null) {
			requireEvidence(!roles.has(fact.attempt) || roles.get(fact.attempt) === fact.role);
			roles.set(fact.attempt, fact.role);
		}
		if (fact.kind === "owner.wait" || fact.kind === "owner.clear") {
			requireEvidence(!questions.has(fact.interval) || questions.get(fact.interval) === fact.attempt);
			questions.set(fact.interval, fact.attempt);
		}
		const old = facts.get(fact.key);
		if (old?.kind === "owner.wait" && fact.kind === "owner.wait") {
			const lastObserved = Math.max(old.lastObserved ?? old.at, fact.at);
			facts.set(fact.key, { ...fact, at: Math.min(fact.at, old.at), lastObserved });
		} else {
			requireEvidence(!old || isDeepStrictEqual(old, fact));
			facts.set(fact.key, fact);
		}
	}
	for (const fact of facts.values()) {
		if (fact.kind === "failed") {
			const run = `${fact.role}:${fact.attempt}`;
			requireEvidence(!facts.has(`${run}:published`));
			requireEvidence(fact.cause !== "died" || !facts.has(`${run}:reviewed`));
		}
	}
	return [...facts.values()];
}

export function timelineEvents(text: string) {
	requireEvidence(Buffer.byteLength(text) <= MAX_TIMELINE_BYTES);
	const lines = text.replace(/\n$/, "").split("\n");
	requireEvidence(lines.length <= MAX_LINES);
	const groups = new Map<string, Fact[]>();
	for (const line of lines) {
		requireEvidence(Buffer.byteLength(line) <= MAX_LINE_BYTES);
		const row = oneObjectOrItsFault(line);
		requireEvidence(typeof row !== "string" && JSON.stringify(row) === line);
		requireEvidence(positive(row.repositoryId) && positive(row.issue));
		const session = `github:${row.repositoryId}:${row.issue}`;
		const rows = groups.get(session) ?? [];
		requireEvidence(rows.length < MAX_ISSUE_LINES);
		rows.push(factOf(row, session));
		groups.set(session, rows);
	}
	return [...groups]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([session, rows]) => ({ session, facts: distinct(rows) }));
}

export type TimelineIssue = ReturnType<typeof timelineEvents>[number];
