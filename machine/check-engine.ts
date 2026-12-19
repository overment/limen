import { tmpdir } from "node:os";
import { COMMAND_NAME } from "../host/command-name.ts";
import {
	type Bridge,
	bridgeOf,
	ENGINE_BINARY_WHEN_NONE_IS_NAMED,
	extensionOfTheProvider,
	QUIET_AND_UNTRUSTED,
} from "../host/engine.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Answer, type Exec, isATimeOut } from "../host/exec.ts";
import type { EngineModel, Settings } from "../host/settings.ts";
import type { Check, CheckResult } from "./check.ts";
import type { DoctorFacts } from "./doctor-facts.ts";

export const ENGINE_ANSWERS_WITHIN_MS = 90_000;
const ONE_ANSWER_AND_AN_END = ["--print", "--no-session", "--no-tools"];
const SHORT_PROMPT = "Answer with one word: ready";

export const engineProbeArgv = (engine: EngineModel, bridge: Bridge): string[] => [
	...ONE_ANSWER_AND_AN_END,
	...QUIET_AND_UNTRUSTED,
	...extensionOfTheProvider(engine.provider, bridge),
	...["--provider", engine.provider, "--model", engine.model, "--thinking", engine.thinking],
	SHORT_PROMPT,
];

type EngineOfTheRuns = Pick<Settings, "model" | "bridge">;

const MS_IN_A_SECOND = 1000;
const FIX = 'Log in to that provider in Pi, or name another model in the field "engine" of the configuration file.';

const modelWords = ({ provider, model, thinking }: EngineModel) =>
	`provider ${provider}, model ${model}, thinking ${thinking}`;

const lastLineOf = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean)
		.at(-1) ?? "no reason given";

function engineResult(answer: Answer, engine: EngineModel): CheckResult {
	const who = modelWords(engine);
	if (answer.status !== 0) {
		return { status: "fail", detail: `${who} failed: ${lastLineOf(answer.stderr || answer.stdout)}`, fix: FIX };
	}
	if (answer.stdout.trim() === "") {
		return { status: "fail", detail: `${who} gave an empty answer.`, fix: FIX };
	}
	return { status: "pass", detail: `${who} answered.` };
}

function probe(facts: DoctorFacts, { model: engine, bridge }: EngineOfTheRuns): CheckResult {
	const binary = facts.environment.LIMEN_ENGINE_BINARY || ENGINE_BINARY_WHEN_NONE_IS_NAMED;
	let argv: string[];
	try {
		argv = engineProbeArgv(engine, bridgeOf(bridge, facts.home));
	} catch (error) {
		return { status: "fail", detail: messageOf(error), fix: FIX };
	}
	const pi: Exec = facts.program(binary);
	try {
		return engineResult(pi({ argv, cwd: tmpdir(), timeoutMs: ENGINE_ANSWERS_WITHIN_MS }), engine);
	} catch (error) {
		if (!isATimeOut(error)) {
			throw error;
		}
		const withinSeconds = ENGINE_ANSWERS_WITHIN_MS / MS_IN_A_SECOND;
		return { status: "fail", detail: `${modelWords(engine)} gave no answer within ${withinSeconds} s.`, fix: FIX };
	}
}

export const engineCheck = (facts: DoctorFacts, engine: EngineOfTheRuns, asked: boolean): Check => ({
	id: "engine",
	title: "Engine",
	required: false,
	needs: "pi",
	run: () =>
		asked
			? probe(facts, engine)
			: {
					status: "skipped",
					detail: `Not run: it asks the model one short question. Run: ${COMMAND_NAME} doctor --engine`,
				},
});
