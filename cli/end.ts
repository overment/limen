import { REPOSITORY_NAME } from "../host/config.ts";

const EXIT_CODE = Symbol("exit code of the command");

type CommandEnd = Error & { readonly [EXIT_CODE]: number };

export const EXIT_WHEN_THE_USAGE_IS_WRONG = 2;

export const endCommand = (message: string, exitCode: number): CommandEnd =>
	Object.assign(new Error(message), { [EXIT_CODE]: exitCode });

export const isCommandEnd = (error: unknown): error is CommandEnd => error instanceof Error && EXIT_CODE in error;

export const exitCodeOf = (end: CommandEnd) => end[EXIT_CODE];

export function yesOrEnd(given: boolean | undefined, what: string): boolean {
	if (given === undefined) {
		throw endCommand(`Nothing changed: give --yes to ${what}.`, EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	return given;
}

const problemOfAName = (answer: string) =>
	REPOSITORY_NAME.test(answer) ? undefined : `"${answer}" is not owner/name, for example octo/alpha.`;

export function repositoryNameOrEnd(given: string | undefined): string | undefined {
	const problem = given === undefined ? undefined : problemOfAName(given);
	if (problem !== undefined) {
		throw endCommand(problem, EXIT_WHEN_THE_USAGE_IS_WRONG);
	}
	return given;
}
