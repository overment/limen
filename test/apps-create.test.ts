import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCreateArguments, USAGE, WHERE_THE_NEW_APPS_INSTALL } from "../apps/create.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("the arguments name the owner, and may name an organization and a port", () => {
	assert.deepEqual(parseCreateArguments(["--owner", "octo"]), { owner: "octo", port: 0 });
	assert.deepEqual(parseCreateArguments(["--owner", "octo", "--organization", "octo-org", "--port", "4567"]), {
		owner: "octo",
		organization: "octo-org",
		port: 4567,
	});
});

test("bad arguments are refused: no owner, a login that GitHub does not allow, a bad port, an extra word or flag", () => {
	for (const argv of [
		[],
		["--owner", "-octo"],
		["--owner", "oc to"],
		["--owner", "octo", "--organization", "a/b"],
		["--owner", "octo", "--port", "65536"],
		["--owner", "octo", "--port", "-1"],
		["--owner", "octo", "--port", "4.5"],
		["--owner", "octo", "now"],
		["--owner", "octo", "--open"],
	]) {
		assert.throws(() => parseCreateArguments(argv), Error, argv.join(" "));
	}
});

test("limen apps create with bad arguments prints the usage and exits with 2, and starts no flow", () => {
	const limen = join(root, "bin", "limen.ts");
	const ran = spawnSync(process.execPath, [limen, "apps", "create", "--port", "4567"], { encoding: "utf8" });
	assert.equal(ran.status, 2);
	assert.equal(ran.stdout, "");
	assert.ok(ran.stderr.includes(USAGE), ran.stderr);
});

const LAST_LINE_BEFORE_THE_COMMAND_WAITS = "The command waits";

async function printedUntilTheCommandWaits(environment: NodeJS.ProcessEnv): Promise<string> {
	const { SSH_CONNECTION: _ofTheSessionOfThisTest, ...inherited } = process.env;
	const config = tempFolderOfATest("limen-apps-");
	const command = spawn(process.execPath, [join(root, "bin", "limen.ts"), "apps", "create", "--owner", "octo"], {
		env: { ...inherited, XDG_CONFIG_HOME: config, ...environment },
		stdio: ["ignore", "pipe", "inherit"],
	});
	let printed = "";
	for await (const chunk of command.stdout) {
		printed += String(chunk);
		if (printed.includes(LAST_LINE_BEFORE_THE_COMMAND_WAITS)) {
			command.kill();
		}
	}
	return printed;
}

test("the entry point tells the command that it runs in an SSH session when SSH_CONNECTION is set, and only then", async () => {
	const [inside, outside] = await Promise.all([
		printedUntilTheCommandWaits({ SSH_CONNECTION: "192.0.2.1 50000 192.0.2.2 22" }),
		printedUntilTheCommandWaits({}),
	]);
	const port = /http:\/\/127\.0\.0\.1:(\d+)\/start\/builder/.exec(inside)?.[1];
	assert.ok(inside.includes(`ssh -L ${port}:127.0.0.1:${port} <host>`), inside);
	assert.ok(outside.includes(LAST_LINE_BEFORE_THE_COMMAND_WAITS), outside);
	assert.equal(outside.includes("ssh -L"), false, outside);
});

test("the usage and spec/apps.md say where the new Apps install, in the words of the command", () => {
	const withoutCodeMarks = (text: string) => text.replaceAll("`", "");
	assert.equal(USAGE.split("\n")[1], WHERE_THE_NEW_APPS_INSTALL);
	assert.ok(withoutCodeMarks(readFileSync(join(root, "spec", "apps.md"), "utf8")).includes(WHERE_THE_NEW_APPS_INSTALL));
});

test("no file of apps/ reads an environment variable: the entry point passes each fact of the session", () => {
	const readsTheEnvironment = /process\s*\.\s*env\b|process\[["']env["']\]/;
	const files = readdirSync(join(root, "apps")).filter((name) =>
		readsTheEnvironment.test(readFileSync(join(root, "apps", name), "utf8")),
	);
	assert.deepEqual(files, []);
});

test("no file of apps/ starts a program, so the command opens no browser", () => {
	const startsAProgram = /["']node:child_process["']|["']child_process["']/;
	const files = readdirSync(join(root, "apps")).filter((name) =>
		startsAProgram.test(readFileSync(join(root, "apps", name), "utf8")),
	);
	assert.deepEqual(files, []);
});
