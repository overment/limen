import { NO_SANDBOX } from "../extension/sandbox-settings.ts";
import { readIssue } from "../github/read.ts";
import { loadTemplates } from "../github/templates.ts";
import { ENGINE_DEFAULTS } from "../host/engine.ts";
import { withTokens } from "../host/github-token.ts";
import { outageMemoryOf } from "../host/outage.ts";
import { PROPOSED_LIMITS } from "../host/settings.ts";
import type { Host } from "../host/tick-state.ts";
import { NO_WAKE } from "../host/watch-wake.ts";
import {
	type FakeGitHub,
	type FakeUser,
	fakeGitHub,
	secondsOnly,
	TOKEN_OF_THE_BUILDER_OF_THE_WORLDS,
} from "./fake-gh.ts";
import { A_HOST_THAT_TOUCHES_NO_LOCK } from "./locks-in-a-remote.ts";

export const QUESTION_REPOSITORY = "octo/demo";
export const WRITER: FakeUser = { login: "limen-builder-octo[bot]", type: "Bot" };
export const PERSON: FakeUser = { login: "octo", type: "User" };
const BASE_TIME = Date.parse("2026-11-22T01:00:00Z");
export const at = (minutes: number) => secondsOnly(BASE_TIME + minutes * 60_000);

export const gitHubOfTheQuestion = (): FakeGitHub =>
	fakeGitHub(QUESTION_REPOSITORY, "/a-bare-repository-that-no-read-needs");

export const readAsTheWriter = (github: FakeGitHub, number: number) =>
	readIssue(github.exec, QUESTION_REPOSITORY, number, WRITER.login);

export function hostOfTheQuestion(github: FakeGitHub, token = TOKEN_OF_THE_BUILDER_OF_THE_WORLDS): Host {
	github.users.set(token, WRITER);
	const gh = withTokens(github.exec, () => token);
	return {
		gh,
		git: gh,
		repository: QUESTION_REPOSITORY,
		machine: "studio",
		build: "b0b0b0b",
		runsRoot: "/no-runs",
		cloneUrl: "/no-clone",
		locks: A_HOST_THAT_TOUCHES_NO_LOCK,
		localCopy: undefined,
		engine: { binary: "pi", ...ENGINE_DEFAULTS, bridge: { path: undefined, providers: [] }, environment: {} },
		templates: loadTemplates(),
		now: () => Date.parse(at(30)),
		markAuthor: WRITER.login,
		reviewerLogin: undefined,
		whyNoReviewerRun: "no reviewer App is stored",
		branchesToConfirm: new Set(),
		mergeFailures: new Map(),
		pushOnEvents: false,
		pushFailures: new Map(),
		baseFailures: new Map(),
		outage: outageMemoryOf([]),
		wake: NO_WAKE,
		commitIdentity: undefined,
		limits: PROPOSED_LIMITS,
		sandbox: {
			name: NO_SANDBOX,
			readOnly: [],
			writable: [],
			hidden: [],
			machServices: [],
			localSockets: [],
			commandVariables: {},
			why: "",
		},
	};
}
