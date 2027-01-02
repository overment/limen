import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { openRunRecord, SANDBOX_SETTINGS_FILE } from "../extension/record.ts";
import type { Role } from "../extension/roles.ts";
import { readSandboxSettings } from "../extension/sandbox-settings.ts";
import { ruleOfFile } from "../github/repository-rule.ts";
import { readMachineConfig } from "../host/config.ts";
import { bridgeOf, EXTENSION_OF_THIS_PACKAGE, engineArgv, oneAnswer } from "../host/engine.ts";
import { extensionsForRun } from "../host/run-extensions.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { writeSandboxSettings } from "../host/sandbox-choice.ts";
import { settingsOf } from "../host/settings.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const ALPHA = "octo/alpha";
const OTHER = "north/alpha";
const SOURCE = "export default function audit() {}";
const SHA = hash("sha256", SOURCE);
const grant = (name: string, path: string) => ({ name, path, sha256: SHA, repositories: [ALPHA] });
const packages = (args: readonly string[]) => args.filter((_, index) => args[index - 1] === "-e");

function fixture(platform: string) {
	const home = realpathSync(tempFolderOfATest("limen-grants-"));
	const lines: string[] = [];
	const machine = { platform, home, hostName: "studio", environment: {}, print: (line: string) => lines.push(line) };
	const runs = join(home, "runs");
	const { folder } = createRunFolder(runs, "alpha-7-builder-1");
	mkdirSync(folder.code);
	const file = join(home, "config.json");
	const provider = join(home, "provider");
	const bridge = join(home, "pi-claude-bridge");
	mkdirSync(provider);
	mkdirSync(bridge);
	const legacy = [EXTENSION_OF_THIS_PACKAGE, bridge, provider];
	const config = { repositories: [ALPHA, OTHER], runsFolder: runs, engine: { bridge, extensions: [provider] } };
	const write = (extra: object) => writeFileSync(file, JSON.stringify({ ...config, ...extra }));
	const watch = (extra: object, repo = ALPHA) => {
		write(extra);
		const parsed = readMachineConfig({ path: file }, machine);
		if (typeof parsed === "string") {
			throw Error(parsed);
		}
		const settings = settingsOf(parsed, { machine: undefined, places: undefined }, machine);
		const select = extensionsForRun(settings, machine, repo, runs);
		const engine = {
			...settings.model,
			bridge: bridgeOf(settings.bridge, home),
			extensions: settings.extensions ?? [],
			environment: {},
			binary: "pi",
		};
		writeSandboxSettings(openRunRecord(folder.record), settings.sandbox);
		const sandbox = readSandboxSettings(folder.record, platform);
		assert.equal(sandbox.name, platform === "darwin" ? "sandbox-exec" : "bwrap");
		return (role: Role, extensions?: string[]) => {
			const request = ruleOfFile(JSON.stringify({ extensions }));
			assert.equal(request.problem, undefined);
			const runExtensions = select(role, request.extensions ?? []);
			const argv = engineArgv(engine, { role, runExtensions, folder, name: "run" });
			assert.ok(argv.includes("--no-extensions") && argv.includes("--no-skills") && argv.includes("--no-approve"));
			assert.deepEqual(packages(oneAnswer(engine, "adapter")), ["adapter", bridge, provider]);
			return packages(argv);
		};
	};
	return { home, folder, lines, legacy, watch, write };
}

