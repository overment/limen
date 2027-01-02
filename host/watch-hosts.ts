import { isDeepStrictEqual } from "node:util";
import { openLocks } from "../github/claim.ts";
import { sameName } from "../github/names.ts";
import { loadTemplates } from "../github/templates.ts";
import type { Limits } from "../loop/world.ts";
import { bridgeOf, ENGINE_BINARY_WHEN_NONE_IS_NAMED, type EngineChoice } from "./engine.ts";
import type { Exec } from "./exec.ts";
import { withTheTokenAsGitCredential, withTokens } from "./github-token.ts";
import { limenFoldersOf, limenPlacesOf } from "./limen-home.ts";
import type { RunToDrain } from "./machine.ts";
import { type Outage, outageMemoryOf } from "./outage.ts";
import { extensionsForRun } from "./run-extensions.ts";
import { artifactGrant, type EngineSettings, type Settings, sandboxForStart } from "./settings.ts";
import type { Host } from "./tick-state.ts";
import type { StartPass } from "./upkeep-process.ts";
import { memoryOf, type WatchMemory } from "./watch-reads.ts";
import { NO_WAKE } from "./watch-wake.ts";
import type { workIndexes } from "./work-index.ts";
import { cloneUrlOf, localCopyFolderOf, locksFolderOf } from "./workspace.ts";
import { storedAppsOrWhy, type Writer, type WriterParts, writerFor } from "./writer.ts";

export type WatchParts = WriterParts & {
	readonly readDisk?: import("./disk-reserve.ts").ReadDisk;
	readonly gh: Exec;
	readonly git: Exec;
	readonly print: (line: string) => void;
	readonly sleep: (ms: number, stop?: AbortSignal) => Promise<void>;
	readonly hostName: string;
	readonly platform: string;
	readonly build: string;
	readonly fullBuild?: string | undefined;
	readonly tickMs?: number;
	readonly limits?: Limits;
	readonly cloneUrl?: (repository: string) => string;
	readonly runsFolder?: string | undefined;
	readonly outage?: Outage;
	readonly wake?: () => void;
	readonly startPass?: StartPass;
	readonly verifyLanding?: typeof import("./landing-check.ts").verifyLanding;
};

type Watching = WatchParts & {
	readonly memory: WatchMemory;
	readonly indexes?: ReturnType<typeof workIndexes>;
	readonly finish?: Host["finish"];
};

const engineOf = (parts: Watching, { model, bridge, extensions }: EngineSettings): EngineChoice => ({
	binary: parts.environment.LIMEN_ENGINE_BINARY || ENGINE_BINARY_WHEN_NONE_IS_NAMED,
	...model,
	bridge: bridgeOf(bridge, parts.home),
	...(extensions ? { extensions } : {}),
	environment: parts.environment,
});

export function hostOf(parts: Watching, repository: string, settings: Settings, writer: Writer): Host {
	const places = limenPlacesOf(parts);
	const { configFile, sandbox } = settings;
	const { indexes } = parts;
	const git = withTheTokenAsGitCredential(withTokens(parts.git, writer.tokenOf));
	const cloneUrl = (parts.cloneUrl ?? cloneUrlOf)(repository);
	const folder = locksFolderOf(places.locks, repository);
	const taskOwnerId = settings.taskOwnerIds?.[repository.toLowerCase()];
	const targetBranch = settings.targetBranches?.[repository.toLowerCase()];
	const identity = { markAuthor: writer.login, reviewerLogin: writer.reviewerLogin, taskOwnerId, targetBranch };
	return {
		gh: withTokens(parts.gh, writer.tokenOf),
		git,
		finish: parts.finish,
		repository,
		traceProject: settings.traceProjects?.[repository.toLowerCase()],
		machine: settings.machine.machine,
		build: parts.build,
		fullBuild: parts.fullBuild,
		runsRoot: places.runs,
		dependencyHome: limenFoldersOf(parts).data,
		...artifactGrant(settings, repository, parts),
		cloneUrl,
		locks: openLocks({ git, remote: cloneUrl, folder, identity: writer.commitIdentity }),
		localCopy: { folder: localCopyFolderOf(places.localCopies, repository), say: parts.print },
		engine: engineOf(parts, settings),
		extensionsForRun: extensionsForRun(settings, parts, repository, places.runs),
		engines: (settings.engines ?? []).map((profile) => ({ profile: profile.name, ...engineOf(parts, profile) })),
		templates: loadTemplates(),
		now: parts.now,
		...identity,
		...(indexes && !taskOwnerId ? { updateWorkIndex: indexes.update, denyWorkIndex: indexes.deny } : {}),
		get whyNoReviewerRun() {
			return writer.whyNoReviewerRunIn(repository);
		},
		...memoryOf(parts.memory, repository, identity).actions,
		pushOnEvents: settings.pushOnEvents.some((listed) => sameName(listed, repository)),
		outage: parts.outage ?? outageMemoryOf(settings.limits.outageBackoffMs),
		wake: parts.wake ?? NO_WAKE,
		commitIdentity: writer.commitIdentity,
		readerEnvironment: () => ({ GH_TOKEN: writer.tokenOf("builder") }),
		limits: settings.limits,
		sandbox,
		...(configFile
			? {
					sandboxAtStart: () => sandboxForStart(sandbox, repository, configFile, parts, indexes?.restrictTo, settings),
				}
			: {}),
	};
}

