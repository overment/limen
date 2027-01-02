import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { COMMAND_BEFORE_THE_RENAME } from "../host/command-name.ts";
import { releasePaths } from "../host/release-path.ts";
import { remoteWithAnOlderAndThisLimen, updateWorld } from "./update-world.ts";

const git = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const source = remoteWithAnOlderAndThisLimen();
const root = dirname(import.meta.dirname);
const migration = readFileSync(join(root, "MIGRATION.md"), "utf8");
const check = migration.split("```sh\n")[1]?.split("```")[0] ?? "";

function previousSet(home: string, selected: boolean) {
	const { anchor, data, current, root: releases } = releasePaths({ home, environment: {} });
	const bin = join(home, ".local", "bin");
	const launcher = join(bin, COMMAND_BEFORE_THE_RENAME);
	const service = join(home, "service");
	const entry = `bin/${COMMAND_BEFORE_THE_RENAME}.ts`;
	const paths = [service, launcher, anchor];
	mkdirSync(bin, { recursive: true });
	symlinkSync(git, join(bin, "git"));
	mkdirSync(join(anchor, "bin"), { recursive: true });
	writeFileSync(join(anchor, entry), 'console.log("anchor")');
	writeFileSync(
		launcher,
		`#!/bin/sh\nexec node "$HOME/.local/share/limen/${selected ? "current" : "app"}/${entry}" "$@"\n`,
		{ mode: 0o755 },
	);
	writeFileSync(service, `${launcher} watch`);
	const release = join(releases, source.newer);
	const pair = join(data, ".release-pair");
	if (selected) {
		mkdirSync(join(release, "bin"), { recursive: true });
		writeFileSync(join(release, entry), 'console.log("selected")');
		mkdirSync(join(releases, source.older));
		symlinkSync(release, current);
		writeFileSync(pair, `${source.newer} ${source.older}\n`);
		paths.push(current, releases, pair);
	}
	return { paths, launcher, anchor, current, pair, release, service, bin };
}

for (const selected of [false, true]) {
	test(`stopped replacement restores the previous set after a failed start (selection: ${selected})`, () => {
		const world = updateWorld(source, { at: "newer" });
		const home = realpathSync(world.home);
		const old = previousSet(home, selected);
		const launcher = join(old.bin, "limen");
		const env = { HOME: home, PATH: `${old.bin}:${dirname(process.execPath)}:/usr/bin:/bin` };
		const run = (path: string, args: string[], status = 0) => {
			const result = spawnSync(path, args, { env, encoding: "utf8" });
			assert.equal(result.status, status, result.stderr);
			return result.stdout.trim();
		};
		const verify = () => {
			assert.equal(existsSync(launcher), false);
			assert.equal(readFileSync(old.service, "utf8"), `${old.launcher} watch`);
			assert.equal(run(old.launcher, ["version"]), selected ? "selected" : "anchor");
			if (selected) {
				assert.equal(readlinkSync(old.current), old.release);
				assert.equal(readFileSync(old.pair, "utf8"), `${source.newer} ${source.older}\n`);
				assert.ok(existsSync(join(dirname(old.release), source.older)));
			}
		};
		copyFileSync(join(root, "install"), join(world.copy, "install"));
		assert.match(check, /check_entries/);
		for (const [installed, target] of [
			[old.anchor, world.copy],
			[world.copy, old.anchor],
		] as const) {
			const answer = spawnSync("/bin/sh", ["-c", check], { env: { ...env, installed, target }, encoding: "utf8" });
			assert.equal(answer.status, 1);
			assert.match(answer.stderr, /Refuse update or rollback/);
		}
		run(join(world.copy, "install"), [], 1);
		verify();
		for (const path of old.paths) {
			renameSync(path, `${path}.saved`);
		}
		renameSync(world.copy, old.anchor);
		run(join(old.anchor, "install"), []);
		writeFileSync(old.service, `${launcher} watch`);
		assert.equal(run("/bin/sh", ["-c", "command -v limen"]), launcher);
		assert.ok(run(launcher, ["version"]).includes(source.newer.slice(0, 7)));
		const bad = join(home, "invalid.json");
		writeFileSync(bad, "{}");
		run(launcher, ["watch", "--config", bad], 4);
		for (const path of [old.service, launcher, old.anchor]) {
			renameSync(path, `${path}.failed`);
		}
		for (const path of old.paths) {
			renameSync(`${path}.saved`, path);
		}
		verify();
	});
}