for (const platform of ["darwin", "linux"]) {
	test(`${platform}: only requested names granted to this repository and role reach Pi, never landing or the sandbox`, () => {
		const { home, folder, legacy, watch } = fixture(platform);
		const path = join(home, "trusted tool.ts");
		writeFileSync(path, SOURCE);
		const audit = grant("audit", path);
		const both = { extensionGrants: [audit] };
		const allowed = [...legacy, path];
		assert.deepEqual(watch({})("builder"), legacy);
		assert.deepEqual(watch({})("builder", ["audit"]), legacy);
		assert.deepEqual(watch(both, OTHER)("builder", ["audit"]), legacy);
		const launch = watch(both);
		assert.deepEqual(launch("builder"), legacy);
		assert.deepEqual(launch("builder", ["other"]), legacy);
		assert.deepEqual(launch("builder", ["audit", "other"]), allowed);
		assert.deepEqual(launch("reviewer", ["audit"]), allowed);
		assert.deepEqual(launch("maintainer", ["audit"]), legacy);
		const upkeep = watch({ extensionGrants: [{ ...audit, roles: ["maintainer"] }] });
		assert.deepEqual(upkeep("builder", ["audit"]), legacy);
		assert.deepEqual(upkeep("reviewer", ["audit"]), legacy);
		assert.deepEqual(upkeep("maintainer", ["audit"]), allowed);
		const sandbox = readFileSync(join(folder.record, SANDBOX_SETTINGS_FILE), "utf8");
		assert.ok(!sandbox.includes(path) && !sandbox.includes(SHA));
	});

	test(`${platform}: a bad package is logged and skipped without withdrawing its valid sibling`, () => {
		const { home, lines, legacy, watch, folder } = fixture(platform);
		const writable = join(home, "cache");
		const checkout = join(home, "tree");
		mkdirSync(writable);
		mkdirSync(checkout);
		writeFileSync(join(checkout, ".git"), "gitdir: elsewhere");
		const source = (root: string) => {
			const path = join(root, "audit.ts");
			writeFileSync(path, SOURCE);
			return path;
		};
		const valid = source(home);
		const alias = join(home, "alias.ts");
		symlinkSync(source(writable), alias);
		const extensionGrants = [
			grant("valid", valid),
			grant("wrong", source(join(home, "provider"))),
			grant("gone", join(home, "gone")),
			grant("cache", join(writable, "audit.ts")),
			grant("checkout", source(checkout)),
			grant("current", source(folder.code)),
			grant("alias", alias),
		];
		const launch = watch({ extensionGrants, writableFolders: [writable] });
		writeFileSync(join(home, "provider", "audit.ts"), "changed");
		assert.deepEqual(
			launch(
				"builder",
				extensionGrants.map(({ name }) => name),
			),
			[...legacy, valid],
		);
		const log = lines.join("\n");
		for (const why of [
			/wrong.*sha256 mismatch/,
			/gone.*missing/,
			/cache.*writableFolders/,
			/checkout.*Git checkout/,
			/current.*runs folder/,
			/alias.*links/,
		]) {
			assert.match(log, why);
		}
	});

	test(`${platform}: a pinned package manifest cannot send Pi outside its package`, () => {
		const { home, legacy, watch, lines } = fixture(platform);
		const path = join(home, "bundle");
		mkdirSync(path);
		writeFileSync(join(home, "outside.ts"), SOURCE);
		writeFileSync(join(path, "index.ts"), SOURCE, { mode: 0o600 });
		const launch = (entry: string) => {
			const text = JSON.stringify({ pi: { extensions: [entry] } });
			writeFileSync(join(path, "package.json"), text, { mode: 0o600 });
			const entries = [
				["index.ts", 0o600, SHA],
				["package.json", 0o600, hash("sha256", text)],
			];
			const sha256 = hash("sha256", JSON.stringify(entries));
			return watch({ extensionGrants: [{ ...grant("audit", path), sha256 }] })("builder", ["audit"]);
		};
		assert.deepEqual(launch("./index.ts"), [...legacy, path]);
		assert.deepEqual(launch("../outside.ts"), legacy);
		assert.match(lines.at(-1) ?? "", /pi.extensions/);
	});

	test(`${platform}: a directory pin covers names, modes and nested files; links and revocation fail closed`, () => {
		const { home, lines, legacy, watch, write } = fixture(platform);
		const path = join(home, "audit");
		const member = join(path, "lib", "check.ts");
		mkdirSync(join(path, "lib"), { recursive: true });
		writeFileSync(member, SOURCE, { mode: 0o600 });
		writeFileSync(join(path, "index.ts"), SOURCE, { mode: 0o600 });
		const entries = [
			["index.ts", 0o600, SHA],
			["lib/check.ts", 0o600, SHA],
		];
		const sha256 = hash("sha256", JSON.stringify(entries));
		const grants = { extensionGrants: [{ ...grant("audit", path), sha256 }] };
		const launch = watch(grants);
		const start = () => launch("reviewer", ["audit"]);
		assert.deepEqual(start(), [...legacy, path]);
		writeFileSync(member, "changed");
		assert.deepEqual(start(), legacy);
		assert.match(lines.at(-1) ?? "", /sha256 mismatch/);
		writeFileSync(member, SOURCE);
		write({});
		assert.deepEqual(start(), legacy);
		assert.match(lines.at(-1) ?? "", /grant changed/);
		write({ ...grants, writableFolders: [join(path, "lib")] });
		assert.deepEqual(start(), legacy);
		assert.match(lines.at(-1) ?? "", /writableFolders/);
		write(grants);
		linkSync(member, join(home, "copy"));
		assert.deepEqual(start(), legacy);
		assert.match(lines.at(-1) ?? "", /single-link/);
	});
}
