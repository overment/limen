import { readStoredApps, type StoredApp } from "../apps/config.ts";
import type { SecretStore } from "../apps/file-store.ts";
import type { AppRole } from "../apps/manifest.ts";
import { appJwt, botLoginOf, tokenForRun } from "../apps/token.ts";
import { messageOf } from "../host/error-facts.ts";
import { type Exec, firstLineOf, isATimeOut, STATUS_WHEN_THE_PROCESS_DID_NOT_RUN } from "../host/exec.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { type DoctorFacts, shownPath } from "./doctor-facts.ts";
import type { Reading } from "./reading.ts";

export type LoginRead =
	| { readonly login: string; readonly version: string }
	| { readonly problem: string; readonly installed: boolean; readonly tokenGiven: boolean };

export const VERSION_IN_AN_ANSWER = /\b\d+\.\d+\.\d+\S*/;

export function readOwnerToken(
	environment: Readonly<Record<string, string | undefined>>,
	gh: Exec,
): { readonly token: string } | string {
	const fromTheEnvironment = environment.GH_TOKEN || environment.GITHUB_TOKEN;
	if (fromTheEnvironment) {
		return { token: fromTheEnvironment };
	}
	const answer = gh({ argv: ["auth", "token"] });
	const token = answer.status === 0 ? answer.stdout.trim() : "";
	if (!token) {
		const reason = firstLineOf(answer.stderr);
		return `No GitHub token: gh auth token failed (exit ${answer.status}): ${reason}. Run gh auth login, or set GH_TOKEN.`;
	}
	return { token };
}

function loginOf(stdout: string): string | undefined {
	try {
		const user: unknown = JSON.parse(stdout);
		const login = typeof user === "object" && user !== null && "login" in user ? user.login : undefined;
		return typeof login === "string" && login !== "" ? login : undefined;
	} catch {
		return undefined;
	}
}

function loginThatGhGives(gh: Exec, environment: Readonly<Record<string, string | undefined>>): LoginRead {
	const version = gh({ argv: ["--version"] });
	if (version.status === STATUS_WHEN_THE_PROCESS_DID_NOT_RUN) {
		return { problem: "gh is not on PATH.", installed: false, tokenGiven: false };
	}
	const shown = VERSION_IN_AN_ANSWER.exec(version.stdout)?.[0] ?? "";
	const owner = readOwnerToken(environment, gh);
	if (typeof owner === "string") {
		return { problem: "gh has no login: gh auth token gives no token.", installed: true, tokenGiven: false };
	}
	const user = gh({ argv: ["api", "user"], environment: { GH_TOKEN: owner.token } });
	const login = user.status === 0 ? loginOf(user.stdout) : undefined;
	if (login === undefined) {
		return {
			problem: `gh api user failed: ${firstLineOf(user.stderr || user.stdout)}`,
			installed: true,
			tokenGiven: true,
		};
	}
	return { login, version: shown };
}

export function readLogin(gh: Exec, environment: Readonly<Record<string, string | undefined>>): LoginRead {
	try {
		return loginThatGhGives(gh, environment);
	} catch (error) {
		if (!isATimeOut(error)) {
			throw error;
		}
		return { problem: messageOf(error), installed: true, tokenGiven: false };
	}
}

export type AppAccess =
	| { readonly app: StoredApp; readonly jwt: string; readonly where: string }
	| { readonly app: StoredApp | undefined; readonly problem: string };

const STORE_WHEN_IT_HAS_NO_NAME = "the store of this machine";

function storedApp(facts: DoctorFacts, role: AppRole): StoredApp | string {
	try {
		const { appsFile } = limenPlacesOf(facts);
		const file = shownPath(appsFile, facts.home);
		return readStoredApps(appsFile)[role] ?? `${file} names no ${role} App.`;
	} catch (error) {
		return messageOf(error);
	}
}

function keyAndStore(facts: DoctorFacts, app: StoredApp): { key: string; where: string } | string {
	let store: SecretStore | undefined;
	try {
		store = facts.store();
		return { key: store.get(app.name), where: store.name };
	} catch (error) {
		return `Its private key is not in ${store?.name ?? STORE_WHEN_IT_HAS_NO_NAME}: ${messageOf(error)}`;
	}
}

function heldKey(facts: DoctorFacts, role: AppRole): { app: StoredApp; key: string; where: string } | AppAccess {
	const app = storedApp(facts, role);
	if (typeof app === "string") {
		return { app: undefined, problem: app };
	}
	const found = keyAndStore(facts, app);
	return typeof found === "string" ? { app, problem: found } : { app, ...found };
}

export function appAccessOf(facts: DoctorFacts, role: AppRole): AppAccess {
	const held = heldKey(facts, role);
	if (!("key" in held)) {
		return held;
	}
	const { app, key, where } = held;
	try {
		return { app, jwt: appJwt(app.id, key, Date.now()), where };
	} catch (error) {
		return { app, problem: messageOf(error) };
	}
}

export type ReadIdentity =
	| { readonly kind: "gh"; readonly name: string }
	| { readonly kind: "builder-app"; readonly name: string; readonly token: string }
	| { readonly kind: "none"; readonly problem: string; readonly builderToInstall?: StoredApp };

const LOGIN_OF_GH = "the login of gh";

export const ghIdentityOf = (read: LoginRead): ReadIdentity => ({
	kind: "gh",
	name: "login" in read ? read.login : LOGIN_OF_GH,
});

export function identityInWords(identity: ReadIdentity): string {
	if (identity.kind === "none") {
		return "no identity";
	}
	if (identity.kind === "builder-app") {
		return `${identity.name}, the builder App`;
	}
	return identity.name === LOGIN_OF_GH ? LOGIN_OF_GH : `${identity.name}, ${LOGIN_OF_GH}`;
}

export const withToken =
	(gh: Exec, token: string): Exec =>
	(call) =>
		gh({ ...call, environment: { ...call.environment, GH_TOKEN: token } });

async function builderTokenFor(facts: DoctorFacts, repository: string): Promise<{ token: string } | string> {
	const [owner = "", name = ""] = repository.split("/");
	try {
		const { appsFile } = limenPlacesOf(facts);
		const request = { role: "builder", owner, repositories: [name], appsFile, api: facts.api } as const;
		const { token } = await tokenForRun({ ...request, store: facts.store() });
		return { token };
	} catch (error) {
		return messageOf(error);
	}
}

export async function readIdentityOf(reading: Reading, repository: string): Promise<ReadIdentity> {
	const login = reading.login();
	const ghGivesAToken = "login" in login || login.tokenGiven;
	if (ghGivesAToken || !login.installed) {
		return ghIdentityOf(login);
	}
	const access = reading.app("builder");
	if (!("jwt" in access)) {
		return { kind: "none", problem: `${login.problem} No builder App gives a token: ${access.problem}` };
	}
	const { name, slug } = access.app;
	const minted = await builderTokenFor(reading.facts, repository);
	if (typeof minted === "string") {
		const problem = `${login.problem} The builder App ${name} gives no token: ${minted}`;
		return { kind: "none", problem, builderToInstall: access.app };
	}
	return { kind: "builder-app", name: botLoginOf(slug), token: minted.token };
}
