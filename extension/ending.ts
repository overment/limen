import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { GIT_TIME_LIMIT_MS, variablesThatKeepGitInTheCheckout, withoutLocalGitVariables } from "./git-environment.ts";
import {
	changesOutsideTheRole,
	fetchedBasesIn,
	type GuideBoundary,
	questionAboutTheGuides,
	refusalOfTheChanges,
} from "./guide-boundary.ts";
import { readProposal } from "./knowledge-proposal.ts";
import type { Pi, SettleEvent, ToolResult } from "./pi-api.ts";
import { faultOfThePrerequisites, issuesNamedIn } from "./prerequisites.ts";
import { RESULT_FILE, type RunRecord } from "./record.ts";
import { finishParameters, outcomeOf, type Role, whatTheOutcomeDoes } from "./roles.ts";
import type { RunStatus } from "./status.ts";

type Ending = {
	readonly role: Role;
	readonly attended: boolean;
	readonly record: RunRecord;
	readonly status: RunStatus;
	readonly checkouts: readonly string[];
	readonly boundary?: GuideBoundary | undefined;
};
type Handoff = Readonly<Record<string, unknown>>;

export const MOST_UNCOMMITTED_FILES_LISTED = 40;
export const REFUSED_FINISH = "finish did not end the run. The checkout has files that are not committed:";
const WHY_IN_THE_LOG = {
	files: "the checkout has files that are not committed",
	prerequisites: "its prerequisites cannot be used",
	guides: "the run changed files that its role may not change",
	corrections: "the run changed a guide that every run loads, and finish asks once if its own change needs that",
} as const;
const AFTER_THE_REFUSAL =
	"Commit what belongs to the task and delete the rest, then call finish again. If you cannot, call finish with the outcome blocked.";
const ASK_FOR_FINISH =
	"You ended your turn without calling finish. Keep working if the task is not done; call finish only when the work is done or you are blocked.";
const askForFinish = { type: "custom_message", customType: "limen", content: ASK_FOR_FINISH, display: false } as const;
const refusalOfAProposal = (problem: string) =>
	`The proposal cannot be published: ${problem}. Limen holds this handoff, so it is not lost. In your next answer, call finish again with the handoff and a corrected proposal, or with no proposal. A proposal is refused only once: a second one that cannot be published is left out.`;
const reply = (text: string): ToolResult => ({ content: [{ type: "text", text }], details: {} });

export function uncommittedFilesOf(checkout: string): string[] {
	const env = { ...withoutLocalGitVariables(), ...variablesThatKeepGitInTheCheckout(checkout) };
	const options = { cwd: checkout, env, timeout: GIT_TIME_LIMIT_MS, encoding: "utf8" } as const;
	const git = spawnSync("git", ["status", "--porcelain"], options);
	const reason = (git.stderr ?? "").trim().split("\n")[0] || git.error?.message || "no reason given";
	return git.status === 0 ? git.stdout.split("\n").filter(Boolean) : [`Git could not list the files (${reason}).`];
}

function leavesItsWorkOnTheBranch(run: Ending, handoff: Handoff): boolean {
	const does = whatTheOutcomeDoes(run.role, outcomeOf(run.role, handoff));
	const theNextRunGoesOnFromIt = does.continuesTheTask === true || issuesNamedIn(handoff.prerequisites) !== undefined;
	return does.publishesAPullRequest === true || theNextRunGoesOnFromIt;
}

type Refusal = {
	readonly why: keyof typeof WHY_IN_THE_LOG;
	readonly says: string;
	readonly asksAbout?: readonly string[];
};
type AskedAbout = ReadonlySet<string>;

function listedWithinTheLimit(files: readonly string[]): string[] {
	const listed = files.slice(0, MOST_UNCOMMITTED_FILES_LISTED);
	return files.length > listed.length ? [...listed, `and ${files.length - listed.length} more`] : listed;
}

function refusalOfTheGuides(run: Ending, asked: AskedAbout): Refusal | undefined {
	const { role, checkouts } = run;
	if (!run.boundary) {
		return undefined;
	}
	const boundary = { ...run.boundary, fetchedBases: fetchedBasesIn(run.record.dir) };
	const outside = checkouts.flatMap((folder) => changesOutsideTheRole(role, boundary, folder));
	const never = outside.filter((change) => !change.mayFollowFromTheTask).map(({ path }) => path);
	if (never.length > 0) {
		return { why: "guides", says: refusalOfTheChanges(role, boundary, listedWithinTheLimit(never)) };
	}
	const asksAbout = outside.map(({ path }) => path).filter((path) => !asked.has(path));
	return asksAbout.length > 0
		? { why: "corrections", says: questionAboutTheGuides(boundary, listedWithinTheLimit(asksAbout)), asksAbout }
		: undefined;
}

