import { join } from "node:path";
import { parseArgs } from "node:util";
import { COMMAND_NAME } from "../host/command-name.ts";
import { MERGE_RULES, REVIEW_RULES } from "../loop/world.ts";
import { CAREFUL_RULE, type Prepare, planPrepare, type RuleAnswer, readPrepare } from "../machine/prepare.ts";
import type { Reading } from "../machine/reading.ts";
import { applyRepoAdd, planRepoAdd, type RepoAddPlan, type RepoAddRow, repoAddRows } from "../machine/repo-add.ts";
import { ruleInWords } from "../machine/rule-words.ts";
import type { MachineParts } from "./doctor.ts";
import { EXIT_WHEN_THE_USAGE_IS_WRONG, endCommand, repositoryNameOrEnd, yesOrEnd } from "./end.ts";
import { MARK_OF_AN_OUTCOME, showGroups, showPairs, showResults, showWritten } from "./results.ts";
import { heading, type NextStep, nextSteps, say, type Terminal, write } from "./terminal.ts";

type Prepared = { readonly prepare: Prepare; readonly rule: string };
type RuleFlags = { readonly review?: string | undefined; readonly merge?: string | undefined };

const ABOUT = "Files for the runs and for other agents, offered in one pull request. A file is never overwritten.";

function givenOrEnd<T extends string>(given: string | undefined, flag: string, values: readonly T[]): T | undefined {
	const value = values.find((each) => each === given);
	if (given !== undefined && value === undefined) {
		throw endCommand(`--${flag}: "${given}" is not one of ${values.join(", ")}`, EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	return value;
}

function givenRule(flags: RuleFlags): RuleAnswer | undefined {
	const review = givenOrEnd(flags.review, "review", REVIEW_RULES);
	const merge = givenOrEnd(flags.merge, "merge", MERGE_RULES);
	return review === undefined && merge === undefined
		? undefined
		: { review: review ?? CAREFUL_RULE.review, merge: merge ?? CAREFUL_RULE.merge };
}

function preparedFor(
	terminal: Terminal,
	flags: RuleFlags,
	where: { readonly reading: Reading; readonly repository: string },
): Prepared {
	const { reading, repository } = where;
	write(terminal);
	heading(terminal, "Prepare the repository", ABOUT);
	const read = readPrepare(reading, repository);
	const answer = givenRule(flags);
	const prepare = planPrepare(reading, repository, read, answer);
	showPairs(
		terminal,
		prepare.steps.map(({ path, state, detail }) => ({ label: path, value: `${state}: ${detail}` })),
	);
	const chosen = answer ?? CAREFUL_RULE;
	const rule = read.rule.found ? "kept as the default branch holds it" : ruleInWords({ ...read.rule.rule, ...chosen });
	return { prepare, rule };
}

function showWhereARunStarts(terminal: Terminal, plan: RepoAddPlan) {
	const [first, ...others] = plan.placeLabels;
	if (first === undefined) {
		return;
	}
	const also = others.length === 0 ? "" : ` This machine also takes ${others.join(", ")}.`;
	say(terminal, `To start a run, put the label ${first} on an issue of ${plan.repository}.${also}`);
}

function showHowToStart(terminal: Terminal, plan: RepoAddPlan, pullRequest: number | undefined) {
	write(terminal);
	showWhereARunStarts(terminal, plan);
	const merge: NextStep[] =
		pullRequest === undefined
			? []
			: [
					{
						command: `gh pr view ${pullRequest} --repo ${plan.repository} --web`,
						why: "Read the files for Limen, and merge them when they are right.",
					},
				];
	const next = plan.requiredPassed
		? {
				command: `${COMMAND_NAME} watch`,
				why: "Start the loop of this machine. A watch that runs reads the new configuration at its next tick.",
			}
		: { command: `${COMMAND_NAME} doctor --repo ${plan.repository}`, why: "Run it again after the fix above." };
	nextSteps(terminal, [...merge, next]);
}

const EXIT_WHEN_A_WRITE_FAILED = 1;

function confirmed(terminal: Terminal, rows: readonly RepoAddRow[], yes: boolean | undefined) {
	if (rows.every(({ write: change }) => change === undefined)) {
		say(terminal, "Nothing to write.");
		return true;
	}
	return yesOrEnd(yes, "write this");
}

function writeRepoAdd(
	terminal: Terminal,
	plan: RepoAddPlan,
	rows: readonly RepoAddRow[],
	yes: boolean | undefined,
): number {
	write(terminal);
	heading(terminal, "The plan");
	showPairs(
		terminal,
		rows.map(({ title, what }) => ({ label: title, value: what })),
	);
	write(terminal);
	say(terminal, "Optional: initialize project knowledge with your agent. Copy the prompt from:");
	write(terminal, join(import.meta.dirname, "..", "docs", "initialize.md"));
	write(terminal);
	if (!confirmed(terminal, rows, yes)) {
		say(terminal, "Nothing was written.");
		return 0;
	}
	const done = applyRepoAdd(rows);
	showWritten(
		terminal,
		done.applied.map(({ title, outcome, line }) => ({ mark: MARK_OF_AN_OUTCOME[outcome], title, line })),
	);
	showHowToStart(terminal, plan, done.pullRequest);
	return done.applied.some(({ outcome }) => outcome === "refused") ? EXIT_WHEN_A_WRITE_FAILED : 0;
}

const EXIT_WHEN_NOTHING_WAS_ADDED = 1;
const FLAGS = {
	anyway: { type: "boolean" },
	repo: { type: "string" },
	prepare: { type: "boolean" },
	review: { type: "string" },
	merge: { type: "string" },
	yes: { type: "boolean" },
} as const;

function showRepositoryPlan(terminal: Terminal, plan: RepoAddPlan) {
	const notPassed = plan.prerequisites.filter((each) => each.status !== "pass");
	if (notPassed.length === 0) {
		showResults(terminal, plan.findings);
		return;
	}
	showGroups(terminal, [
		{ title: "This machine", rows: notPassed },
		{ title: plan.repository, rows: plan.findings },
	]);
}

const wantedAnyway = (plan: RepoAddPlan, anyway: boolean | undefined) =>
	plan.inConfiguration || plan.requiredPassed || anyway === true;

function nothingWritten(terminal: Terminal, plan: RepoAddPlan, opensAPullRequest: boolean) {
	say(terminal, "A required check failed, so nothing was written. --anyway adds it all the same.");
	const flag = opensAPullRequest ? "" : " --no-prepare";
	nextSteps(terminal, [
		{ command: `${COMMAND_NAME} repo add ${plan.repository}${flag}`, why: "Run it again after the fix above." },
	]);
	return EXIT_WHEN_NOTHING_WAS_ADDED;
}

export async function repoAddCommand(args: readonly string[], parts: MachineParts): Promise<number> {
	const { values, positionals } = parseArgs({
		args: [...args],
		options: FLAGS,
		allowPositionals: true,
		allowNegative: true,
	});
	const [named, extra] = positionals;
	if (extra !== undefined) {
		throw endCommand(`unexpected argument "${extra}"`, EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	const { terminal, facts } = parts;
	const asked = repositoryNameOrEnd(named ?? values.repo);
	if (asked === undefined) {
		throw endCommand(`name the repository: ${COMMAND_NAME} repo add <owner/name>`, EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	heading(terminal, `Add ${asked} to this machine`);
	const opensAPullRequest = values.prepare !== false;
	const plan = await planRepoAdd(facts, asked, { opensAPullRequest });
	if ("refused" in plan) {
		throw endCommand(plan.refused, EXIT_WHEN_NOTHING_WAS_ADDED);
	}
	showRepositoryPlan(terminal, plan);
	if (!wantedAnyway(plan, values.anyway)) {
		return nothingWritten(terminal, plan, opensAPullRequest);
	}
	const where = { reading: plan.readAs, repository: plan.repository };
	const prepared: Prepared | undefined =
		plan.canBeRead && opensAPullRequest ? preparedFor(terminal, values, where) : undefined;
	const missingLabels = plan.canBeRead ? plan.readAs.missingLabels(plan.repository) : [];
	const choices = { prepare: prepared?.prepare, rule: prepared?.rule ?? "", missingLabels };
	const rows = repoAddRows(facts, plan, choices);
	return writeRepoAdd(terminal, plan, rows, values.yes);
}
