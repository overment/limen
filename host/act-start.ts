import { isDeepStrictEqual } from "node:util";
import type { GuideBoundary } from "../extension/guide-boundary.ts";
import { missingPin } from "../extension/knowledge.ts";
import { BOUNDARY_FILE, type RunRecord, TASK_FILE } from "../extension/record.ts";
import type { Reference } from "../extension/references.ts";
import { ROLE_THAT_CHANGES_THE_GUIDES, type Role } from "../extension/roles.ts";
import { createLock, deleteLock, type Lock, shaOfLock } from "../github/claim.ts";
import { ensureLabels } from "../github/gh.ts";
import { branchName, isKnowledgeMaintenance, NEEDS_OWNER_LABEL, runId } from "../github/names.ts";
import { RULE_FILE } from "../github/repository-rule.ts";
import { runsAtTheLimit } from "../loop/budget.ts";
import type { FixOfAPullRequest, IssueView, ReviewOfAPullRequest, RunMark } from "../loop/world.ts";
import { commentOnADeadRun, endRun } from "./act-end.ts";
import { askOwner } from "./act-owner.ts";
import { startFacts } from "./attempt-facts.ts";
import { artifactBaseOf, withBaseArtifacts } from "./base-artifacts.ts";
import { seedFor } from "./dependency-seed.ts";
import { type EngineChoice, packagesOfTheEngine, startEngine } from "./engine.ts";
import { messageOf } from "./error-facts.ts";
import { failedChecksAtTheStart, repairOf } from "./failed-checks-brief.ts";
import {
	attemptHistoryBlock,
	blockersBlock,
	builderHandoffBlock,
	firstMessage,
	inputComments,
	reviewBlock,
} from "./first-message.ts";
import { readIssueForTick } from "./issue-read.ts";
import { landingFailure } from "./landing-diagnosis.ts";
import { nearbyWorkBlock } from "./nearby-work.ts";
import { writeTheIssueTextOfTheRun } from "./notes.ts";
import { refuseANewEngineWithItsOwnTools } from "./own-tools.ts";
import { linksAreAsRead, prerequisitesBlock } from "./prerequisites.ts";
import { stillRequested } from "./reconsider.ts";
import {
	createRunFolder,
	fixedPromptOfTheRun,
	type LocalRunFacts,
	runFolderName,
	writeFixedPrompt,
	writeLocalRun,
} from "./run-folder.ts";
import { commandVariablesLine, type SandboxChoice, sandboxLine, writeSandboxSettings } from "./sandbox-choice.ts";
import { stateOfTheBase } from "./state-of-the-base.ts";
import { confirmTarget } from "./target-guard.ts";
import {
	type ActionOf,
	engineOfTheIssue,
	type Host,
	modelLabel,
	repositoryName,
	type TickState,
} from "./tick-state.ts";
import { indexScopeAtStart } from "./work-index.ts";
import { prepareWorkspace, type Workspace, type WorkspaceWithRefs } from "./workspace.ts";

type Started = { readonly pid: number } | { readonly fault: string };
type Claimed = {
	readonly mark: RunMark;
	readonly branch: string;
	readonly now: number;
	readonly engine: EngineChoice;
	readonly review: ReviewOfAPullRequest | undefined;
	readonly fix: FixOfAPullRequest | undefined;
};

type DetailsOfTheMessage = { readonly blockAfterTheTask?: readonly string[] };

function blockAfterTheTask(
	{ host, read }: TickState,
	claimed: Claimed,
	workspace: Workspace,
): { readonly details: DetailsOfTheMessage; readonly repair: ReturnType<typeof repairOf> } {
	if (claimed.review) {
		const { pullRequest, reconsider } = claimed.review;
		const block = reviewBlock(host, read, claimed.mark.attempt, pullRequest, workspace.head);
		if (reconsider) {
			if (workspace.head !== reconsider.head) {
				throw Error("The requested review revision changed");
			}
			block.push(`New evidence for review-${reconsider.review}: check run ${reconsider.check} on ${workspace.head}.`);
		}
		return { details: { blockAfterTheTask: block }, repair: {} };
	}
	const previous = builderHandoffBlock(host, read, claimed.mark.attempt, workspace.head);
	const failure = claimed.fix && landingFailure(host, read, workspace.head);
	const failed = claimed.fix && failedChecksAtTheStart(host, workspace.head);
	const blockers = claimed.fix && failed ? blockersBlock(host, claimed.fix, workspace, failed, failure?.words) : [];
	const blocks = [blockers, previous].filter((block) => block.length > 0);
	const combined = blocks.flatMap((block, index) => (index === 0 ? block : ["", ...block]));
	return {
		details: combined.length > 0 ? { blockAfterTheTask: combined } : {},
		repair: repairOf(claimed.fix, read.view, failed),
	};
}

