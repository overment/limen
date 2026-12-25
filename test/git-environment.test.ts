import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { uncommittedFilesOf } from "../extension/ending.ts";
import { LOCAL_GIT_VARIABLES, withoutLocalGitVariables } from "../extension/git-environment.ts";
import { ENGINE_DEFAULTS, engineEnvironment } from "../host/engine.ts";
import { execOf } from "../host/exec.ts";
import { createRunFolder } from "../host/run-folder.ts";
import { IDENTITY } from "./repository-templates.ts";
import { gitFolder } from "./session.ts";

const HOOK = join(import.meta.dirname, "..", ".githooks", "pre-commit");

type Decoy = { readonly base: string; readonly config: string; readonly variables: Record<string, string> };

function decoyWorktree(): Decoy {
	const base = mkdtempSync(join(tmpdir(), "limen-decoy-"));
	const main = join(base, "main");
	const git = (...argv: string[]) => execFileSync("git", argv, { cwd: main, env: withoutLocalGitVariables() });
	mkdirSync(main);
	git("init", "-q", "--initial-branch=main");
	git(...IDENTITY, "commit", "-q", "--allow-empty", "-m", "First commit");
	git("worktree", "add", "-q", join(base, "worktree"), "-b", "worktree");
	const gitDir = join(main, ".git", "worktrees", "worktree");
	return {
		base,
		config: join(main, ".git", "config"),
		variables: { GIT_DIR: gitDir, GIT_INDEX_FILE: join(gitDir, "index") },
	};
}

function withParentVariables(variables: Record<string, string>, work: () => void): void {
	const before = { ...process.env };
	Object.assign(process.env, variables);
	try {
		work();
	} finally {
		for (const name of Object.keys(variables)) {
			process.env[name] = before[name];
			if (before[name] === undefined) {
				Reflect.deleteProperty(process.env, name);
			}
		}
	}
}

test("a git call of Limen for another folder acts on that folder, and a decoy repository in GIT_DIR stays unchanged", () => {
	const decoy = decoyWorktree();
	const configBefore = readFileSync(decoy.config, "utf8");
	const other = join(decoy.base, "other");
	mkdirSync(other);
	const run = createRunFolder(join(decoy.base, "runs"), "alpha-7-builder-1");
	const choice = {
		binary: "pi",
		...ENGINE_DEFAULTS,
		bridge: { path: undefined, providers: [] },
		environment: process.env,
	};
	let uncommitted: string[] = [];
	let engineVariables: string[] = [];
	withParentVariables(decoy.variables, () => {
		const git = execOf("git");
		assert.equal(git({ argv: ["init", "-q"], cwd: other }).status, 0);
		gitFolder(decoy.base, "helper");
		writeFileSync(join(other, "new.txt"), "new\n");
		assert.equal(git({ argv: ["add", "new.txt"], cwd: other }).status, 0);
		assert.equal(git({ argv: [...IDENTITY, "commit", "-q", "-m", "Add new.txt"], cwd: other }).status, 0);
		writeFileSync(join(other, "late.txt"), "late\n");
		uncommitted = uncommittedFilesOf(other);
		engineVariables = Object.keys(engineEnvironment(choice, { ...run, role: "builder", name: "run" }));
	});
	assert.ok(existsSync(join(other, ".git")), "git init made the other folder a repository");
	assert.ok(existsSync(join(decoy.base, "helper", ".git")), "the test helper made its own folder a repository");
	assert.deepEqual(uncommitted, ["?? late.txt"]);
	assert.deepEqual(
		engineVariables.filter((name) => name in decoy.variables),
		[],
	);
	assert.equal(readFileSync(decoy.config, "utf8"), configBefore);
	assert.equal(execFileSync("git", ["config", "--file", decoy.config, "core.bare"], { encoding: "utf8" }), "false\n");
});

test("the list of local Git variables holds each name that git rev-parse --local-env-vars prints", () => {
	const named = execFileSync("git", ["rev-parse", "--local-env-vars"], { encoding: "utf8" })
		.split("\n")
		.filter(Boolean);
	assert.deepEqual(
		named.filter((name) => !LOCAL_GIT_VARIABLES.some((local) => local === name)),
		[],
	);
});

test("the pre-commit hook starts the check without the local Git variables of the commit", () => {
	const decoy = decoyWorktree();
	const bin = mkdtempSync(join(tmpdir(), "limen-fake-npm-"));
	writeFileSync(join(bin, "npm"), '#!/bin/sh\necho "$*"\nenv\n');
	chmodSync(join(bin, "npm"), 0o755);
	const environment = { ...process.env, ...decoy.variables, GIT_PREFIX: "", PATH: `${bin}:${process.env.PATH}` };
	const hook = spawnSync("sh", [HOOK], { cwd: decoy.base, env: environment, encoding: "utf8" });
	assert.equal(hook.status, 0, hook.stderr);
	const [argv, ...variables] = hook.stdout.split("\n");
	assert.equal(argv, "run --silent check");
	assert.deepEqual(
		variables.filter((line) => LOCAL_GIT_VARIABLES.some((name) => line.startsWith(`${name}=`))),
		[],
	);
	assert.ok(variables.includes(`PATH=${environment.PATH}`));
});

test("the check of finish reads no Git configuration that a live command names in .git/commondir", () => {
	const base = mkdtempSync(join(tmpdir(), "limen-commondir-"));
	const code = gitFolder(base, "code");
	const elsewhere = gitFolder(base, "elsewhere");
	const marker = join(base, "ran-outside-the-sandbox");
	appendFileSync(join(elsewhere, ".git", "config"), `[core]\n\tfsmonitor = "touch '${marker}'; false"\n`);
	writeFileSync(join(code, ".git", "commondir"), `${join(elsewhere, ".git")}\n`);
	writeFileSync(join(code, "left.txt"), "not committed\n");
	assert.deepEqual(uncommittedFilesOf(code), ["?? left.txt"]);
	assert.equal(existsSync(marker), false);
	spawnSync("git", ["status"], { cwd: code, env: withoutLocalGitVariables() });
	assert.equal(existsSync(marker), true, "a plain call of Git runs the command that this configuration names");
});
