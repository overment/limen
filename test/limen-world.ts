import { join } from "node:path";
import type { CreateParts } from "../apps/create.ts";
import type { LimenParts } from "../bin/parts.ts";
import type { Answer, Call, Exec } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import type { WatchParts } from "../host/watch-hosts.ts";
import { memoryStore } from "./apps-fakes.ts";
import { type ScriptedTerminal, scriptedTerminal } from "./scripted-terminal.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const NO_PROGRAM_STARTS_IN_THIS_TEST: Exec = (call) => {
	throw new Error(`no program starts in this test: ${call.argv.join(" ")}`);
};

type ProgramAnswers = Readonly<Record<string, Answer>>;

export function limenWorld(answers: ProgramAnswers = {}, more: Partial<LimenParts> = {}) {
	const script: ScriptedTerminal = scriptedTerminal();
	const printed: string[] = [];
	const errors: string[] = [];
	const calls: { readonly binary: string; readonly call: Call }[] = [];
	const home = tempFolderOfATest("limen-cli-");
	const watch: WatchParts = {
		gh: NO_PROGRAM_STARTS_IN_THIS_TEST,
		git: NO_PROGRAM_STARTS_IN_THIS_TEST,
		environment: { LIMEN_RUNS_DIR: join(home, "runs") },
		store: () => memoryStore(),
		api: "http://127.0.0.1:9",
		print: (line) => printed.push(line),
		sleep: () => Promise.resolve(),
		now: () => Date.now(),
		hostName: "studio.local",
		build: "b0b0b0b",
		platform: "darwin",
		home,
	};
	const apps: CreateParts = {
		ssh: false,
		print: (line) => printed.push(line),
		printError: (line) => errors.push(line),
		store: () => memoryStore(),
		appsFile: limenPlacesOf({ home, environment: {} }).appsFile,
	};
	const program = (binary: string): Exec => {
		const answer = answers[binary];
		return (call) => {
			calls.push({ binary, call });
			return answer ?? { status: 127, stdout: "", stderr: `spawnSync ${binary} ENOENT` };
		};
	};
	const parts: LimenParts = {
		terminal: script.terminal,
		watch,
		apps,
		stopSignal: () => new AbortController().signal,
		machine: { nodeVersion: "24.1.0", nodePath: "/usr/local/bin/node", engines: ">=24", program },
		package: { version: "1.0.0-alpha.0", engines: ">=24", folder: home },
		tempFolder: tempFolderOfATest("limen-cli-temp-"),
		uid: 501,
		...more,
	};
	return { script, printed, errors, calls, parts };
}
