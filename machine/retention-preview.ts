import { createHash } from "node:crypto";
import { LOCAL_RUN_FILE, OVER_FILE } from "../extension/record.ts";
import { hasRunIdShape, parseRunId } from "../github/names.ts";
import { KEEP_ENDED_MS } from "../host/cleanup.ts";
import { codeOf } from "../host/error-facts.ts";
import { WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { estimate, type Folder, inFolder, inRunsRoot, namesIn, smallText } from "../host/preview-tree.ts";
import { processPresence } from "../host/process.ts";
import {
	emptyStart,
	localRunFrom,
	MOST_LOCAL_BYTES,
	matchesRunFolder,
	RECORD_FOLDER,
	WORK_FOLDER,
} from "../host/run-folder.ts";

const MOST_ROOT_ENTRIES = 2_000;
const MOST_SIZE_ENTRIES = 1_000_000;
const MOST_MS = 30_000;
const UNREADABLE = "Missing, unsafe or changing record";
type Size = ReturnType<typeof estimate> | null;

function markerAge(record: Folder, now: number) {
	try {
		const { text } = smallText(record, OVER_FILE, 25);
		const when = Date.parse(text.trim());
		if (when >= 0 && when <= now && text === `${new Date(when).toISOString()}\n`) {
			return now - when;
		}
	} catch {
		return null;
	}
	return null;
}

function state(record: Folder, name: string, age: number | null, now: number) {
	try {
		const { text } = smallText(record, LOCAL_RUN_FILE, MOST_LOCAL_BYTES);
		const facts = localRunFrom(text, LOCAL_RUN_FILE);
		if (!matchesRunFolder(name, facts) || !Number.isSafeInteger(facts.pid) || facts.pid <= 0) {
			return UNREADABLE;
		}
		if (processPresence(facts.pid) !== "gone") {
			return "Engine PID still live or inaccessible";
		}
		if (facts.pushing) {
			return "Push unresolved";
		}
		if (age === null || facts.started > now - age) {
			return "Active, recovering or no reliable over marker";
		}
		return age >= KEEP_ENDED_MS ? "At or past seven days" : "Within seven days";
	} catch {
		return UNREADABLE;
	}
}

function inspectRun(run: Folder, name: string, now: number, budget: () => boolean) {
	let work: Size;
	let absent = false;
	try {
		work = inFolder(run, WORK_FOLDER, (folder) => estimate(folder, budget));
	} catch (error) {
		absent = codeOf(error) === "ENOENT";
		work = null;
	}
	try {
		return inFolder(run, RECORD_FOLDER, (folder) => {
			const record = estimate(folder, budget);
			const overAgeMs = markerAge(folder, now);
			const retain = work || absent ? state(folder, name, overAgeMs, now) : "Unsafe or changing workspace";
			return { record, work, overAgeMs, retain, absent };
		});
	} catch {
		return { record: null, work, overAgeMs: null, retain: UNREADABLE, absent };
	}
}

function reportRun(root: Folder, name: string, now: number, budget: () => boolean) {
	try {
		return inFolder(root, name, (folder) => inspectRun(folder, name, now, budget));
	} catch {
		return { record: null, work: null, overAgeMs: null, retain: "Unsafe or changing run folder", absent: false };
	}
}

function total(sizes: readonly Size[]) {
	const bytes = sizes.reduce((sum, size) => sum + BigInt(size?.bytes ?? 0), 0n);
	return { bytes: String(bytes), partial: sizes.some((size) => !size || size.partial) };
}

function inventory(root: Folder, now: number, sizes: boolean) {
	const end = performance.now() + MOST_MS;
	let remaining = MOST_SIZE_ENTRIES;
	const budget = () => sizes && --remaining >= 0 && performance.now() < end;
	let truncated = false;
	let watchLockObserved = false;
	let count = 0;
	const runs = [];
	const unmatched = [];
	let hidden = 0;
	for (const name of namesIn(root)) {
		if (++count > MOST_ROOT_ENTRIES || performance.now() >= end) {
			truncated = true;
			break;
		}
		watchLockObserved ||= name === WATCH_LOCK_FILE;
		if (name.startsWith(".")) {
			hidden++;
			continue;
		}
		const id = createHash("sha256").update(name).digest("hex").slice(0, 12);
		const parsed = parseRunId(name);
		if (!parsed || ![parsed.issue, parsed.attempt].every((n) => Number.isSafeInteger(n) && n > 0)) {
			const retain = hasRunIdShape(name) ? "Unsupported role or attempt" : "Unrecognized run name";
			unmatched.push({ id, retain });
			continue;
		}
		const { issue, role, attempt } = parsed;
		const report = reportRun(root, name, now, budget);
		if (report.retain !== UNREADABLE || !emptyStart(root, name)) {
			runs.push({ id, issue, role, attempt, ...report });
		}
	}
	const coverage = { matched: runs.length, unmatched: unmatched.length, hidden };
	return { watchLockObserved, truncated, runs, unmatched, coverage };
}

export async function retentionPreview(root: string, now = Date.now(), sizes = true) {
	const { result, changed } = await inRunsRoot(root, (folder) => inventory(folder, now, sizes));
	const work = total(result.runs.filter((run) => !run.absent).map((run) => run.work));
	const record = total(result.runs.map((run) => run.record));
	if (changed || result.truncated || result.unmatched.length || !sizes) {
		work.partial = true;
		record.partial = true;
	}
	return {
		dryRun: true,
		candidates: 0,
		policy: "Local inventory only. Age does not prove publication or authorize removal.",
		sizes: "Estimated regular file bytes seen, not reclaimable space. Links, sparse files and copy-on-write matter.",
		rootChanged: changed,
		observed: { work, record },
		...result,
	};
}