type HeldWriter = {
	readonly writer: Writer;
	readonly hosts: Map<string, Host>;
	retryReviewerOnce: readonly string[];
};
export type HeldWriters = Map<string, HeldWriter | { readonly retry: Writer["covered"] }>;
export type HostsOfThisTick = ReadonlyMap<string, Host | string>;
export type FailingWriters = Map<string, string>;
type Print = (line: string) => void;

const REASON_WHEN_NO_WRITER_IS_NAMED = "it has no writer";

const ownerOf = (repository: string) => (repository.split("/")[0] ?? repository).toLowerCase();

function addHosts(parts: Watching, settings: Settings, { writer, hosts }: HeldWriter, repositories: readonly string[]) {
	for (const [line, names] of Map.groupBy(repositories, writer.startLineIn)) {
		parts.print(`${names.join(", ")}: ${line}`);
	}
	for (const repository of repositories) {
		hosts.set(repository, hostOf(parts, repository, settings, writer));
	}
}

async function renewWriter(known: HeldWriter, reviews: ReadonlySet<string>): Promise<HeldWriter | string> {
	const retry = known.retryReviewerOnce.length ? new Set([...reviews, ...known.retryReviewerOnce]) : reviews;
	const failure = await known.writer.renew(retry);
	if (failure) {
		return failure;
	}
	if (known.writer.apps.reviewer) {
		known.retryReviewerOnce = [];
	}
	return known;
}

async function newWriter(
	parts: Watching,
	apps: Writer["apps"] | string,
	builder: readonly string[],
	previousReviewer?: readonly string[],
): Promise<HeldWriter | string> {
	const writer = await writerFor(parts, builder, previousReviewer, apps);
	if (typeof writer === "string") {
		return writer;
	}
	const retryReviewerOnce = previousReviewer?.filter((repo) => !writer.covered.reviewer.includes(repo)) ?? [];
	return { writer, hosts: new Map(), retryReviewerOnce };
}

async function retainedWriter(
	parts: Watching,
	settings: Settings,
	held: HeldWriters,
	owner: string,
	apps: Writer["apps"] | string,
	repositories: readonly string[],
	reviews: ReadonlySet<string>,
): Promise<HeldWriter | string | undefined> {
	const known = held.get(owner);
	if (!known) {
		return undefined;
	}
	const served = "retry" in known ? known.retry : known.writer.covered;
	const listed = (repository: string) => repositories.includes(repository);
	const builder = served.builder.filter(listed);
	if ("writer" in known && builder.length === served.builder.length && isDeepStrictEqual(known.writer.apps, apps)) {
		return renewWriter(known, reviews);
	}
	if (builder.length === 0) {
		held.delete(owner);
		return undefined;
	}
	const retry = "writer" in known ? known.retryReviewerOnce : [];
	const reviewer = [...served.reviewer, ...retry].filter(listed);
	held.set(owner, { retry: { builder, reviewer } });
	const fresh = await newWriter(parts, apps, builder, reviewer);
	if (typeof fresh !== "string") {
		addHosts(parts, settings, fresh, builder);
		held.set(owner, fresh);
	}
	return fresh;
}

function skip(hosts: Map<string, Host | string>, repositories: readonly string[], why: string) {
	for (const repository of repositories) {
		hosts.set(repository, why);
	}
}

export async function hostsOfThisTick(
	parts: Watching,
	settings: Settings,
	repositories: readonly string[],
	held: HeldWriters,
	pending: readonly RunToDrain[],
): Promise<HostsOfThisTick> {
	const hosts = new Map<string, Host | string>();
	const groups = Map.groupBy(repositories, ownerOf);
	const work = new Set(pending.map(({ facts }) => facts.repository));
	const reviews = new Set(pending.filter(({ facts }) => facts.review).map(({ facts }) => facts.repository));
	const apps = storedAppsOrWhy(parts);
	for (const owner of held.keys()) {
		if (!groups.has(owner)) {
			held.delete(owner);
		}
	}
	for (const [owner, listed] of groups) {
		const retained = await retainedWriter(parts, settings, held, owner, apps, listed, reviews);
		if (typeof retained === "string") {
			skip(hosts, listed, retained);
			continue;
		}
		const more = listed.filter((repository) => !retained?.hosts.has(repository));
		const requests = Map.groupBy(more, (repository) => (work.has(repository) ? repository : undefined));
		let current = retained;
		for (const additions of requests.values()) {
			const next: HeldWriter | string = current
				? ((await current.writer.widen(additions)) ?? current)
				: await newWriter(parts, apps, additions);
			if (typeof next === "string") {
				skip(hosts, additions, next);
				continue;
			}
			addHosts(parts, settings, next, additions);
			held.set(owner, next);
			current = next;
		}
		for (const [repository, host] of current?.hosts ?? []) {
			hosts.set(repository, host);
		}
	}
	return hosts;
}

export function repositoriesWithAWriter(
	repositories: readonly string[],
	hosts: ReadonlyMap<string, object | string>,
	failing: FailingWriters,
	print: Print,
): string[] {
	return repositories.filter((repository) => {
		const host = hosts.get(repository);
		const reason = typeof host === "object" ? undefined : (host ?? REASON_WHEN_NO_WRITER_IS_NAMED);
		const before = failing.get(repository);
		if (reason === undefined) {
			if (before !== undefined) {
				failing.delete(repository);
				print(`${repository}: its writer works again, so each tick reads it again.`);
			}
			return true;
		}
		if (reason !== before) {
			failing.set(repository, reason);
			print(`${repository}: skipped in each tick until its writer works: ${reason}`);
		}
		return false;
	});
}
