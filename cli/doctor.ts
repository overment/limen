import { parseArgs } from "node:util";
import { admissionOf } from "../machine/admission.ts";
import { type CapacityFacts, capacityReport } from "../machine/capacity.ts";
import { allFindings, type DoctorReport, doctorReport } from "../machine/doctor.ts";
import type { DoctorFacts } from "../machine/doctor-facts.ts";
import { inboxReport, validInboxRepository } from "../machine/inbox-read.ts";
import { UNCLAIMED_MINUTES } from "../machine/inbox-runs.ts";
import { readinessReport } from "../machine/readiness.ts";
import { EXIT_WHEN_THE_USAGE_IS_WRONG, endCommand, repositoryNameOrEnd } from "./end.ts";
import { type Group, showGroups, showSummary } from "./results.ts";
import { heading, nextSteps, type Terminal, write } from "./terminal.ts";

export type MachineParts = { readonly terminal: Terminal; readonly facts: DoctorFacts };

const EXIT_WHEN_A_REQUIRED_CHECK_FAILS = 1;
const NOT_IN_THE_CONFIGURATION = "(not in the configuration)";
const FLAGS = { json: { type: "boolean" }, engine: { type: "boolean" }, repo: { type: "string" } } as const;

const groupsOf = (report: DoctorReport): Group[] => [
	{ title: "This machine", rows: report.machine },
	...report.repositories.map((group) => ({
		title: group.repository,
		rows: group.findings,
		...(group.inConfiguration ? {} : { note: NOT_IN_THE_CONFIGURATION }),
	})),
];

type DoctorParts = {
	readonly terminal: Terminal;
	readonly facts: () => DoctorFacts;
	readonly program: DoctorFacts["program"];
	readonly local: CapacityFacts & Pick<DoctorFacts, "api">;
};

function showCapacity(terminal: Terminal, report: Awaited<ReturnType<typeof capacityReport>>) {
	const { configuredCeiling, liveBuilders, liveReviewers, unfinishedWithoutLiveEngine, physicalHeadroom } = report;
	const builders = liveBuilders ?? "unknown";
	const reviewers = liveReviewers ?? "unknown";
	write(terminal, `Local capacity at ${report.observedAt}`);
	write(terminal, `Configured ceiling: ${configuredCeiling ?? "unknown"} (on disk, not necessarily active)`);
	write(terminal, `Watch lock: ${report.watchLock} (not a heartbeat). Drain marker: ${report.drain}.`);
	const maintainers = "liveMaintainers" in report ? `, maintainers ${report.liveMaintainers}` : "";
	write(terminal, `Live by PID: builders ${builders}, reviewers ${reviewers}${maintainers}.`);
	write(terminal, `Unfinished without live engine: ${unfinishedWithoutLiveEngine ?? "unknown"}.`);
	write(terminal, `Physical headroom: ${physicalHeadroom ?? "unknown"}. Eligibility: ${report.eligibility}.`);
	for (const diagnostic of report.diagnostics) {
		write(terminal, diagnostic);
	}
}

