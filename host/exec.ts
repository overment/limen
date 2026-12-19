import { spawnSync } from "node:child_process";
import { withoutLocalGitVariables } from "../extension/git-environment.ts";
import type { Actor } from "../github/gh.ts";
import { codeOf } from "./error-facts.ts";
import { withoutLangfuseVariables } from "./limen-home.ts";

export type Call = {
	readonly argv: readonly string[];
	readonly stdin?: string;
	readonly cwd?: string;
	readonly actor?: Actor;
	readonly environment?: Readonly<Record<string, string>>;
	readonly inheritEnvironment?: false;
	readonly timeoutMs?: number;
	readonly onTimeout?: { readonly signal: "SIGKILL"; readonly name: string };
	readonly stdoutInBase64?: boolean;
};
export type Answer = {
	readonly status: number;
	readonly stdout: string;
	readonly stderr: string;
};
export type Exec = (call: Call) => Answer;

const MOST_OUTPUT_BYTES = 64 * 1024 * 1024;
export const STATUS_WHEN_THE_PROCESS_DID_NOT_RUN = 127;
export const MOST_MS_OF_A_CALL_THAT_NAMES_NO_LIMIT = 60_000;
const CODE_OF_A_TIME_LIMIT = "ETIMEDOUT";
const MOST_LETTERS_OF_A_CALL_IN_A_MESSAGE = 120;
const MS_IN_A_SECOND = 1000;

export const isATimeOut = (error: unknown): boolean => codeOf(error) === CODE_OF_A_TIME_LIMIT;

function nameOfTheCall(binary: string, argv: readonly string[]): string {
	const whole = [binary, ...argv].join(" ");
	const [firstLine = ""] = whole.split("\n");
	const shown = firstLine.slice(0, MOST_LETTERS_OF_A_CALL_IN_A_MESSAGE);
	return shown === whole ? whole : `${shown}...`;
}

export const errorOfATimeLimit = (message: string): Error =>
	Object.assign(new Error(message), { code: CODE_OF_A_TIME_LIMIT });

export function timeOutOf(binary: string, argv: readonly string[], timeoutMs: number): Error {
	const call = nameOfTheCall(binary, argv);
	return errorOfATimeLimit(
		`${call} timed out: it did not end within ${timeoutMs / MS_IN_A_SECOND} s, so Limen ended it.`,
	);
}

function endOfProcess({ signal, status }: { signal: NodeJS.Signals | null; status: number | null }): string {
	if (signal !== null) {
		return `The process ended on ${signal}.`;
	}
	return status === null ? "No exit status was reported." : `The process exited with code ${status}.`;
}

export function execOf(binary: string, mostMsOfACallThatNamesNoLimit = MOST_MS_OF_A_CALL_THAT_NAMES_NO_LIMIT): Exec {
	return ({ argv, stdin, cwd, environment, inheritEnvironment, timeoutMs, onTimeout, stdoutInBase64 }) => {
		const inherited = inheritEnvironment === false ? {} : withoutLocalGitVariables();
		const mostMs = timeoutMs ?? mostMsOfACallThatNamesNoLimit;
		const answer = spawnSync(binary, argv, {
			...(cwd === undefined ? {} : { cwd }),
			...(stdin === undefined ? {} : { input: stdin }),
			timeout: mostMs,
			killSignal: onTimeout?.signal ?? "SIGTERM",
			env: withoutLangfuseVariables({ ...inherited, ...environment }),
			maxBuffer: MOST_OUTPUT_BYTES,
		});
		if (isATimeOut(answer.error)) {
			if (onTimeout === undefined) {
				throw timeOutOf(binary, argv, mostMs);
			}
			const limit = `${onTimeout.name} timed out after ${mostMs / MS_IN_A_SECOND} s.`;
			throw errorOfATimeLimit(`${limit} ${endOfProcess(answer)}`);
		}
		return {
			status: answer.status ?? STATUS_WHEN_THE_PROCESS_DID_NOT_RUN,
			stdout: answer.stdout?.toString(stdoutInBase64 ? "base64" : "utf8") ?? "",
			stderr: answer.stderr?.toString("utf8") || answer.error?.message || "",
		};
	};
}

export const firstLineOf = (text: string) =>
	text
		.split("\n")
		.map((line) => line.trim())
		.find(Boolean) ?? "no reason given";

export function succeeded(answer: Answer, what: string): string {
	if (answer.status !== 0) {
		throw new Error(`${what} failed (exit ${answer.status}): ${firstLineOf(answer.stderr || answer.stdout)}`);
	}
	return answer.stdout;
}
