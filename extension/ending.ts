import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { GIT_TIME_LIMIT_MS, withoutLocalGitVariables } from "./git-environment.ts";
import { knowledgeProposal } from "./knowledge-proposal.ts";
import type { Pi, SettleEvent, ToolResult } from "./pi-api.ts";
import { RESULT_FILE, type RunRecord } from "./record.ts";
import { finishParameters, outcomeOf, type Role, whatTheOutcomeDoes } from "./roles.ts";
import type { RunStatus } from "./status.ts";

type Ending = {
	readonly role: Role;
	readonly attended: boolean;
	readonly record: RunRecord;
	readonly status: RunStatus;
	readonly checkouts: readonly string[];
};
type Handoff = Readonly<Record<string, unknown>>;

export const MOST_UNCOMMITTED_FILES_LISTED = 40;
export const REFUSED_FINISH = "finish did not end the run. The checkout has files that are not committed:";
const AFTER_THE_REFUSAL =
	"Commit what belongs to the task and delete the rest, then call finish again. If you cannot, call finish with the outcome blocked.";
const ASK_FOR_FINISH =
	"You ended your turn without calling finish. Keep working if the task is not done; call finish only when the work is done or you are blocked.";
const askForFinish = { type: "custom_message", customType: "limen", content: ASK_FOR_FINISH, display: false } as const;
const reply = (text: string): ToolResult => ({ content: [{ type: "text", text }], details: {} });

export function uncommittedFilesOf(checkout: string): string[] {
	const options = { cwd: checkout, env: withoutLocalGitVariables(), timeout: GIT_TIME_LIMIT_MS } as const;
	const git = spawnSync("git", ["status", "--porcelain"], { ...options, encoding: "utf8" });
	const reason = (git.stderr ?? "").trim().split("\n")[0] || git.error?.message || "no reason given";
	return git.status === 0 ? git.stdout.split("\n").filter(Boolean) : [`Git could not list the files (${reason}).`];
}

function leavesItsWorkOnTheBranch(run: Ending, handoff: Handoff): boolean {
	const does = whatTheOutcomeDoes(run.role, outcomeOf(run.role, handoff));
	return does.publishesAPullRequest === true || does.continuesTheTask === true;
}

function refusalOf(run: Ending, handoff: Handoff): string | undefined {
	const files = leavesItsWorkOnTheBranch(run, handoff) ? run.checkouts.flatMap(uncommittedFilesOf) : [];
	if (files.length === 0) {
		return undefined;
	}
	const listed = files.slice(0, MOST_UNCOMMITTED_FILES_LISTED);
	const notListed = files.length > listed.length ? [`and ${files.length - listed.length} more`] : [];
	return [REFUSED_FINISH, ...listed, ...notListed, AFTER_THE_REFUSAL].join("\n");
}

function accept(run: Ending, handoff: Handoff, shutdown?: () => void): ToolResult {
	const { role } = run;
	const { summary, outcome: reported } = handoff;
	const verdict = role === "reviewer" ? { verdict: handoff.verdict } : {};
	const proposal = knowledgeProposal(handoff.proposal);
	const result = { role, outcome: reported, ...verdict, summary, proposal };
	run.record.replaceWhole(RESULT_FILE, `${JSON.stringify(result, null, 2)}\n`);
	const outcome = outcomeOf(role, handoff);
	run.status.finished(outcome);
	const omitted = handoff.proposal !== undefined && !proposal;
	run.record.log(`finish ${outcome}${omitted ? "; omitted an invalid knowledge proposal" : ""}`);
	shutdown?.();
	return { ...reply("done"), terminate: true };
}

function askerForFinish(run: Ending) {
	let asked = false;
	return (event: SettleEvent) => {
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
			const refusal = refusalOf(run, handoff);
			if (refusal) {
				run.record.log("finish refused: the checkout has files that are not committed");
				return reply(refusal);
			}
			if (reflection === "due") {
				reflection = "sent";
				return reply(reminder);
			}
			if (reflection === "sent") {
				return reply("This call was in the same answer. Call finish in your next answer.");
			}
			return accept(run, handoff, session.shutdown);
		},
	});
	return {
		askOnceForFinish: askerForFinish(run),
		theModelAnswers() {
			if (reflection === "sent") {
				reflection = "seen";
			}
		},
	};
}
