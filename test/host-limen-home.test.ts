import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Environment, limenFoldersOf, limenPlacesOf } from "../host/limen-home.ts";
import { sourceFilesIn } from "./source-files.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const NAMES_OF_THE_HOME = /["'](config|apps)\.json["']|["']runs["']/;

test("the configuration is in ~/.config/limen and the data in ~/.local/share/limen, on every platform", () => {
	const places = limenPlacesOf({ home: "/h", environment: {} });
	assert.deepEqual(places, {
		configFile: "/h/.config/limen/config.json",
		appsFile: "/h/.config/limen/apps.json",
		keys: "/h/.config/limen/keys",
		runs: "/h/.local/share/limen/runs",
		locks: "/h/.local/share/limen/repositories",
		localCopies: "/h/.local/share/limen/runs/.repositories",
		watchLog: "/h/.local/share/limen/watch.log",
	});
});

test("XDG_CONFIG_HOME and XDG_DATA_HOME move the two folders only when each is an absolute path", () => {
	const named = limenFoldersOf({ home: "/h", environment: { XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d" } });
	assert.deepEqual([named.config, named.data], ["/c/limen", "/d/limen"]);
	const relative = limenFoldersOf({ home: "/h", environment: { XDG_CONFIG_HOME: "c", XDG_DATA_HOME: "" } });
	assert.deepEqual([relative.config, relative.data], ["/h/.config/limen", "/h/.local/share/limen"]);
});

test("no place of Limen is ~/.limen or inside it, which Limen 0.1 owns", () => {
	const home = "/h";
	const environments: Environment[] = [{}, { XDG_CONFIG_HOME: home, XDG_DATA_HOME: home }, { XDG_DATA_HOME: "/h/" }];
	for (const environment of environments) {
		const places = limenPlacesOf({ home, environment });
		for (const place of Object.values(places).filter((value) => typeof value === "string")) {
			assert.ok(!`${place}${sep}`.startsWith(`/h/.limen${sep}`), place);
		}
	}
});

test("a place that a variable names wins over the folder of its kind", () => {
	const byLimen = limenPlacesOf({
		home: "/h",
		environment: { LIMEN_CONFIG: "/x/config.json", LIMEN_RUNS_DIR: "/x/runs" },
	});
	assert.deepEqual([byLimen.configFile, byLimen.runs], ["/x/config.json", "/x/runs"]);
	assert.equal(byLimen.appsFile, "/h/.config/limen/apps.json");
	const byXdg = limenPlacesOf({ home: "/h", environment: { XDG_CONFIG_HOME: "/c", XDG_DATA_HOME: "/d" } });
	assert.deepEqual(
		[byXdg.configFile, byXdg.appsFile, byXdg.runs],
		["/c/limen/config.json", "/c/limen/apps.json", "/d/limen/runs"],
	);
});

test("only host/limen-home.ts names a file or folder of the home of Limen, so every other file asks it", () => {
	const folders = ["apps", "bin", "cli", "extension", "github", "host", "loop", "machine"];
	const sources = sourceFilesIn(folders);
	const naming = sources.filter((path) => NAMES_OF_THE_HOME.test(readFileSync(join(root, path), "utf8")));
	assert.deepEqual(naming, [join("host", "limen-home.ts")]);
});
