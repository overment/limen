import type { LockPlace } from "../github/claim.ts";
import { engineLabel, sameName } from "../github/names.ts";
import { ORIGIN_RUN_OF_THE_LOOP, type Origin } from "../github/origin.ts";
import type { NewestBase } from "../github/poll.ts";
import type { IssueRead } from "../github/read.ts";
import type { TemplateFiles } from "../github/templates.ts";
import type { Action, IssueView, Limits } from "../loop/world.ts";
import type { ArtifactRecipe } from "./artifact-config.ts";
import type { Attempt } from "./attempt-trace.ts";
import type { EngineChoice } from "./engine.ts";
import type { Exec } from "./exec.ts";
import type { LocalRunHere, RunInTheFolder } from "./machine.ts";
import type { NearbyWork } from "./nearby-work.ts";
import type { Outage } from "./outage.ts";
import type { SandboxChoice } from "./sandbox-choice.ts";
import type { UpdateWorkIndex } from "./work-index.ts";
import type { GitIdentity, LocalCopy } from "./workspace.ts";

type FailedBase = { readonly why: string; readonly nextTryAt: number };
type FailedMerge = { readonly head: string; readonly attempts: number; readonly nextTryAt: number };

export type Host = {
	readonly gh: Exec;
	readonly git: Exec;
	readonly repository: string;
	readonly traceProject?: string | undefined;
	readonly records?: readonly RunInTheFolder[];
	readonly finish?: ReturnType<typeof import("./cleanup.ts").cleanup>["finish"] | undefined;
	readonly trace?: {
		readonly send: (attempt: Attempt, record?: string) => void;
	};
	readonly machine: string;
	readonly build: string;
	readonly fullBuild?: string | undefined;
	readonly runsRoot: string;
	readonly dependencyHome?: string;
	readonly baseArtifacts?: () => ArtifactRecipe | undefined;
	readonly cloneUrl: string;
	readonly locks: LockPlace;
	readonly localCopy: LocalCopy | undefined;
	readonly engine: EngineChoice;
	readonly extensionsForRun?: ReturnType<typeof import("./run-extensions.ts").extensionsForRun>;
	readonly engines?: readonly EngineChoice[];
	readonly templates: TemplateFiles;
	readonly now: () => number;
	readonly markAuthor: string;
	readonly taskOwnerId?: number | undefined;
	readonly targetBranch?: string | undefined;
	readonly reviewerLogin: string | undefined;
	readonly whyNoReviewerRun: string | undefined;
	readonly branchesToConfirm: Set<number>;
	readonly mergeFailures: Map<number, FailedMerge>;
	readonly pushOnEvents: boolean;
	readonly pushFailures: Map<string, string>;
	readonly baseFailures: Map<string, FailedBase>;
	readonly timeForBases?: { leftMs: number };
	readonly outage: Outage;
	readonly wake: () => void;
	readonly commitIdentity: GitIdentity | undefined;
	readonly readerEnvironment?: () => Readonly<Record<string, string>>;
	readonly limits: Limits;
	readonly sandbox: SandboxChoice;
	readonly sandboxAtStart?: () => SandboxChoice;
	readonly updateWorkIndex?: UpdateWorkIndex;
	readonly denyWorkIndex?: (repository: string) => void;
};
export type TickState = {
	readonly host: Host;
	readonly read: IssueRead;
	readonly nearby?: NearbyWork;
	readonly newestBase?: NewestBase | undefined;
	readonly runsHere: readonly LocalRunHere[];
};

export type ActionOf<K extends Action["kind"]> = Action & { readonly kind: K };

export const modelLabel = (engine: EngineChoice) => `${engine.provider}/${engine.model} ${engine.thinking}`;

export const engineInTheOrigin = (model: string, profile: string | undefined) =>
	profile === undefined ? model : `${model} (${engineLabel(profile)})`;

export function engineOfTheIssue(host: Host, { engines: [name, another] = [] }: IssueView): EngineChoice | undefined {
	if (name === undefined) {
		return host.engine;
	}
	const named = (host.engines ?? []).find(({ profile }) => profile !== undefined && sameName(profile, name));
	return another === undefined ? named : undefined;
}

export const repositoryName = (repository: string) => repository.split("/").at(-1) ?? repository;

function engineOfTheLoop(tick: TickState, run: string | undefined): string {
	const facts = run === undefined ? undefined : localRunOf(tick, run)?.facts;
	if (facts) {
		return engineInTheOrigin(facts.model, facts.engineProfile);
	}
	const engine = engineOfTheIssue(tick.host, tick.read.view) ?? tick.host.engine;
	return engineInTheOrigin(modelLabel(engine), engine.profile);
}

export const loopOrigin = (tick: TickState, run?: string): Origin => ({
	run: ORIGIN_RUN_OF_THE_LOOP,
	machine: tick.host.machine,
	sandbox: tick.host.sandbox.name,
	role: tick.read.view.role,
	model: engineOfTheLoop(tick, run),
});

export const runInTheView = (tick: TickState, run: string) => tick.read.view.runs.find((each) => each.run === run);

export function localRunOf(tick: TickState, run: string): LocalRunHere | undefined {
	return tick.runsHere.find((local) => local.facts.run === run && local.facts.repository === tick.host.repository);
}
