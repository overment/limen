import { createVerify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { isRecord } from "../apps/api.ts";
import { closeNow, listenOnLoopback } from "../apps/loopback.ts";
import type { AppJwtClaims } from "../apps/token.ts";
import { type TestKey, testKey } from "./apps-fakes.ts";

type FakeCreatedApp = {
	readonly id: number;
	readonly slug: string;
	readonly name: string;
	readonly key: TestKey;
	readonly manifest: Record<string, unknown>;
	readonly formPath: string;
	readonly state: string;
	readonly code: string;
};

type JwtCheck = { readonly appId: number; readonly publicKeyPem: string };
type IssuedToken = { readonly token: string; readonly expiresAt: string };

type FakeInstallation = {
	readonly appId: number;
	readonly id: number;
	readonly login: string;
	readonly type: "User" | "Organization";
	readonly repositories: readonly string[];
};

export type FakeGitHub = {
	readonly url: string;
	readonly requests: string[];
	readonly appInstallations: FakeInstallation[];
	readonly created: FakeCreatedApp[];
	readonly conversions: { readonly code: string; readonly authorization: string | undefined }[];
	readonly tokenRequests: { readonly installationId: number; readonly body: unknown }[];
	readonly installations: { readonly id: number; readonly login: string }[];
	conversionFails?: { readonly status: number; readonly body: unknown };
	nameChosenOnGitHub?: string;
	jwtCheck?: JwtCheck;
	jwtChecks?: readonly JwtCheck[];
	issueToken?: (appId: number, installationId: number) => IssuedToken | undefined;
	readonly users: Map<string, number>;
	close(): Promise<void>;
};

export function verifiedJwtClaims(jwt: string, publicKeyPem: string): AppJwtClaims | undefined {
	const [header = "", claims = "", signature = ""] = jwt.split(".");
	const decoded = (part: string): unknown => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
	const signedWell = createVerify("RSA-SHA256")
		.update(`${header}.${claims}`)
		.verify(publicKeyPem, Buffer.from(signature, "base64url"));
	const headerFields = decoded(header);
	const claimFields = decoded(claims);
	if (!signedWell || !isRecord(headerFields) || headerFields.alg !== "RS256" || !isRecord(claimFields)) {
		return undefined;
	}
	const { iat, exp, iss } = claimFields;
	const issuerIsAnId = typeof iss === "number" || typeof iss === "string";
	return typeof iat === "number" && typeof exp === "number" && issuerIsAnId ? { iat, exp, iss } : undefined;
}

const bodyOf = async (request: IncomingMessage) => {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString("utf8");
};

function json(response: ServerResponse, status: number, body: unknown): void {
	response.writeHead(status, { "content-type": "application/json" });
	response.end(JSON.stringify(body));
}

const FORM_PATH = /^(?:\/organizations\/[^/]+)?\/settings\/apps\/new$/;
const CONVERSION_PATH = /^\/app-manifests\/([^/]+)\/conversions$/;
const TOKEN_PATH = /^\/app\/installations\/(\d+)\/access_tokens$/;
const USER_PATH = /^\/users\/([^/]+)$/;
const INSTALLATION_ON_A_REPOSITORY = /^\/repos\/([^/]+)\/([^/]+)\/installation$/;
const INSTALLATION_ON_AN_ACCOUNT = /^\/users\/([^/]+)\/installation$/;

type FakeState = Omit<FakeGitHub, "url" | "close"> & {
	readonly converted: Set<string>;
	readonly keys: readonly [TestKey, TestKey];
};

async function createAnApp(fake: FakeState, request: IncomingMessage, response: ServerResponse, url: URL) {
	const parsed: unknown = JSON.parse(new URLSearchParams(await bodyOf(request)).get("manifest") ?? "{}");
	const manifest = isRecord(parsed) ? parsed : {};
	const name = fake.nameChosenOnGitHub ?? String(manifest.name);
	const id = 1000 + fake.created.length;
	const code = `code-${id}`;
	const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
	const state = url.searchParams.get("state") ?? "";
	const key = fake.keys[fake.created.length % fake.keys.length] ?? fake.keys[0];
	fake.created.push({ id, slug, name, key, manifest, formPath: url.pathname, state, code });
	response.writeHead(302, {
		location: `${String(manifest.redirect_url)}?code=${code}&state=${encodeURIComponent(state)}`,
	});
	response.end();
}

function convert(fake: FakeState, request: IncomingMessage, response: ServerResponse, code: string) {
	fake.conversions.push({ code, authorization: request.headers.authorization });
	const app = fake.created.find((each) => each.code === code);
	if (fake.conversionFails) {
		json(response, fake.conversionFails.status, fake.conversionFails.body);
		return;
	}
	if (!app || fake.converted.has(code)) {
		json(response, 404, { message: "Not Found" });
		return;
	}
	fake.converted.add(code);
	const secrets = { client_secret: "fake-client-secret", webhook_secret: "fake-webhook-secret" };
	json(response, 201, { id: app.id, slug: app.slug, name: app.name, pem: app.key.privateKeyPem, ...secrets });
}

function appIdOfJwt(fake: FakeState, request: IncomingMessage): number | undefined {
	const bearer = (request.headers.authorization ?? "").replace(/^Bearer /, "");
	const now = Math.floor(Date.now() / 1000);
	const checks = [...(fake.jwtCheck ? [fake.jwtCheck] : []), ...(fake.jwtChecks ?? [])];
	const good = checks.find((check) => {
		const claims = verifiedJwtClaims(bearer, check.publicKeyPem);
		return claims !== undefined && claims.iss === check.appId && claims.iat <= now && claims.exp > now;
	});
	return good?.appId;
}

function listInstallations(fake: FakeState, response: ServerResponse, url: URL) {
	const perPage = Number(url.searchParams.get("per_page") ?? "30");
	const page = Number(url.searchParams.get("page") ?? "1");
	const slice = fake.installations.slice((page - 1) * perPage, page * perPage);
	json(
		response,
		200,
		slice.map((each) => ({ id: each.id, account: { login: each.login } })),
	);
}

type TokenRequest = { readonly installationId: number; readonly appId: number };

async function makeAToken(fake: FakeState, request: IncomingMessage, response: ServerResponse, asked: TokenRequest) {
	const body: unknown = JSON.parse(await bodyOf(request));
	fake.tokenRequests.push({ installationId: asked.installationId, body });
	const issued = fake.issueToken
		? fake.issueToken(asked.appId, asked.installationId)
		: { token: `ghs_FAKE-TOKEN-${asked.installationId}`, expiresAt: "2026-11-21T13:00:00Z" };
	if (!issued) {
		json(response, 500, { message: "The fake GitHub refused this token request" });
		return;
	}
	json(response, 201, { token: issued.token, expires_at: issued.expiresAt });
}

function lookUpAUser(fake: FakeState, response: ServerResponse, login: string) {
	const id = fake.users.get(login);
	if (id === undefined) {
		json(response, 404, { message: "Not Found" });
		return;
	}
	json(response, 200, { login, id, type: login.endsWith("[bot]") ? "Bot" : "User" });
}

const sameLogin = (one: string, other: string) => one.toLowerCase() === other.toLowerCase();

function findInstallation(fake: FakeState, request: IncomingMessage, response: ServerResponse, path: string): boolean {
	const onRepository = INSTALLATION_ON_A_REPOSITORY.exec(path);
	const onAccount = INSTALLATION_ON_AN_ACCOUNT.exec(path);
	if (!onRepository && !onAccount) {
		return false;
	}
	const appId = appIdOfJwt(fake, request);
	if (appId === undefined) {
		json(response, 401, { message: "A JSON web token could not be decoded" });
		return true;
	}
	const login = decodeURIComponent((onRepository ?? onAccount)?.[1] ?? "");
	const name = decodeURIComponent(onRepository?.[2] ?? "");
	const found = fake.appInstallations.find(
		(each) =>
			each.appId === appId &&
			sameLogin(each.login, login) &&
			(onAccount !== null || each.repositories.some((repository) => sameLogin(repository, name))),
	);
	if (!found) {
		json(response, 404, { message: "Not Found" });
		return true;
	}
	json(response, 200, { id: found.id, account: { login: found.login, type: found.type } });
	return true;
}

async function answer(fake: FakeState, request: IncomingMessage, response: ServerResponse): Promise<void> {
	const url = new URL(request.url ?? "/", "http://127.0.0.1");
	fake.requests.push(`${request.method ?? "GET"} ${url.pathname}`);
	if (request.method === "GET" && findInstallation(fake, request, response, url.pathname)) {
		return;
	}
	const isPost = request.method === "POST";
	const conversion = CONVERSION_PATH.exec(url.pathname);
	const tokenFor = TOKEN_PATH.exec(url.pathname);
	const user = USER_PATH.exec(url.pathname);
	if (isPost && FORM_PATH.test(url.pathname)) {
		await createAnApp(fake, request, response, url);
		return;
	}
	if (isPost && conversion) {
		convert(fake, request, response, decodeURIComponent(conversion[1] ?? ""));
		return;
	}
	const appId = url.pathname.startsWith("/app/") ? appIdOfJwt(fake, request) : undefined;
	if (url.pathname.startsWith("/app/") && appId === undefined) {
		json(response, 401, { message: "A JSON web token could not be decoded" });
		return;
	}
	if (request.method === "GET" && user) {
		lookUpAUser(fake, response, decodeURIComponent(user[1] ?? ""));
		return;
	}
	if (request.method === "GET" && url.pathname === "/app/installations") {
		listInstallations(fake, response, url);
		return;
	}
	if (isPost && tokenFor) {
		await makeAToken(fake, request, response, { installationId: Number(tokenFor[1]), appId: appId ?? 0 });
		return;
	}
	json(response, 404, { message: "Not Found" });
}

const ONLY_THE_CLIENT_CLOSES_AN_IDLE_CONNECTION = 0;

export async function startFakeGitHub(): Promise<FakeGitHub> {
	const keysMadeBeforeAnyFlowStarts: [TestKey, TestKey] = [testKey(), testKey()];
	const fake: FakeState = {
		requests: [],
		appInstallations: [],
		created: [],
		conversions: [],
		tokenRequests: [],
		installations: [],
		users: new Map(),
		converted: new Set(),
		keys: keysMadeBeforeAnyFlowStarts,
	};
	const server = createServer((request, response) => {
		answer(fake, request, response).catch(() => response.destroy());
	});
	server.keepAliveTimeout = ONLY_THE_CLIENT_CLOSES_AN_IDLE_CONNECTION;
	const port = await listenOnLoopback(server, 0);
	return Object.assign(fake, { url: `http://127.0.0.1:${port}`, close: () => closeNow(server) });
}
