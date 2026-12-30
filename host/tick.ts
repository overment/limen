import { ROLE_THAT_CHANGES_THE_GUIDES } from "../extension/roles.ts";
import type { IssueRead } from "../github/read.ts";
import { decide } from "../loop/decide.ts";
import { builderRunWhoseTaskGoesOn, isAtTheGate } from "../loop/landing.ts";
import { isTheWorkOfAMaintainer } from "../loop/merge-rule.ts";
import { startOrReview } from "../loop/review.ts";
import type { Action, MachineView } from "../loop/world.ts";
import { endRun, sayStop } from "./act-end.ts";
import { closeLanded, updateBranch } from "./act-merge.ts";
import { askAboutEngines, askAboutRole, askOwner, ownerAnswered } from "./act-owner.ts";
import { publish } from "./act-publish.ts";
import { cleanLocal, renew, stopLocal } from "./act-run.ts";
import { claimAndStart } from "./act-start.ts";
import { type ArtifactBase, artifactBaseOf } from "./base-artifacts.ts";
import { messageOf } from "./error-facts.ts";
import type { SendTrace } from "./langfuse.ts";
import {
	activeRunsIn,
	drainsIn,
	type LocalRunHere,
	localRunsHere,
	machineViewFor,
	readRunsFolder,
	type SayNotARun,
} from "./machine.ts";
import { MOST_MS_FOR_THE_BASES_OF_A_TICK } from "./newest-base.ts";
import { noteWhatIsNew } from "./notes.ts";
import { whyTheBranchWaits } from "./pull-request-facts.ts";
import { branchMovedOf, push } from "./push.ts";
import { roleOfALocalRun } from "./run-folder.ts";
import type { Settings } from "./settings.ts";
import type { ActionOf, Host, TickState } from "./tick-state.ts";
import type { Ready } from "./watch-batches.ts";
import type { HostsOfThisTick } from "./watch-hosts.ts";
import { forgetUnpolledHeads, type IssuesOfThisTick, readsOfRepository, type WatchMemory } from "./watch-reads.ts";
import type { ActivityOfATick } from "./watch-wake.ts";

function whyTheGateWaits({ host, read }: TickState): string | undefined {
	const { view } = read;
	const pull = view.landing?.pullRequest;
	if (!pull || !isAtTheGate(view) || builderRunWhoseTaskGoesOn(view)) {
		return undefined;
	}
	return whyTheBranchWaits(host, view.number, pull.number, pull.head);
}

const ask = (tick: TickState, action: ActionOf<"ask-owner">) =>
	action.conflictingEngines ? askAboutEngines(tick, action.issue, action.conflictingEngines) : askOwner(tick, action);

type Immediate = Exclude<Action, ActionOf<"merge">>;

function apply(tick: TickState, action: Immediate): string {
	switch (action.kind) {
		case "claim-and-start":
			return whyTheGateWaits(tick) ?? claimAndStart(tick, action);
		case "publish":
			return publish(tick, action);
		case "push":
			return push(tick, action);
		case "renew":
			return renew(tick, action);
		case "end-run":
			return endRun(tick, action);
		case "stop-local":
			return stopLocal(tick, action);
		case "clean-local":
			return cleanLocal(tick, action);
		case "ask-owner":
			return whyTheGateWaits(tick) ?? ask(tick, action);
		case "update-branch":
			return updateBranch(tick, action);
		case "close-landed":
			return closeLanded(tick, action);
		case "owner-answered":
			return ownerAnswered(tick, action);
		case "say-stop":
			return sayStop(tick, action);
	}
}

function applyOne(tick: TickState, action: Immediate): string {
	try {
		return apply(tick, action);
	} catch (error) {
		return `${action.kind} failed: ${messageOf(error)}`;
	}
}

type Say = (state: TickState, action: Action, line: string) => void;
type Start = {
	readonly order: number;
	readonly oldestUnseen: number;
	readonly state: TickState;
	readonly action: ActionOf<"claim-and-start">;
};
type Decided = {
	readonly ready: Ready[];
	readonly starts: Start[];
	readonly actions: readonly Action[];
	readonly machine: MachineView;
	readonly appliedAnAction: boolean;
};

export const tickStateOf = (host: Host, read: IssueRead, runsHere: readonly LocalRunHere[]): TickState => ({
	host,
	read,
	runsHere,
});

