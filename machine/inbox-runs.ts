import { type Fields, fieldsOf, readPages, textIn } from "../github/api-json.ts";
import { lockReference } from "../github/claim.ts";
import { NEEDS_OWNER_LABEL, PLACE_PREFIX, STOP_LABEL, sameName } from "../github/names.ts";
import { runMarkOf } from "../github/run-mark.ts";
import type { Exec } from "../host/exec.ts";

export const UNCLAIMED_MINUTES = 30;
const RUNS = "refs/limen/runs/";
const TREES = "refs/limen/trees/";

export type OpenIssue = {
	readonly row: Fields;
	readonly id: number;
	readonly number: number;
	readonly labels: readonly string[];
};

const runLabel = (label: string) => label.startsWith(PLACE_PREFIX) && label.length > PLACE_PREFIX.length;
const hold = (label: string) => sameName(label, NEEDS_OWNER_LABEL) || sameName(label, STOP_LABEL);

export function limenRefs(gh: Exec, path: string) {
	const names = new Set<string>();
	let runs = 0;
	let trees = 0;
	for (const value of readPages(gh, `${path}/git/matching-refs/limen?per_page=100`, "Limen refs")) {
		const ref = textIn(fieldsOf(value, "ref"), "ref", "ref");
		if (!ref.startsWith("refs/limen") || names.has(ref)) {
			throw new Error("Unconfirmed ref inventory");
		}
		names.add(ref);
		if (ref.startsWith(RUNS)) {
			runs++;
		}
		if (ref.startsWith(TREES)) {
			trees++;
		}
	}
	return { names, legacy: { runs, trees } };
}

function time(row: Fields, key: string) {
	const text = textIn(row, key, "issue history");
	const at = Date.parse(text);
	if (!(at > 0) || new Date(at).toISOString().replace(".000Z", "Z") !== text) {
		throw new Error("Invalid issue time");
	}
	return at;
}

function endedRun(event: Fields, writer: string) {
	const user = fieldsOf(event.user, "author");
	return (
		user.type === "Bot" &&
		sameName(textIn(user, "login", "author"), writer) &&
		runMarkOf(textIn(event, "body", "comment"))
	);
}

function waitingSince(gh: Exec, path: string, issue: OpenIssue, writer: string) {
	const timeline = `${path}/issues/${issue.number}/timeline?per_page=100`;
	let labeled = 0;
	let released = 0;
	let comments = 0;
	for (const value of readPages(gh, timeline, "issue timeline")) {
		const event = fieldsOf(value, "timeline event");
		const kind = textIn(event, "event", "timeline event");
		if (kind === "commented") {
			comments++;
		}
		if (kind === "reopened" || (kind === "commented" && endedRun(event, writer))) {
			released = Math.max(released, time(event, "created_at"));
		} else if (kind === "labeled" || kind === "unlabeled") {
			const name = textIn(fieldsOf(event.label, "label"), "name", "label");
			if (kind === "labeled" && runLabel(name) && issue.labels.includes(name)) {
				labeled = Math.max(labeled, time(event, "created_at"));
			}
			if (kind === "unlabeled" && hold(name)) {
				released = Math.max(released, time(event, "created_at"));
			}
		}
	}
	if (!labeled || comments !== issue.row.comments) {
		throw new Error("Incomplete issue history");
	}
	return Math.max(labeled, released);
}

export function unclaimedIssues(
	gh: Exec,
	path: string,
	issues: readonly OpenIssue[],
	refs: ReadonlySet<string>,
	writer: string,
	now: number,
) {
	const cutoff = now - UNCLAIMED_MINUTES * 60_000;
	const unclaimed = [];
	for (const issue of issues) {
		const { row, id, number, labels } = issue;
		if (!labels.some(runLabel) || labels.some(hold) || refs.has(lockReference(number))) {
			continue;
		}
		const created = time(row, "created_at");
		const updated = time(row, "updated_at");
		if (updated < created || updated > now) {
			throw new Error("Inconsistent issue times");
		}
		if (created < cutoff && (updated < cutoff || waitingSince(gh, path, issue, writer) < cutoff)) {
			unclaimed.push({ id, number, labels, updated });
		}
	}
	return unclaimed;
}
