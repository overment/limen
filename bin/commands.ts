import { parseArgs } from "node:util";
import { mainOfCreate } from "../apps/create.ts";
import { doctorCommand } from "../cli/doctor.ts";
import { repoAddCommand } from "../cli/repo-add.ts";
import { paint, say, type Terminal, write, writeHanging } from "../cli/terminal.ts";
import { updateCommand } from "../cli/update.ts";
import { commitOfTheCopy } from "../host/build.ts";
import { COMMAND_NAME } from "../host/command-name.ts";
import { watchCommand } from "../host/watch.ts";
import { type LimenParts, machineFactsOf, updateFactsOf } from "./parts.ts";

export type Command = {
	readonly name: string;
	readonly subcommand?: string;
	readonly arguments?: string;
	readonly summary: string;
	readonly run: (args: readonly string[], parts: LimenParts) => number | Promise<number>;
};

export const wordsOf = ({ name, subcommand }: Command) => (subcommand === undefined ? name : `${name} ${subcommand}`);

const INDENT = "  ";
const GAP = "  ";

const shownOf = (command: Command) => [wordsOf(command), command.arguments].filter(Boolean).join(" ");

export function helpCommand(args: readonly string[], terminal: Terminal, commands: readonly Command[]): number {
	parseArgs({ args: [...args] });
	say(terminal, "Limen starts short agent runs from labelled GitHub issues.");
	write(terminal);
	write(terminal, `${paint(terminal, "bold", "Usage:")} ${COMMAND_NAME} <command> [flags]`);
	write(terminal);
	write(terminal, paint(terminal, "bold", "Commands:"));
	const widest = Math.max(...commands.map((command) => shownOf(command).length));
	for (const command of commands) {
		const shown = shownOf(command);
		const start = `${INDENT}${paint(terminal, "cyan", shown)}${" ".repeat(widest - shown.length)}${GAP}`;
		writeHanging(terminal, start, INDENT.length + widest + GAP.length, command.summary);
	}
	return 0;
}

function versionCommand(args: readonly string[], parts: LimenParts): number {
	parseArgs({ args: [...args] });
	const commit = commitOfTheCopy(parts.machine.program("git"), parts.package.folder);
	const line = `${COMMAND_NAME} ${parts.package.version}`;
	write(parts.terminal, commit === undefined ? line : `${line} (commit ${commit})`);
	return 0;
}

export const COMMANDS: readonly Command[] = [
	{
		name: "watch",
		summary: "Run the loop of this machine until a signal.",
		run: (args, parts) => watchCommand(args, parts.watch, parts.stopSignal()),
	},
	{
		name: "apps",
		subcommand: "create",
		arguments: "--owner <login>",
		summary: "Create the two GitHub Apps of Limen.",
		run: (args, parts) => mainOfCreate(args, parts.apps),
	},
	{
		name: "doctor",
		arguments: "[--repo <owner/name>]",
		summary: "Checks, --setup (offline preview), --inbox, --capacity, --readiness <file>.",
		run: (args, parts) =>
			doctorCommand(args, {
				terminal: parts.terminal,
				local: parts.watch,
				program: parts.machine.program,
				facts: () => machineFactsOf(parts),
			}),
	},
	{
		name: "repo",
		subcommand: "add",
		arguments: "<owner/name>",
		summary: "Add a repository, and create its labels.",
		run: (args, parts) => repoAddCommand(args, { terminal: parts.terminal, facts: machineFactsOf(parts) }),
	},
	{
		name: "update",
		arguments: "[--pin REF] [--yes]",
		summary:
			"Show update or --rollback PAIR; --yes applies. --drain waits for idle. --public uses a pin without credentials.",
		run: (args, parts) =>
			updateCommand(args, { terminal: parts.terminal, facts: updateFactsOf(parts), interrupt: parts.stopSignal }),
	},
	{ name: "version", summary: "Print the version, and the commit of a checkout.", run: versionCommand },
	{ name: "help", summary: "Print this help.", run: (args, parts) => helpCommand(args, parts.terminal, COMMANDS) },
];
