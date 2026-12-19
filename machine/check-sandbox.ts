import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { openRunRecord } from "../extension/record.ts";
import { commandFormOf, PROGRAM_OF_EACH_SANDBOX } from "../extension/sandbox.ts";
import { linuxSystemOf } from "../extension/sandbox-bwrap.ts";
import {
	commandEnvironment,
	refusedWritableFolderOf,
	SHELL_IN_THE_SANDBOX,
	sandboxPlanOf,
	shellQuoted,
} from "../extension/sandbox-plan.ts";
import { NO_SANDBOX, type SandboxOfACommand } from "../extension/sandbox-settings.ts";
import { type Answer, type Exec, firstLineOf, STATUS_WHEN_THE_PROCESS_DID_NOT_RUN } from "../host/exec.ts";
import type { SandboxChoice } from "../host/sandbox-choice.ts";
import type { Check, CheckResult } from "./check.ts";
import { shownPath } from "./doctor-facts.ts";
import { HOW_TO_WRITE_THE_CONFIGURATION } from "./reading.ts";

const PROGRAM_THAT_DOES_NOTHING = "/usr/bin/true";
const OR_NONE = 'or set "sandbox": "none" in the configuration to run without a sandbox.';
export const PROFILE_OF_THE_PROBE = "(version 1)\n(allow default)\n";
const PROFILE_FILE_OF_THE_PROBE = "probe.sb";
const BWRAP_PROBE = ["--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--proc", "/proc"] as const;
const INSTALL_BUBBLEWRAP = `Install bubblewrap: sudo apt install bubblewrap (Debian, Ubuntu) or sudo dnf install bubblewrap (Fedora), ${OR_NONE}`;
const LET_BUBBLEWRAP_MAKE_A_NAMESPACE = `The kernel refuses a user namespace to bwrap. On Ubuntu 23.10 and later: sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0, and the same line in a file of /etc/sysctl.d/ to keep it after a restart; on Debian before 11: sudo sysctl -w kernel.unprivileged_userns_clone=1; ${OR_NONE}`;

function fixOf(name: SandboxOfACommand, status: number): string {
	if (name === "sandbox-exec") {
		return `Run it to see the whole error, ${OR_NONE}`;
	}
	return status === STATUS_WHEN_THE_PROCESS_DID_NOT_RUN ? INSTALL_BUBBLEWRAP : LET_BUBBLEWRAP_MAKE_A_NAMESPACE;
}