type Repository = Pick<TickState, "host" | "runsHere" | "nearby"> & {
	readonly order: number;
	readonly landingOnly?: ReadonlySet<number>;
};

function collectForLanding(ready: Ready[], state: TickState, action: ActionOf<"merge">) {
	const { host, read } = state;
	if (!host.targetBranch && !host.taskOwnerId && read.view.place && !read.listIsShort) {
		ready.push({ state, action });
	}
}

export function decideAndAct(repository: Repository, issues: IssuesOfThisTick, settings: Settings, say: Say): Decided {
	const { host, order, runsHere } = repository;
	const now = host.now();
	const view = machineViewFor(host.repository, runsHere, settings.machine, branchMovedOf(host));
	const machine = { ...view, pausedForAnOutage: host.outage.pausedAt(now), drains: drainsIn(host.runsRoot) };
	const states = new Map<number, TickState>();
	const starts: Start[] = [];
	const ready: Ready[] = [];
	let appliedAnAction = false;
	const actions = decide(
		[...issues.values()].map((read) => read.view),
		machine,
		settings.limits,
		now,
	);
	for (const action of actions) {
		const read = issues.get(action.issue);
		if (!read) {
			continue;
		}
		const newestBase = repository.nearby?.poll.newestBase;
		const state = states.get(action.issue) ?? { ...tickStateOf(host, read, runsHere), newestBase };
		states.set(action.issue, state);
		if (action.kind === "merge") {
			collectForLanding(ready, state, action);
			continue;
		}
		if (repository.landingOnly?.has(action.issue)) {
			continue;
		}
		if (action.kind === "claim-and-start") {
			const wants = startOrReview(read.view, machine, settings.limits, now);
			const oldestUnseen = wants.kind === "wants-a-start" ? wants.oldestUnseen : now;
			const start = repository.nearby ? { ...state, nearby: repository.nearby } : state;
			starts.push({ order, oldestUnseen, state: start, action });
			continue;
		}
		const line = applyOne(state, action);
		appliedAnAction = true;
		if (line) {
			say(state, action, line);
		}
	}
	return { starts, actions, machine, appliedAnAction, ready };
}

type Print = (line: string) => void;

const sayWithTheIssue =
	(print: Print): Say =>
	(state, action, line) =>
		print(`${state.host.repository}#${action.issue}: ${line}`);

const isUpkeep = ({ state }: Start) => isTheWorkOfAMaintainer(state.read.view);

const oldestInputFirst = (a: Start, b: Start) =>
	Number(isUpkeep(a)) - Number(isUpkeep(b)) ||
	a.oldestUnseen - b.oldestUnseen ||
	a.order - b.order ||
	a.action.issue - b.action.issue;

export function startWhileThereIsRoom(
	starts: readonly Start[],
	settings: Settings,
	say: Say,
	hasSpace?: () => boolean,
): number {
	let applied = 0;
	for (const start of [...starts].sort(oldestInputFirst)) {
		const { runsRoot, outage, now } = start.state.host;
		const live = localRunsHere(runsRoot).filter((local) => local.processAlive);
		const noStartOnThisMachine = outage.pausedAt(now()) || drainsIn(runsRoot);
		if (live.length >= settings.machine.mostRunsAtOneTime || noStartOnThisMachine || hasSpace?.() === false) {
			return applied;
		}
		const aMaintainerWorksHere = live.some(({ facts }) => roleOfALocalRun(facts) === ROLE_THAT_CHANGES_THE_GUIDES);
		if (isUpkeep(start) && aMaintainerWorksHere) {
			continue;
		}
		say(start.state, start.action, applyOne(start.state, start.action));
		applied += 1;
	}
	return applied;
}

function aLandingWaits({ view }: IssueRead): boolean {
	const itsPullRequestWasReadAndNotFound = view.landing !== undefined && view.landing.pullRequest === undefined;
	return view.stop === undefined && isAtTheGate(view) && !itsPullRequestWasReadAndNotFound;
}

type OfARepository = {
	readonly starts: readonly Start[];
	readonly activity: ActivityOfATick;
	readonly base?: ArtifactBase | undefined;
	readonly ready?: readonly Ready[];
};

const ACTIVITY_OF_A_REPOSITORY_THAT_THE_TICK_DID_NOT_READ: ActivityOfATick = "active";
const NOT_READ: OfARepository = { starts: [], activity: ACTIVITY_OF_A_REPOSITORY_THAT_THE_TICK_DID_NOT_READ };

