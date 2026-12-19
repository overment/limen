import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createApps, WHERE_THE_NEW_APPS_INSTALL } from "../apps/create.ts";
import { type FlowOptions, startAppFlow } from "../apps/flow.ts";
import { appManifest } from "../apps/manifest.ts";
import { startPage } from "../apps/pages.ts";
import { formOf, isClosed, openPage, pressTheButton, until } from "./apps-browser.ts";
import { type MemoryStore, memoryStore } from "./apps-fakes.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const github = await fakeGitHubOfThisFile();

const configFolder = () => tempFolderOfATest("limen-apps-");
const contentOfEveryFileIn = (folder: string): string =>
	readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => readFileSync(join(entry.parentPath, entry.name), "utf8"))
		.join("\n");

function flowOptions(overrides: Partial<Omit<FlowOptions, "store">> = {}, store: MemoryStore = memoryStore()) {
	const refused: string[] = [];
	const options = {
		owner: "octo",
		github: github.url,
		api: github.url,
		appsFile: join(configFolder(), "apps.json"),
		timeLimitMs: 10_000,
		onRefused: (reason: string) => refused.push(reason),
		...overrides,
		store,
	};
	return { options, refused };
}

test("the whole flow for both Apps stores two keys and the JSON file, and no output, page or file holds a key", async () => {
	const lines: string[] = [];
	const { options } = flowOptions();
	const done = createApps(options, (line) => lines.push(line));
	await until(() => lines.some((line) => line.includes("/start/reviewer")), "the start links are printed");
	const linkOf = (role: string) =>
		lines.join("\n").match(new RegExp(`http://127\\.0\\.0\\.1:\\d+/start/${role}`))?.[0] ?? "";
	const builder = await pressTheButton(linkOf("builder"));
	const reviewer = await pressTheButton(linkOf("reviewer"));
	const stored = await done;
	const [madeBuilder, madeReviewer] = github.created.slice(-2);
	assert.ok(madeBuilder && madeReviewer);
	assert.deepEqual(
		stored.map((app) => app.name),
		["limen-builder-octo", "limen-reviewer-octo"],
	);
	assert.equal(options.store.get("limen-builder-octo"), madeBuilder.key.privateKeyPem);
	assert.equal(options.store.get("limen-reviewer-octo"), madeReviewer.key.privateKeyPem);
	assert.deepEqual(JSON.parse(readFileSync(options.appsFile, "utf8")), {
		builder: { id: madeBuilder.id, slug: "limen-builder-octo", name: "limen-builder-octo" },
		reviewer: { id: madeReviewer.id, slug: "limen-reviewer-octo", name: "limen-reviewer-octo" },
	});
	assert.equal(madeBuilder.formPath, "/settings/apps/new");
	assert.equal(madeBuilder.manifest.redirect_url, `${new URL(linkOf("builder")).origin}/callback`);
	assert.match(builder.back.html, new RegExp(`App id: ${madeBuilder.id}`));
	assert.ok(builder.back.html.includes(`${github.url}/apps/limen-builder-octo/installations/new`));
	assert.ok(lines.some((line) => line.includes(`${github.url}/apps/limen-reviewer-octo/installations/new`)));
	const everythingSeen = [
		lines.join("\n"),
		builder.back.html,
		reviewer.back.html,
		contentOfEveryFileIn(dirname(options.appsFile)),
	];
	for (const marker of [madeBuilder.key.marker, madeReviewer.key.marker, "PRIVATE KEY", "fake-client-secret"]) {
		assert.equal(everythingSeen.join("\n").includes(marker), false, `nothing shows ${marker}`);
	}
	assert.equal(github.conversions.at(-1)?.authorization, undefined, "the conversion sends no token");
	assert.ok(await isClosed(linkOf("builder")), "the server is closed");
});

