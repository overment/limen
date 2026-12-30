import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ShellSpawn } from "../extension/pi-tools.ts";
import { SANDBOX_ARGUMENTS_FILE, SANDBOX_PROFILE_FILE } from "../extension/record.ts";
import { wireSandbox } from "../extension/sandbox.ts";
import { readSandboxSettings } from "../extension/sandbox-settings.ts";
import { artifactsOf } from "../extension/work-folder.ts";
import { generateArtifacts } from "../host/artifact-generation.ts";
import { artifactSlot, withBaseArtifacts } from "../host/base-artifacts.ts";
import { createRunFolder, type RunFolder } from "../host/run-folder.ts";
import { type SandboxChoice, sandboxChoiceOf, writeSandboxSettings } from "../host/sandbox-choice.ts";
import { hostWorld, REPOSITORY } from "./host-world.ts";
import { copyOfEmptyRepository } from "./repository-templates.ts";
import { whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

async function commandFor(folder: RunFolder, platform: string, command: string) {
	const { code, record } = folder;
	const sandbox = readSandboxSettings(record, platform);
	const ownerHome = join(folder.root, "owner");
	const tool = () => ({ name: "tool", execute: async () => undefined });
	const pi = { on() {}, registerTool() {}, setActiveTools() {} };
	let spawn: ShellSpawn | undefined;
	await wireSandbox(
		pi,
		{ sandbox, workingFolder: code, checkouts: [code], role: "builder", recordDir: record, attended: true },
		{
			ownerHome,
			host: { PATH: process.env.PATH, LIMEN_BASE_ARTIFACTS: "untrusted" },
			hasProgram: () => true,
			load: async () => ({
				createBashToolDefinition(cwd, options) {
					spawn = options?.spawnHook({ cwd, command, env: {} });
					return tool();
				},
				createReadToolDefinition: tool,
				createEditToolDefinition: tool,
				createWriteToolDefinition: tool,
			}),
		},
	);
	return spawn;
}

function runAt(runs: string, name: string) {
	const run = createRunFolder(runs, name);
	copyOfEmptyRepository(run.folder.code);
	return run;
}

for (const platform of ["darwin", "linux"]) {
	test(`${platform}: only the selected SHA rides the read-only work mount, with no inherited path on a miss`, async () => {
		const runs = realpathSync(tempFolderOfATest("limen-artifact-mount-"));
		const { folder, record } = runAt(runs, "one");
		const config = { runsFolder: runs };
		const sandbox = sandboxChoiceOf(config, { platform, home: join(runs, "owner") });
		writeSandboxSettings(record, sandbox);
		const miss = await commandFor(folder, platform, "true");
		assert.ok(miss);
		assert.equal(miss.env.LIMEN_BASE_ARTIFACTS, undefined);
		const artifactCommit = "a".repeat(40);
		const path = artifactsOf(folder.work, artifactCommit);
		mkdirSync(path, { recursive: true });
		writeSandboxSettings(record, { ...sandbox, artifactCommit });
		const hit = await commandFor(folder, platform, "true");
		assert.equal(hit?.env.LIMEN_BASE_ARTIFACTS, path);
		if (platform === "darwin") {
			const lines = readFileSync(record.path(SANDBOX_PROFILE_FILE), "utf8").split("\n");
			const deny = lines.findIndex((line) => line.startsWith("(deny file-read-data ") && line.includes(`"${runs}"`));
			assert.ok(deny > 0);
			assert.ok(lines.indexOf(`(allow file-read-data (subpath "${folder.work}"))`) > deny);
			assert.ok(!lines.some((line) => line.startsWith("(allow file-write") && line.includes(`"${folder.work}"`)));
			return;
		}
		const args: string[] = JSON.parse(readFileSync(record.path(SANDBOX_ARGUMENTS_FILE), "utf8"));
		const at = args.indexOf(folder.work);
		assert.deepEqual(args.slice(at - 1, at + 2), ["--ro-bind", folder.work, folder.work]);
		assert.equal(args.includes(runs), false);
		assert.equal(args[args.indexOf("LIMEN_BASE_ARTIFACTS") + 1], path);
	});
}

function project(sandbox: SandboxChoice, runsRoot: string, cloneUrl: string) {
	const command = [
		'set -e; test -z "$GH_TOKEN"; set -u',
		"for heading in '# alpha' '## Install'; do",
		'  status=0; grep -Fxq "$heading" README.md || status=$?',
		'  test "$status" -le 1; echo "$heading:$status"',
		'done > "$LIMEN_BASE_ARTIFACTS/report"',
	].join("\n");
	const recipe = { command, toolchainDigest: "c".repeat(64), keep: 2, timeoutMs: 30_000 };
	return { repository: REPOSITORY, sandbox, runsRoot, cloneUrl, baseArtifacts: () => recipe };
}

test(
	"two independent checkouts use one generation and each can only read its own snapshot",
	skippedInsideTheSandbox(
		"a run cannot start a second sandbox",
		whereTheSandboxRuns("generation and consumption need it"),
	),
	async () => {
		const world = hostWorld();
		mkdirSync(world.runsRoot);
		const runsRoot = realpathSync(world.runsRoot);
		const platform = process.platform;
		const sandbox = sandboxChoiceOf({ runsFolder: runsRoot }, { platform, home: world.base });
		const host = project(sandbox, runsRoot, world.bare);
		const commit = world.gitIn(world.bare, "rev-parse", "main");
		const base = { branch: "main", commit, repositoryId: 12345 };
		const stop = new AbortController().signal;
		assert.equal(await generateArtifacts(host, base, stop), "generated");
		const { slot } = artifactSlot(host, base, host.baseArtifacts());
		const limited = {
			...host,
			baseArtifacts: () => ({ ...host.baseArtifacts(), command: "while :; do :; done", timeoutMs: 100 }),
		};
		await assert.rejects(generateArtifacts(limited, base, stop), /timed out/);
		assert.equal(withBaseArtifacts(limited, sandbox, base, world.base), sandbox);
		assert.equal(await generateArtifacts({ ...host, cloneUrl: "missing" }, base, stop), "reused");
		const paths = [join(slot, "content", "report"), join(slot, "receipt.json")];
		const script = [
			"set -eu; echo '## Install' >> README.md",
			"grep -Fxq '## Install' README.md",
			'cd "$LIMEN_BASE_ARTIFACTS"',
			"grep -Fxq '# alpha:0' report",
			"grep -Fxq '## Install:1' report",
			"if touch new || chmod u+w report || rm report; then exit 1; fi",
			...paths.map((path) => `if cat "${path}"; then exit 1; fi`),
		].join("\n");
		for (const name of ["one", "two"]) {
			const { folder, record } = createRunFolder(runsRoot, name);
			world.gitIn(runsRoot, "clone", "--quiet", "--no-local", world.bare, folder.code);
			assert.equal(world.gitIn(folder.code, "rev-parse", "HEAD"), commit);
			const choice = withBaseArtifacts(host, sandbox, base, folder.work);
			writeSandboxSettings(record, choice);
			const shell = await commandFor(folder, platform, script);
			assert.ok(shell);
			const result = spawnSync("/bin/bash", ["-c", shell.command], {
				cwd: shell.cwd,
				env: shell.env,
				encoding: "utf8",
			});
			assert.equal(result.status, 0, result.stderr);
		}
	},
);
