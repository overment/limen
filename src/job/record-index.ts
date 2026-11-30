import { existsSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isTerminal } from "./job.ts";
import { owesNone, routable } from "./wake-delivery.ts";

// What the wake hook knows of each job record without reading it again: the files of the coordinator's job line, and, in
// `.limen/jobs-index`, the same for each finished record, so a new session reads only the records that changed. A saved
// entry holds while its record folder keeps the change time it had when the entry was read: each state change renames a
// file into that folder. `sealed`, `landed` and `subscribers` live outside that test: they hold until a watch event names
// the record or the hook's slow refresh asks it again, as its settled records do.
export type RecordFacts = {
	readonly stamp: string;
	readonly state: string;
	readonly group: boolean;
	readonly tab: string;
	/** Read only for a job on some coordinator's line: most records belong to another tab and never need it. */
	detail?: RecordDetail;
	/** The sessions subscribed to its wake (`subscribed`), sorted. */
	subscribers?: readonly string[] | undefined;
	/** No session is owed its wake (`owesNone`). */
	sealed?: boolean;
	/** Git said its branch landed. */
	landed?: boolean;
	/** Spawned from this coordinator's tab or watched by its session; never saved. */
	mine?: boolean | undefined;
};
export type RecordDetail = {
	readonly label: string;
	readonly finishedAt: number;
	readonly branch: string;
	readonly repo: string;
	readonly landable: boolean;
};
const INDEX = "jobs-index";
const VERSION = 1;
const GROUP = 1;
const LANDABLE = 2;
const SEALED = 4;
const LANDED = 8;
const DETAIL = 16;
const SUBSCRIBERS = 32;
type Row = [string, string, number, string, string, number, string, string, string[]];

/** The record folder's change time in nanoseconds; "" when the folder is gone. */
export function recordStamp(job: string): string {
	return statSync(job, { bigint: true, throwIfNoEntry: false })?.mtimeNs.toString() ?? "";
}
export function readFacts(job: string): RecordFacts {
	// The stamp comes first: a change during the reads leaves an older stamp, so the next session reads the record again.
	const stamp = recordStamp(job);
	return {
		stamp,
		state: text(join(job, "state")),
		group: existsSync(join(job, "group")),
		tab: text(join(job, "origin-tab")),
	};
}
/** The sessions `subscribed` names for this job: none until it is routable. */
export function readSubscribers(job: string): readonly string[] {
	try {
		return routable(job) ? readdirSync(join(job, "notify", "subscribers")).sort() : [];
	} catch {
		return [];
	}
}
export function readDetail(job: string, id: string): RecordDetail {
	return {
		label: text(join(job, "label")) || id,
		finishedAt: Date.parse(text(join(job, "finished-at"))) || 0,
		branch: text(join(job, "branch")),
		repo: text(join(job, "repo")),
		// `commits` is empty or a list of commits that can run to 150 KB; its size alone says whether the job has any.
		landable: (statSync(join(job, "commits"), { throwIfNoEntry: false })?.size ?? 0) > 0,
	};
}
/** The saved facts of finished records. A missing, older or broken index is empty: every record is read. */
export function loadIndex(limenDir: string): Map<string, RecordFacts> {
	const facts = new Map<string, RecordFacts>();
	try {
		const saved = JSON.parse(readFileSync(join(limenDir, INDEX), "utf8")) as { v: number; jobs: Record<string, Row> };
		if (saved.v !== VERSION) {
			return facts;
		}
		for (const [id, [stamp, state, flags, tab, label, finishedAt, branch, repo, subscribers]] of Object.entries(
			saved.jobs,
		)) {
			const landable = (flags & LANDABLE) > 0;
			facts.set(id, {
				stamp,
				state,
				group: (flags & GROUP) > 0,
				tab,
				sealed: (flags & SEALED) > 0,
				landed: (flags & LANDED) > 0,
				...((flags & DETAIL) > 0 ? { detail: { label, finishedAt, branch, repo, landable } } : {}),
				...((flags & SUBSCRIBERS) > 0 ? { subscribers } : {}),
			});
		}
	} catch {
		facts.clear();
	}
	return facts;
}
/**
 * Saves the finished records' facts. Coordinators of one project share the file; the last full write wins, and a stale
 * entry costs one read because its stamp no longer matches. A record not yet sealed is asked again first.
 */
export function saveIndex(limenDir: string, facts: ReadonlyMap<string, RecordFacts>): void {
	const jobs: Record<string, Row> = {};
	for (const [id, fact] of facts) {
		if (!(isTerminal(fact.state) && fact.stamp)) {
			continue;
		}
		if (!fact.sealed) {
			fact.sealed = owesNone(join(limenDir, "jobs", id));
		}
		const { detail } = fact;
		const flags =
			(fact.group ? GROUP : 0) |
			(detail?.landable ? LANDABLE : 0) |
			(fact.sealed ? SEALED : 0) |
			(fact.landed ? LANDED : 0) |
			(detail ? DETAIL : 0) |
			(fact.subscribers ? SUBSCRIBERS : 0);
		const { label = "", finishedAt = 0, branch = "", repo = "" } = detail ?? {};
		jobs[id] = [
			fact.stamp,
			fact.state,
			flags,
			fact.tab,
			label,
			finishedAt,
			branch,
			repo,
			[...(fact.subscribers ?? [])],
		];
	}
	const path = join(limenDir, INDEX);
	const temporary = `${path}.${process.pid}.tmp`;
	try {
		writeFileSync(temporary, JSON.stringify({ v: VERSION, jobs }));
		renameSync(temporary, path);
	} catch {
		// The index only saves reads; without it the next session reads every record.
	}
}
function text(path: string): string {
	return existsSync(path) ? readFileSync(path, "utf8").trim() : "";
}
