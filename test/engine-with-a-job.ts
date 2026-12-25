import { once } from "node:events";
import type { Events } from "../extension/pi-api.ts";
import type { PiToolFactories, ToolOfPi } from "../extension/pi-tools.ts";
import { wireSandbox } from "../extension/sandbox.ts";
import type { RunInItsFolder } from "./run-in-the-sandbox.ts";
import { SANDBOX_HERE } from "./sandbox-runs.ts";

type Answer = { readonly content: readonly { readonly text: string }[] };

const toolOfPi = (name: string): ToolOfPi => ({ name, execute: async () => undefined });
const FACTORIES: PiToolFactories = {
	createBashToolDefinition: () => toolOfPi("bash"),
	createReadToolDefinition: () => toolOfPi("read"),
	createWriteToolDefinition: () => toolOfPi("write"),
	createEditToolDefinition: () => toolOfPi("edit"),
};
const NOTHING_OF_THE_MACHINE = {
	readOnly: [],
	writable: [],
	hidden: [],
	machServices: [],
	localSockets: [],
	commandVariables: {},
};

export async function jobsOfTheRun(run: RunInItsFolder) {
	const tools: ToolOfPi[] = [];
	const shutdowns: Events["session_shutdown"][] = [];
	const pi = {
		registerTool: (tool: ToolOfPi) => tools.push(tool),
		setActiveTools: () => undefined,
		on: (event: string, handler: Events[keyof Events]) => {
			if (event === "session_shutdown") {
				shutdowns.push(handler as Events["session_shutdown"]);
			}
		},
	};
	const options = {
		recordDir: run.record,
		role: "builder",
		attended: false,
		checkouts: [run.code],
		workingFolder: run.code,
		sandbox: { name: SANDBOX_HERE, ...NOTHING_OF_THE_MACHINE },
	} as const;
	const host = { PATH: process.env.PATH, LANG: "en_US.UTF-8" };
	await wireSandbox(pi, options, { load: async () => FACTORIES, host, ownerHome: run.owner });
	const tool = tools.find(({ name }) => name === "job");
	if (!tool) {
		throw new Error("The sandbox registered no job tool.");
	}
	const call = async (params: object) => {
		const answer = (await tool.execute("id", params, undefined, undefined)) as Answer;
		return answer.content.map(({ text }) => text).join("\n");
	};
	const endTheSession = () => {
		for (const shutdown of shutdowns) {
			shutdown({ reason: "quit" }, {});
		}
	};
	return { call, endTheSession };
}

if (import.meta.main) {
	const [run = "", command = ""] = process.argv.slice(2);
	const { call } = await jobsOfTheRun(JSON.parse(run) as RunInItsFolder);
	process.stdout.write(`${await call({ action: "start", command })}\n`);
	await once(process.stdin.resume(), "end");
}