function variablesLineOf(sandbox: SandboxChoice) {
	const line = commandVariablesLine(sandbox);
	return line === undefined ? {} : { commandVariablesLine: line };
}

function blocksOfTheEnvironment(
	{ host, read, nearby }: TickState,
	{ mark, fix, now }: Claimed,
	workspace: WorkspaceWithRefs,
	code: string,
) {
	const attemptHistory = attemptHistoryBlock(read.view, mark, host, fix);
	const prerequisites = prerequisitesBlock(read.view);
	const nearbyWork = host.taskOwnerId ? [] : nearbyWorkBlock(nearby, host, workspace, read.issue.number, now);
	const base = stateOfTheBase(host, workspace, code);
	return { stateOfTheBase: base, attemptHistory, prerequisites, ...(nearbyWork.length > 0 ? { nearbyWork } : {}) };
}

function confirmedBase({ host, read }: TickState, claimed: Claimed, workspace: Workspace) {
	const pullRequest = claimed.review?.pullRequest ?? claimed.fix?.pullRequest;
	const expected = pullRequest ? { pullRequest, commit: workspace.head } : undefined;
	confirmTarget(host, read.issue.number, expected, workspace.base);
	return {
		repository: host.repository,
		defaultBranch: workspace.defaultBranch,
		targetBranch: host.targetBranch,
		commit: workspace.base,
	};
}

const NO_GRANT_FOR_A_REQUIRED_SOURCE =
	"A required knowledge source is not approved on this machine. Check the project pins and machine grants.";

function sandboxWithTheKnowledge(host: Host, knowledge?: readonly Reference[]): SandboxChoice | undefined {
	const current = host.sandboxAtStart?.() ?? host.sandbox;
	if (!knowledge) {
		return current;
	}
	const notGranted = current.name === "none" || missingPin(knowledge, current.knowledgeGrants);
	return notGranted ? undefined : { ...current, knowledge };
}

type GuidesOfTheProject = { readonly guides: readonly string[]; readonly maintainer?: string };

function guidesThatLimitTheRun(host: Host, role: Role, { guides, maintainer }: GuidesOfTheProject): readonly string[] {
	const theSettingHasEffect = maintainer !== undefined && !host.taskOwnerId && !host.targetBranch;
	const isLimited = role === ROLE_THAT_CHANGES_THE_GUIDES || (role === "builder" && theSettingHasEffect);
	return isLimited ? guides : [];
}

function writeTheBoundaryOfTheRun(record: RunRecord, workspace: Workspace, guidesOfEveryRun: readonly string[]) {
	if (guidesOfEveryRun.length === 0) {
		return;
	}
	const { branch, base, head: start } = workspace;
	const boundary: GuideBoundary = { branch, base, start, ruleFile: RULE_FILE, guidesOfEveryRun };
	record.replaceWhole(BOUNDARY_FILE, `${JSON.stringify(boundary)}\n`);
}

function engineExit(host: Host, run: string) {
	return (exit: number | null) => {
		host.outage.engineExited({ repository: host.repository, run }, exit);
		host.wake();
	};
}