async function capacityCommand(args: readonly string[], { terminal, local }: DoctorParts) {
	if (args.some((arg) => arg !== "--capacity" && arg !== "--json")) {
		throw endCommand("Only --json may accompany --capacity.", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const report = await capacityReport(local);
	if (args.includes("--json")) {
		write(terminal, JSON.stringify(report, null, "\t"));
	} else {
		showCapacity(terminal, report);
	}
	return report.diagnostics.length === 0 ? 0 : EXIT_WHEN_A_REQUIRED_CHECK_FAILS;
}

async function readinessCommand(args: readonly string[], terminal: Terminal) {
	const [flag, file, ...extra] = args.filter((arg) => arg !== "--json");
	if (flag !== "--readiness" || !file || file.startsWith("-") || extra.length) {
		throw endCommand("Use --readiness <absolute fixture path> with only --json.", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const report = await readinessReport(file);
	if (args.includes("--json")) {
		write(terminal, JSON.stringify(report, null, "\t"));
	} else {
		write(terminal, `Synthetic readiness: ${report.detail}`);
		for (const capability of report.capabilities) {
			const label = `${capability.name} (${capability.required ? "required" : "optional"})`;
			for (const finding of capability.findings) {
				const what = finding.resource ? `${label} ${finding.resource}` : label;
				write(terminal, `${what}: ${finding.state}. ${finding.reason}.`);
				write(terminal, `  ${finding.responsible}: ${finding.next}`);
			}
		}
		write(terminal, report.pending);
	}
	return report.state === "satisfied" || report.state === "missing" ? 0 : EXIT_WHEN_A_REQUIRED_CHECK_FAILS;
}

async function admissionCommand(args: readonly string[], { terminal, local }: DoctorParts) {
	const [flag, ...labels] = args.filter((arg) => arg !== "--json");
	if (
		flag !== "--admission" ||
		!labels.length ||
		labels.length > 100 ||
		labels.some((label) => label.startsWith("-") || !label || label.length > 100)
	) {
		throw endCommand("Use --admission <label>... with only --json.", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const state = await admissionOf(labels, local);
	const report = { scope: "local-labels", state, eligibility: "not-checked" };
	write(
		terminal,
		args.includes("--json") ? JSON.stringify(report) : `Local labels: ${state}. Eligibility not checked.`,
	);
	return state === "served" ? 0 : EXIT_WHEN_A_REQUIRED_CHECK_FAILS;
}

function showInbox(terminal: Terminal, report: Awaited<ReturnType<typeof inboxReport>>) {
	const state = report.complete ? "complete" : "incomplete";
	write(terminal, `Decision inbox (${state}, read only) at ${new Date(report.observedAt).toISOString()}`);
	write(
		terminal,
		`Decisions: ${report.items.length}. Unclaimed: ${report.unclaimed.length}. Omitted: ${report.omitted}.`,
	);
	if (report.problem) {
		write(terminal, report.problem);
	}
	if (report.incompleteRepositories) {
		write(terminal, `Unconfirmed repositories: ${report.incompleteRepositories}.`);
	}
	for (const failure of report.failures) {
		write(terminal, `${failure.repository}: ${failure.reason}`);
	}
	for (const item of report.items) {
		const { budget, waitMs, attemptsOnRecord, reviewerAttemptsOnRecord, questionCommit } = item;
		const wait = waitMs === null ? "unknown" : `${Math.floor(waitMs / 60_000)} min`;
		const limit = budget ? ` (${budget.count}, limit ${budget.limit})` : "";
		write(terminal, `${item.kind}${limit}: ${item.next}. Wait: ${wait}.`);
		if (item.readyBuilderHandoff) {
			const { outcome, attempt } = item.readyBuilderHandoff;
			write(terminal, `  Builder handoff: ${outcome} (attempt ${attempt}).`);
		}
		write(
			terminal,
			`  Attempts on record: ${attemptsOnRecord ?? "unknown"}; reviewer: ${reviewerAttemptsOnRecord ?? "unknown"}.`,
		);
		write(terminal, `  Question commit: ${questionCommit ?? "unknown"}`);
		write(terminal, `  ${item.link}`);
	}
	for (const item of report.unclaimed) {
		write(terminal, `Unclaimed run:* for more than ${UNCLAIMED_MINUTES} min: ${item.link}`);
	}
	for (const { repository, runs, trees } of report.warnings) {
		write(
			terminal,
			`Warning: ${repository} has legacy refs (refs/limen/runs/*: ${runs}, refs/limen/trees/*: ${trees}).`,
		);
	}
}

async function inboxCommand(args: readonly string[], { terminal, program, local }: DoctorParts) {
	const { values } = parseArgs({
		args: [...args],
		options: { inbox: { type: "boolean" }, json: FLAGS.json, repo: { ...FLAGS.repo, multiple: true } },
	});
	const repository = values.repo?.[0];
	if (values.repo && (values.repo.length !== 1 || !repository || !validInboxRepository(repository))) {
		throw endCommand("Use --inbox [--repo <owner/name>] [--json].", EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const report = await inboxReport(local, program, repository);
	if (values.json) {
		write(terminal, JSON.stringify(report, null, "\t"));
	} else {
		showInbox(terminal, report);
	}
	return report.complete ? 0 : EXIT_WHEN_A_REQUIRED_CHECK_FAILS;
}

function engineAskedIn(args: readonly string[]) {
	const next = args.indexOf("--engine") + 1;
	const name = next > 0 ? args[next] : undefined;
	return name === undefined || name.startsWith("-") ? { args } : { args: args.toSpliced(next, 1), name };
}

export async function doctorCommand(args: readonly string[], parts: DoctorParts): Promise<number> {
	if (args.some((arg) => arg === "--setup" || arg.startsWith("--setup="))) {
		if (args.length !== 1 || args[0] !== "--setup") {
			throw endCommand("Use --setup alone.", EXIT_WHEN_THE_USAGE_IS_WRONG);
		}
		const { setupCommand } = await import("./setup/preview.ts");
		return setupCommand(parts.terminal, parts.local);
	}
	if (args.some((arg) => arg === "--inbox" || arg.startsWith("--inbox="))) {
		return inboxCommand(args, parts);
	}
	if (args.some((arg) => arg === "--admission" || arg.startsWith("--admission="))) {
		return admissionCommand(args, parts);
	}
	if (args.some((arg) => arg === "--readiness" || arg.startsWith("--readiness="))) {
		return readinessCommand(args, parts.terminal);
	}
	if (args.some((arg) => arg === "--capacity" || arg.startsWith("--capacity="))) {
		return capacityCommand(args, parts);
	}
	const asked = engineAskedIn(args);
	const { values } = parseArgs({ args: [...asked.args], options: FLAGS });
	const repository = repositoryNameOrEnd(values.repo);
	const engine = asked.name ?? values.engine === true;
	const json = values.json === true;
	const { terminal } = parts;
	if (!json) {
		const which = repository ?? "the repositories of its configuration";
		heading(terminal, "Limen doctor", `Checks this machine and ${which}.`);
	}
	const report = await doctorReport(parts.facts(), { repository, engine });
	const exitCode = report.passed ? 0 : EXIT_WHEN_A_REQUIRED_CHECK_FAILS;
	if (json) {
		const { passed, machine, repositories, next } = report;
		const groups = repositories.map(({ findings, ...group }) => ({ ...group, checks: findings }));
		write(terminal, JSON.stringify({ passed, checks: machine, repositories: groups, next }, null, "\t"));
		return exitCode;
	}
	showGroups(terminal, groupsOf(report));
	showSummary(terminal, allFindings(report.machine, report.repositories));
	nextSteps(terminal, [report.next]);
	return exitCode;
}
