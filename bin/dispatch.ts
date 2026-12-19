import { EXIT_WHEN_THE_USAGE_IS_WRONG, exitCodeOf, isCommandEnd } from "../cli/end.ts";
import { write } from "../cli/terminal.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { COMMANDS, type Command, helpCommand } from "./commands.ts";
import type { LimenParts } from "./parts.ts";

type Found = { readonly command: Command; readonly args: readonly string[] };

const WORDS_FOR_A_COMMAND: Readonly<Record<string, string>> = {
	"--help": "help",
	"-h": "help",
	"--version": "version",
};
const COMMAND_WHEN_NONE_IS_GIVEN = "help";

function commandOf(argv: readonly string[]): Found | undefined {
	const [name = "", subcommand, ...rest] = argv;
	const rows = COMMANDS.filter((command) => command.name === name);
	const sub = rows.find((command) => command.subcommand !== undefined && command.subcommand === subcommand);
	if (sub !== undefined) {
		return { command: sub, args: rest };
	}
	const plain = rows.find((command) => command.subcommand === undefined);
	return plain === undefined ? undefined : { command: plain, args: argv.slice(1) };
}

const isAWrongFlag = (error: unknown): error is Error =>
	error instanceof TypeError && "code" in error && String(error.code).startsWith("ERR_PARSE_ARGS_");

export async function dispatch(argv: readonly string[], parts: LimenParts): Promise<number> {
	const [first = COMMAND_WHEN_NONE_IS_GIVEN, ...rest] = argv;
	const words = [WORDS_FOR_A_COMMAND[first] ?? first, ...rest];
	const found = commandOf(words);
	if (found === undefined) {
		const shown = COMMANDS.some((command) => command.name === words[0]) ? words.slice(0, 2) : words.slice(0, 1);
		write(parts.terminal, `${COMMAND_NAME}: "${shown.join(" ")}" is not a command.`);
		write(parts.terminal);
		helpCommand([], parts.terminal, COMMANDS);
		return EXIT_WHEN_THE_USAGE_IS_WRONG;
	}
	try {
		return await found.command.run(found.args, parts);
	} catch (error) {
		if (!isCommandEnd(error) && !isAWrongFlag(error)) {
			throw error;
		}
		const [firstLine] = error.message.split("\n");
		write(parts.terminal, `${COMMAND_NAME}: ${firstLine}`);
		return isCommandEnd(error) ? exitCodeOf(error) : EXIT_WHEN_THE_USAGE_IS_WRONG;
	}
}
