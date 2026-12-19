import type { Applied } from "../machine/repo-add.ts";
import { type Paint, paint, type Terminal, write, writeHanging } from "./terminal.ts";

type Mark = "pass" | "fail" | "skipped" | "warning";
type ResultRow = {
	readonly status: Mark;
	readonly title: string;
	readonly detail: string;
	readonly fix?: string;
};

const MARKS: Readonly<Record<Mark, { readonly symbol: string; readonly paint: Paint }>> = {
	pass: { symbol: "✓", paint: "green" },
	fail: { symbol: "✗", paint: "red" },
	warning: { symbol: "!", paint: "yellow" },
	skipped: { symbol: "-", paint: "dim" },
};
const WIDEST_MARK = Math.max(...Object.keys(MARKS).map((word) => word.length));
const INDENT = "  ";
const GAP = "  ";

const widestTitleOf = (rows: readonly ResultRow[]) => Math.max(0, ...rows.map(({ title }) => title.length));

export function showResults(terminal: Terminal, rows: readonly ResultRow[], widestTitle = widestTitleOf(rows)) {
	const detailColumn = INDENT.length + 2 + WIDEST_MARK + GAP.length + widestTitle + GAP.length;
	for (const { status, title, detail, fix } of rows) {
		const { symbol, paint: how } = MARKS[status];
		const mark = paint(terminal, how, `${symbol} ${status.padEnd(WIDEST_MARK)}`);
		writeHanging(terminal, `${INDENT}${mark}${GAP}${title.padEnd(widestTitle)}${GAP}`, detailColumn, detail);
		if (fix !== undefined) {
			writeHanging(terminal, `${" ".repeat(detailColumn)}${paint(terminal, "dim", "fix:")} `, detailColumn + 5, fix);
		}
	}
}

const countOf = (rows: readonly ResultRow[], status: Mark) => rows.filter((row) => row.status === status).length;
const plural = (count: number, word: string, words = `${word}s`) => `${count} ${count === 1 ? word : words}`;

export function summaryLine(rows: readonly ResultRow[]): string {
	const passed = `${countOf(rows, "pass")} of ${plural(rows.length, "check")} passed`;
	const others = [
		countOf(rows, "fail") > 0 ? `${countOf(rows, "fail")} failed` : "",
		countOf(rows, "warning") > 0 ? plural(countOf(rows, "warning"), "warning") : "",
		countOf(rows, "skipped") > 0 ? `${countOf(rows, "skipped")} skipped` : "",
	].filter(Boolean);
	return others.length === 0 ? `${passed}.` : `${passed}; ${others.join(", ")}.`;
}

export function showSummary(terminal: Terminal, rows: readonly ResultRow[]) {
	write(terminal);
	const how: Paint = countOf(rows, "fail") > 0 ? "red" : "green";
	write(terminal, paint(terminal, how, summaryLine(rows)));
}

export type Group = { readonly title: string; readonly note?: string; readonly rows: readonly ResultRow[] };

export function showGroups(terminal: Terminal, groups: readonly Group[]) {
	const widest = widestTitleOf(groups.flatMap((group) => group.rows));
	groups.forEach((group, index) => {
		if (index > 0) {
			write(terminal);
		}
		const note = group.note === undefined ? "" : ` ${paint(terminal, "dim", group.note)}`;
		write(terminal, `${paint(terminal, "bold", group.title)}${note}`);
		showResults(terminal, group.rows, widest);
	});
}

type WriteMark = "done" | "same" | "refused" | "not-run";
type WrittenRow = { readonly mark: WriteMark; readonly title: string; readonly line: string };

export const MARK_OF_AN_OUTCOME: Readonly<Record<Applied["outcome"], WriteMark>> = {
	changed: "done",
	unchanged: "same",
	refused: "refused",
	"not-run": "not-run",
};

const MARKS_OF_A_WRITE: Readonly<
	Record<WriteMark, { readonly symbol: string; readonly paint: Paint; readonly word: string }>
> = {
	done: { symbol: "✓", paint: "green", word: "done" },
	same: { symbol: "=", paint: "dim", word: "same" },
	refused: { symbol: "✗", paint: "red", word: "refused" },
	"not-run": { symbol: "-", paint: "dim", word: "not run" },
};
const WIDEST_WORD = Math.max(...Object.values(MARKS_OF_A_WRITE).map(({ word }) => word.length));

export function showWritten(terminal: Terminal, rows: readonly WrittenRow[]) {
	const widestTitle = Math.max(0, ...rows.map(({ title }) => title.length));
	const column = INDENT.length + 2 + WIDEST_WORD + GAP.length + widestTitle + GAP.length;
	for (const { mark, title, line } of rows) {
		const { symbol, paint: how, word } = MARKS_OF_A_WRITE[mark];
		const shown = paint(terminal, how, `${symbol} ${word.padEnd(WIDEST_WORD)}`);
		writeHanging(terminal, `${INDENT}${shown}${GAP}${title.padEnd(widestTitle)}${GAP}`, column, line);
	}
}

type Pair = { readonly label: string; readonly value: string };

const INDENT_OF_A_LIST = 2;

export function showPairs(terminal: Terminal, pairs: readonly Pair[]) {
	const widest = Math.max(0, ...pairs.map(({ label }) => label.length));
	const column = INDENT_OF_A_LIST + widest + GAP.length;
	for (const { label, value } of pairs) {
		const start = `${" ".repeat(INDENT_OF_A_LIST)}${paint(terminal, "dim", label)}${" ".repeat(widest - label.length)}${GAP}`;
		writeHanging(terminal, start, column, value);
	}
}
