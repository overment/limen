import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Events, Pi, Tool, ToolResult } from "../extension/pi-api.ts";
import type { Role } from "../extension/roles.ts";
import { wireRun } from "../extension/run.ts";
import { copyOfEmptyRepository } from "./repository-templates.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

export const TEARDOWN_SOON_MS = 40;

type RecordingPi = {
	readonly pi: Pi;
	readonly on: Partial<Events>;
	readonly tools: Map<string, Tool>;
	readonly entries: { readonly type: string; readonly data: object }[];
	shutdowns: number;
	processEnds: number;
};
export type RunChoices = {
	role?: Role;
	attended?: boolean;
	firstRunStarted?: boolean;
	recordDir?: string;
	code?: string;
	finishReadsNoCheckout?: boolean;
};

export const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export const WAIT_FOR_A_CHILD_PROCESS_MS = 90_000;
export const TEST_THAT_STARTS_PROCESSES = { timeout: 180_000 };

export async function until(done: () => boolean, what: string, withinMs = 5000): Promise<void> {
	for (const end = Date.now() + withinMs; Date.now() < end; await pause(20)) {
		if (done()) {
			return;
		}
	}
	assert.fail(`timeout: ${what}`);
}

function piThatRecordsCalls(): RecordingPi {
	const recording: RecordingPi = {
		on: {},
		tools: new Map(),
		entries: [],
		shutdowns: 0,
		processEnds: 0,
		pi: {
			registerTool: (tool) => {
				recording.tools.set(tool.name, tool);
			},
			on: (event, handler) => {
				recording.on[event] = handler;
			},
			appendEntry: (type, data) => {
				recording.entries.push({ type, data });
			},
		},
	};
	return recording;
}

export function gitFolder(parent: string, name: string): string {
	const folder = join(parent, name);
	copyOfEmptyRepository(folder);
	return folder;
}

export function runOnRealFilesAndGit(choices: RunChoices = {}) {
	const base = tempFolderOfATest("limen-test-");
	const dir = choices.recordDir ?? join(base, "run");
	mkdirSync(dir, { recursive: true });
	const code = choices.code ?? gitFolder(base, "code");
	const session = piThatRecordsCalls();
	wireRun(session.pi, {
		recordDir: dir,
		checkouts: choices.finishReadsNoCheckout ? [] : [code],
		workingFolder: code,
		role: choices.role ?? "builder",
		attended: choices.attended ?? false,
		teardownOfPrintModeMs: TEARDOWN_SOON_MS,
		endTheProcess: () => {
			session.processEnds += 1;
		},
	});
	session.on.session_start?.();
	if (choices.firstRunStarted ?? true) {
		session.on.agent_start?.();
	}
	const callTool = async (
		name: string,
		params: Record<string, unknown> = {},
		signal?: AbortSignal,
	): Promise<ToolResult> => {
		const tool = session.tools.get(name);
		assert.ok(tool, `tool ${name} is registered`);
		const countShutdown = () => {
			session.shutdowns += 1;
		};
		session.on.tool_execution_start?.({ toolName: name });
		return await tool.execute("id", params, signal, undefined, { shutdown: countShutdown });
	};
	const call = async (name: string, params: Record<string, unknown> = {}) =>
		(await callTool(name, params)).content.map((part) => part.text).join("\n");
	const toolResult = (text: string) => session.on.tool_result?.({ content: [{ type: "text", text }] });
	const theModelAnswers = () => session.on.message_start?.({ message: { role: "assistant" } });
	const reflect = async (handoff: Record<string, unknown>) => {
		const reminder = await callTool("finish", handoff);
		assert.equal(reminder.terminate, undefined);
		assert.match(reminder.content[0]?.text ?? "", /^Before you finish/);
		theModelAnswers();
	};
	return {
		session,
		reflect,
		dir,
		code,
		call,
		callTool,
		toolResult,
		theModelAnswers,
		settle: () => session.on.agent_settled?.(),
		quit: (mode = "tui") => session.on.session_shutdown?.({ reason: "quit" }, { mode }),
		status: () =>
			JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as { state: string; detail: string; tools: number },
		log: () => (existsSync(join(dir, "log")) ? readFileSync(join(dir, "log"), "utf8") : ""),
	};
}
