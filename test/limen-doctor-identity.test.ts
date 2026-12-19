import assert from "node:assert/strict";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();

const TWO = { repositories: ["octo/alpha", "octo/beta"] };
const ALL_LABELS = ["run:studio", "run:mac", "needs-owner", "review"];
const INSTALLATION_OF_THE_BUILDER = 777;
const TOKEN_OF_THE_BUILDER = `ghs_FAKE-TOKEN-${INSTALLATION_OF_THE_BUILDER}`;

type Check = { readonly id: string; readonly status: string; readonly detail: string };
type Report = {
	readonly checks: readonly Check[];
	readonly repositories: readonly { readonly repository: string; readonly checks: readonly Check[] }[];
};

function noLoginOfGh(options: { readonly apps?: readonly ("builder" | "reviewer")[] } = {}) {
	const world = machineWorld(github, {
		config: TWO,
		...options,
		repositories: [repository("octo/alpha", { labels: ALL_LABELS }), repository("octo/beta", { labels: ALL_LABELS })],
	});
	world.gh.login = undefined;
	world.gh.appTokens.add(TOKEN_OF_THE_BUILDER);
	return world;
}

const checkOf = (checks: readonly Check[], id: string) => checks.find((check) => check.id === id);
const flat = (text: string) => text.replace(/\s+/g, " ");

test("with no login of gh and the builder App installed, the doctor reads each repository with a token of that App, says so, and never prints the token", async () => {
	const world = noLoginOfGh();
	installBoth(github, "octo", ["alpha", "beta"]);
	github.installations.push({ id: INSTALLATION_OF_THE_BUILDER, login: "octo" });
	assert.equal(await dispatch(["doctor"], world.parts), 0);
	const shown = world.script.shown();
	assert.ok(!shown.includes("ghs_") && !shown.includes("gho_"), shown);
	assert.ok(flat(shown).includes("the checks of a repository read as the builder App"), shown);
	const readAsTheApp = "Read as limen-builder-octo[bot], the builder App.";
	assert.equal(flat(shown).split(readAsTheApp).length - 1, 2, shown);
	assert.deepEqual(
		github.tokenRequests.map((each) => each.body),
		[{ repositories: ["alpha"] }, { repositories: ["beta"] }],
	);
	const reads = world.gh.calls.filter((call) => call.argv[0] === "api" && call.argv.at(-1)?.startsWith("repos/"));
	assert.ok(reads.length > 0);
	assert.ok(reads.every((call) => call.environment?.GH_TOKEN === TOKEN_OF_THE_BUILDER));
	assert.ok(flat(shown).includes("Secrets This login cannot list the Actions secrets"), shown);
});

test("with no login of gh and no builder App, the reach of each repository fails with both reasons and the doctor asks GitHub for no token", async () => {
	const world = noLoginOfGh({ apps: [] });
	assert.equal(await dispatch(["doctor", "--json"], world.parts), 1);
	const report: Report = JSON.parse(world.script.shown());
	for (const group of report.repositories) {
		assert.deepEqual(checkOf(group.checks, "reach"), {
			id: "reach",
			title: "Reach",
			required: true,
			status: "fail",
			detail: `No identity can read ${group.repository}. gh has no login: gh auth token gives no token. No builder App gives a token: ~/.config/limen/apps.json names no builder App.`,
			fix: `gh auth login, or install the builder App on ${group.repository}`,
		});
		assert.equal(checkOf(group.checks, "issues")?.detail, "It needs Reach, which failed.");
	}
	assert.deepEqual(github.requests, []);
});

test("with no login of gh and a builder App that is not installed on the owner, the reach fails with both reasons", async () => {
	const world = noLoginOfGh();
	assert.equal(await dispatch(["doctor", "--repo", "octo/alpha", "--json"], world.parts), 1);
	const report: Report = JSON.parse(world.script.shown());
	const reach = checkOf(report.repositories[0]?.checks ?? [], "reach");
	assert.equal(reach?.status, "fail");
	assert.equal(
		reach?.detail,
		"No identity can read octo/alpha. gh has no login: gh auth token gives no token. The builder App limen-builder-octo gives no token: The App is not installed on octo. Install it there first.",
	);
	assert.ok(!world.gh.calls.some((call) => call.argv.at(-1) === "repos/octo/alpha"));
});
