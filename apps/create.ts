import { parseArgs } from "node:util";
import { COMMAND_NAME } from "../host/command-name.ts";
import { messageOf } from "../host/error-facts.ts";
import type { StoredApp } from "./config.ts";
import type { SecretStore } from "./file-store.ts";
import { DEFAULT_TIME_LIMIT_MS, type FlowOptions, startAppFlow } from "./flow.ts";
import { LOOPBACK } from "./loopback.ts";
import { appName, type FlowPlace, GITHUB, installLinkOf } from "./manifest.ts";

const CREATE_SYNTAX = `${COMMAND_NAME} apps create --owner <login> [--organization <name>] [--port <n>]`;
export const WHERE_THE_NEW_APPS_INSTALL =
	"Apps made with --owner alone install only on that personal account. Repositories of an organization need --organization <name>.";
export const USAGE = `Usage: ${CREATE_SYNTAX}\n${WHERE_THE_NEW_APPS_INSTALL}`;
const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const HIGHEST_PORT = 65535;
const MILLISECONDS_IN_A_MINUTE = 60_000;

type CreateArguments = { readonly owner: string; readonly organization?: string; readonly port: number };
type CreateChoices = Omit<FlowOptions, "onStored" | "onRefused"> & { readonly ssh?: boolean };
export type CreateParts = {
	readonly ssh: boolean;
	readonly print: (line: string) => void;
	readonly printError: (line: string) => void;
	readonly store: () => SecretStore;
	readonly appsFile: string;
	readonly place?: Partial<Omit<FlowPlace, "owner" | "organization">>;
	readonly timeLimitMs?: number;
};

const EXIT_WHEN_THE_APPS_ARGUMENTS_ARE_WRONG = 2;
const EXIT_WHEN_THE_FLOW_FAILS = 1;

export function parseCreateArguments(argv: readonly string[]): CreateArguments {
	const { values, positionals } = parseArgs({
		args: [...argv],
		options: { owner: { type: "string" }, organization: { type: "string" }, port: { type: "string" } },
		allowPositionals: true,
	});
	const { owner, organization, port = "0" } = values;
	const portNumber = Number(port);
	if (positionals.length > 0 || owner === undefined || !GITHUB_LOGIN.test(owner)) {
		throw new Error("The owner must be a GitHub login.");
	}
	if (organization !== undefined && !GITHUB_LOGIN.test(organization)) {
		throw new Error("The organization must be a GitHub login.");
	}
	if (!/^\d+$/.test(port) || portNumber > HIGHEST_PORT) {
		throw new Error(`The port must be a whole number from 0 to ${HIGHEST_PORT}.`);
	}
	return { owner, port: portNumber, ...(organization === undefined ? {} : { organization }) };
}

const storedLine = (app: StoredApp, installLink: string) =>
	`Stored ${app.name}: App id ${app.id}. Install it: ${installLink}`;

const ownerOfTheNewApps = ({ owner, organization }: CreateChoices) =>
	organization ? `the organization ${organization}` : `the personal account ${owner}`;

const ownerLine = (choices: CreateChoices) =>
	`The new Apps are private and belong to ${ownerOfTheNewApps(choices)}. ${WHERE_THE_NEW_APPS_INSTALL}`;

const tunnelLine = (port: number) =>
	`This is an SSH session, so the links need a tunnel to this machine. On the machine of your browser, run first: ssh -L ${port}:${LOOPBACK}:${port} <host>`;

export async function createApps(choices: CreateChoices, print: (line: string) => void): Promise<readonly StoredApp[]> {
	const flow = await startAppFlow({
		...choices,
		onStored: (app, installLink) => print(storedLine(app, installLink)),
		onRefused: (reason) => print(`Refused: ${reason}`),
	});
	const where = choices.organization ? `the organization ${choices.organization}` : `the account ${choices.owner}`;
	const minutes = Math.round((choices.timeLimitMs ?? DEFAULT_TIME_LIMIT_MS) / MILLISECONDS_IN_A_MINUTE);
	print(
		`Limen creates two GitHub Apps on ${where}: ${appName("builder", choices.owner)} and ${appName("reviewer", choices.owner)}.`,
	);
	print(ownerLine(choices));
	print("This command opens no browser. Do these steps in your own browser:");
	flow.waiting.forEach((role, index) => {
		print(`${index + 1}. Open ${flow.links[role]} and press the button. On GitHub, press "Create GitHub App".`);
	});
	print(`${flow.waiting.length + 1}. Install each App on the repositories of Limen, from the link on its last page.`);
	const aLoopbackLinkIsShown = flow.waiting.length > 0;
	if (choices.ssh && aLoopbackLinkIsShown) {
		print(tunnelLine(flow.port));
	}
	print(`The command waits ${minutes} minutes at most.`);
	const stored = await flow.finished;
	print("Done. The Apps of Limen:");
	for (const app of stored) {
		print(`${app.name}: App id ${app.id}, install: ${installLinkOf(choices.github ?? GITHUB, app.slug)}`);
	}
	return stored;
}

export async function mainOfCreate(argv: readonly string[], parts: CreateParts): Promise<number> {
	let parsed: CreateArguments;
	try {
		parsed = parseCreateArguments(argv);
	} catch (error) {
		parts.printError(`${COMMAND_NAME}: ${messageOf(error)}\n${USAGE}`);
		return EXIT_WHEN_THE_APPS_ARGUMENTS_ARE_WRONG;
	}
	try {
		const timeLimit = parts.timeLimitMs === undefined ? {} : { timeLimitMs: parts.timeLimitMs };
		const place = { appsFile: parts.appsFile, ssh: parts.ssh, ...parts.place };
		const choices = { ...place, ...timeLimit, ...parsed, store: parts.store() };
		await createApps(choices, parts.print);
		return 0;
	} catch (error) {
		parts.printError(`${COMMAND_NAME}: ${messageOf(error)}`);
		return EXIT_WHEN_THE_FLOW_FAILS;
	}
}
