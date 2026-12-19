import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { limenWorld } from "./limen-world.ts";
import { scriptedTerminal } from "./scripted-terminal.ts";

const CONFIG = {
	repositories: ["sensitive/project"],
	places: ["sensitive-place"],
	engine: { model: "sensitive-model" },
	commandVariables: { SENSITIVE_TOKEN: "sensitive-token" },
};
const builder = { id: 791355, name: "sensitive builder", slug: "sensitive-builder" };
const reviewer = { id: 791356, name: "sensitive reviewer", slug: "sensitive-reviewer" };

function previewWorld(t: TestContext, platform = "darwin") {
	const { parts, calls, printed, errors } = limenWorld();
	const home = realpathSync(parts.watch.home);
	const environment: Record<string, string> = { GH_TOKEN: "sensitive-token" };
	const forbidden = () => assert.fail("No watch, Git, GitHub, key store or model");
	const network = t.mock.method(globalThis, "fetch", forbidden);
	const watch = { ...parts.watch, environment, platform, home, store: forbidden, gh: forbidden, git: forbidden };
	t.after(() => {
		assert.equal(network.mock.callCount(), 0);
		assert.deepEqual([calls, printed, errors], [[], [], []]);
	});
	async function preview(expected = 0, args = ["--setup"]) {
		const script = scriptedTerminal();
		const code = await dispatch(["doctor", ...args], {
			...parts,
			terminal: script.terminal,
			watch,
			stopSignal: forbidden,
		});
		const output = script.shown().replaceAll(/\s+/g, " ");
		assert.equal(code, expected, output);
		assert.doesNotMatch(output, /sensitive|79135|ENOENT|EACCES|ELOOP/i);
		assert.ok(!output.includes(home));
		return output;
	}
	const put = (file: string, value: unknown) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, JSON.stringify(value));
	};
	return { preview, home, environment, put, ...limenPlacesOf(watch) };
}

test("a fresh home gets the same offline first-run plan twice and stays empty", async (t) => {
	const { home, preview } = previewWorld(t);
	const plan = await preview();
	assert.equal(await preview(), plan);
	assert.deepEqual(readdirSync(home), []);
	assert.match(plan, /offline.*not a readiness check/i);
	assert.match(plan, /Machine configuration: absent.*App entries: absent.*Next: Check the tools/);
	assert.match(plan, /Unknown: .*network.*App installations.*sandbox.*repository policy.*model/);
	assert.match(plan, /1\. .*Node 24.*Git.*gh.*Pi.*sandbox-exec.*docs\/getting-started.md/);
	assert.match(plan, /2\. .*docs\/github-apps.md.*builder.*reviewer.*private test repo/);
	assert.match(plan, /3\. .*limen repo add OWNER\/REPO --review always --merge owner.*--yes/);
	assert.match(plan, /4\. .*one slot.*one place.*desk.*run:desk.*limen repo add OWNER\/REPO --no-prepare /);
	assert.match(plan, /--no-prepare skips another setup PR.*Inspect the plan.*--yes only .*missing labels.*5\./);
	assert.match(plan, /5\. Run limen doctor\. .*cost money.*limen doctor --engine/);
	assert.match(plan, /6\. .*limen watch.*foreground.*review.*run:desk.*service/);
});

test("partial setup distinguishes a missing App, a pending repository and an existing machine", async (t) => {
	const { preview, environment, home, put } = previewWorld(t, "linux");
	environment.XDG_CONFIG_HOME = join(home, "sensitive-config");
	environment.LIMEN_CONFIG = join(home, "sensitive-machine.json");
	const { appsFile, configFile } = limenPlacesOf({ home, environment });
	put(appsFile, { builder });
	assert.match(await preview(), /App entries: incomplete \(missing reviewer\).*Next: Locate/);
	put(appsFile, { builder, reviewer });
	const plan = await preview();
	assert.match(plan, /Machine configuration: absent.*App entries: present.*Next: .*installations.*repo add/);
	assert.match(plan, /bubblewrap/);
	assert.doesNotMatch(plan, /apps create/);
	put(configFile, CONFIG);
	put(appsFile, { reviewer });
	assert.match(await preview(), /Machine configuration: present.*App entries: incomplete \(missing builder\)/);
});

