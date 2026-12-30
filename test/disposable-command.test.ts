import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { SANDBOX_ARGUMENTS_FILE, SANDBOX_PROFILE_FILE } from "../extension/record.ts";
import { checkoutOf } from "../extension/work-folder.ts";
import { disposableCommand } from "../host/artifact-generation.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { FAKE_TOKEN } from "./fake-gh.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

for (const platform of ["darwin", "linux"]) {
	test(`${platform}: only landing uses the operator's tools and shared cache, never credentials or writable folders`, () => {
		const home = realpathSync(tempFolderOfATest("commands-"));
		const runsRoot = join(home, "runs");
		const tools = join(home, "tools");
		const writable = join(home, "writable");
		mkdirSync(tools);
		mkdirSync(writable);
		const service = "org.example.renderer";
		const socket = join(home, "daemon.socket");
		const sandbox = sandboxChoiceOf(
			{
				runsFolder: runsRoot,
				readOnlyFolders: [tools],
				writableFolders: [writable],
				machServices: [service],
				localSockets: [socket],
				commandVariables: { RENDERER: tools, GH_TOKEN: FAKE_TOKEN, API_KEY: "demo" },
			},
			{ platform, home },
		);
		const host = { runsRoot, sandbox, repository: "octo/alpha", cloneUrl: "unused" };
		const recipe = { command: "check", timeoutMs: 1000 };
		const shared = join(runsRoot, ".shared");
		for (const purpose of ["artifacts", "landing"] as const) {
			const scratch = join(runsRoot, purpose);
			const code = checkoutOf(join(scratch, "work"));
			mkdirSync(code, { recursive: true });
			const result = disposableCommand(host, recipe, scratch, code, purpose);
			const file = platform === "darwin" ? SANDBOX_PROFILE_FILE : SANDBOX_ARGUMENTS_FILE;
			const rules = readFileSync(join(scratch, "record", file), "utf8");
			const landing = purpose === "landing";
			assert.equal(rules.includes(tools), landing);
			assert.equal(rules.includes(shared), landing);
			assert.equal(rules.includes(writable), false);
			assert.equal(result.variables.RENDERER, landing ? tools : undefined);
			assert.equal(result.variables.npm_config_cache, landing ? join(shared, "npm-cache") : undefined);
			assert.equal(
				result.variables.PLAYWRIGHT_BROWSERS_PATH,
				landing ? join(shared, "playwright-browsers") : undefined,
			);
			assert.equal(result.shell.includes("RENDERER"), landing);
			assert.equal(JSON.stringify({ result, rules }).includes(FAKE_TOKEN), false);
			assert.equal(result.variables.API_KEY, undefined);
			assert.equal(Object.hasOwn(result.env, "RENDERER"), false);
			if (platform === "darwin") {
				assert.equal(rules.includes(service), landing);
				assert.equal(rules.includes(socket), landing);
				assert.ok(rules.includes(`(subpath "${runsRoot}")`));
			} else {
				const args: string[] = JSON.parse(rules);
				const bound = (path: string, flag: string) => args.some((arg, i) => arg === flag && args[i + 1] === path);
				assert.equal(bound(tools, "--ro-bind-try"), landing);
				assert.equal(bound(shared, "--bind"), landing);
			}
		}
	});
}