function startLocally(tick: TickState, claimed: Claimed): Started {
	const { host, read } = tick;
	const { mark, branch, now, engine } = claimed;
	const { folder, record } = createRunFolder(host.runsRoot, runFolderName(host.repository, mark.run));
	const workspace = prepareWorkspace(host, folder.code, branch, host.commitIdentity);
	const base = confirmedBase(tick, claimed, workspace);
	const fixedPrompt = fixedPromptOfTheRun(host.git, folder.code, mark.role, base);
	if ("fault" in fixedPrompt) {
		return fixedPrompt;
	}
	writeFixedPrompt(folder, fixedPrompt.text);
	const review = claimed.review && { pullRequest: claimed.review.pullRequest, commit: workspace.head };
	const { details, repair } = blockAfterTheTask(tick, claimed, workspace);
	const sandbox = sandboxWithTheKnowledge(host, fixedPrompt.knowledge);
	if (!sandbox) {
		return { fault: NO_GRANT_FOR_A_REQUIRED_SOURCE };
	}
	const artifacts = artifactBaseOf(tick.nearby?.poll, workspace);
	const granted = withBaseArtifacts(host, sandbox, artifacts, folder.work);
	const guidesThatLimit = guidesThatLimitTheRun(host, mark.role, fixedPrompt);
	const message = firstMessage({
		run: mark.run,
		role: mark.role,
		machine: host.machine,
		sandboxLine: sandboxLine(granted, folder.code),
		...variablesLineOf(sandbox),
		folders: [folder.code],
		...workspace,
		startedAt: now,
		timeLimits: host.limits,
		...blocksOfTheEnvironment(tick, claimed, workspace, folder.code),
		guidesThatLimitTheRun: guidesThatLimit,
		issue: read.issue,
		comments: inputComments(read, review === undefined),
		...details,
	});
	record.replaceWhole(TASK_FILE, message);
	if (review === undefined) {
		writeTheIssueTextOfTheRun(record, read.issue);
	}
	writeTheBoundaryOfTheRun(record, workspace, guidesThatLimit);
	const name = `${host.repository}#${read.issue.number} ${mark.role}`;
	const builder = mark.role === "builder" ? host.repository : undefined;
	writeSandboxSettings(record, granted, builder, host.repository, read.issue.number);
	const onExit = engineExit(host, mark.run);
	const telemetry = host.trace ? { startFacts: startFacts(tick, mark, claimed, fixedPrompt.text, workspace.head) } : {};
	const seed = host.dependencyHome ? seedFor(host.dependencyHome, host.repository, sandbox) : undefined;
	const scope = indexScopeAtStart(tick, workspace.defaultBranch);
	const pid = startEngine(engine, { folder, role: mark.role, name, onExit, seed });
	const facts: LocalRunFacts = {
		...telemetry,
		repository: host.repository,
		issue: read.issue.number,
		run: mark.run,
		attempt: mark.attempt,
		pid,
		branch,
		defaultBranch: workspace.defaultBranch,
		...(host.targetBranch ? { targetBranch: host.targetBranch } : {}),
		base: workspace.base,
		pushed: workspace.head,
		branchOnRemote: workspace.branchExisted,
		started: now,
		model: modelLabel(engine),
		...(engine.profile === undefined ? {} : { engineProfile: engine.profile }),
		...(host.fullBuild?.startsWith(host.build) ? { releaseCommit: host.fullBuild } : {}),
		sandbox: sandbox.name,
		...repair,
		...(isKnowledgeMaintenance(read.issue.labels) ? { knowledgeMaintenance: true } : {}),
		...(review ? { review } : {}),
		...scope,
	};
	writeLocalRun(record, facts);
	if (tick.nearby) {
		host.updateWorkIndex?.(host, tick.nearby, read, { folder, facts });
	}
	return { pid };
}

const ROLE_OF_A_REVIEW = "reviewer";

function lockOfTheClaim(host: Host, issue: number, mark: RunMark): Lock | undefined {
	ensureLabels(host.gh, host.repository, [NEEDS_OWNER_LABEL]);
	const { run, role, machine, sawUpTo, lastSeen } = mark;
	const data = { machine, run, role, expiresAt: lastSeen + host.limits.leaseMs, sawUpTo, build: host.build };
	const created = createLock(host.locks, issue, data);
	return created.lock === "written" ? { issue, sha: created.sha, data } : undefined;
}

