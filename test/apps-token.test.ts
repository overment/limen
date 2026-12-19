import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { GITHUB_ANSWERS_WITHIN_MS } from "../apps/api.ts";
import { appJwt, installationToken, LONGEST_LIFE_THAT_GITHUB_ACCEPTS_SECONDS } from "../apps/token.ts";
import { isATimeOut } from "../host/exec.ts";
import { verifiedJwtClaims } from "./apps-fake-github.ts";
import { testKey, writtenDuring } from "./apps-fakes.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";

const key = testKey();
const APP_ID = 4242;
const github = await fakeGitHubOfThisFile();
github.jwtCheck = { appId: APP_ID, publicKeyPem: key.publicKeyPem };
for (let number = 1; number <= 100; number += 1) {
	github.installations.push({ id: number, login: `someone-${number}` });
}
github.installations.push({ id: 777, login: "Octo" });

test("the App JWT is signed with RS256 and verifies with the public key of the App", () => {
	const claims = verifiedJwtClaims(appJwt(APP_ID, key.privateKeyPem), key.publicKeyPem);
	assert.ok(claims, "the signature verifies");
	assert.equal(claims.iss, APP_ID);
	assert.equal(verifiedJwtClaims(appJwt(APP_ID, testKey().privateKeyPem), key.publicKeyPem), undefined);
});

test("the App JWT is issued 60 s in the past and expires inside the 10 minutes that GitHub allows", () => {
	for (const now of [0, 1_700_000_000_000, 1_700_000_000_999, Date.now()]) {
		const claims = verifiedJwtClaims(appJwt(APP_ID, key.privateKeyPem, now), key.publicKeyPem);
		const seconds = Math.floor(now / 1000);
		assert.ok(claims);
		assert.equal(claims.iat, seconds - 60);
		assert.ok(claims.exp > seconds, "the window is not expired when it is made");
		assert.ok(claims.exp - seconds <= LONGEST_LIFE_THAT_GITHUB_ACCEPTS_SECONDS, "exp is at most 10 minutes ahead");
		assert.ok(claims.exp - claims.iat <= LONGEST_LIFE_THAT_GITHUB_ACCEPTS_SECONDS, "the whole window is 10 minutes");
	}
});

test("an installation token is made for the installation of the owner, on the second page, for the named repositories", async () => {
	let token: unknown;
	const written = await writtenDuring(async () => {
		token = await installationToken({
			appId: APP_ID,
			privateKeyPem: key.privateKeyPem,
			owner: "octo",
			repositories: ["alpha"],
			api: github.url,
		});
	});
	assert.deepEqual(token, { token: "ghs_FAKE-TOKEN-777", expiresAt: "2026-11-21T13:00:00Z" });
	assert.deepEqual(github.tokenRequests.at(-1), { installationId: 777, body: { repositories: ["alpha"] } });
	assert.equal(written.includes("FAKE-TOKEN"), false, "the token is returned, never written out");
	assert.equal(written.includes(key.marker), false);
});

test("an owner with no installation gets a clear error and no token request", async () => {
	const requestsBefore = github.tokenRequests.length;
	await assert.rejects(
		installationToken({
			appId: APP_ID,
			privateKeyPem: key.privateKeyPem,
			owner: "nobody",
			repositories: ["alpha"],
			api: github.url,
		}),
		/The App is not installed on nobody/,
	);
	assert.equal(github.tokenRequests.length, requestsBefore);
});

test("repositories are named without their owner, from 1 to 500, before any request", async () => {
	const request = { appId: APP_ID, privateKeyPem: key.privateKeyPem, owner: "octo", api: "http://127.0.0.1:9" };
	await assert.rejects(installationToken({ ...request, repositories: ["octo/alpha"] }), /without its owner/);
	await assert.rejects(installationToken({ ...request, repositories: [] }), /from 1 to 500/);
});

type Answering = (request: IncomingMessage, response: ServerResponse) => void;

async function withAServer<T>(answering: Answering, use: (url: string) => Promise<T>): Promise<T> {
	const server = createServer(answering);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	const port = typeof address === "object" && address !== null ? address.port : 0;
	try {
		return await use(`http://127.0.0.1:${port}`);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

const SHORT_LIMIT_MS = 150;
const TIMED_OUT_AFTER_THE_SHORT_LIMIT = "timed out: GitHub did not answer within 0.15 s, so Limen ended it.";
const neverAnswers: Answering = () => undefined;
const answersTheHeadersAndStalls: Answering = (_request, response) => {
	response.writeHead(200, { "content-type": "application/json" });
	response.write('[{"id": 777, "account": {"log');
};
const answersTheListAndStallsOnTheToken: Answering = (request, response) => {
	if (request.method === "POST") {
		return;
	}
	response.writeHead(200, { "content-type": "application/json" });
	response.end(JSON.stringify([{ id: 777, account: { login: "octo" } }]));
};

async function rejectionOfTheTokenRequest(answering: Answering): Promise<unknown> {
	return await withAServer(answering, async (url) => {
		try {
			await installationToken({
				appId: APP_ID,
				privateKeyPem: key.privateKeyPem,
				owner: "octo",
				repositories: ["alpha"],
				api: url,
				answersWithinMs: SHORT_LIMIT_MS,
			});
			return undefined;
		} catch (error) {
			return error;
		}
	});
}

test("a stalled server makes the token request reject with a timeout that names the request: a server that never answers, one that stalls inside the body, and one that stalls on the token itself", async () => {
	assert.equal(GITHUB_ANSWERS_WITHIN_MS, 30_000);
	const messageOf = (error: unknown) => (error instanceof Error ? error.message : "no rejection");
	const withNoAnswer = await rejectionOfTheTokenRequest(neverAnswers);
	assert.equal(messageOf(withNoAnswer), `the list of installations of the App ${TIMED_OUT_AFTER_THE_SHORT_LIMIT}`);
	assert.equal(isATimeOut(withNoAnswer), true);
	const withHalfABody = await rejectionOfTheTokenRequest(answersTheHeadersAndStalls);
	assert.equal(messageOf(withHalfABody), `the list of installations of the App ${TIMED_OUT_AFTER_THE_SHORT_LIMIT}`);
	const withNoToken = await rejectionOfTheTokenRequest(answersTheListAndStallsOnTheToken);
	assert.equal(
		messageOf(withNoToken),
		`the request for an installation token on octo ${TIMED_OUT_AFTER_THE_SHORT_LIMIT}`,
	);
});
