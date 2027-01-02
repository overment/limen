import { writeSync } from "node:fs";
import { Socket } from "node:net";
import { fileURLToPath } from "node:url";
import type { Tool } from "./pi-api.ts";

const HOST_FD = 3;
const LAST_TURN = 15;
const MOST_CALLS = 30;
const ALLOWED = new Set([
	"read_file",
	"list_folder",
	"find_files",
	"search_text",
	"bash",
	"knowledge_list",
	"knowledge_search",
	"knowledge_read",
	"issue_discussion",
]);

type Definition = Pick<Tool, "name" | "description" | "parameters">;
type Registered = Pick<Tool, "name" | "parameters"> & { readonly sourceInfo: { readonly path: string } };
export type LandingEvents = {
	session_start: () => Promise<void>;
	session_shutdown: () => void;
	turn_start: () => void;
	turn_end: () => void;
	tool_execution_start: () => void;
	tool_call: (event: { readonly toolName: string }) => void;
};
type LandingPi = {
	on<K extends keyof LandingEvents>(event: K, handler: LandingEvents[K]): void;
	registerTool(tool: Tool & { readonly defaultActive: false }): void;
	getAllTools(): readonly Registered[];
	getActiveTools(): string[];
	setActiveTools(names: string[]): void;
};

function stop(): never {
	try {
		writeSync(HOST_FD, '{"failed":true}\n');
	} finally {
		process.exit(1);
	}
}

function fields(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function definitions(value: unknown): Definition[] {
	if (!fields(value) || !Array.isArray(value.tools) || !value.tools.length || Object.keys(value).length !== 1) {
		stop();
	}
	const names = new Set<string>();
	return value.tools.map((tool: unknown) => {
		if (!fields(tool) || Object.keys(tool).length !== 3) {
			stop();
		}
		const { name, description, parameters } = tool;
		if (typeof name !== "string" || !ALLOWED.has(name) || names.has(name)) {
			stop();
		}
		if (typeof description !== "string" || !fields(parameters)) {
			stop();
		}
		names.add(name);
		return { name, description, parameters };
	});
}

function openHost() {
	const socket = new Socket({ fd: HOST_FD, readable: true, writable: true });
	const decoder = new TextDecoder("utf-8", { fatal: true });
	const start = Promise.withResolvers<Definition[]>();
	const pending = new Map<number, (text: string) => void>();
	let buffer = "";
	let configured = false;
	let sent = 0;

	function receive(value: unknown) {
		if (!configured) {
			configured = true;
			start.resolve(definitions(value));
			return;
		}
		if (
			!fields(value) ||
			typeof value.id !== "number" ||
			typeof value.text !== "string" ||
			Object.keys(value).length !== 2
		) {
			stop();
		}
		const reply = pending.get(value.id);
		if (!reply) {
			stop();
		}
		pending.delete(value.id);
		reply(value.text);
	}

	socket.on("error", stop);
	socket.on("end", stop);
	socket.on("data", (chunk: Buffer) => {
		try {
			buffer += decoder.decode(chunk, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				receive(JSON.parse(line));
			}
		} catch {
			stop();
		}
	});

	return {
		tools: start.promise,
		ready: () => socket.write('{"ready":true}\n'),
		call(name: string, args: object) {
			if (++sent > MOST_CALLS || !fields(args)) {
				stop();
			}
			const reply = Promise.withResolvers<string>();
			pending.set(sent, reply.resolve);
			try {
				socket.write(`${JSON.stringify({ id: sent, name, args })}\n`);
			} catch {
				stop();
			}
			return reply.promise;
		},
		close() {
			if (pending.size || buffer || !configured) {
				stop();
			}
			socket.destroy();
		},
	};
}

function verify(pi: LandingPi, expected: readonly Definition[]) {
	const active = pi.getActiveTools();
	const registered = pi.getAllTools();
	if (active.length !== expected.length) {
		stop();
	}
	for (const { name, parameters } of expected) {
		const tool = registered.find((candidate) => candidate.name === name);
		if (
			!active.includes(name) ||
			tool?.parameters !== parameters ||
			tool.sourceInfo.path !== fileURLToPath(import.meta.url)
		) {
			stop();
		}
	}
}

export default function landingTools(pi: LandingPi) {
	let host: ReturnType<typeof openHost> | undefined;
	let active: Definition[] = [];
	let turns = 0;
	let calls = 0;

	function check(name?: string) {
		try {
			verify(pi, active);
			if (name !== undefined && (!turns || turns >= LAST_TURN || !active.some((tool) => tool.name === name))) {
				stop();
			}
		} catch {
			stop();
		}
	}

	pi.on("session_start", async () => {
		try {
			const connection = openHost();
			host = connection;
			active = await connection.tools;
			for (const tool of active) {
				pi.registerTool({
					...tool,
					label: tool.name,
					defaultActive: false,
					async execute(_id, args) {
						check(tool.name);
						const text = await connection.call(tool.name, args);
						return { content: [{ type: "text", text }], details: {} };
					},
				});
			}
			pi.setActiveTools(active.map(({ name }) => name));
			check();
			connection.ready();
		} catch {
			stop();
		}
	});
	pi.on("turn_start", () => {
		if (++turns > LAST_TURN) {
			stop();
		}
		check();
	});
	pi.on("tool_execution_start", () => {
		if (++calls > MOST_CALLS || turns >= LAST_TURN) {
			stop();
		}
	});
	pi.on("tool_call", ({ toolName }) => check(toolName));
	pi.on("turn_end", () => {
		if (turns === LAST_TURN - 1 || calls === MOST_CALLS) {
			active = [];
			try {
				pi.setActiveTools([]);
				check();
			} catch {
				stop();
			}
		}
	});
	pi.on("session_shutdown", () => host?.close());
}
