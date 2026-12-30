import { constants } from "node:fs";
import { isIPv4 } from "node:net";
import { isAbsolute, join } from "node:path";
import { localChatFileIn } from "./local-chat-grant.ts";
import { openWithNoLinkOn } from "./open-no-link.ts";
import { ROLES, type Role } from "./roles.ts";

export const MOST_SCOUT_MS = 10 * 60_000;
export const MOST_SCOUT_TOOL_CALLS = 250;

export type ReasoningEffort = "none" | "low" | "high" | "xhigh";

export type LocalScoutGrant = {
	readonly address: string;
	readonly serverName: string;
	readonly model: string;
	readonly key: string;
	readonly roles: readonly Role[];
	readonly reasoningEffort: ReasoningEffort;
	readonly maxCalls: number;
	readonly maxParallel: number;
	readonly maxToolCalls: number;
	readonly timeoutMs: number;
	readonly sharedConcurrency: number;
};

export const localScoutFileIn = (config: string) => join(config, "local-scout.json");
export const scoutTrialFileIn = (config: string) => join(config, "scout-experiment.json");
export const scoutControlFileIn = (config: string) => join(config, "scout-control.json");
export const scoutSearchFileIn = (config: string) => join(config, "scout-ripgrep.json");
export const grantFilesIn = (config: string) => [
	localChatFileIn(config),
	localScoutFileIn(config),
	scoutTrialFileIn(config),
	scoutControlFileIn(config),
	scoutSearchFileIn(config),
];
const OPEN = openWithNoLinkOn(process.platform);
const MOST_BYTES = 8192;
const REPOSITORY = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const MODEL = /^(?:[a-z0-9][a-z0-9._-]{0,62}\/)?[a-z0-9][a-z0-9._:-]{0,95}$/i;
const BEARER = /^[a-z0-9._~+/-]{16,512}={0,2}$/i;
const TAILNET_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9-]{1,63}\.ts\.net$/;
const EFFORTS: readonly ReasoningEffort[] = ["none", "low", "high", "xhigh"];
const ALLOWED_KEYS = new Set([
	"repositories",
	"address",
	"serverName",
	"model",
	"key",
	"roles",
	"reasoningEffort",
	"maxCalls",
	"maxParallel",
	"maxToolCalls",
	"timeoutMs",
	"sharedConcurrency",
]);

function tailnetServer(address: string, serverName: string): boolean {
	const second = Number(address.split(".")[1]);
	return (
		isIPv4(address) && address.startsWith("100.") && second >= 64 && second <= 127 && TAILNET_NAME.test(serverName)
	);
}

function boundedInt(value: unknown, fallback: number, min: number, max: number): number | undefined {
	if (value === undefined) {
		return fallback;
	}
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		return undefined;
	}
	return value;
}

function allowedRepositories(value: unknown): readonly string[] | undefined {
	if (!Array.isArray(value) || value.length === 0 || value.length > 64) {
		return undefined;
	}
	return value.every((item) => typeof item === "string" && REPOSITORY.test(item)) ? value : undefined;
}

function allowedRoles(value: unknown): readonly Role[] | undefined {
	if (!Array.isArray(value) || value.length === 0) {
		return undefined;
	}
	const roles = ROLES.filter((role) => value.includes(role));
	return roles.length === value.length ? roles : undefined;
}

function effortOf(value: unknown): ReasoningEffort | undefined {
	if (value === undefined) {
		return "high";
	}
	return EFFORTS.find((effort) => effort === value);
}

function grantLimits(fields: Record<string, unknown>) {
	const maxCalls = boundedInt(fields.maxCalls, 6, 1, 12);
	const maxParallel = boundedInt(fields.maxParallel, 3, 1, 3);
	const maxToolCalls = boundedInt(fields.maxToolCalls, MOST_SCOUT_TOOL_CALLS, 1, MOST_SCOUT_TOOL_CALLS);
	const timeoutMs = boundedInt(fields.timeoutMs, MOST_SCOUT_MS, 5000, MOST_SCOUT_MS);
	const sharedConcurrency = boundedInt(fields.sharedConcurrency, 6, 1, 32);
	if (
		maxCalls === undefined ||
		maxParallel === undefined ||
		maxToolCalls === undefined ||
		timeoutMs === undefined ||
		sharedConcurrency === undefined
	) {
		return undefined;
	}
	return { maxCalls, maxParallel, maxToolCalls, timeoutMs, sharedConcurrency };
}

function grantFor(value: unknown, repository: string, role: Role): LocalScoutGrant | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return undefined;
	}
	const fields: Record<string, unknown> = { ...value };
	if (!Object.keys(fields).every((key) => ALLOWED_KEYS.has(key))) {
		return undefined;
	}
	const repos = allowedRepositories(fields.repositories);
	const roles = allowedRoles(fields.roles);
	const reasoningEffort = effortOf(fields.reasoningEffort);
	const limits = grantLimits(fields);
	const { address, serverName, model, key } = fields;
	if (!repos || !roles || !reasoningEffort || !limits) {
		return undefined;
	}
	if (!repos.some((item) => item.toLowerCase() === repository.toLowerCase()) || !roles.includes(role)) {
		return undefined;
	}
	if (typeof address !== "string" || typeof serverName !== "string" || !tailnetServer(address, serverName)) {
		return undefined;
	}
	if (typeof key !== "string" || !BEARER.test(key) || typeof model !== "string" || !MODEL.test(model)) {
		return undefined;
	}
	if (model.includes(key)) {
		return undefined;
	}
	return { address, serverName, model, key, roles, reasoningEffort, ...limits };
}

export async function privateScoutSettings(path: string): Promise<unknown> {
	const file = await OPEN(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const before = await file.stat();
		const privateFile = before.uid === process.geteuid?.() && [0o400, 0o600].includes(before.mode & 0o7777);
		if (!privateFile || !before.isFile() || before.nlink !== 1 || before.size > MOST_BYTES) {
			return undefined;
		}
		const bytes = Buffer.alloc(MOST_BYTES + 1);
		const { bytesRead } = await file.read(bytes);
		const after = await file.stat();
		if (bytesRead !== before.size || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) {
			return undefined;
		}
		return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, bytesRead)));
	} finally {
		await file.close();
	}
}

export async function localScoutFor(
	hidden: readonly string[],
	repository: string,
	role: Role,
): Promise<LocalScoutGrant | undefined> {
	const [config] = hidden;
	if (!config || !isAbsolute(config)) {
		return undefined;
	}
	try {
		return grantFor(await privateScoutSettings(localScoutFileIn(config)), repository, role);
	} catch {
		return undefined;
	}
}
