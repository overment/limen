import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();

const ONE = { repositories: ["octo/alpha"] };
const INSTALLATION_OF_THE_BUILDER = 777;
const TOKEN_OF_THE_BUILDER = `ghs_FAKE-TOKEN-${INSTALLATION_OF_THE_BUILDER}`;
const NO_PREPARE = ["repo", "add", "octo/gamma", "--yes", "--no-prepare"];

function noLoginOfGh(options: { readonly apps?: readonly ("builder" | "reviewer")[] } = {}) {
	const world = machineWorld(github, {
		config: ONE,
		...options,
		repositories: [repository("octo/gamma", { labels: ["review", "stop"] })],
	});
	world.gh.login = undefined;
	world.gh.appTokens.add(TOKEN_OF_THE_BUILDER);
	return { world, before: readFileSync(world.configFile, "utf8") };
}

function builderInstalledOn(names: readonly string[]) {
	installBoth(github, "octo", names);
	github.installations.push({ id: INSTALLATION_OF_THE_BUILDER, login: "octo" });
}

const flat = (text: string) => text.replace(/\s+/g, " ");
const labelCalls = (world: ReturnType<typeof machineWorld>) =>
	world.gh.calls.filter((call) => call.argv[0] === "label");
const repositoriesIn = (world: ReturnType<typeof machineWorld>) =>
	JSON.parse(readFileSync(world.configFile, "utf8")).repositories;

test("limen repo add --no-prepare with no login of gh reads the repository as the builder App, creates the missing labels with its token, adds the repository and never prints the token", async () => {
	const { world } = noLoginOfGh();
	builderInstalledOn(["alpha", "gamma"]);
	assert.equal(await dispatch(NO_PREPARE, world.parts), 0);
	const shown = world.script.shown();
	assert.ok(!shown.includes("ghs_") && !shown.includes("gho_"), shown);
	assert.ok(flat(shown).includes("Read as limen-builder-octo[bot], the builder App."), shown);
	assert.ok(flat(shown).includes("! warning GitHub CLI gh has no login: gh auth token gives no token."), shown);
	assert.ok(flat(shown).includes("so not with --no-prepare."), shown);
	assert.deepEqual(repositoriesIn(world), ["octo/alpha", "octo/gamma"]);
	assert.deepEqual(
		labelCalls(world).map((call) => call.argv[2]),
		["run:studio", "run:mac", "needs-owner", "fast"],
	);
	assert.ok(labelCalls(world).every((call) => call.environment?.GH_TOKEN === TOKEN_OF_THE_BUILDER));
	assert.deepEqual(
		github.tokenRequests.map((each) => each.body),
		[{ repositories: ["gamma"] }],
	);
	const reads = world.gh.calls.filter((call) => call.argv[0] === "api" && call.argv.at(-1)?.startsWith("repos/"));
	assert.ok(reads.length > 0);
	assert.ok(reads.every((call) => call.environment?.GH_TOKEN === TOKEN_OF_THE_BUILDER));
});

test("limen repo add --no-prepare with a login of gh reads and creates the labels as that login, and makes no App token", async () => {
	const world = machineWorld(github, { config: ONE, repositories: [repository("octo/gamma")] });
	builderInstalledOn(["alpha", "gamma"]);
	assert.equal(await dispatch(NO_PREPARE, world.parts), 0);
	assert.ok(flat(world.script.shown()).includes("Read as octo, the login of gh."), world.script.shown());
	assert.deepEqual(github.tokenRequests, []);
	assert.equal(labelCalls(world).length, 6);
	assert.ok(world.gh.calls.every((call) => call.environment?.GH_TOKEN !== TOKEN_OF_THE_BUILDER));
});

test("limen repo add with no --no-prepare and no login of gh fails on gh, names --no-prepare, skips each check of the repository, makes no App token and writes nothing", async () => {
	const { world, before } = noLoginOfGh();
	builderInstalledOn(["alpha", "gamma"]);
	assert.equal(await dispatch(["repo", "add", "octo/gamma", "--yes"], world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(
		shown.includes(
			"✗ fail GitHub CLI gh has no login: gh auth token gives no token. Adding a repository opens its prepare pull request as a person on GitHub. fix: gh auth login. Or give --no-prepare: the builder App then reads the repository and creates its labels, and no pull request is opened.",
		),
		shown,
	);
	assert.ok(shown.includes("Reach It needs GitHub CLI, which failed."), shown);
	assert.ok(shown.includes("Next: limen repo add octo/gamma Run it again after the fix above."), shown);
	assert.deepEqual(github.tokenRequests, []);
	assert.ok(!world.gh.calls.some((call) => call.environment?.GH_TOKEN === TOKEN_OF_THE_BUILDER));
	assert.equal(readFileSync(world.configFile, "utf8"), before);
	assert.deepEqual(labelCalls(world), []);
});

test("limen repo add --no-prepare with no login of gh and a builder App that is not installed fails on the reach with both reasons and the install link, and writes nothing", async () => {
	const { world, before } = noLoginOfGh();
	assert.equal(await dispatch(NO_PREPARE, world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(
		shown.includes(
			"✗ fail Reach No identity can read octo/gamma. gh has no login: gh auth token gives no token. The builder App limen-builder-octo gives no token: The App is not installed on octo. Install it there first. fix: gh auth login, or install limen-builder-octo on octo/gamma: https://github.com/apps/limen-builder-octo/installations/new",
		),
		shown,
	);
	assert.ok(shown.includes("Issues It needs Reach, which failed."), shown);
	assert.ok(shown.includes("Next: limen repo add octo/gamma --no-prepare Run it again after the fix above."), shown);
	assert.equal(readFileSync(world.configFile, "utf8"), before);
	assert.deepEqual(labelCalls(world), []);
	assert.ok(!world.gh.calls.some((call) => call.argv.at(-1) === "repos/octo/gamma"));
});

test("limen repo add --no-prepare with no login of gh and no builder App fails on the builder App and on the reach, and writes nothing", async () => {
	const { world, before } = noLoginOfGh({ apps: [] });
	assert.equal(await dispatch(NO_PREPARE, world.parts), 1);
	const shown = flat(world.script.shown());
	assert.ok(shown.includes("✗ fail Builder App ~/.config/limen/apps.json names no builder App."), shown);
	assert.ok(
		shown.includes(
			"✗ fail Reach No identity can read octo/gamma. gh has no login: gh auth token gives no token. No builder App gives a token: ~/.config/limen/apps.json names no builder App. fix: gh auth login, or install the builder App on octo/gamma",
		),
		shown,
	);
	assert.equal(readFileSync(world.configFile, "utf8"), before);
	assert.deepEqual(labelCalls(world), []);
	assert.deepEqual(github.requests, []);
});