test("a configured machine gets no install plan and opens only the two metadata files", async (t) => {
	const { preview, put, configFile, appsFile, keys } = previewWorld(t);
	put(configFile, CONFIG);
	assert.match(await preview(), /Machine configuration: present.*App entries: absent.*Next: .*Apps/);
	put(appsFile, { builder, reviewer });
	put(join(keys, `${builder.slug}.key`), "sensitive-key");
	const opens = t.mock.method(fs, "openSync");
	const whole = t.mock.method(fs, "readFileSync");
	syncBuiltinESMExports();
	try {
		const plan = await preview();
		assert.match(plan, /Machine configuration: present.*App entries: present.*Next: .*limen doctor/);
		assert.doesNotMatch(plan, /apps create|repo add|--yes|\bverified\b/i);
		assert.equal(whole.mock.callCount(), 0);
		const files = opens.mock.calls
			.filter(({ arguments: [, flags] }) => !(Number(flags) & fs.constants.O_DIRECTORY))
			.map(({ arguments: [path] }) => basename(String(path)));
		assert.deepEqual(files.sort(), [basename(appsFile), basename(configFile)]);
	} finally {
		t.mock.restoreAll();
		syncBuiltinESMExports();
	}
});

test("invalid data and unsafe files stop the plan instead of suggesting a fresh installation", async (t) => {
	const { preview, put, configFile, appsFile, keys, environment } = previewWorld(t);
	put(configFile, { ...CONFIG, "sensitive-field": true });
	assert.match(await preview(1), /Machine configuration: invalid.*Next: .*docs\/reference.md/);
	writeFileSync(configFile, "{sensitive");
	assert.match(await preview(1), /configuration: invalid/);
	put(configFile, CONFIG);
	for (const apps of [{ builder: { id: "sensitive" } }, { builder, reviewer: builder }]) {
		put(appsFile, apps);
		const plan = await preview(1);
		assert.match(plan, /App entries: invalid.*Next: .*docs\/github-apps.md/);
		assert.doesNotMatch(plan, /apps create|repo add|--yes|--engine|limen watch/);
	}
	put(appsFile, { builder, reviewer });
	const key = join(keys, "sensitive.key");
	put(key, CONFIG);
	environment.LIMEN_CONFIG = key;
	assert.match(await preview(1), /configuration: unknown/);
	environment.LIMEN_CONFIG = `${configFile}.link.json`;
	symlinkSync(key, environment.LIMEN_CONFIG);
	assert.match(await preview(1), /configuration: unknown/);
});

test("unsupported platforms get no watch or sandbox workaround", async (t) => {
	const { preview } = previewWorld(t, "win32");
	const plan = await preview(1);
	assert.match(plan, /unsupported.*macOS.*Linux/i);
	assert.doesNotMatch(plan, /limen watch|--engine|repo add/);
});

test("setup takes no arguments, including other doctor modes in either order", async (t) => {
	const { preview } = previewWorld(t);
	const modes = ["--engine", "--repo", "--inbox", "--readiness", "--admission", "--capacity"];
	for (const flag of [...modes, "--json", "--setup", "--yes", "--", "sensitive"]) {
		assert.match(await preview(2, [flag, "--setup"]), /--setup alone/);
		assert.match(await preview(2, ["--setup", flag]), /--setup alone/);
	}
	assert.match(await preview(2, ["--setup=sensitive", "--engine"]), /--setup alone/);
});

test("the real setup entry needs neither write nor child process permission", (t) => {
	const { home, put, configFile, appsFile } = previewWorld(t);
	put(configFile, CONFIG);
	put(appsFile, { builder, reviewer });
	const child = spawnSync(
		process.execPath,
		["--permission", "--allow-fs-read=*", "bin/limen.ts", "doctor", "--setup"],
		{
			env: { HOME: home },
			encoding: "utf8",
		},
	);
	assert.equal(child.status, 0, child.stderr);
	assert.match(child.stdout, /Machine configuration: present.*App entries: present/);
	assert.doesNotMatch(child.stdout + child.stderr, /sensitive/);
});
