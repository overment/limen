import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sameName } from "../github/names.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import {
	type Bridge,
	bridgeOf,
	ENGINE_BINARY_WHEN_NONE_IS_NAMED,
	packagesOfTheEngine,
	QUIET_AND_UNTRUSTED,
} from "../host/engine.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Answer, type Exec, isATimeOut } from "../host/exec.ts";
import { type EngineToJudge, type OwnTools, ownToolsOf, refusedOwnToolsOf } from "../host/own-tools.ts";
import { settingsOfTheProvider } from "../host/provider-settings.ts";
import type { EngineModel, EngineProfile, EngineSettings, Settings } from "../host/settings.ts";
import type { Check, CheckResult } from "./check.ts";
import type { DoctorFacts } from "./doctor-facts.ts";

export const ENGINE_ANSWERS_WITHIN_MS = 90_000;
const ONE_ANSWER_AND_AN_END = ["--print", "--no-session", "--no-tools"];
const SHORT_PROMPT = "Answer with one word: ready";

export const engineProbeArgv = (engine: EngineModel, bridge: Bridge, extensions: readonly string[] = []): string[] => [
	...ONE_ANSWER_AND_AN_END,
	...QUIET_AND_UNTRUSTED,
	...packagesOfTheEngine({ provider: engine.provider, bridge, extensions }),
	...["--provider", engine.provider, "--model", engine.model, "--thinking", engine.thinking],
	SHORT_PROMPT,
];

export type EngineAsked = boolean | string;

const MS_IN_A_SECOND = 1000;
const ID_OF_THE_DEFAULT_ENGINE = "engine";
const START_OF_THE_ID_OF_A_PROFILE = `${ID_OF_THE_DEFAULT_ENGINE}:`;
const NOT_ASKED: CheckResult = {
	status: "skipped",
	detail: `Not run: it asks the model one short question. Run: ${COMMAND_NAME} doctor --engine`,
};

const fixIn = (field: string) =>
	`Log in to that provider in Pi, or name another model in the field "${field}" of the configuration file.`;

const modelWords = ({ provider, model, thinking }: EngineModel) =>
	`provider ${provider}, model ${model}, thinking ${thinking}`;

const lastLineOf = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1) ?? "no reason given";

function answerOf(answer: Answer, engine: EngineModel, fix: string): CheckResult {
	const who = modelWords(engine);
	if (answer.status !== 0) {
		return { status: "fail", detail: `${who} failed: ${lastLineOf(answer.stderr || answer.stdout)}`, fix };
	}
	if (answer.stdout.trim() === "") {
		return { status: "fail", detail: `${who} gave an empty answer.`, fix };
	}
	return { status: "pass", detail: `${who} answered.` };
}

const ownToolsWords = ({ state, why }: OwnTools) => `The provider's own tools: ${state}, because ${why}.`;

function withTheOwnTools(result: CheckResult, tools: OwnTools): CheckResult {
	const detail = `${result.detail.replace(/\.$/, "")}. ${ownToolsWords(tools)}`;
	return result.status === "pass" && tools.state !== "off"
		? { status: "warning", detail, fix: tools.fix }
		: { ...result, detail };
}

function askTheModel(pi: Exec, argv: readonly string[], engine: EngineToJudge): Answer {
	const settings = mkdtempSync(join(tmpdir(), "limen-engine-check-"));
	try {
		const environment = settingsOfTheProvider(engine, settings);
		return pi({ argv, cwd: tmpdir(), environment, timeoutMs: ENGINE_ANSWERS_WITHIN_MS });
	} finally {
		rmSync(settings, { recursive: true, force: true });
	}
}

function probe(facts: DoctorFacts, settings: EngineSettings, field: string): CheckResult {
	const { model, extensions } = settings;
	const fix = fixIn(field);
	const binary = facts.environment.LIMEN_ENGINE_BINARY || ENGINE_BINARY_WHEN_NONE_IS_NAMED;
	const bridge = bridgeOf(settings.bridge, facts.home);
	const engine = {
		provider: model.provider,
		bridge,
		environment: { HOME: facts.home, ...facts.environment },
		...(extensions ? { extensions } : {}),
	};
	let argv: string[];
	try {
		argv = engineProbeArgv(model, bridge, extensions);
	} catch (error) {
		return { status: "fail", detail: messageOf(error), fix };
	}
	const refused = refusedOwnToolsOf(engine);
	if (refused) {
		return { status: "fail", detail: `${modelWords(model)} is refused. ${ownToolsWords(refused)}`, fix: refused.fix };
	}
	const tools = ownToolsOf(engine);
	try {
		return withTheOwnTools(answerOf(askTheModel(facts.program(binary), argv, engine), model, fix), tools);
	} catch (error) {
		if (!isATimeOut(error)) {
			throw error;
		}
		const withinSeconds = ENGINE_ANSWERS_WITHIN_MS / MS_IN_A_SECOND;
		const detail = `${modelWords(model)} gave no answer within ${withinSeconds} s.`;
		return withTheOwnTools({ status: "fail", detail, fix }, tools);
	}
}

const defaultEngineCheck = (facts: DoctorFacts, settings: Settings, asked: boolean): Check => ({
	id: ID_OF_THE_DEFAULT_ENGINE,
	title: "Engine",
	required: asked,
	needs: "pi",
	run: () => (asked ? probe(facts, settings, "engine") : NOT_ASKED),
});

const profileCheck = (facts: DoctorFacts, profile: EngineProfile): Check => ({
	id: `${START_OF_THE_ID_OF_A_PROFILE}${profile.name}`,
	title: `Engine ${profile.name}`,
	required: true,
	needs: "pi",
	run: () => probe(facts, profile, `engines.${profile.name}`),
});

const noSuchProfile = (name: string, profiles: readonly EngineProfile[]): Check => ({
	id: `${START_OF_THE_ID_OF_A_PROFILE}${name}`,
	title: `Engine ${name}`,
	required: true,
	run: () => ({
		status: "fail",
		detail: `The configuration defines no engine profile ${name}. Its profiles: ${profiles.map((each) => each.name).join(", ") || "none"}.`,
		fix: 'Name one of its profiles, or add this one to the field "engines" of the configuration file.',
	}),
});

export function engineChecks(facts: DoctorFacts, settings: Settings, asked: EngineAsked): readonly Check[] {
	const profiles = settings.engines ?? [];
	if (typeof asked === "string") {
		const profile = profiles.find(({ name }) => sameName(name, asked));
		return [profile ? profileCheck(facts, profile) : noSuchProfile(asked, profiles)];
	}
	const ofTheProfiles = asked ? profiles.map((profile) => profileCheck(facts, profile)) : [];
	return [defaultEngineCheck(facts, settings, asked), ...ofTheProfiles];
}

export function engineFlagFor(id: string): string | undefined {
	if (id === ID_OF_THE_DEFAULT_ENGINE) {
		return "--engine";
	}
	return id.startsWith(START_OF_THE_ID_OF_A_PROFILE)
		? `--engine ${id.slice(START_OF_THE_ID_OF_A_PROFILE.length)}`
		: undefined;
}
