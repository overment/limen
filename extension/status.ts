import { existsSync } from "node:fs";
import { RESULT_FILE, type RunRecord, STATUS_FILE } from "./record.ts";
import { type Role, whatTheOutcomeDoes } from "./roles.ts";

type Phase = "open" | "finished";
export type RunStatus = {
	phase(): Phase;
	starting(): void;
	working(tool?: string): void;
	waiting(): void;
	finished(outcome: string): void;
};

export function trackStatus(record: RunRecord, role: Role): RunStatus {
	let phase: Phase = existsSync(record.path(RESULT_FILE)) ? "finished" : "open";
	let tools = 0;
	const write = (state: string, detail = "") => {
		if (record.stillExists()) {
			const status = { state, detail, role, tools, at: new Date().toISOString() };
			record.replaceWhole(STATUS_FILE, `${JSON.stringify(status)}\n`);
		}
	};
	const writeWhileOpen = (state: string, detail = "") => {
		if (phase === "open") {
			write(state, detail);
		}
	};
	return {
		phase: () => phase,
		starting: () => writeWhileOpen("starting"),
		working(tool = "") {
			tools += tool === "" ? 0 : 1;
			writeWhileOpen("working", tool);
		},
		waiting: () => writeWhileOpen("waiting"),
		finished(outcome) {
			if (phase !== "finished") {
				phase = "finished";
				write(whatTheOutcomeDoes(role, outcome).asksTheOwner === true ? "blocked" : "done", outcome);
			}
		},
	};
}
