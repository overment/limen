import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { editOperations, readOperations, withResources, writeOperations } from "./guarded-files.ts";
import { jobTool } from "./job-tool.ts";
import { openJobs, supervised } from "./jobs.ts";
import { knowledgeOf } from "./knowledge.ts";
import { knowledgeTools } from "./knowledge-tools.ts";
import { localChatTool } from "./local-chat.ts";
import { localChatFor } from "./local-chat-grant.ts";
import { localScoutTool, scoutAdviceOnce } from "./local-scout.ts";

import { meshyTools } from "./meshy.ts";
import type { RunOptions } from "./options.ts";
import { guardOf } from "./path-guard.ts";
import type { Events } from "./pi-api.ts";
import {
	imageTypeOfAFileIn,
	loadPiToolFactories,
	type PiToolFactories,
	type ShellSpawn,
	type ToolOfPi,
} from "./pi-tools.ts";
import {
	openRunRecord,
	type RunRecord,
	SANDBOX_ARGUMENTS_FILE,
	SANDBOX_PROFILE_FILE,
	SCOUT_OFFER_FILE,
} from "./record.ts";
import { type Snapshots, snapshotsOf } from "./references.ts";
import {
	BWRAP,
	bwrapArguments,
	bwrapCommand,
	type LinuxSystem,
	linuxSystemOf,
	type VariablesOfACommand,
} from "./sandbox-bwrap.ts";
import {
	commandEnvironment,
	type SandboxFolders,
	type SandboxPlan,
	SHELL_IN_THE_SANDBOX,
	sandboxPlanOf,
	shellQuoted,
} from "./sandbox-plan.ts";
import {
	MACH_SERVICE_PREFIX_MARK,
	machServiceProblemOf,
	NO_SANDBOX,
	type SandboxOfACommand,
} from "./sandbox-settings.ts";
import { scoutSessionFor } from "./scout-control.ts";
import { NO_SHELL_TIMEOUTS, type ShellLimits, withShellLimits } from "./shell-limits.ts";
import { logSkillCollisions, readGuard, type SkillSource } from "./skills.ts";
import { inTheCheckout, registerToolsOfTheEngineInTheCheckout } from "./tools-in-the-checkout.ts";
import { webResearchTools } from "./web-research.ts";
import { artifactsOf } from "./work-folder.ts";
import { WORK_INDEX } from "./work-index.ts";

type PiOfTheSandbox = {
	registerTool(tool: ToolOfPi): void;
	setActiveTools?(names: string[]): void;
	on<K extends "session_start" | "before_agent_start" | "tool_result" | "session_shutdown">(
		event: K,
		handler: Events[K],
	): void;
};
type SandboxWorld = {
	readonly load: () => Promise<PiToolFactories>;
	readonly host: Readonly<Record<string, string | undefined>>;
	readonly ownerHome: string;
	readonly linux?: () => LinuxSystem;
	readonly hasProgram?: (path: string) => boolean;
};
type CommandInTheSandbox = (command: string) => string;
type Wiring = {
	readonly factories: PiToolFactories;
	readonly plan: SandboxPlan;
	readonly environment: Readonly<Record<string, string>>;
	readonly inTheSandbox: CommandInTheSandbox;
	readonly snapshots: Snapshots | undefined;
	readonly shellLimits: ShellLimits;
};