async function linesUntilTheTimeLimit(overrides: Parameters<typeof createApps>[0] | object = {}) {
	const lines: string[] = [];
	const { options } = flowOptions({ timeLimitMs: 50 });
	await assert.rejects(
		createApps({ ...options, ...overrides }, (line) => lines.push(line)),
		/time limit/,
	);
	const port = /http:\/\/127\.0\.0\.1:(\d+)\/start\/reviewer/.exec(lines.join("\n"))?.[1];
	assert.ok(port !== undefined && port !== "0", lines.join("\n"));
	return { lines, port };
}

const namesATunnel = (line: string) => line.includes("ssh -L");

test("in an SSH session the command prints the tunnel line with the bound port after the loopback links", async () => {
	const { lines, port } = await linesUntilTheTimeLimit({ ssh: true });
	const tunnel = lines.findIndex(namesATunnel);
	assert.equal(
		lines[tunnel],
		`This is an SSH session, so the links need a tunnel to this machine. On the machine of your browser, run first: ssh -L ${port}:127.0.0.1:${port} <host>`,
	);
	assert.ok(tunnel > lines.findLastIndex((line) => line.includes(`http://127.0.0.1:${port}/start/`)));
});

test("outside an SSH session, and in one that shows no loopback link, the command prints no tunnel line", async () => {
	const outside = await linesUntilTheTimeLimit({ ssh: false });
	assert.deepEqual(outside.lines.filter(namesATunnel), []);
	const { options } = flowOptions();
	const app = (role: string) => ({ id: 7, slug: `limen-${role}-octo`, name: `limen-${role}-octo` });
	writeFileSync(options.appsFile, JSON.stringify({ builder: app("builder"), reviewer: app("reviewer") }));
	const lines: string[] = [];
	await createApps({ ...options, ssh: true }, (line) => lines.push(line));
	assert.equal(lines.join("\n").includes("/start/"), false);
	assert.deepEqual(lines.filter(namesATunnel), []);
});

test("one line names the owner of the new Apps, a personal account or an organization, and where they install", async () => {
	const [personal, organization] = await Promise.all([
		linesUntilTheTimeLimit(),
		linesUntilTheTimeLimit({ organization: "octo-org" }),
	]);
	const ownerLines = (lines: readonly string[]) => lines.filter((line) => line.includes("belong to"));
	assert.deepEqual(ownerLines(personal.lines), [
		`The new Apps are private and belong to the personal account octo. ${WHERE_THE_NEW_APPS_INSTALL}`,
	]);
	assert.deepEqual(ownerLines(organization.lines), [
		`The new Apps are private and belong to the organization octo-org. ${WHERE_THE_NEW_APPS_INSTALL}`,
	]);
});

test("the organization form posts the manifest to the settings of the organization", async () => {
	const { options } = flowOptions({ organization: "octo-org", timeLimitMs: 1000 });
	const flow = await startAppFlow(options);
	const { form } = await pressTheButton(flow.links.builder);
	assert.match(
		form.action,
		new RegExp(`^${github.url}/organizations/octo-org/settings/apps/new\\?state=[0-9a-f]{64}$`),
	);
	assert.equal(github.created.at(-1)?.formPath, "/organizations/octo-org/settings/apps/new");
	await assert.rejects(flow.finished, /time limit/);
});

test("a callback with a state that the flow did not issue, or with a used state, is refused and converts nothing", async () => {
	const { options, refused } = flowOptions({ timeLimitMs: 1000 });
	const flow = await startAppFlow(options);
	const conversionsBefore = github.conversions.length;
	const forged = await openPage(`http://127.0.0.1:${flow.port}/callback?code=stolen&state=forged`);
	assert.equal(forged.status, 400);
	assert.match(forged.html, /state of this callback is unknown/);
	const { back } = await pressTheButton(flow.links.builder);
	assert.equal(back.status, 200);
	const replay = await openPage(back.url);
	assert.equal(replay.status, 400);
	assert.match(replay.html, /state of this callback is used/);
	assert.equal(github.conversions.length, conversionsBefore + 1, "only the issued state reached GitHub");
	assert.deepEqual([...options.store.secrets.keys()], ["limen-builder-octo"]);
	assert.equal(refused.length, 2);
	await assert.rejects(flow.finished, /before the reviewer App was stored/);
});

