import { createHash } from "node:crypto";
import { LOCAL_RUN_FILE, OVER_FILE, PUBLICATION_RECEIPT, RESULT_FILE } from "../extension/record.ts";
import { hasRunIdShape, parseRunId } from "../github/names.ts";
import { codeOf } from "../host/error-facts.ts";
import { WATCH_LOCK_FILE } from "../host/lock-file.ts";
import { processAlive } from "../host/process.ts";
import { confirmsPublication, MOST_LOCAL_BYTES, publicationSource } from "../host/publication-receipt.ts";
import { localRunFrom, matchesRunFolder, RECORD_FOLDER, WORK_FOLDER } from "../host/run-folder.ts";
import { estimate, type Folder, hasRegularFile, inFolder, inRunsRoot, namesIn, smallText } from "./preview-tree.ts";

const CEILING_MS = 48 * 60 * 60 * 1000;
const MOST_MARKER_BYTES = 25;
const MOST_RECEIPT_BYTES = 128;
const MOST_ROOT_ENTRIES = 2_000;
const MOST_SIZE_ENTRIES = 1_000_000;
const MOST_MS = 30_000;
const NO_PROOF = "No durable proof of publication and recovery";
const UNREADABLE = "Missing, unsafe or changing record";

type Size = ReturnType<typeof estimate> | null;
const unproven = (retain: string, receipt = "not-checked") => ({ retain, receipt, publication: "unproven" as const });
const unavailableRecord = (retain: string) => ({ record: null, overAgeMs: null, ...unproven(retain) });

function markerAge(record: Folder, now: number) {
	try {
		const { text } = smallText(record, OVER_FILE, MOST_MARKER_BYTES);
		const when = Date.parse(text.trim());
		if (when >= 0 && when <= now && text === `${new Date(when).toISOString()}\n`) {
			return now - when;
		}
	} catch {
		return null;
	}
	return null;
}

function receiptOf(run: Folder, record: Folder, local: string, started: number, over: number) {
	try {
		const file = smallText(record, PUBLICATION_RECEIPT, MOST_RECEIPT_BYTES);
		if (!file.text.startsWith("v3 ")) {
			return "unsupported-format";
		}
		const source = publicationSource({ root: run.path, record: record.path });
		if (!source) {
			return "source-unavailable";
		}
		return confirmsPublication(file, source, local, started, over) ? "verified" : "mismatch";
	} catch (error) {
		return codeOf(error) === "ENOENT" ? "absent" : "unreadable";
	}
}

function reason(run: Folder, record: Folder, name: string, age: number | null, now: number) {
	try {
		const { text } = smallText(record, LOCAL_RUN_FILE, MOST_LOCAL_BYTES);
		const facts = localRunFrom(text, LOCAL_RUN_FILE);
		if (!matchesRunFolder(name, facts) || !Number.isSafeInteger(facts.pid) || facts.pid <= 0) {
			return unproven(UNREADABLE);
		}
		if (processAlive(facts.pid)) {
			return unproven("Engine PID still live or inaccessible");
		}
		if (facts.pushing) {
			return unproven("Push unresolved");
		}
		if (age === null || facts.started > now - age) {
			return unproven("Active, recovering or no reliable over marker");
		}
		if (!hasRegularFile(record, RESULT_FILE)) {
			return unproven("No regular handoff file");
		}
		if (!facts.review && !facts.branchOnRemote) {
			return unproven("No recorded remote branch");
		}
		const receipt = receiptOf(run, record, text, facts.started, now - age);
		if (receipt === "verified") {
			return {
				receipt,
				publication: "confirmed" as const,
				retain: "Remote recovery, local changes, holds, export, locks and processes unchecked",
			};
		}
		const missing = facts.review ? "reviewer-not-covered" : "builder-creation-no-receipt";
		const detail = receipt === "absent" && (facts.review || facts.prCreateAttempted) ? missing : receipt;
		return unproven(age < CEILING_MS ? "Local marker under 48 hours" : NO_PROOF, detail);
	} catch {
		return unproven(UNREADABLE);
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
			const evidence = work
				? reason(run, folder, name, overAgeMs, now)
				: unproven(absent ? "Work absent; keep record" : "Unsafe or changing workspace");
			return { record, work, overAgeMs, ...evidence };
		});
	} catch {
		return { ...unavailableRecord(UNREADABLE), work };
	}
}

function reportRun(root: Folder, name: string, now: number, budget: () => boolean) {
	try {
		return inFolder(root, name, (folder) => inspectRun(folder, name, now, budget));
	} catch {
		return { ...unavailableRecord("Unsafe or changing run folder"), work: null };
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
		const row = reportRun(root, name, now, budget);
		const markerAtLeast48h = row.overAgeMs === null ? null : row.overAgeMs >= CEILING_MS;
		runs.push({ id, issue, role, attempt, ...row, markerAtLeast48h });
	}
	const coverage = { matched: runs.length, unmatched: unmatched.length, hidden };
	return { watchLockObserved, truncated, runs, unmatched, coverage };
}

export async function retentionPreview(root: string, now = Date.now(), sizes = true) {
	const { result, changed } = await inRunsRoot(root, (folder) => inventory(folder, now, sizes));
	const work = total(result.runs.map((run) => run.work));
	const record = total(result.runs.map((run) => run.record));
	if (changed || result.truncated || result.unmatched.length || !sizes) {
		work.partial = true;
		record.partial = true;
	}
	const runs = changed ? result.runs.map((run) => ({ ...run, ...unproven("Changing runs folder") })) : result.runs;
	return {
		dryRun: true,
		candidates: 0,
		work: "Keep all. Local over age is not completion. Publication does not prove remote recovery or local safety.",
		record: "Keep all evidence for recovery and export. Holds, processes and locks may remain unresolved.",
		sizes: "Estimated regular file bytes seen, not reclaimable space. Links, sparse files and copy-on-write matter.",
		rootChanged: changed,
		observed: { work, record },
		...result,
		runs,
	};
}
