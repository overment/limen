import { parseArgs } from "node:util";
import { timeWithOffset } from "../host/clock.ts";
import { messageOf } from "../host/error-facts.ts";
import { checkReleaseEntries, releasePaths } from "../host/release-path.ts";
import { shownPath } from "../machine/doctor-facts.ts";
import { managedRelease } from "../machine/release.ts";
import { applyRelease, type ReleaseMode } from "../machine/release-apply.ts";
import { type NewestVersion, type UpdateReport, updateReport } from "../machine/update.ts";
import { type Applied, type ApplyFacts, applyUpdate } from "../machine/update-apply.ts";
import { publicUpdate } from "../machine/update-public.ts";
import { checkedRollback } from "../machine/update-rollback.ts";
import { EXIT_WHEN_THE_USAGE_IS_WRONG, endCommand } from "./end.ts";
import { showGroups, showPairs } from "./results.ts";
import { heading, type Paint, paint, say, type Terminal, wrapText, write } from "./terminal.ts";

type UpdateParts = {
	readonly terminal: Terminal;
	readonly facts: ApplyFacts;
	readonly interrupt: () => AbortSignal;
};

const EXIT_CODE_OF_AN_OUTCOME: Readonly<Record<UpdateReport["outcome"], number>> = {
	"up-to-date": 0,
	refused: 1,
	ready: 2,
};
const PAINT_OF_AN_OUTCOME: Readonly<Record<UpdateReport["outcome"], Paint>> = {
	"up-to-date": "green",
	refused: "red",
	ready: "yellow",
};
const EXIT_CODE_OF_AN_APPLY: Readonly<Record<Applied["outcome"], number>> = {
	updated: 0,
	failed: 1,
	"no-service": 1,
	interrupted: 2,
};
const PAINT_OF_AN_APPLY: Readonly<Record<Applied["outcome"], Paint>> = {
	updated: "green",
	failed: "red",
	"no-service": "red",
	interrupted: "yellow",
};
const FLAGS = {
	yes: { type: "boolean" },
	drain: { type: "boolean" },
	public: { type: "boolean" },
	pin: { type: "string", multiple: true },
	rollback: { type: "string", multiple: true },
} as const;
const ABOUT = "Fetches origin/main and checks the candidate. It does not switch the copy or stop a run.";
const ABOUT_WITH_YES =
	"Updates this copy: it waits until no run is live, stops the watch of the service, moves the copy, and starts the watch.";
const WHAT_YES_DOES = "update this copy";
const NOT_KNOWN = "not known";
const VERSION_THAT_NO_MANIFEST_NAMES = "a version that its package.json does not name";

const commitsIn = (count: number) => (count === 1 ? "1 commit" : `${count} commits`);

type Version = UpdateReport["current"];

const versionInWords = (version: Version) =>
	version === undefined ? NOT_KNOWN : `${version.version ?? VERSION_THAT_NO_MANIFEST_NAMES} (commit ${version.short})`;

function newestInWords({ newest, behind }: UpdateReport): string {
	if (newest === undefined || behind === undefined) {
		return versionInWords(newest);
	}
	const where = behind === 0 ? "the commit of this copy" : `${commitsIn(behind)} after this copy`;
	return `${versionInWords(newest)}, ${where}`;
}

function showLiveRuns(terminal: Terminal, runs: UpdateReport["liveRuns"]) {
	write(terminal);
	if (runs.length === 0) {
		write(terminal, `${paint(terminal, "bold", "Live runs")} ${paint(terminal, "dim", "(none)")}`);
		return;
	}
	write(terminal, paint(terminal, "bold", "Live runs"));
	showPairs(
		terminal,
		runs.map(({ run, repository, issue, startedAt, processAlive }) => {
			const started = `${repository}#${issue}, started ${timeWithOffset(startedAt)}`;
			const state = processAlive ? "" : "; its process ended, and local recovery is pending";
			return { label: run, value: `${started}${state}` };
		}),
	);
}

function lastLineOf(report: UpdateReport, anonymous: boolean | undefined): string {
	if (report.outcome === "up-to-date") {
		return "This copy is up to date.";
	}
	if (report.outcome === "refused") {
		const failed = report.findings.filter(({ status }) => status === "fail").map(({ title }) => title);
		return `No update can start: ${failed.join(", ")} failed. No switch. A fetch can change origin/main.`;
	}
	const commits = commitsIn(report.behind ?? 0);
	const apply = anonymous ? "keep --public and the same --pin and add --yes" : "give --yes";
	return `An update is ready: ${commits}, to ${versionInWords(report.newest)}. No switch yet: ${apply} to ${WHAT_YES_DOES}.`;
}

function linesOfTheLog({ file, lines }: Extract<Applied, { outcome: "failed" }>["log"], home: string): string[] {
	const log = shownPath(file, home);
	if (lines === undefined) {
		return [`${log} cannot be read.`];
	}
	return lines.length === 0 ? [`${log} is empty.`] : [`The end of ${log}:`, ...lines];
}

function linesOfTheApply(applied: Applied, target: NewestVersion, home: string): string[] {
	if (applied.outcome === "updated") {
		if (applied.release) {
			return [`Watch process ${applied.watch} holds the runs folder. Verified release ${applied.release}.`];
		}
		const version = versionInWords(target);
		return [
			`This copy is at ${version}. Watch process ${applied.watch} holds the runs folder.`,
			"The running build is unverified.",
		];
	}
	if (applied.outcome === "interrupted") {
		const drain =
			applied.drain === "removed"
				? "the drain file is removed"
				: "the drain file stays, because it was there before this command";
		return [`Interrupted: ${drain}. Nothing else changed.`];
	}
	if (applied.outcome === "no-service") {
		return [applied.problem, applied.fix, "No switch. A fetch can change origin/main."];
	}
	return [`The update failed. ${applied.why}`, ...applied.after, "", ...linesOfTheLog(applied.log, home)];
}