test("a failed conversion gives a clear error and stores nothing", async (context) => {
	github.conversionFails = { status: 422, body: { message: "Validation Failed" } };
	context.after(() => {
		delete github.conversionFails;
	});
	const { options, refused } = flowOptions({ timeLimitMs: 1000 });
	const flow = await startAppFlow(options);
	const { back } = await pressTheButton(flow.links.builder);
	assert.equal(back.status, 502);
	assert.match(
		back.html,
		/The builder App was not stored\. GitHub answered 422 to the conversion of the code: Validation Failed\./,
	);
	assert.deepEqual(refused, [
		"The builder App was not stored. GitHub answered 422 to the conversion of the code: Validation Failed.",
	]);
	assert.equal(options.store.secrets.size, 0);
	assert.equal(existsSync(options.appsFile), false);
	await assert.rejects(flow.finished, /time limit/);
});

test("the time limit ends the flow and closes the server", async () => {
	const { options } = flowOptions({ timeLimitMs: 150 });
	const flow = await startAppFlow(options);
	assert.equal((await openPage(flow.links.builder)).status, 200);
	await assert.rejects(
		flow.finished,
		/The time limit of 0\.15 s ended before the builder and the reviewer App was stored/,
	);
	assert.ok(await isClosed(flow.links.builder));
});

test("a key that the store refuses gives a page with the settings link of the App, and no id is written", async () => {
	const failingStore = { ...memoryStore(), put: () => assert.fail("the key folder is refused") };
	const { options } = flowOptions({ timeLimitMs: 1000 }, failingStore);
	const flow = await startAppFlow(options);
	const { back } = await pressTheButton(flow.links.builder);
	assert.equal(back.status, 500);
	assert.ok(back.html.includes(`${github.url}/settings/apps/limen-builder-octo`));
	assert.match(back.html, /its key was not stored: the key folder is refused/);
	assert.equal(existsSync(options.appsFile), false);
	await assert.rejects(flow.finished, /time limit/);
});

test("an App that an earlier run stored is not asked for again", async () => {
	const { options } = flowOptions();
	writeFileSync(
		options.appsFile,
		JSON.stringify({ builder: { id: 7, slug: "limen-builder-octo", name: "limen-builder-octo" } }),
	);
	const flow = await startAppFlow(options);
	assert.deepEqual(flow.waiting, ["reviewer"]);
	assert.equal((await openPage(flow.links.builder)).status, 409);
	await pressTheButton(flow.links.reviewer);
	assert.deepEqual(
		(await flow.finished).map((app) => [app.role, app.name]),
		[
			["builder", "limen-builder-octo"],
			["reviewer", "limen-reviewer-octo"],
		],
	);
});

test("the name that the person chose on GitHub is the name under which the key is stored", async (context) => {
	github.nameChosenOnGitHub = "Limen Builder (Octo)";
	context.after(() => {
		delete github.nameChosenOnGitHub;
	});
	const { options } = flowOptions({ timeLimitMs: 1000 });
	const flow = await startAppFlow(options);
	await pressTheButton(flow.links.builder);
	assert.deepEqual([...options.store.secrets.keys()], ["Limen Builder (Octo)"]);
	assert.equal(JSON.parse(readFileSync(options.appsFile, "utf8")).builder.slug, "limen-builder-octo-");
	await assert.rejects(flow.finished, /time limit/);
});

test("the start page escapes the manifest, so a name with a quote and an angle bracket reaches GitHub whole", () => {
	const manifest = { ...appManifest("builder", { owner: "octo", port: 1 }), name: `a"b<c>&'d` };
	const html = startPage(manifest, "https://github.com/settings/apps/new?state=s&x=<y>");
	const form = formOf(html);
	assert.deepEqual(JSON.parse(form.manifest), manifest);
	assert.equal(form.action, "https://github.com/settings/apps/new?state=s&x=<y>");
	assert.equal(html.includes("<c>"), false);
	assert.equal(html.includes('a"b'), false);
});
