import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { updateFactsOf } from "../bin/parts.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { releasePaths, selectedCopy } from "../host/release-path.ts";
import { managedRelease } from "../machine/release.ts";
import { limenWorld } from "./limen-world.ts";

const commit = "b".repeat(40);

function installation(xdg: boolean) {
	const world = limenWorld();
	const home = realpathSync(world.parts.watch.home);
	const environment = xdg ? { XDG_DATA_HOME: join(home, "data") } : {};
	const installed = { home, environment };
	const elsewhere = { home, environment: { XDG_DATA_HOME: join(home, "other") } };
	const { anchor, root, current } = releasePaths(installed);
	const release = join(root, commit);
	mkdirSync(anchor, { recursive: true });
	mkdirSync(join(release, ".git"), { recursive: true });
	writeFileSync(join(release, ".git", "limen-release"), `${commit}\n`);
	const runsFolder = join(home, "shared-runs");
	const { configFile } = limenPlacesOf(installed);
	mkdirSync(dirname(configFile), { recursive: true });
	writeFileSync(configFile, JSON.stringify({ repositories: ["octo/alpha"], runsFolder }));
	const parts = (folder: string) => ({
		...world.parts,
		watch: { ...world.parts.watch, ...elsewhere },
		package: { ...world.parts.package, folder },
	});
	return { world, installed, elsewhere, anchor, current, release, runsFolder, parts };
}

for (const xdg of [false, true]) {
	const layout = xdg ? "XDG" : "standard";
	test(`another data home cannot launch the ${layout} Mac anchor or release, even without current`, () => {
		const { installed, elsewhere, anchor, current, release } = installation(xdg);
		assert.equal(selectedCopy(installed, anchor), anchor);
		assert.throws(() => selectedCopy(elsewhere, anchor), /XDG_DATA_HOME/);
		assert.throws(() => selectedCopy(elsewhere, release), /XDG_DATA_HOME/);
		symlinkSync(release, current);
		assert.equal(selectedCopy(installed, anchor), release);
		assert.equal(selectedCopy(installed, release), release);
		assert.throws(() => selectedCopy(elsewhere, anchor), /XDG_DATA_HOME/);
		assert.throws(() => selectedCopy(elsewhere, release), /XDG_DATA_HOME/);
	});

	test(`a shared runsFolder never permits an in-place update of another ${layout} Mac installation`, async () => {
		const { world, anchor, current, release, runsFolder, parts } = installation(xdg);
		symlinkSync(release, current);
		for (const copy of [anchor, release]) {
			assert.equal(updateFactsOf(parts(copy)).runsFolder, runsFolder);
			assert.equal(await dispatch(["update", "--yes"], parts(copy)), 1);
			assert.deepEqual(world.calls, []);
			assert.match(world.script.shown(), /XDG_DATA_HOME/);
		}
		assert.equal(realpathSync(current), release);
	});
}

test("other Mac layouts and Linux copies stay in place", () => {
	const { installed, elsewhere, anchor, current, release, parts } = installation(true);
	symlinkSync(release, current);
	const facts = updateFactsOf(parts(anchor));
	for (const copy of [anchor, release]) {
		assert.equal(managedRelease({ ...facts, ...installed, copy }), true);
		assert.equal(managedRelease({ ...facts, ...installed, copy, platform: "linux" }), false);
		assert.equal(managedRelease({ ...facts, copy, platform: "linux" }), false);
	}
	for (const copy of [
		join(installed.home, "app"),
		join(installed.home, "not-limen", "releases", commit),
		join(dirname(release), "development"),
	]) {
		assert.equal(selectedCopy(elsewhere, copy), copy);
		assert.equal(managedRelease({ ...facts, copy }), false);
	}
});
