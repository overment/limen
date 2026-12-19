import { closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { COMMAND_NAME } from "../host/command-name.ts";
import { type Exec, firstLineOf, isATimeOut } from "../host/exec.ts";
import { shownPath } from "./doctor-facts.ts";

export type ServiceFacts = {
	readonly platform: string;
	readonly home: string;
	readonly uid: number;
	readonly program: (binary: string) => Exec;
};
type CommandOfTheService = { readonly binary: string; readonly argv: readonly string[] };
export type ServiceOfTheWatch = {
	readonly inWords: string;
	readonly stop: CommandOfTheService;
	readonly start: CommandOfTheService;
};
type NoService = { readonly problem: string; readonly fix: string };

export const LABEL_OF_THE_LAUNCH_AGENT = "limen.watch";
export const UNIT_OF_SYSTEMD = "limen-watch.service";
const MOST_MS_OF_A_COMMAND_OF_THE_SERVICE = 120_000;
const WHERE_THE_SERVICE_IS = 'README.md, section "Install and setup", step 5';

const launchAgentFileIn = (home: string) => join(home, "Library", "LaunchAgents", `${LABEL_OF_THE_LAUNCH_AGENT}.plist`);
const unitFileIn = (home: string) => join(home, ".config", "systemd", "user", UNIT_OF_SYSTEMD);

function launchAgentOf({ home, uid }: ServiceFacts): ServiceOfTheWatch {
	const domain = `gui/${uid}`;
	return {
		inWords: `the launch agent ${LABEL_OF_THE_LAUNCH_AGENT}`,
		stop: { binary: "launchctl", argv: ["bootout", `${domain}/${LABEL_OF_THE_LAUNCH_AGENT}`] },
		start: { binary: "launchctl", argv: ["bootstrap", domain, launchAgentFileIn(home)] },
	};
}

const unitOfSystemd = (): ServiceOfTheWatch => ({
	inWords: `the user unit ${UNIT_OF_SYSTEMD}`,
	stop: { binary: "systemctl", argv: ["--user", "stop", UNIT_OF_SYSTEMD] },
	start: { binary: "systemctl", argv: ["--user", "start", UNIT_OF_SYSTEMD] },
});

function noServiceFile(file: string, home: string): NoService {
	return {
		problem: `This machine has no service at login for the watch: ${shownPath(file, home)} is not there. ${COMMAND_NAME} update --yes stops and starts the watch through that service.`,
		fix: `Install the service: ${WHERE_THE_SERVICE_IS}.`,
	};
}

export function serviceOfTheWatch(facts: ServiceFacts): ServiceOfTheWatch | NoService {
	if (facts.platform === "darwin") {
		const file = launchAgentFileIn(facts.home);
		return existsSync(file) ? launchAgentOf(facts) : noServiceFile(file, facts.home);
	}
	if (facts.platform === "linux") {
		const file = unitFileIn(facts.home);
		return existsSync(file) ? unitOfSystemd() : noServiceFile(file, facts.home);
	}
	return {
		problem: `${COMMAND_NAME} update --yes knows the service at login of macOS and of Linux, and this platform is ${facts.platform}.`,
		fix: `Update this copy on a Mac or a Linux machine.`,
	};
}

const shownCommand = ({ binary, argv }: CommandOfTheService) => [binary, ...argv].join(" ");

export function whyTheCommandFailed(facts: ServiceFacts, command: CommandOfTheService): string | undefined {
	try {
		const answer = facts.program(command.binary)({
			argv: command.argv,
			timeoutMs: MOST_MS_OF_A_COMMAND_OF_THE_SERVICE,
		});
		if (answer.status === 0) {
			return undefined;
		}
		const reason = firstLineOf(answer.stderr || answer.stdout);
		return `${shownCommand(command)} ended with exit code ${answer.status}: ${reason}`;
	} catch (error) {
		if (isATimeOut(error) && error instanceof Error) {
			return error.message;
		}
		throw error;
	}
}

const MOST_BYTES_READ_OF_THE_LOG = 16 * 1024;
const MOST_LINES_SHOWN_OF_THE_LOG = 20;

export function endOfTheLog(file: string): readonly string[] | undefined {
	try {
		const log = openSync(file, "r");
		try {
			const { size } = fstatSync(log);
			const end = Buffer.alloc(Math.min(size, MOST_BYTES_READ_OF_THE_LOG));
			readSync(log, end, 0, end.length, size - end.length);
			return end.toString("utf8").split("\n").filter(Boolean).slice(-MOST_LINES_SHOWN_OF_THE_LOG);
		} finally {
			closeSync(log);
		}
	} catch {
		return undefined;
	}
}
