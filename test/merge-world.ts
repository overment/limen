import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { storeApp } from "../apps/config.ts";
import type { Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { BUILDER, REVIEWER } from "./app-command-world.ts";
import type { FakeGitHub as FakeAppsApi } from "./apps-fake-github.ts";
import { memoryStore, testKey } from "./apps-fakes.ts";
import { type FakeGitHub, type FakePullRequest, type FakeUser, newPullRequestFields, pollOf } from "./fake-gh.ts";
import { reviewOn } from "./fake-gh-pulls.ts";
import { copyOfRemoteWithFirstCommit } from "./repository-templates.ts";
import {
	ALPHA,
	FAKE_MODEL,
	minutesAgo,
	TIMES_LONGER_THAN_A_TEST,
	theLabelsOfTheMachineExistIn,
	watchWorld,
} from "./watch-world.ts";

export const HEAD = "1111111111111111111111111111111111111111";
const FOLDER_OF_THE_LOCKS_OF_A_MACHINE = ".locks.git";
export const OLDER = "0000000000000000000000000000000000000000";
export const REVIEWER_BOT: FakeUser = { login: REVIEWER.login, type: "Bot" };
const HOUR_MS = 3_600_000;
const ISSUE = 7;

export const IDLE_TICK_WITH_A_WAITING_PULL_REQUEST = [pollOf(ALPHA)];

function endedMark(attempt: number, outcome: string): string {
	const at = Date.parse(minutesAgo(5));
	const run = `alpha-7-builder-${attempt}`;
	const mark = { run, role: "builder", machine: "studio", state: "ended", outcome };
	const line = JSON.stringify({ ...mark, sawUpTo: at, lastSeen: at, endedAt: at });
	return `**Run ${run}** · builder · ended\n\n<!-- limen-run ${line} -->`;
}

const BY_THE_BUILDER_APP = { user: { login: BUILDER.login, type: "Bot" }, author_association: "NONE" } as const;

export const aBuilderRunEnded = (github: FakeGitHub, attempt: number, outcome: string) =>
	github.addComment(ISSUE, endedMark(attempt, outcome), BY_THE_BUILDER_APP);

export function asTheApps(world: ReturnType<typeof watchWorld>, api: FakeAppsApi, reviewer = true): void {
	const store = memoryStore();
	const keys = { builder: testKey(), reviewer: testKey() };
	storeApp(limenPlacesOf(world.parts).appsFile, {
		role: "builder",
		id: BUILDER.id,
		slug: BUILDER.slug,
		name: BUILDER.slug,
	});
	if (reviewer) {
		storeApp(limenPlacesOf(world.parts).appsFile, {
			role: "reviewer",
			id: REVIEWER.id,
			slug: REVIEWER.slug,
			name: REVIEWER.slug,
		});
	}
	store.put(BUILDER.slug, keys.builder.privateKeyPem);
	store.put(REVIEWER.slug, keys.reviewer.privateKeyPem);
	Object.assign(world.parts, { store: () => store, api: api.url });
	api.installations.splice(0, api.installations.length, { id: 31, login: "octo" });
	api.users.set(BUILDER.login, BUILDER.user);
	api.jwtChecks = [
		{ appId: BUILDER.id, publicKeyPem: keys.builder.publicKeyPem },
		{ appId: REVIEWER.id, publicKeyPem: keys.reviewer.publicKeyPem },
	];
	let issued = 0;
	api.issueToken = (appId, installationId) => {
		issued += 1;
		const token = `ghs_FAKE-${appId}-${issued}`;
		const login = appId === BUILDER.id ? BUILDER.login : REVIEWER.login;
		const owner = api.installations.find(({ id }) => id === installationId)?.login;
		for (const { name, github } of world.repositories) {
			if (name.startsWith(`${owner}/`)) {
				github.users.set(token, { login, type: "Bot" });
			}
		}
		return { token, expiresAt: new Date(world.parts.now() + HOUR_MS).toISOString() };
	};
}

type MergeChoices = {
	readonly otherRepositories?: readonly string[];
	readonly rule?: string;
	readonly closes?: boolean;
	readonly ticks?: number;
	readonly engineTimeInEachTickMs?: number;
	readonly reviewer?: boolean;
	readonly mostRunsForOneIssue?: number;
	readonly outcomeOfTheBuilderRun?: string;
};

function keepTheLocksInARemoteWithNoMadeUpBranch(world: ReturnType<typeof watchWorld>): string {
	const remoteOfTheBranches = world.repositories[0]?.bare ?? "";
	const remoteOfTheLocks = `${remoteOfTheBranches}.locks-remote.git`;
	const gitOfTheMachine = world.parts.git;
	copyOfRemoteWithFirstCommit(remoteOfTheLocks);
	const git: Exec = (call) => {
		const ofTheLocks = call.cwd?.endsWith(FOLDER_OF_THE_LOCKS_OF_A_MACHINE) === true;
		const argv = call.argv.map((each) => (ofTheLocks && each === remoteOfTheBranches ? remoteOfTheLocks : each));
		return gitOfTheMachine({ ...call, argv });
	};
	Object.assign(world.parts, { git });
	return remoteOfTheLocks;
}

export function mergeWorld(api: FakeAppsApi, choices: MergeChoices = {}) {
	const retryAtOnce = choices.mostRunsForOneIssue !== undefined;
	const repositories = [ALPHA, ...(choices.otherRepositories ?? [])];
	const world = watchWorld(repositories, { realPauseMs: choices.engineTimeInEachTickMs ?? 0, retryAtOnce });
	const remoteOfTheLocks = keepTheLocksInARemoteWithNoMadeUpBranch(world);
	asTheApps(world, api, choices.reviewer ?? true);
	const ceiling = retryAtOnce ? { mostRunsForOneIssue: choices.mostRunsForOneIssue } : {};
	const limits = { ...TIMES_LONGER_THAN_A_TEST, ...ceiling };
	world.writeConfig({ repositories, places: ["mac"], limits, engine: FAKE_MODEL });
	const github: FakeGitHub = world.githubOf(ALPHA);
	theLabelsOfTheMachineExistIn(github, ["mac"]);
	if (choices.rule !== undefined) {
		github.repositoryFiles.set(".github/limen.json", choices.rule);
	}
	github.addIssue({ number: ISSUE, title: "Add hello.txt", labels: ["run:mac"], created_at: minutesAgo(10) });
	aBuilderRunEnded(github, 1, choices.outcomeOfTheBuilderRun ?? "ready");
	const branch = join(world.repositories[0]?.bare ?? "", "refs", "heads", "run", String(ISSUE));
	mkdirSync(dirname(branch), { recursive: true });
	writeFileSync(branch, `${HEAD}\n`);
	const closes = choices.closes === false ? "" : `Closes #${ISSUE}\n\n`;
	const pull: FakePullRequest = {
		...newPullRequestFields(1),
		head: "run/7",
		base: "main",
		title: "Add hello.txt (#7)",
		body: `${closes}The handoff of the run is in a comment on this pull request.`,
		author: BUILDER.login,
		comments: [],
		commentAuthors: [],
	};
	github.pullRequests.push(pull);
	const pushTo = (sha: string) => writeFileSync(branch, `${sha}\n`);
	const approveOn = (commit: string, user: FakeUser = REVIEWER_BOT) =>
		reviewOn(github, 1, { user, state: "APPROVED", commit_id: commit });
	const stopAfter = (ticks: number) =>
		world.afterEachTick.push((tick) => {
			if (tick.number >= ticks) {
				world.controller.abort();
			}
		});
	const actionLines = () => world.lines.filter((line) => line.startsWith(`${ALPHA}#`));
	return { world, github, pull, pushTo, approveOn, stopAfter, actionLines, remoteOfTheLocks };
}