function tickOfARepository(
	{ host, order }: Omit<Repository, "runsHere">,
	memory: WatchMemory,
	settings: Settings,
	{ print, sayNotARun }: { readonly print: Print; readonly sayNotARun: SayNotARun },
	send: SendTrace | undefined,
	folder = readRunsFolder(host.runsRoot),
): OfARepository {
	const runsHere = activeRunsIn(folder, sayNotARun);
	const reads = readsOfRepository(host, runsHere, memory, settings, print);
	const { issues, roleQuestions, anIssueChanged, repositoryId, nearby } = reads;
	for (const [issue, place] of roleQuestions) {
		try {
			print(`${host.repository}#${issue}: ${askAboutRole(host, issue, place)}`);
		} catch (error) {
			print(`${host.repository}#${issue}: ask-owner failed: ${messageOf(error)}`);
		}
	}
	noteWhatIsNew(host, runsHere, issues, print);
	const here = {
		...host,
		records: folder.runs,
		...(send ? { trace: { send: send.bind(undefined, repositoryId) } } : {}),
	};
	const repository = { host: here, order, runsHere, nearby, landingOnly: reads.landingOnly };
	const { starts, appliedAnAction, ready } = decideAndAct(repository, issues, settings, sayWithTheIssue(print));
	const aLocalRunLives = runsHere.some((local) => local.processAlive);
	const aLandingWaitsHere = [...issues.values()].some(aLandingWaits);
	const active = aLocalRunLives || aLandingWaitsHere || anIssueChanged || appliedAnAction || roleQuestions.size > 0;
	for (const local of runsHere) {
		const read = issues.get(local.facts.issue);
		if (read && local.processAlive && !local.hasResult && local.facts.repository === host.repository) {
			host.updateWorkIndex?.(host, nearby, read, local);
		}
	}
	return { starts, ready, activity: active ? "active" : "idle", base: artifactBaseOf(nearby.poll) };
}

export function watchTick(
	repositories: readonly string[],
	hosts: HostsOfThisTick,
	memory: WatchMemory,
	settings: Settings,
	print: Print,
	sayNotARun: SayNotARun,
	send: SendTrace | undefined,
	hasSpace?: () => boolean,
	inventory?: ReturnType<typeof readRunsFolder>,
) {
	const hostOfThisMachine = repositories
		.map((repository) => hosts.get(repository))
		.find((host) => typeof host === "object");
	const pauseIsOver = hostOfThisMachine?.outage.lineWhenThePauseIsOver(hostOfThisMachine.now());
	if (pauseIsOver) {
		print(pauseIsOver);
	}
	const timeForBases = { leftMs: MOST_MS_FOR_THE_BASES_OF_A_TICK };
	const ofEachRepository = repositories.map((repository, order): OfARepository => {
		const host = hosts.get(repository);
		if (typeof host !== "object") {
			print(`${repository}: skipped in this tick: ${host ?? "it has no writer"}`);
			return NOT_READ;
		}
		try {
			return tickOfARepository(
				{ host: { ...host, timeForBases }, order },
				memory,
				settings,
				{ print, sayNotARun },
				send,
				inventory,
			);
		} catch (error) {
			print(`${repository}: skipped in this tick: ${messageOf(error)}`);
			return NOT_READ;
		}
	});
	const read = new Set(repositories.filter((_, index) => ofEachRepository[index] !== NOT_READ));
	forgetUnpolledHeads(memory, read);
	const starts = ofEachRepository.flatMap((each) => each.starts);
	const started = startWhileThereIsRoom(starts, settings, sayWithTheIssue(print), hasSpace);
	const idle = started === 0 && ofEachRepository.every((each) => each.activity === "idle");
	const bases = new Map<string, ArtifactBase>();
	const batches = new Map<string, { base: ArtifactBase; ready: readonly Ready[] }>();
	for (const [index, repository] of repositories.entries()) {
		const { base, ready } = ofEachRepository[index] ?? NOT_READ;
		if (base && ready?.length) {
			batches.set(repository, { base, ready });
		}
		if (base && settings.baseArtifacts?.[repository.toLowerCase()]) {
			bases.set(repository, base);
		}
	}
	return { activity: idle ? "idle" : "active", read, bases, batches } as const;
}