export const TOOLS_OF_A_RUN_IN_THE_SANDBOX = ["read", "bash", "job", "edit", "write", "finish", "complain"];
const THE_REAL_WORLD: SandboxWorld = {
	load: loadPiToolFactories,
	host: process.env,
	ownerHome: homedir(),
	linux: linuxSystemOf,
};
export const SANDBOX_EXEC = "/usr/bin/sandbox-exec";
export const PROGRAM_OF_EACH_SANDBOX: Readonly<Record<SandboxOfACommand, string>> = {
	"sandbox-exec": SANDBOX_EXEC,
	bwrap: BWRAP,
};
export const PROFILE_TEMPLATE = join(dirname(fileURLToPath(import.meta.url)), "sandbox.sb");
const TEXT_THAT_A_PROFILE_STRING_CANNOT_HOLD = /["\\\n\r]/;
const SIGNS_OF_A_PATTERN = /[.^$*+?()[\]{}|]/g;
const MACH_SERVICES = "@MACH_SERVICES@";
const LISTS_OF_EXACT_PATHS = ["@ABOVE@", "@LOCAL_SOCKETS@"];

function checked(folder: string): string {
	if (!isAbsolute(folder) || TEXT_THAT_A_PROFILE_STRING_CANNOT_HOLD.test(folder)) {
		throw new Error(
			`The sandbox cannot name the folder ${JSON.stringify(folder)}: it must be absolute, with no quote.`,
		);
	}
	return folder;
}

const subpathOf = (folder: string) => `(subpath "${checked(folder)}")`;
const literalOf = (folder: string) => `(literal "${checked(folder)}")`;

function lookupOf(entry: string): string {
	const problem = machServiceProblemOf(entry);
	if (problem !== undefined) {
		throw new Error(`The sandbox cannot name the Mach service ${JSON.stringify(entry)}: it ${problem}.`);
	}
	if (!entry.endsWith(MACH_SERVICE_PREFIX_MARK)) {
		return `(global-name "${entry}") (xpc-service-name "${entry}")`;
	}
	const prefix = entry.slice(0, -1).replace(SIGNS_OF_A_PATTERN, "\\$&");
	return `(global-name-regex #"^${prefix}") (xpc-service-name-regex #"^${prefix}")`;
}

function withTheMachServices(line: string, machServices: readonly string[]): string[] {
	const ruleWithNoServiceWouldAllowEveryLookup = machServices.length === 0;
	if (ruleWithNoServiceWouldAllowEveryLookup) {
		return [];
	}
	return [line.replace(MACH_SERVICES, machServices.map(lookupOf).join(" "))];
}

export function sandboxProfile(
	folders: SandboxFolders,
	machServices: readonly string[],
	template = readFileSync(PROFILE_TEMPLATE, "utf8"),
): string {
	const code = checked(folders.code);
	const lists: Readonly<Record<string, readonly string[]>> = {
		"@WORK@": [folders.work],
		"@WRITABLE@": folders.writable,
		"@WRITABLE_OF_THE_MACHINE@": folders.writableOfTheMachine,
		"@SHARED@": folders.shared,
		"@READ_ONLY@": folders.readOnly,
		"@HIDDEN@": folders.hidden,
		"@ABOVE@": folders.above,
		"@RECORD@": [folders.record],
		"@LOCAL_SOCKETS@": folders.localSockets,
	};
	const ruleWithAnEmptyListWouldMatchEveryPath = (paths: readonly string[]) => paths.length === 0;
	return template
		.split("\n")
		.flatMap((line) => {
			const withTheCheckout = line
				.replaceAll("@CODE_PATTERN@", code.replace(SIGNS_OF_A_PATTERN, "\\$&"))
				.replaceAll("@CODE@", code);
			if (withTheCheckout.includes(MACH_SERVICES)) {
				return withTheMachServices(withTheCheckout, machServices);
			}
			const placeholder = Object.keys(lists).find((name) => withTheCheckout.includes(name));
			const paths = placeholder ? (lists[placeholder] ?? []) : [];
			if (!placeholder) {
				return [withTheCheckout];
			}
			if (ruleWithAnEmptyListWouldMatchEveryPath(paths)) {
				return [];
			}
			const form = LISTS_OF_EXACT_PATHS.includes(placeholder) ? literalOf : subpathOf;
			return [withTheCheckout.replace(placeholder, paths.map(form).join(" "))];
		})
		.join("\n");
}

function sandboxedCommand(profile: string, command: string): string {
	return `exec ${SANDBOX_EXEC} -f ${shellQuoted(profile)} ${SHELL_IN_THE_SANDBOX} -c ${shellQuoted(command)}`;
}

export function commandFormOf(
	name: SandboxOfACommand,
	plan: SandboxPlan,
	record: RunRecord,
	linux: () => LinuxSystem,
	variables: VariablesOfACommand,
): CommandInTheSandbox {
	if (name === "sandbox-exec") {
		record.replaceWhole(SANDBOX_PROFILE_FILE, sandboxProfile(plan.folders, plan.machServices));
		const profile = record.path(SANDBOX_PROFILE_FILE);
		return (command) => sandboxedCommand(profile, command);
	}
	const system = linux();
	const argv = bwrapArguments(plan, system, variables);
	record.replaceWhole(SANDBOX_ARGUMENTS_FILE, `${JSON.stringify(argv, null, "\t")}\n`);
	return (command) => bwrapCommand(plan, system, variables, command);
}

export function spawnHookOf(inTheSandbox: CommandInTheSandbox, environment: Readonly<Record<string, string>>) {
	return (spawn: ShellSpawn): ShellSpawn => ({
		command: inTheSandbox(spawn.command),
		cwd: spawn.cwd,
		env: environment,
	});
}

function registerGuardedTools(pi: PiOfTheSandbox, wiring: Wiring, skills?: readonly SkillSource[]) {
	const { factories, plan, environment, inTheSandbox, snapshots, shellLimits } = wiring;
	const cwd = plan.code;
	const readable = readGuard(plan.code, plan.fixedPrompt, skills);
	const writable = guardOf([plan.code], "the write and edit tools", [join(plan.code, ".git")]);
	const spawnHook = spawnHookOf(inTheSandbox, environment);
	const files = readOperations(readable, imageTypeOfAFileIn(factories));
	const { record, work } = plan.folders;
	const operations = withResources(files, dirname(record) === dirname(work) ? record : undefined, snapshots);
	const read = factories.createReadToolDefinition(cwd, { operations });
	const index = `Optional: read ${WORK_INDEX} for observed work in this repository if another change could matter.`;
	const bash = factories.createBashToolDefinition(cwd, { exposeSessionEnvironment: false, spawnHook });
	const tools = [
		withShellLimits(bash, shellLimits),
		{ ...read, description: `${read.description ?? ""} ${index}` },
		factories.createWriteToolDefinition(cwd, { operations: writeOperations(writable) }),
		factories.createEditToolDefinition(cwd, { operations: editOperations(writable) }),
	];
	for (const tool of tools) {
		pi.registerTool(inTheCheckout(tool, cwd));
	}
	const shellFormOf = (command: string, log: string) => inTheSandbox(supervised(command, log, process.pid));
	const jobs = openJobs({ shellFormOf, cwd, environment, logs: plan.temp });
	pi.registerTool(jobTool(jobs, shellLimits.mostTimeoutSeconds));
	pi.on("session_shutdown", jobs.askAllToEnd);
}

async function registerLocalTools(
	pi: PiOfTheSandbox,
	options: RunOptions,
	hidden: readonly string[],
	code: string,
	record: ReturnType<typeof openRunRecord>,
): Promise<string[]> {
	const added: string[] = [];
	if (options.attended) {
		return added;
	}
	if (options.role === "builder" && options.sandbox?.builderRepository) {
		const chat = await localChatFor(hidden, options.sandbox.builderRepository);
		if (chat) {
			const tool = localChatTool(chat);
			pi.registerTool(tool);
			added.push(tool.name);
		} else {
			record.log("Local chat disabled: no valid grant for this repository.");
		}
	}
	if (options.sandbox?.scoutRepository) {
		const scout = await scoutSessionFor(
			hidden,
			options.sandbox.scoutRepository,
			options.role,
			options.sandbox.scoutIssue,
		);
		if (scout) {
			const { grant, session: trial } = scout;
			const { offer } = trial;
			try {
				record.replaceWhole(SCOUT_OFFER_FILE, offer);
			} catch {
				record.log("Could not record the local scout offer.");
			}
			if (offer === "direct") {
				return added;
			}
			const scoutGuard = guardOf([code], "the local_scout tool");
			const place = { code, guard: scoutGuard, record, trial };
			const { notice, shutdown, ...tool } = localScoutTool(grant, place);
			pi.registerTool(tool);
			added.push(tool.name);
			pi.on("before_agent_start", scoutAdviceOnce(trial));
			pi.on("tool_result", notice);
			pi.on("session_shutdown", shutdown);
		} else {
			record.log("Local scout disabled: paused or no valid grant for this repository and role.");
		}
	}
	return added;
}

export async function wireSandbox(
	pi: PiOfTheSandbox,
	options: RunOptions,
	world = THE_REAL_WORLD,
): Promise<string | undefined> {
	if (!options.sandbox || options.sandbox.name === NO_SANDBOX) {
		if (options.sandbox?.references || options.sandbox?.knowledge) {
			throw new Error("References need a sandbox.");
		}
		const factories = await world.load();
		if (options.sandbox?.skills) {
			logSkillCollisions(factories, openRunRecord(options.recordDir), options.workingFolder, options.sandbox.skills);
		}
		registerToolsOfTheEngineInTheCheckout(pi, factories, options.workingFolder, options.shellTimeouts);
		return;
	}
	const { name, hidden, references, knowledge } = options.sandbox;
	const program = PROGRAM_OF_EACH_SANDBOX[name];
	const hasProgram = world.hasProgram ?? existsSync;
	if (!pi.setActiveTools || !hasProgram(program)) {
		throw new Error(`The sandbox needs ${program} and setActiveTools of the engine, to turn off unguarded tools.`);
	}
	const snapshots = references ? await snapshotsOf(hidden, references) : undefined;
	const library = knowledge ? await knowledgeOf(hidden, knowledge) : undefined;
	const factories = await world.load();
	const record = openRunRecord(options.recordDir);
	const plan = sandboxPlanOf({
		checkout: options.workingFolder,
		record: options.recordDir,
		readOnly: options.sandbox.readOnly,
		writable: options.sandbox.writable,
		hidden,
		machServices: options.sandbox.machServices,
		localSockets: options.sandbox.localSockets,
		shared: options.sandbox.shared,
		environment: world.host,
		ownerHome: world.ownerHome,
	});
	const environment = commandEnvironment(plan, world.host, name, options.sandbox.commandVariables);
	const commit = options.sandbox.artifactCommit;
	if (commit && existsSync(artifactsOf(plan.folders.work, commit))) {
		environment.LIMEN_BASE_ARTIFACTS = artifactsOf(plan.folders.work, commit);
	}
	const inTheSandbox = commandFormOf(name, plan, record, world.linux ?? linuxSystemOf, environment);
	const shellLimits = { sandbox: name, ...(options.shellTimeouts ?? NO_SHELL_TIMEOUTS) };
	logSkillCollisions(factories, record, plan.code, options.sandbox.skills);
	const wiring = { factories, plan, environment, inTheSandbox, snapshots, shellLimits };
	registerGuardedTools(pi, wiring, options.sandbox.skills);
	const active = [...TOOLS_OF_A_RUN_IN_THE_SANDBOX];
	const research = webResearchTools(options);
	const meshy = await meshyTools(options, plan.code);
	for (const tool of [...research, ...meshy, ...(library ? knowledgeTools(library.libraries) : [])]) {
		pi.registerTool(tool);
		active.push(tool.name);
	}
	active.push(...(await registerLocalTools(pi, options, hidden, plan.code, record)));
	pi.on("session_start", () => pi.setActiveTools?.([...active]));
	const writable = [...plan.folders.writable, ...plan.folders.shared, ...plan.folders.writableOfTheMachine];
	record.log(`sandbox ${name}: commands write only in ${writable.join(", ")}`);
	return library?.initial;
}
