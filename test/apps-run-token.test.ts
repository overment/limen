import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { storeApp } from "../apps/config.ts";
import { type RunTokenRequest, tokenForRun } from "../apps/token.ts";
import { type MemoryStore, memoryStore, testKey, writtenDuring } from "./apps-fakes.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";

const builderKey = testKey();
const reviewerKey = testKey();
const BUILDER_ID = 5101;
const REVIEWER_ID = 5202;
const FAKE_TOKEN = "ghs_FAKE-TOKEN-777";
const github = await fakeGitHubOfThisFile();
github.installations.push({ id: 777, login: "octo" });

function storedApps(): { readonly appsFile: string; readonly store: MemoryStore } {
	const appsFile = join(mkdtempSync(join(tmpdir(), "limen-run-token-")), "apps.json");
	const store = memoryStore();
	storeApp(appsFile, { role: "builder", id: BUILDER_ID, slug: "limen-builder-octo", name: "limen-builder-octo" });
	storeApp(appsFile, { role: "reviewer", id: REVIEWER_ID, slug: "limen-reviewer-octo", name: "limen-reviewer-octo" });
	store.put("limen-builder-octo", builderKey.privateKeyPem);
	store.put("limen-reviewer-octo", reviewerKey.privateKeyPem);
	return { appsFile, store };
}

const request = (fields: Partial<RunTokenRequest> & Pick<RunTokenRequest, "appsFile" | "store">): RunTokenRequest => ({
	role: "builder",
	owner: "octo",
	repositories: ["alpha"],
	api: github.url,
	...fields,
});

test("a run gets the installation token of the App of its role, with the id from apps.json and the key from the store", async () => {
	const apps = storedApps();
	github.jwtCheck = { appId: REVIEWER_ID, publicKeyPem: reviewerKey.publicKeyPem };
	const token = await tokenForRun(request({ ...apps, role: "reviewer" }));
	assert.deepEqual(token, { token: FAKE_TOKEN, expiresAt: "2026-11-21T13:00:00Z" });
	assert.deepEqual(github.tokenRequests.at(-1), { installationId: 777, body: { repositories: ["alpha"] } });
	github.jwtCheck = { appId: BUILDER_ID, publicKeyPem: builderKey.publicKeyPem };
	assert.equal((await tokenForRun(request({ ...apps, role: "builder" }))).token, FAKE_TOKEN);
	await assert.rejects(tokenForRun(request({ ...apps, role: "reviewer" })), /GitHub answered 401/);
});

test("an App that is not stored yet, or whose key is not in the store, gives a clear error and makes no request", async () => {
	const requestsBefore = github.tokenRequests.length;
	const empty = { appsFile: join(mkdtempSync(join(tmpdir(), "limen-run-token-")), "apps.json"), store: memoryStore() };
	await assert.rejects(tokenForRun(request(empty)), (error: unknown) => {
		assert.ok(error instanceof Error);
		assert.equal(
			error.message,
			`The builder App is not stored yet: ${empty.appsFile} does not name it. Create it with limen apps create.`,
		);
		return true;
	});
	writeFileSync(
		empty.appsFile,
		JSON.stringify({ reviewer: { id: REVIEWER_ID, slug: "limen-reviewer-octo", name: "limen-reviewer-octo" } }),
	);
	await assert.rejects(tokenForRun(request(empty)), /The builder App is not stored yet/);
	await assert.rejects(
		tokenForRun(request({ ...empty, role: "reviewer" })),
		/^Error: The private key of the reviewer App limen-reviewer-octo is not in the store: No secret limen-reviewer-octo\.$/,
	);
	assert.equal(github.tokenRequests.length, requestsBefore);
});

test("the token and the key never reach an error message or the output, when the call works or fails", async () => {
	const apps = storedApps();
	github.jwtCheck = { appId: BUILDER_ID, publicKeyPem: builderKey.publicKeyPem };
	const wrongKey = { ...apps, store: memoryStore() };
	wrongKey.store.put("limen-builder-octo", reviewerKey.privateKeyPem);
	const brokenKey = { ...apps, store: memoryStore() };
	brokenKey.store.put("limen-builder-octo", `-----BEGIN RSA PRIVATE KEY-----\n${builderKey.marker}\n-----END`);
	const seen = [
		await writtenDuring(async () => assert.equal((await tokenForRun(request(apps))).token, FAKE_TOKEN)),
		await writtenDuring(() => tokenForRun(request(wrongKey))),
		await writtenDuring(() => tokenForRun(request(brokenKey))),
		await writtenDuring(() => tokenForRun(request({ ...apps, owner: "nobody" }))),
	];
	assert.match(
		seen[1] ?? "",
		/GitHub answered 401 to the list of installations of the App: A JSON web token could not be decoded/,
	);
	assert.match(seen[2] ?? "", /does not read as a private key/);
	assert.match(seen[3] ?? "", /The App is not installed on nobody/);
	for (const secret of [FAKE_TOKEN, "FAKE-TOKEN", builderKey.marker, reviewerKey.marker, "PRIVATE KEY", "eyJ"]) {
		assert.equal(seen.join("\n").includes(secret), false, `nothing shows ${secret}`);
	}
});