function probeWithAProfileFile(sandboxExec: Exec): Answer {
	const folder = mkdtempSync(join(tmpdir(), "limen-sandbox-probe-"));
	try {
		const profile = join(folder, PROFILE_FILE_OF_THE_PROBE);
		writeFileSync(profile, PROFILE_OF_THE_PROBE);
		return sandboxExec({ argv: ["-f", profile, PROGRAM_THAT_DOES_NOTHING] });
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

function machServicesSentenceOf(choice: SandboxChoice): string {
	const count = choice.machServices.length;
	if (choice.name !== "sandbox-exec") {
		return "";
	}
	if (count === 0) {
		return " The configuration adds no Mach service to those of every run.";
	}
	const services = count === 1 ? "1 Mach service" : `${count} Mach services`;
	return ` The configuration adds ${services} to those of every run: ${choice.machServices.join(", ")}.`;
}

function localSocketsSentenceOf(choice: SandboxChoice): string {
	const count = choice.localSockets.length;
	if (choice.name !== "sandbox-exec") {
		return "";
	}
	if (count === 0) {
		return " It adds no Unix socket.";
	}
	const sockets = count === 1 ? "1 Unix socket" : `${count} Unix sockets`;
	return ` It adds ${sockets}: ${choice.localSockets.join(", ")}.`;
}

function commandVariablesSentenceOf(choice: SandboxChoice): string {
	const names = Object.keys(choice.commandVariables);
	const subject = choice.name === "sandbox-exec" ? "It" : "The configuration";
	if (names.length === 0) {
		return ` ${subject} adds no variable to the environment of a command.`;
	}
	const variables = names.length === 1 ? "1 variable" : `${names.length} variables`;
	return ` ${subject} adds ${variables} to the environment of each command: ${names.join(", ")}.`;
}

const bwrapProbe = (bwrap: Exec): Answer => bwrap({ argv: [...BWRAP_PROBE, PROGRAM_THAT_DOES_NOTHING] });

type SandboxFacts = {
	readonly choice: SandboxChoice;
	readonly program: (binary: string) => Exec;
	readonly environment: Readonly<Record<string, string | undefined>>;
};

function sandboxResult({ choice, program, environment }: SandboxFacts): CheckResult {
	const { name } = choice;
	if (name === NO_SANDBOX) {
		return { status: "pass", detail: `none. ${choice.why} A run works on the host, with your account.` };
	}
	const binary = PROGRAM_OF_EACH_SANDBOX[name];
	const answer = name === "sandbox-exec" ? probeWithAProfileFile(program(binary)) : bwrapProbe(program(binary));
	if (answer.status !== 0) {
		return {
			status: "fail",
			detail: `${binary} did not run a command: ${firstLineOf(answer.stderr || answer.stdout)}`,
			fix: fixOf(name, answer.status),
		};
	}
	const refused = refusedWritableFolderOf({ ...choice, environment });
	if (refused !== undefined) {
		return { status: "fail", detail: refused.problem, fix: refused.fix };
	}
	const added = `${machServicesSentenceOf(choice)}${localSocketsSentenceOf(choice)}${commandVariablesSentenceOf(choice)}`;
	return { status: "pass", detail: `${name} runs.${added}` };
}

export const sandboxCheck = (facts: SandboxFacts): Check => ({
	id: "sandbox",
	title: "Sandbox",
	required: facts.choice.name !== NO_SANDBOX,
	run: () => sandboxResult(facts),
});

type ProbeFacts = SandboxFacts & { readonly home: string };
type ProbeRun = { readonly parent: string; readonly prefix: string; readonly command: (work: string) => string };

const PROGRAM_WITH_ONLY_THE_GIVEN_VARIABLES = "/usr/bin/env";
export const COMMAND_OF_THE_CHECK = "node --version";
const LONGEST_START_OF_NODE_MS = 60_000;

function commandInAProbeRun(facts: ProbeFacts, name: SandboxOfACommand, probe: ProbeRun): Answer {
	const base = mkdtempSync(join(probe.parent, probe.prefix));
	try {
		const record = join(base, "record");
		mkdirSync(record);
		mkdirSync(join(base, "work", "code"), { recursive: true });
		const { readOnly, writable, hidden, machServices, localSockets } = facts.choice;
		const folders = { readOnly, writable, hidden, machServices, localSockets };
		const input = { checkout: join(base, "work", "code"), record, ...folders };
		const plan = sandboxPlanOf({ ...input, environment: facts.environment, ownerHome: facts.home });
		const environment = commandEnvironment(plan, facts.environment, name, facts.choice.commandVariables);
		const inTheSandbox = commandFormOf(name, plan, openRunRecord(record), linuxSystemOf, environment);
		const variables = Object.entries(environment).map(([variable, value]) => `${variable}=${value}`);
		const shell = [SHELL_IN_THE_SANDBOX, "-c", inTheSandbox(probe.command(dirname(plan.code)))];
		return facts.program(PROGRAM_WITH_ONLY_THE_GIVEN_VARIABLES)({
			argv: ["-i", ...variables, ...shell],
			cwd: plan.code,
			timeoutMs: LONGEST_START_OF_NODE_MS,
		});
	} finally {
		rmSync(base, { recursive: true, force: true });
	}
}

type NodeInsideFacts = ProbeFacts & { readonly nodePath: string };

const FOLDER_OF_THE_PROGRAMS_OF_AN_INSTALL = "bin";
const ADD_THE_FOLDER_OF_THE_NODE =
	'Add the folder of the Node to the field "readOnlyFolders" of the configuration file.';

const realOf = (path: string) => (existsSync(path) ? realpathSync(path) : path);

const isWithin = (folder: string, root: string) => !relative(root, folder).startsWith("..");

function folderOfTheNodeInstall(nodePath: string): string {
	const folder = dirname(realOf(nodePath));
	return basename(folder) === FOLDER_OF_THE_PROGRAMS_OF_AN_INSTALL ? dirname(folder) : folder;
}

function fixOfANodeThatDoesNotRun({ nodePath, home, choice }: NodeInsideFacts): string {
	const install = folderOfTheNodeInstall(nodePath);
	const realHome = realOf(home);
	const isInsideTheHome = install !== realHome && isWithin(install, realHome);
	const isReadAlready = choice.readOnly.some((folder) => isWithin(install, realOf(folder)));
	if (!isInsideTheHome || isReadAlready) {
		return ADD_THE_FOLDER_OF_THE_NODE;
	}
	return `Add "${install}" to the field "readOnlyFolders" of the configuration file: it is the folder of the Node that runs this command, and it is inside your home folder, which no command of a run reads.`;
}

function nodeInsideResult(facts: NodeInsideFacts): CheckResult {
	const { name } = facts.choice;
	if (name === NO_SANDBOX) {
		return { status: "skipped", detail: "No sandbox: a command of a run uses the node of the host." };
	}
	const probe = { parent: tmpdir(), prefix: "limen-node-inside-", command: () => COMMAND_OF_THE_CHECK };
	const answer = commandInAProbeRun(facts, name, probe);
	const version = answer.stdout.trim();
	if (answer.status !== 0 || !version.startsWith("v")) {
		const folders = facts.choice.readOnly.length > 0 ? facts.choice.readOnly.join(", ") : "none";
		return {
			status: "warning",
			detail: `node does not run inside the sandbox: ${firstLineOf(answer.stderr || answer.stdout)}. Read-only folders: ${folders}.`,
			fix: fixOfANodeThatDoesNotRun(facts),
		};
	}
	return { status: "pass", detail: `node ${version} runs inside the sandbox, as in a run.` };
}

export const nodeInsideCheck = (facts: NodeInsideFacts): Check => ({
	id: "node-inside",
	title: "Node inside",
	required: false,
	needs: "sandbox",
	run: () => nodeInsideResult(facts),
});

type RunsFolderFacts = ProbeFacts & { readonly runs: string };

const PREFIX_OF_A_PROBE_THAT_THE_LOOP_SKIPS = ".doctor-";
const MOVE_THE_RUNS = `Name a folder outside your home folder in the field "runsFolder" of the configuration file; ${HOW_TO_WRITE_THE_CONFIGURATION}.`;

const isInsideTheHome = (folder: string, home: string) =>
	isWithin(folder, home) || isWithin(realOf(folder), realOf(home));

function eachFolderAbove(folder: string): string[] {
	const parent = dirname(folder);
	return parent === folder ? [] : [...eachFolderAbove(parent), parent];
}

const listEachFolderAbove = (work: string) =>
	eachFolderAbove(work)
		.map((folder) => `ls -a ${shellQuoted(folder)} > /dev/null || { echo ${shellQuoted(folder)}; exit 1; }`)
		.join("; ");

function runsFolderResult(facts: RunsFolderFacts): CheckResult {
	const { name } = facts.choice;
	const where = shownPath(facts.runs, facts.home);
	if (name === NO_SANDBOX) {
		return { status: "skipped", detail: "No sandbox: a command of a run can open each folder above its run." };
	}
	if (isInsideTheHome(facts.runs, facts.home)) {
		const why = "the sandbox lets no command list your home folder";
		const detail = `${where} is inside your home folder, so a program in a run that opens each folder above its run fails: ${why}.`;
		return { status: "warning", detail, fix: MOVE_THE_RUNS };
	}
	if (!existsSync(facts.runs)) {
		return { status: "skipped", detail: `${where} does not exist yet; the first run makes it.` };
	}
	const probe = { parent: facts.runs, prefix: PREFIX_OF_A_PROBE_THAT_THE_LOOP_SKIPS, command: listEachFolderAbove };
	const answer = commandInAProbeRun(facts, name, probe);
	if (answer.status !== 0) {
		const folder = firstLineOf(answer.stdout || answer.stderr);
		return { status: "warning", detail: `a command in a run in ${where} cannot list ${folder}.`, fix: MOVE_THE_RUNS };
	}
	return { status: "pass", detail: `${where}: a command in a run lists each folder from / to its run.` };
}

export const runsFolderCheck = (facts: RunsFolderFacts): Check => ({
	id: "runs-folder",
	title: "Runs folder",
	required: false,
	needs: "sandbox",
	run: () => runsFolderResult(facts),
});
