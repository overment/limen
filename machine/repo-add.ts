import { existsSync } from "node:fs";
import { ensureLabels } from "../github/gh.ts";
import { placeLabel, sameName } from "../github/names.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Finding, requiredPassed, runChecks } from "./check.ts";
import { prerequisitesOfARepository, repositoryChecks } from "./checks.ts";
import { type ConfigChange, changeConfig } from "./config-write.ts";
import { type DoctorFacts, shownPath } from "./doctor-facts.ts";
import { type Prepare, writesIn } from "./prepare.ts";
import { filesInWords, type Outcome, openThePreparePullRequest } from "./prepare-apply.ts";
import { readIdentityOf } from "./read-identity.ts";
import { GH, type Reading, readingAs, readingOf, repositoriesOf } from "./reading.ts";
import { BRANCH_OF_THE_PREPARE_PULL_REQUEST } from "./repository-templates.ts";

export type RepoAddPlan = {
	readonly readAs: Reading;
	readonly asked: string;
	readonly repository: string;
	readonly configPath: string;
	readonly inConfiguration: boolean;
	readonly prerequisites: readonly Finding[];
	readonly findings: readonly Finding[];
	readonly requiredPassed: boolean;
	readonly canBeRead: boolean;
	readonly labels: readonly string[];
	readonly placeLabels: readonly string[];
};

type RepoAddOptions = { readonly opensAPullRequest: boolean };

const asThePersonOrTheBuilderApp = async (reading: Reading, repository: string, options: RepoAddOptions) =>
	options.opensAPullRequest ? reading : readingAs(reading, await readIdentityOf(reading, repository));

export async function planRepoAdd(
	facts: DoctorFacts,
	asked: string,
	options: RepoAddOptions,
): Promise<RepoAddPlan | { refused: string }> {
	const machine = readingOf(facts);
	const config = machine.config();
	if (config.kind === "wrong") {
		return { refused: `${config.reason} Correct it first; nothing was written.` };
	}
	const target = machine.targetBranch(asked);
	if (options.opensAPullRequest && target !== undefined) {
		return {
			refused: `The target is ${target}. Prepare it by hand instead of opening a setup pull request to the default branch. Use --no-prepare for labels.`,
		};
	}
	const prerequisites = await runChecks(prerequisitesOfARepository(machine, options));
	const reading = await asThePersonOrTheBuilderApp(machine, asked, options);
	const checks = repositoryChecks(reading, asked, { addedHere: true });
	const findings = await runChecks(checks, prerequisites);
	const reachPassed = findings.some((each) => each.id === "reach" && each.status === "pass");
	const read = reachPassed ? reading.repository(asked) : undefined;
	const found = read !== undefined && "facts" in read ? read.facts : undefined;
	if (
		found &&
		!sameName(found.name, asked) &&
		(target !== undefined || machine.targetBranch(found.name) !== undefined)
	) {
		return { refused: `GitHub returned ${found.name} for ${asked}. Check targetBranches before adding it.` };
	}
	return {
		readAs: reading,
		asked,
		repository: found?.name ?? asked,
		configPath: config.path,
		inConfiguration: repositoriesOf(config).some((each) => sameName(each, asked)),
		prerequisites,
		findings,
		requiredPassed: requiredPassed(findings),
		canBeRead: found !== undefined,
		labels: reading.labelsNeeded(),
		placeLabels: reading.settings().machine.places.map(placeLabel),
	};
}

type RepoAddChoices = {
	readonly prepare: Prepare | undefined;
	readonly rule: string;
	readonly missingLabels: readonly string[];
};
type WriteResult = Outcome & { readonly number?: number };
type Write = () => WriteResult;
export type RepoAddRow = { readonly title: string; readonly what: string; readonly write?: Write };

function labelsRow(plan: RepoAddPlan, missing: readonly string[]): RepoAddRow[] {
	if (!plan.canBeRead) {
		return [];
	}
	if (missing.length === 0) {
		return [{ title: "Labels", what: `unchanged: ${plan.repository} has each label of this machine` }];
	}
	const write = (): Outcome => {
		const created = ensureLabels(plan.readAs.gh, plan.repository, plan.labels);
		return created.length === 0
			? { outcome: "unchanged", line: "The labels of this machine exist." }
			: { outcome: "changed", line: `Created ${created.join(", ")}.` };
	};
	return [{ title: "Labels", what: `create on ${plan.repository}: ${missing.join(", ")}`, write }];
}

