import { PassThrough } from "node:stream";
import { type Terminal, terminalOf } from "../cli/terminal.ts";

const ESCAPE_SEQUENCE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, "g");
const COLOR_THAT_THE_TEST_RUNNER_FORCES_WHEN_IT_RUNS_IN_A_TERMINAL = "FORCE_COLOR";

Reflect.deleteProperty(process.env, COLOR_THAT_THE_TEST_RUNNER_FORCES_WHEN_IT_RUNS_IN_A_TERMINAL);

export type ScriptedTerminal = {
	readonly terminal: Terminal;
	readonly raw: () => string;
	readonly shown: () => string;
	readonly lines: () => string[];
};

export function scriptedTerminal(options: { columns?: number; colorDepthOfATerminal?: number } = {}): ScriptedTerminal {
	const depth = options.colorDepthOfATerminal;
	const asATerminal = depth === undefined ? {} : { isTTY: true, getColorDepth: () => depth };
	const output = Object.assign(new PassThrough(), { columns: options.columns ?? 80 }, asATerminal);
	let raw = "";
	output.on("data", (chunk: Buffer) => {
		raw += chunk.toString("utf8");
	});
	const shown = () => raw.replace(ESCAPE_SEQUENCE, "").replace(/\r/g, "");
	return {
		terminal: terminalOf(output),
		raw: () => raw,
		shown,
		lines: () => shown().split("\n"),
	};
}