function claimStillDue(tick: TickState, lock: Lock, attempt: number): boolean {
	const { host, read } = tick;
	let due = false;
	try {
		const { view } = readIssueForTick(host, lock.issue, true);
		const available = view.open && !view.stop && !view.needsOwner;
		const sameEngine = isDeepStrictEqual(view.engines, read.view.engines);
		const sameTask = view.place === read.view.place && view.role === read.view.role && sameEngine;
		const nextAttempt = view.runs.length + 1 === attempt && !view.runs.some((run) => run.attempt === attempt);
		const inBudget = !runsAtTheLimit(view, host.limits);
		const stillNext = available && sameTask && nextAttempt && inBudget && linksAreAsRead(host, read);
		const request = read.view.landing?.pullRequest?.reconsider;
		if (request && !stillRequested(tick, request)) {
			return false;
		}
		due = stillNext && shaOfLock(host.locks, lock.issue) === lock.sha && host.now() < lock.data.expiresAt;
		return due;
	} finally {
		if (!due) {
			deleteLock(host.locks, lock.issue, lock.sha);
		}
	}
}

const withTheClaim = (tick: TickState, lock: Lock, mark: RunMark): TickState => ({
	...tick,
	read: { ...tick.read, lock, view: { ...tick.read.view, runs: [...tick.read.view.runs, mark] } },
});

function markOfTheClaim(tick: TickState, action: ActionOf<"claim-and-start">): RunMark {
	const { host, read } = tick;
	const role = action.review ? ROLE_OF_A_REVIEW : read.view.role;
	const run = runId({
		repository: repositoryName(host.repository),
		issue: action.issue,
		role,
		attempt: action.attempt,
	});
	const sawUpTo = Math.max(0, ...read.view.inputs.map((input) => input.at));
	const now = host.now();
	return {
		run,
		role,
		machine: host.machine,
		build: host.build,
		state: "claimed",
		outcome: "",
		sawUpTo,
		lastSeen: now,
		endedAt: null,
		attempt: action.attempt,
	};
}

function startOrWhyNot(tick: TickState, claimed: Claimed): Started | { readonly failed: string } {
	try {
		return startLocally(tick, claimed);
	} catch (error) {
		return { failed: messageOf(error) };
	}
}

function engineThatCanStart(host: Host, issue: IssueView): EngineChoice {
	const engine = engineOfTheIssue(host, issue);
	if (!engine) {
		throw new Error(`this machine defines no engine profile ${issue.engines?.join(", ")}`);
	}
	packagesOfTheEngine(engine);
	refuseANewEngineWithItsOwnTools(engine);
	return engine;
}

export function claimAndStart(unclaimed: TickState, action: ActionOf<"claim-and-start">): string {
	const { host } = unclaimed;
	const { issue, attempt } = action;
	host.sandboxAtStart?.();
	const engine = engineThatCanStart(host, unclaimed.read.view);
	const mark = markOfTheClaim(unclaimed, action);
	const lock = lockOfTheClaim(host, issue, mark);
	if (!lock) {
		return `lost the claim of attempt ${attempt} of #${issue}: a lock holds the issue, so nothing starts here`;
	}
	if (!claimStillDue(unclaimed, lock, attempt)) {
		return `the claim of attempt ${attempt} of #${issue} is stale, so nothing starts here`;
	}
	const tick = withTheClaim(unclaimed, lock, mark);
	const { run, lastSeen: now } = mark;
	const { review, fix } = action;
	const started = startOrWhyNot(tick, { mark, branch: branchName(issue), now, engine, review, fix });
	if ("pid" in started) {
		return `claimed attempt ${attempt} of #${issue} and started ${run}: engine process ${started.pid}`;
	}
	const end = { kind: "end-run", issue, run, outcome: "died" } as const;
	const why = "failed" in started ? started.failed : started.fault;
	const ended = endRun(tick, end, (_tick, _action, mark) => commentOnADeadRun(tick, mark, why));
	if ("failed" in started) {
		return ended;
	}
	return `${ended}, and no engine started; ${askOwner(tick, { kind: "ask-owner", issue, reason: started.fault })}`;
}
