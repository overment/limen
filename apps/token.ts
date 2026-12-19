import { createPrivateKey, createSign, type KeyObject } from "node:crypto";
import { COMMAND_NAME } from "../host/command-name.ts";
import { messageOf } from "../host/error-facts.ts";
import { askGitHub, GITHUB_API, isRecord, refusal } from "./api.ts";
import { readStoredApps, type StoredApp } from "./config.ts";
import type { SecretStore } from "./file-store.ts";
import type { AppRole } from "./manifest.ts";

const ISSUED_IN_THE_PAST_FOR_CLOCK_DRIFT_SECONDS = 60;
export const LONGEST_LIFE_THAT_GITHUB_ACCEPTS_SECONDS = 600;
const EXPIRES_AFTER_NOW_SECONDS = LONGEST_LIFE_THAT_GITHUB_ACCEPTS_SECONDS - ISSUED_IN_THE_PAST_FOR_CLOCK_DRIFT_SECONDS;
const MILLISECONDS_IN_A_SECOND = 1000;

export type AppJwtClaims = { readonly iat: number; readonly exp: number; readonly iss: number | string };

function appJwtClaims(appId: number | string, now: number): AppJwtClaims {
	const seconds = Math.floor(now / MILLISECONDS_IN_A_SECOND);
	return {
		iat: seconds - ISSUED_IN_THE_PAST_FOR_CLOCK_DRIFT_SECONDS,
		exp: seconds + EXPIRES_AFTER_NOW_SECONDS,
		iss: appId,
	};
}

function privateKeyOf(appId: number | string, privateKeyPem: string): KeyObject {
	try {
		return createPrivateKey(privateKeyPem);
	} catch {
		throw new Error(`The private key of the App ${String(appId)} does not read as a private key.`);
	}
}

const base64url = (data: string | Buffer) => Buffer.from(data).toString("base64url");

export function appJwt(appId: number | string, privateKeyPem: string, now: number = Date.now()): string {
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const claims = base64url(JSON.stringify(appJwtClaims(appId, now)));
	const signedPart = `${header}.${claims}`;
	const signature = createSign("RSA-SHA256").update(signedPart).sign(privateKeyOf(appId, privateKeyPem));
	return `${signedPart}.${base64url(signature)}`;
}

const INSTALLATIONS_ON_ONE_PAGE = 100;
const MOST_PAGES_OF_INSTALLATIONS = 100;
const MOST_REPOSITORIES_OF_ONE_TOKEN = 500;
const REPOSITORY_NAME = /^[A-Za-z0-9._-]+$/;

type InstallationTokenRequest = {
	readonly appId: number;
	readonly privateKeyPem: string;
	readonly owner: string;
	readonly repositories: readonly string[];
	readonly api?: string;
	readonly now?: number;
	readonly answersWithinMs?: number;
};

type InstallationToken = { readonly token: string; readonly expiresAt: string };

function checkRepositories(repositories: readonly string[]): void {
	if (repositories.length === 0 || repositories.length > MOST_REPOSITORIES_OF_ONE_TOKEN) {
		throw new Error(`A token names from 1 to ${MOST_REPOSITORIES_OF_ONE_TOKEN} repositories.`);
	}
	const wrong = repositories.filter((name) => !REPOSITORY_NAME.test(name));
	if (wrong.length > 0) {
		throw new Error(`A repository is named without its owner: ${wrong.join(", ")} is not such a name.`);
	}
}

const loginOf = (installation: Record<string, unknown>) =>
	isRecord(installation.account) && typeof installation.account.login === "string" ? installation.account.login : "";

type AskAsTheApp = { readonly api: string; readonly jwt: string; readonly answersWithinMs: number | undefined };

async function installationIdFor({ api, jwt, answersWithinMs }: AskAsTheApp, owner: string): Promise<number> {
	const what = "the list of installations of the App";
	for (let page = 1; page <= MOST_PAGES_OF_INSTALLATIONS; page += 1) {
		const url = `${api}/app/installations?per_page=${INSTALLATIONS_ON_ONE_PAGE}&page=${page}`;
		const answer = await askGitHub(url, { what, bearer: jwt, answersWithinMs });
		if (answer.status !== 200 || !Array.isArray(answer.body)) {
			throw refusal(what, answer);
		}
		const installations = answer.body.filter(isRecord);
		const found = installations.find((each) => loginOf(each).toLowerCase() === owner.toLowerCase());
		if (found && typeof found.id === "number") {
			return found.id;
		}
		if (answer.body.length < INSTALLATIONS_ON_ONE_PAGE) {
			break;
		}
	}
	throw new Error(`The App is not installed on ${owner}. Install it there first.`);
}

export async function installationToken(request: InstallationTokenRequest): Promise<InstallationToken> {
	checkRepositories(request.repositories);
	const api = request.api ?? GITHUB_API;
	const jwt = appJwt(request.appId, request.privateKeyPem, request.now ?? Date.now());
	const { answersWithinMs } = request;
	const installationId = await installationIdFor({ api, jwt, answersWithinMs }, request.owner);
	const what = `the request for an installation token on ${request.owner}`;
	const answer = await askGitHub(`${api}/app/installations/${installationId}/access_tokens`, {
		what,
		bearer: jwt,
		method: "POST",
		json: { repositories: request.repositories },
		answersWithinMs,
	});
	const body = isRecord(answer.body) ? answer.body : {};
	if (answer.status !== 201 || typeof body.token !== "string" || typeof body.expires_at !== "string") {
		throw refusal(what, answer);
	}
	return { token: body.token, expiresAt: body.expires_at };
}

export type RunTokenRequest = Omit<InstallationTokenRequest, "appId" | "privateKeyPem"> & {
	readonly role: AppRole;
	readonly appsFile: string;
	readonly store: SecretStore;
};

function privateKeyInTheStore(store: SecretStore, role: AppRole, name: string): string {
	try {
		return store.get(name);
	} catch (error) {
		throw new Error(`The private key of the ${role} App ${name} is not in the store: ${messageOf(error)}`);
	}
}

export async function tokenForStoredApp(
	app: StoredApp,
	{ store, ...forGitHub }: Omit<RunTokenRequest, "role" | "appsFile">,
): Promise<InstallationToken> {
	const privateKeyPem = privateKeyInTheStore(store, app.role, app.name);
	return await installationToken({ ...forGitHub, appId: app.id, privateKeyPem });
}

export async function tokenForRun(request: RunTokenRequest): Promise<InstallationToken> {
	const { role, appsFile, ...forApp } = request;
	const app = readStoredApps(appsFile)[role];
	if (!app) {
		throw new Error(
			`The ${role} App is not stored yet: ${appsFile} does not name it. Create it with ${COMMAND_NAME} apps create.`,
		);
	}
	return await tokenForStoredApp(app, forApp);
}

type BotUser = { readonly login: string; readonly id: number };

export const botLoginOf = (slug: string) => `${slug}[bot]`;
export const noReplyEmailOf = (bot: BotUser) => `${bot.id}+${bot.login}@users.noreply.github.com`;

export async function botUserOf(api: string, slug: string, token: string): Promise<BotUser> {
	const login = botLoginOf(slug);
	const what = `the lookup of the user ${login}`;
	const answer = await askGitHub(`${api}/users/${encodeURIComponent(login)}`, { what, bearer: token });
	const body = isRecord(answer.body) ? answer.body : {};
	const sameLogin = typeof body.login === "string" && body.login.toLowerCase() === login.toLowerCase();
	if (answer.status !== 200 || typeof body.id !== "number" || !sameLogin) {
		throw refusal(what, answer);
	}
	return { login, id: body.id };
}
