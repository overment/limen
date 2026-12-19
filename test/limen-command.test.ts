import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { CreateParts } from "../apps/create.ts";
import { dispatch } from "../bin/dispatch.ts";
import { USAGE } from "../host/watch.ts";
import { openPage, pressTheButton, until } from "./apps-browser.ts";
import { memoryStore } from "./apps-fakes.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { limenWorld } from "./limen-world.ts";
import { withoutItsTime } from "./log-lines.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const github = await fakeGitHubOfThisFile();

function appsParts(timeLimitMs: number) {
	const lines: string[] = [];
	const errors: string[] = [];
	const store = memoryStore();
	const apps: CreateParts = {
		ssh: false,
		print: (line) => lines.push(line),
		printError: (line) => errors.push(line),
		store: () => store,
		appsFile: join(tempFolderOfATest("limen-apps-"), "apps.json"),
		place: { github: github.url, api: github.url },
		timeLimitMs,
	};
	return { lines, errors, store, apps };
}

test("limen apps create runs the flow of the Apps, prints a refused step, and ends with 0 when both Apps are stored", async () => {
	const { lines, errors, store, apps } = appsParts(10_000);
	const done = dispatch(["apps", "create", "--owner", "octo"], { ...limenWorld().parts, apps });
	await until(() => lines.some((line) => line.includes("/start/reviewer")), "the start links are printed");
	const linkOf = (role: string) =>
		lines.join("\n").match(new RegExp(`http://127\\.0\\.0\\.1:\\d+/start/${role}`))?.[0] ?? "";
	const forged = await openPage(`${new URL(linkOf("builder")).origin}/callback?code=stolen&state=forged`);
	assert.equal(forged.status, 400);
	await pressTheButton(linkOf("builder"));
	await pressTheButton(linkOf("reviewer"));
	assert.equal(await done, 0);
	assert.ok(
		lines.includes("Refused: The state of this callback is unknown: this flow did not issue it, or it was used."),
		lines.join("\n"),
	);
	assert.ok(lines.includes("Done. The Apps of Limen:"), lines.join("\n"));
	assert.deepEqual([...store.secrets.keys()], ["limen-builder-octo", "limen-reviewer-octo"]);
	assert.deepEqual(errors, []);
});

test("limen apps create ends with 1 and prints the reason when the time limit ends the flow", async () => {
	const { lines, errors, apps } = appsParts(150);
	assert.equal(await dispatch(["apps", "create", "--owner", "octo"], { ...limenWorld().parts, apps }), 1);
	assert.ok(lines.some((line) => line.includes("/start/builder")));
	assert.deepEqual(errors, [
		"limen: The time limit of 0.15 s ended before the builder and the reviewer App was stored. The server is closed.",
	]);
});

test("limen watch still reaches its command, which prints its usage on a wrong argument", async () => {
	assert.equal(USAGE, "Usage: limen watch [--config <file>] [--machine <name>] [--places <a,b>]");
	for (const [argv, error] of [
		[["watch", "--fast"], "Unknown option '--fast'"],
		[["watch", "--machine"], "Option '--machine <value>' argument missing"],
		[["watch", "--machine", "--config", "c.json"], "Option '--machine' argument is ambiguous."],
	] as const) {
		const { printed, script, parts } = limenWorld();
		assert.equal(await dispatch(argv, parts), 2, argv.join(" "));
		assert.deepEqual(printed.map(withoutItsTime), [`limen: ${error}\n${USAGE}`]);
		assert.equal(script.shown(), "");
	}
});

test("a name that is not a command, or apps with no known subcommand, ends with exit code 2, one line and the help", async () => {
	const help = limenWorld();
	await dispatch(["help"], help.parts);
	for (const [argv, said] of [
		[["doctr"], '"doctr" is not a command.'],
		[["run", "octo/alpha#7"], '"run" is not a command.'],
		[["apps"], '"apps" is not a command.'],
		[["apps", "delete"], '"apps delete" is not a command.'],
	] as const) {
		const { script, printed, parts } = limenWorld();
		assert.equal(await dispatch(argv, parts), 2, argv.join(" "));
		assert.equal(script.shown(), `limen: ${said}\n\n${help.script.shown()}`);
		assert.deepEqual(printed, []);
	}
});