function configRow(facts: DoctorFacts, plan: RepoAddPlan): RepoAddRow {
	const file = shownPath(plan.configPath, facts.home);
	if (plan.inConfiguration) {
		return { title: "Configuration", what: `unchanged: ${plan.repository} is in ${file}` };
	}
	const verb = existsSync(plan.configPath) ? "change" : "create";
	const change: ConfigChange = { kind: "add-repository", repository: plan.repository, asked: plan.asked };
	const write = (): Outcome => {
		const written = changeConfig(plan.configPath, change, facts);
		return "refused" in written
			? { outcome: "refused", line: written.refused }
			: { outcome: "changed", line: `Wrote ${file}.` };
	};
	return { title: "Configuration", what: `${verb} ${file}: add ${plan.repository}`, write };
}

function stillOnDefault(facts: DoctorFacts, asked: string, prepare: Prepare) {
	const current = readingOf(facts);
	const names = sameName(asked, prepare.repository) ? [asked] : [asked, prepare.repository];
	for (const name of names) {
		const read = current.repository(name);
		if (
			!("facts" in read) ||
			!sameName(read.facts.name, prepare.repository) ||
			read.facts.defaultBranch !== prepare.defaultBranch
		) {
			return false;
		}
	}
	const config = current.config();
	return (
		config.kind === "read" &&
		names.every((name) => current.targetBranch(name) === undefined) &&
		config.config.repositories.some((repo) => names.some((name) => sameName(repo, name)))
	);
}

function pullRequestRow(facts: DoctorFacts, asked: string, prepare: Prepare | undefined, rule: string): RepoAddRow[] {
	if (prepare === undefined) {
		return [];
	}
	const title = "Pull request";
	if (prepare.waiting !== undefined) {
		return [{ title, what: `#${prepare.waiting.number} waits for a merge: ${prepare.waiting.url}` }];
	}
	if (writesIn(prepare.steps).length === 0) {
		return [{ title, what: "not needed: the repository is prepared" }];
	}
	const what = `open ${BRANCH_OF_THE_PREPARE_PULL_REQUEST} to ${prepare.defaultBranch}: ${filesInWords(prepare)}`;
	const write = (): WriteResult => {
		if (!stillOnDefault(facts, asked, prepare)) {
			return { outcome: "refused", line: "Cannot confirm the default route. Check targetBranches and plan again." };
		}
		return openThePreparePullRequest(facts.program(GH), prepare, rule);
	};
	return [{ title, what, write }];
}

export const repoAddRows = (facts: DoctorFacts, plan: RepoAddPlan, choices: RepoAddChoices): readonly RepoAddRow[] => [
	...labelsRow(plan, choices.missingLabels),
	configRow(facts, plan),
	...pullRequestRow(facts, plan.asked, choices.prepare, choices.rule),
];

export type Applied = {
	readonly title: string;
	readonly outcome: Outcome["outcome"] | "not-run";
	readonly line: string;
};
type RepoAddDone = { readonly applied: readonly Applied[]; readonly pullRequest: number | undefined };

const NOT_RUN = "Not written, because a write above failed.";

export function applyRepoAdd(rows: readonly RepoAddRow[]): RepoAddDone {
	const applied: Applied[] = [];
	let pullRequest: number | undefined;
	for (const { title, write } of rows) {
		if (write === undefined) {
			continue;
		}
		if (applied.some(({ outcome }) => outcome === "refused" || outcome === "not-run")) {
			applied.push({ title, outcome: "not-run", line: NOT_RUN });
			continue;
		}
		try {
			const { outcome, line, number } = write();
			pullRequest ??= number;
			applied.push({ title, outcome, line });
		} catch (error) {
			applied.push({ title, outcome: "refused", line: messageOf(error) });
		}
	}
	return { applied, pullRequest };
}
