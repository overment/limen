import type { Writable } from "node:stream";
import { styleText } from "node:util";

export type Terminal = { readonly output: Writable; readonly columns: number };
export type Paint = Parameters<typeof styleText>[0];

const COLUMNS_WHEN_UNKNOWN = 80;
const MOST_COLUMNS_OF_A_LINE = 100;

export const terminalOf = (output: Writable & { readonly columns?: number }): Terminal => ({
	output,
	columns: Math.min(output.columns || COLUMNS_WHEN_UNKNOWN, MOST_COLUMNS_OF_A_LINE),
});

export const paint = (terminal: Terminal, how: Paint, text: string) =>
	styleText(how, text, { stream: terminal.output });

export const write = (terminal: Terminal, line = "") => {
	terminal.output.write(`${line}\n`);
};

const FEWEST_COLUMNS_OF_TEXT = 24;

function wrapOneParagraph(paragraph: string, width: number): string[] {
	const lines: string[] = [];
	let line = "";
	for (const word of paragraph.split(" ").filter(Boolean)) {
		if (line !== "" && line.length + 1 + word.length > width) {
			lines.push(line);
			line = word;
			continue;
		}
		line = line === "" ? word : `${line} ${word}`;
	}
	return [...lines, line];
}

export function wrapText(text: string, columns: number, indent = 0): string[] {
	const width = Math.max(columns - indent, FEWEST_COLUMNS_OF_TEXT);
	return text.split("\n").flatMap((paragraph) => wrapOneParagraph(paragraph, width));
}

export type NextStep = { readonly command: string; readonly why: string };

const MOST_COLUMNS_OF_A_COMMAND_BESIDE_ITS_REASON = 32;
const INDENT_OF_A_LIST = "  ";

export function heading(terminal: Terminal, title: string, about?: string) {
	write(terminal, paint(terminal, "bold", title));
	for (const line of about === undefined ? [] : wrapText(about, terminal.columns)) {
		write(terminal, paint(terminal, "dim", line));
	}
	write(terminal);
}

export function say(terminal: Terminal, text: string) {
	for (const line of wrapText(text, terminal.columns)) {
		write(terminal, line);
	}
}

export function writeHanging(terminal: Terminal, start: string, shownWidth: number, text: string) {
	const [first = "", ...rest] = wrapText(text, terminal.columns, shownWidth);
	write(terminal, `${start}${first}`);
	for (const line of rest) {
		write(terminal, `${" ".repeat(shownWidth)}${line}`);
	}
}

export function nextSteps(terminal: Terminal, steps: readonly NextStep[]) {
	if (steps.length === 0) {
		return;
	}
	write(terminal);
	write(terminal, paint(terminal, "bold", "Next:"));
	const besideTheirReason = steps
		.map(({ command }) => command.length)
		.filter((length) => length <= MOST_COLUMNS_OF_A_COMMAND_BESIDE_ITS_REASON);
	const column = Math.max(0, ...besideTheirReason);
	for (const { command, why } of steps) {
		const shown = `${INDENT_OF_A_LIST}${paint(terminal, "cyan", command)}`;
		if (command.length > column) {
			write(terminal, shown);
			writeHanging(terminal, " ".repeat(INDENT_OF_A_LIST.length + 2), INDENT_OF_A_LIST.length + 2, why);
			continue;
		}
		const gap = " ".repeat(column - command.length + 2);
		writeHanging(terminal, `${shown}${gap}`, INDENT_OF_A_LIST.length + column + 2, why);
	}
}