function refusalOfTheFiles(run: Ending, asked: AskedAbout): Refusal | undefined {
	const files = run.checkouts.flatMap(uncommittedFilesOf);
	if (files.length > 0) {
		return { why: "files", says: [REFUSED_FINISH, ...listedWithinTheLimit(files), AFTER_THE_REFUSAL].join("\n") };
	}
	return refusalOfTheGuides(run, asked);
}

function refusalOf(run: Ending, handoff: Handoff, asked: AskedAbout): Refusal | undefined {
	const named = outcomeOf(run.role, handoff);
	const canWait = whatTheOutcomeDoes(run.role, named).canWaitForIssues === true;
	const fault = faultOfThePrerequisites({ named, canWait }, handoff.prerequisites);
	if (fault) {
		return { why: "prerequisites", says: fault };
	}
	return leavesItsWorkOnTheBranch(run, handoff) ? refusalOfTheFiles(run, asked) : undefined;
}

function accept(run: Ending, handoff: Handoff, shutdown?: () => void): ToolResult {
	const { role } = run;
	const { summary, outcome: reported } = handoff;
	const verdict = role === "reviewer" ? { verdict: handoff.verdict } : {};
	const { proposal, problem } = readProposal(handoff.proposal);
	const prerequisites = issuesNamedIn(handoff.prerequisites);
	const result = { role, outcome: reported, ...verdict, summary, prerequisites, proposal };
	run.record.replaceWhole(RESULT_FILE, `${JSON.stringify(result, null, 2)}\n`);
	const outcome = outcomeOf(role, handoff);
	run.status.finished(outcome);
	const omitted = problem ? `; left out the knowledge proposal: ${problem}` : "";
	run.record.log(`finish ${outcome}${omitted}`);
	shutdown?.();
	return { ...reply(`done${omitted}`), terminate: true };
}

function askerForFinish(run: Ending, acceptTheHeldHandoff: () => void) {
	let asked = false;
	return (event: SettleEvent) => {
		if (!run.attended && event.outcome !== "aborted" && run.status.phase() === "open") {
			acceptTheHeldHandoff();
		}
		const owesAFinish = !run.attended && event.outcome === "completed" && run.status.phase() === "open";
		if (!owesAFinish || asked) {
			return undefined;
		}
		asked = true;
		run.record.log("asked for finish");
		return { entries: [...(event.entries ?? []), askForFinish], continue: true };
	};
}

export function wireEnding(pi: Pi, run: Ending) {
	const reminder = readFileSync(new URL("../prompts/reflection.md", import.meta.url), "utf8").trim();
	let reflection: "due" | "sent" | "seen" = "due";
	const guidesAskedAbout = new Set<string>();
	let held: { readonly handoff: Handoff; readonly shutdown: (() => void) | undefined } | undefined;
	const acceptTheHeldHandoff = () => {
		if (held && !refusalOf(run, held.handoff, guidesAskedAbout)) {
			accept(run, held.handoff, held.shutdown);
		}
	};
	pi.registerTool({
		name: "finish",
		label: "Finish",
		description: "Call when done or blocked. Read the one-time reflection, then call again with the final handoff.",
		parameters: finishParameters(run.role),
		async execute(_id, handoff, signal, _update, session) {
			if (run.status.phase() === "finished") {
				return reply("This run has finished. Its first handoff stands.");
			}
			if (signal instanceof AbortSignal && signal.aborted) {
				return reply("finish was cancelled.");
			}
			const refusal = refusalOf(run, handoff, guidesAskedAbout);
			if (refusal) {
				for (const path of refusal.asksAbout ?? []) {
					guidesAskedAbout.add(path);
				}
				run.record.log(`finish refused: ${WHY_IN_THE_LOG[refusal.why]}`);
				return reply(refusal.says);
			}
			if (reflection === "due") {
				reflection = "sent";
				return reply(reminder);
			}
			if (reflection === "sent") {
				return reply("This call was in the same answer. Call finish in your next answer.");
			}
			const { problem } = readProposal(handoff.proposal);
			if (problem && !held) {
				held = { handoff, shutdown: session.shutdown };
				reflection = "sent";
				run.record.log(`finish refused once: the knowledge proposal cannot be published: ${problem}`);
				return reply(refusalOfAProposal(problem));
			}
			return accept(run, handoff, session.shutdown);
		},
	});
	return {
		askOnceForFinish: askerForFinish(run, acceptTheHeldHandoff),
		theModelAnswers() {
			if (reflection === "sent") {
				reflection = "seen";
			}
		},
	};
}