async function applyAndShow(parts: UpdateParts, newest: NewestVersion, mode: ReleaseMode) {
	const { terminal, facts } = parts;
	const tell = (line: string) => say(terminal, line);
	const talk = { interrupt: parts.interrupt(), tell };
	const release = managedRelease(facts) && (facts.pin || facts.copy !== releasePaths(facts).anchor);
	const applied = release ? await applyRelease(facts, newest, talk, mode) : await applyUpdate(facts, newest, talk);
	write(terminal);
	const [first = "", ...rest] = linesOfTheApply(applied, newest, facts.home);
	for (const line of wrapText(first, terminal.columns)) {
		write(terminal, paint(terminal, PAINT_OF_AN_APPLY[applied.outcome], line));
	}
	for (const line of rest) {
		say(terminal, line);
	}
	return EXIT_CODE_OF_AN_APPLY[applied.outcome];
}

function pinOf(values: readonly string[] | undefined) {
	if (!values) {
		return undefined;
	}
	const [, repository, commit] = /^([a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+)@([0-9a-f]{40})$/.exec(values[0] ?? "") ?? [];
	if (values.length !== 1 || !repository || !commit) {
		throw endCommand("--pin needs one owner/name@SHA with the full lowercase commit ID", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	return { repository, commit };
}

async function rollbackCommand(parts: UpdateParts, values: readonly string[], yes: boolean) {
	const pattern = /^([a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+)@([0-9a-f]{40})\.\.([0-9a-f]{40})$/;
	const [, repository, current, previous] = pattern.exec(values[0] ?? "") ?? [];
	if (values.length !== 1 || !repository || !current || !previous || current === previous) {
		const usage = "--rollback needs one owner/name@CURRENT_SHA..PREVIOUS_SHA with distinct full lowercase commit IDs";
		throw endCommand(usage, EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const rollback = { repository, current, previous };
	const { terminal } = parts;
	const facts = { ...parts.facts, rollback };
	heading(terminal, "Limen rollback", "The owner must verify record compatibility. No records are migrated.");
	say(terminal, `Rollback: ${repository}@${current}..${previous}`);
	say(terminal, `Copy: ${shownPath(facts.copy, facts.home)}`);
	const checked = checkedRollback(facts, rollback, false);
	if (typeof checked === "string") {
		say(terminal, `Rollback refused. ${checked}`);
		return 1;
	}
	say(terminal, checked.detail);
	if (!yes) {
		say(terminal, "Nothing changed. Repeat the same --rollback pair with --yes to switch and restart the service.");
		return 2;
	}
	return await applyAndShow({ ...parts, facts }, checked.version, "drain");
}

function forwardFacts(facts: ApplyFacts, pin: ReturnType<typeof pinOf>, anonymous: boolean | undefined) {
	if (anonymous) {
		if (!pin) {
			throw endCommand("--public requires --pin", EXIT_WHEN_THE_USAGE_IS_WRONG);
		}
		return publicUpdate(facts, pin);
	}
	return pin ? { ...facts, pin } : facts;
}

export async function updateCommand(args: readonly string[], parts: UpdateParts): Promise<number> {
	const { values } = parseArgs({ args: [...args], options: FLAGS });
	let managed: boolean;
	try {
		managed = managedRelease(parts.facts);
		if (managed) {
			checkReleaseEntries(parts.facts);
		}
	} catch (error) {
		throw endCommand(messageOf(error), 1);
	}
	const pin = pinOf(values.pin);
	const facts = forwardFacts(parts.facts, pin, values.public);
	if (values.drain && !values.pin) {
		throw endCommand("--drain requires --pin", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	if (values.rollback) {
		if (values.pin) {
			throw endCommand("--rollback and --pin cannot be combined", EXIT_WHEN_THE_USAGE_IS_WRONG);
		}
		return await rollbackCommand(parts, values.rollback, values.yes === true);
	}
	const { terminal } = parts;
	if (!pin && managed && values.yes) {
		throw endCommand("Use --pin owner/name@SHA for installed Mac releases.", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const method =
		pin && managed && !values.drain ? "Switch immutable releases without waiting for detached runs." : ABOUT_WITH_YES;
	heading(terminal, "Limen update", values.yes ? method : ABOUT);
	if (pin) {
		say(terminal, `Required commit: ${pin.repository}@${pin.commit}`);
	}
	const report = await updateReport(facts);
	showPairs(terminal, [
		{ label: "copy", value: shownPath(report.copy, facts.home) },
		{ label: "current", value: versionInWords(report.current) },
		{ label: "newest", value: newestInWords(report) },
	]);
	write(terminal);
	showGroups(terminal, [{ title: "Checks", rows: report.findings }]);
	showLiveRuns(terminal, report.liveRuns);
	write(terminal);
	if (values.yes && report.outcome === "ready" && report.newest !== undefined) {
		return await applyAndShow({ ...parts, facts }, report.newest, values.drain ? "drain" : "handover");
	}
	if (values.yes && report.outcome === "up-to-date" && report.newest && pin && managedRelease(facts)) {
		return await applyAndShow({ ...parts, facts }, report.newest, "verify");
	}
	for (const line of wrapText(lastLineOf(report, values.public), terminal.columns)) {
		write(terminal, paint(terminal, PAINT_OF_AN_OUTCOME[report.outcome], line));
	}
	return EXIT_CODE_OF_AN_OUTCOME[report.outcome];
}
