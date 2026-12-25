import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { dispatch } from "../bin/dispatch.ts";
import { machineFactsOf } from "../bin/parts.ts";
import { QUIET_AND_UNTRUSTED } from "../host/engine.ts";
import { type Answer, type Call, timeOutOf } from "../host/exec.ts";
import { settingsOf } from "../host/settings.ts";
import { runChecks } from "../machine/check.ts";
import { ENGINE_ANSWERS_WITHIN_MS, engineProbeArgv } from "../machine/check-engine.ts";
import { PROFILE_OF_THE_PROBE } from "../machine/check-sandbox.ts";
import { doctorChecks } from "../machine/checks.ts";
import { readingOf } from "../machine/reading.ts";
import { okText } from "./fake-gh.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { installBoth, machineWorld, repository } from "./machine-world.ts";
import {
	homeOfAnOwnerWhoUsesGemini,
	PACKAGE_OF_ANTIGRAVITY,
	PACKAGE_OF_THE_CLAUDE_BRIDGE,
	packageOnTheDisk,
} from "./provider-packages.ts";

const github = await fakeGitHubOfThisFile();

const PROMPT = "Answer with one word: ready";
const piAnswering = (probe: Answer) => (call: Call) => (call.argv.includes("--version") ? okText("1.5.0\n") : probe);

async function machineFindings(world: ReturnType<typeof machineWorld>, engine: boolean | string = false) {
	const reading = readingOf(machineFactsOf(world.parts));
	return new Map((await runChecks(doctorChecks(reading, { engine }))).map((finding) => [finding.id, finding]));
}

test("the checks of the machine run in this order, and only those that a run cannot do without are required", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"] } });
	const findings = await machineFindings(world);
	assert.deepEqual(
		[...findings.values()].map(({ id, required }) => `${id} ${required}`),
		[
			"node true",
			"git true",
			"gh true",
			"pi true",
			"config true",
			"sandbox true",
			"node-inside false",
			"runs-folder false",
			"web-research false",
			"meshy false",
			"builder true",
			"reviewer false",
			"engine false",
		],
	);
	const probes = world.calls.filter(({ binary }) => binary === "/usr/bin/sandbox-exec").map(({ call }) => call.argv);
	assert.deepEqual(
		probes.map((argv) => [argv[0], argv.slice(2)]),
		[["-f", ["/usr/bin/true"]]],
	);
});

test("the probe of sandbox-exec names no built-in profile: it gives a file with -f, as a run does, and removes it", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"] } });
	const profiles: string[] = [];
	world.answers["/usr/bin/sandbox-exec"] = (call) => {
		profiles.push(readFileSync(String(call.argv[1]), "utf8"));
		return okText();
	};
	const findings = await machineFindings(world);
	const [probe] = world.calls.filter(({ binary }) => binary === "/usr/bin/sandbox-exec");
	assert.deepEqual(
		[findings.get("sandbox")?.status, probe?.call.argv[0], probe?.call.argv[2], profiles],
		["pass", "-f", "/usr/bin/true", [PROFILE_OF_THE_PROBE]],
	);
	assert.equal(existsSync(String(probe?.call.argv[1])), false);
});

test("the line Sandbox says how many Mach services the configuration adds to those of every run, and names them", async () => {
	const services = ["com.apple.cfprefsd.daemon", "org.chromium.*"];
	const opened = machineWorld(github, { config: { repositories: ["octo/alpha"], machServices: services } });
	assert.equal(
		(await machineFindings(opened)).get("sandbox")?.detail,
		"sandbox-exec runs. The configuration adds 2 Mach services to those of every run: com.apple.cfprefsd.daemon, org.chromium.*. It adds no Unix socket. It adds no variable to the environment of a command.",
	);
	const one = machineWorld(github, { config: { repositories: ["octo/alpha"], machServices: ["org.chromium.*"] } });
	assert.equal(
		(await machineFindings(one)).get("sandbox")?.detail,
		"sandbox-exec runs. The configuration adds 1 Mach service to those of every run: org.chromium.*. It adds no Unix socket. It adds no variable to the environment of a command.",
	);
});

test("the line Sandbox says how many Unix sockets the configuration adds, and names them", async () => {
	const sockets = ["/home/a/helper.sock", "/private/var/run/other.sock"];
	const two = machineWorld(github, { config: { repositories: ["octo/alpha"], localSockets: sockets } });
	assert.equal(
		(await machineFindings(two)).get("sandbox")?.detail,
		"sandbox-exec runs. The configuration adds no Mach service to those of every run. It adds 2 Unix sockets: /home/a/helper.sock, /private/var/run/other.sock. It adds no variable to the environment of a command.",
	);
	const one = machineWorld(github, {
		config: { repositories: ["octo/alpha"], localSockets: ["/home/a/helper.sock"] },
	});
	assert.equal(
		(await machineFindings(one)).get("sandbox")?.detail,
		"sandbox-exec runs. The configuration adds no Mach service to those of every run. It adds 1 Unix socket: /home/a/helper.sock. It adds no variable to the environment of a command.",
	);
});

test("the line Sandbox says how many variables the configuration adds to the environment of each command, and names them", async () => {
	const commandVariables = { RUSTUP_HOME: "/home/a/.rustup", CARGO_HOME: "/home/a/.cargo" };
	const two = machineWorld(github, { config: { repositories: ["octo/alpha"], commandVariables } });
	assert.equal(
		(await machineFindings(two)).get("sandbox")?.detail,
		"sandbox-exec runs. The configuration adds no Mach service to those of every run. It adds no Unix socket. It adds 2 variables to the environment of each command: RUSTUP_HOME, CARGO_HOME.",
	);
	const one = machineWorld(github, { config: { repositories: ["octo/alpha"], commandVariables: { A: "x" } } });
	assert.equal(
		(await machineFindings(one)).get("sandbox")?.detail,
		"sandbox-exec runs. The configuration adds no Mach service to those of every run. It adds no Unix socket. It adds 1 variable to the environment of each command: A.",
	);
});

test("git and the sandbox fail with the fix to type, and a sandbox that the configuration turns off is not required", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"] } });
	world.answers.git = { status: 127, stdout: "", stderr: "spawnSync git ENOENT" };
	world.answers["/usr/bin/sandbox-exec"] = {
		status: 71,
		stdout: "",
		stderr: "sandbox_apply: Operation not permitted\n",
	};
	const findings = await machineFindings(world);
	assert.deepEqual(findings.get("git"), {
		id: "git",
		title: "Git",
		required: true,
		status: "fail",
		detail: "git is not on PATH.",
		fix: "Install Git: xcode-select --install (or brew install git).",
	});
	assert.equal(
		findings.get("sandbox")?.detail,
		"/usr/bin/sandbox-exec did not run a command: sandbox_apply: Operation not permitted",
	);
	const none = machineWorld(github, { config: { repositories: ["octo/alpha"], sandbox: "none" } });
	const without = await machineFindings(none);
	assert.deepEqual(
		[without.get("sandbox")?.required, without.get("sandbox")?.status, without.get("sandbox")?.detail],
		[false, "pass", "none. The configuration of this machine names none. A run works on the host, with your account."],
	);
	assert.equal(
		none.calls.some(({ binary }) => binary === "/usr/bin/sandbox-exec"),
		false,
	);
});

const CLAUDE_BRIDGE = { path: tmpdir(), providers: ["pi-claude"] };

test("the engine probe gives Pi the provider, the model and the thinking of a run, one prompt, and no session, tool or extension of its own", () => {
	assert.deepEqual(engineProbeArgv({ provider: "openai", model: "gpt-x", thinking: "low" }, CLAUDE_BRIDGE), [
		"--print",
		"--no-session",
		"--no-tools",
		...QUIET_AND_UNTRUSTED,
		"--provider",
		"openai",
		"--model",
		"gpt-x",
		"--thinking",
		"low",
		PROMPT,
	]);
	const claude = { provider: "pi-claude", model: "m", thinking: "high" };
	assert.deepEqual(engineProbeArgv(claude, CLAUDE_BRIDGE).slice(7, 9), ["-e", CLAUDE_BRIDGE.path]);
	assert.throws(
		() => engineProbeArgv(claude, { ...CLAUDE_BRIDGE, path: undefined }),
		/needs the package pi-claude-bridge/,
	);
});

const OFF_IN_PI =
	"The provider's own tools: off, because the provider is part of Pi, which has no tools but those of the run.";
const OFF_IN_THE_BRIDGE =
	"The provider's own tools: off, because the bridge removes the tools of Claude Code when it gets the tools of a run.";
const UNKNOWN = "The provider's own tools: unknown, because Limen does not know the package of this provider.";

function withTheBridge(world: ReturnType<typeof machineWorld>) {
	const folder = join(world.home, ".pi", "agent", "npm", "node_modules", "pi-claude-bridge");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, "package.json"), JSON.stringify({ name: PACKAGE_OF_THE_CLAUDE_BRIDGE, version: "5.5.0" }));
}

test("with no engine field the check asks the model that a run uses, and names it", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], engine: { thinking: "low" } } });
	withTheBridge(world);
	world.answers.pi = piAnswering(okText("ready\n"));
	const run = settingsOf(undefined, { machine: undefined, places: undefined }, world.parts.watch).model;
	const expected = { ...run, thinking: "low" };
	assert.equal(
		(await machineFindings(world, true)).get("engine")?.detail,
		`provider ${expected.provider}, model ${expected.model}, thinking low answered. ${OFF_IN_THE_BRIDGE}`,
	);
	const probe = world.calls.find(({ call }) => call.argv.includes("--print"));
	const argv = probe?.call.argv ?? [];
	const valueAfter = (flag: string) => argv[argv.indexOf(flag) + 1];
	assert.deepEqual(
		[valueAfter("--provider"), valueAfter("--model"), valueAfter("--thinking")],
		Object.values(expected),
	);
});

test("the engine check runs only with --engine, asks Pi once within 90 s, and names the model and the last line of a failure", async () => {
	const skipped = await machineFindings(machineWorld(github, { config: { repositories: ["octo/alpha"] } }));
	assert.equal(
		skipped.get("engine")?.detail,
		"Not run: it asks the model one short question. Run: limen doctor --engine",
	);
	const engine = { provider: "openai", model: "gpt-x", thinking: "high" };
	const named = machineWorld(github, { config: { repositories: ["octo/alpha"], engine } });
	named.answers.pi = piAnswering({
		status: 1,
		stdout: "",
		stderr: "Loading...\nError: No API key for provider openai\n",
	});
	assert.deepEqual((await machineFindings(named, true)).get("engine"), {
		id: "engine",
		title: "Engine",
		required: true,
		status: "fail",
		detail: `provider openai, model gpt-x, thinking high failed: Error: No API key for provider openai. ${OFF_IN_PI}`,
		fix: 'Log in to that provider in Pi, or name another model in the field "engine" of the configuration file.',
	});
	const probe = named.calls.filter(({ binary, call }) => binary === "pi" && call.argv.includes("--print"));
	assert.equal(probe.length, 1);
	assert.equal(probe[0]?.call.timeoutMs, ENGINE_ANSWERS_WITHIN_MS);
	named.answers.pi = (call: Call) => {
		if (call.argv.includes("--version")) {
			return okText("1.5.0\n");
		}
		throw timeOutOf("pi", call.argv, ENGINE_ANSWERS_WITHIN_MS);
	};
	assert.equal(
		(await machineFindings(named, true)).get("engine")?.detail,
		`provider openai, model gpt-x, thinking high gave no answer within 90 s. ${OFF_IN_PI}`,
	);
});

test("the engine check finds the bridge where a run finds it, and fails with that reason when the provider needs it and it is missing", async () => {
	const world = machineWorld(github, {
		config: { repositories: ["octo/alpha"], engine: { provider: "pi-claude", model: "m" } },
	});
	const missing = await machineFindings(world, true);
	assert.match(missing.get("engine")?.detail ?? "", /^The provider pi-claude needs the package pi-claude-bridge/);
	withTheBridge(world);
	world.answers.pi = piAnswering(okText("ready\n"));
	assert.equal((await machineFindings(world, true)).get("engine")?.status, "pass");
	const probe = world.calls.filter(({ call }) => call.argv.includes("--print")).at(-1);
	assert.deepEqual(probe?.call.argv.slice(7, 9), [
		"-e",
		join(world.home, ".pi", "agent", "npm", "node_modules", "pi-claude-bridge"),
	]);
});

test("the engine check uses the bridge and the providers that the configuration names, and does not search", async () => {
	const named = mkdtempSync(join(tmpdir(), "limen-named-bridge-"));
	const engine = { provider: "claude-bridge", model: "m", bridge: named, bridgeProviders: ["claude-bridge"] };
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], engine } });
	withTheBridge(world);
	world.answers.pi = piAnswering(okText("ready\n"));
	assert.equal((await machineFindings(world, true)).get("engine")?.status, "warning");
	const probe = world.calls.filter(({ call }) => call.argv.includes("--print")).at(-1);
	assert.deepEqual(probe?.call.argv.slice(7, 9), ["-e", named]);
	const gone = join(named, "gone");
	const missing = machineWorld(github, {
		config: { repositories: ["octo/alpha"], engine: { ...engine, bridge: gone } },
	});
	withTheBridge(missing);
	const finding = (await machineFindings(missing, true)).get("engine");
	assert.equal(finding?.status, "fail");
	assert.equal(finding?.detail, `The provider claude-bridge needs the bridge, and its path ${gone} does not exist.`);
	const notNeeded = machineWorld(github, {
		config: { repositories: ["octo/alpha"], engine: { ...engine, provider: "pi-claude", bridge: gone } },
	});
	notNeeded.answers.pi = piAnswering(okText("ready\n"));
	assert.equal((await machineFindings(notNeeded, true)).get("engine")?.status, "pass");
	const asked = notNeeded.calls.filter(({ call }) => call.argv.includes("--print")).at(-1);
	assert.equal(asked?.call.argv.includes("-e"), false);
});

const TWO_PROFILES = {
	repositories: ["octo/alpha"],
	engine: { provider: "standard", model: "default-model", thinking: "high" },
	engines: {
		deep: { provider: "one", model: "large-model", thinking: "high", extensions: [tmpdir()] },
		quick: { provider: "two", model: "small-model", thinking: "off" },
	},
};
const modelsAsked = (world: ReturnType<typeof machineWorld>) =>
	world.calls
		.filter(({ binary, call }) => binary === "pi" && call.argv.includes("--print"))
		.map(({ call }) => call.argv[call.argv.indexOf("--model") + 1]);
const engineFindings = (findings: Awaited<ReturnType<typeof machineFindings>>) =>
	[...findings.values()].filter(({ id }) => id.startsWith("engine")).map(({ id, status }) => `${id} ${status}`);

test("--engine asks the default engine and each profile once, and --engine with a name asks that profile alone, with the extensions of a run", async () => {
	const all = machineWorld(github, { config: TWO_PROFILES });
	all.answers.pi = piAnswering(okText("ready\n"));
	assert.deepEqual(engineFindings(await machineFindings(all, true)), [
		"engine pass",
		"engine:deep warning",
		"engine:quick pass",
	]);
	assert.deepEqual(modelsAsked(all), ["default-model", "large-model", "small-model"]);
	const one = machineWorld(github, { config: TWO_PROFILES });
	one.answers.pi = piAnswering(okText("ready\n"));
	const findings = await machineFindings(one, "Deep");
	assert.deepEqual(engineFindings(findings), ["engine:deep warning"]);
	assert.equal(
		findings.get("engine:deep")?.detail,
		`provider one, model large-model, thinking high answered. ${UNKNOWN}`,
	);
	assert.deepEqual(modelsAsked(one), ["large-model"]);
	const argv = one.calls.filter(({ call }) => call.argv.includes("--print")).at(-1)?.call.argv ?? [];
	assert.ok(argv.includes("--no-extensions"));
	assert.deepEqual(argv.slice(7, 9), ["-e", tmpdir()]);
	const none = machineWorld(github, { config: TWO_PROFILES });
	assert.deepEqual(engineFindings(await machineFindings(none)), ["engine skipped"]);
	assert.deepEqual(modelsAsked(none), []);
});

const geminiProfile = (extension: string) => ({
	repositories: ["octo/alpha"],
	engines: {
		gemini: { provider: "antigravity-acp", model: "gemini-3.8-flash", thinking: "low", extensions: [extension] },
	},
});

test("--engine asks Gemini with the settings that a run gets, says that its own tools are off, and leaves nothing behind", async () => {
	const world = machineWorld(github, { config: geminiProfile(packageOnTheDisk(PACKAGE_OF_ANTIGRAVITY, "0.1.27")) });
	const owner = homeOfAnOwnerWhoUsesGemini();
	Object.assign(world.parts.watch.environment, { PI_CODING_AGENT_DIR: owner.agent });
	const asked: { readonly folder: string; readonly enabledTools: unknown }[] = [];
	world.answers.pi = (call: Call) => {
		if (call.argv.includes("--version")) {
			return okText("1.5.0\n");
		}
		const folder = call.environment?.PI_CODING_AGENT_DIR ?? "";
		const settings = JSON.parse(readFileSync(join(folder, "antigravity-acp-provider", "config.json"), "utf8"));
		asked.push({ folder, enabledTools: settings.enabledTools });
		return okText("ready\n");
	};
	const finding = (await machineFindings(world, "gemini")).get("engine:gemini");
	assert.equal(finding?.status, "pass");
	assert.match(finding?.detail ?? "", /answered\. The provider's own tools: off, because the settings of the run give/);
	assert.deepEqual(
		asked.map(({ enabledTools }) => enabledTools),
		[[]],
	);
	assert.equal(existsSync(asked[0]?.folder ?? owner.agent), false);
	assert.ok(existsSync(join(owner.login, "acp_token.json")), "the login of the owner is still there");
});

test("--engine warns about an old Gemini package that a run still uses, and fails a new engine whose own tools are on without asking it", async () => {
	const old = machineWorld(github, { config: geminiProfile(packageOnTheDisk(PACKAGE_OF_ANTIGRAVITY, "0.1.23")) });
	old.answers.pi = piAnswering(okText("ready\n"));
	const warned = (await machineFindings(old, "gemini")).get("engine:gemini");
	assert.equal(warned?.status, "warning");
	assert.match(warned?.detail ?? "", /answered\. The provider's own tools: on, because .* 0\.1\.23 has no setting/);
	assert.match(warned && "fix" in warned ? warned.fix : "", /^Install pi-antigravity-acp-provider 0\.1\.24 or later/);
	const extensions = [packageOnTheDisk("pi-antigravity", "0.17.0")];
	const added = { provider: "antigravity", model: "large-model", thinking: "low", extensions };
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], engines: { added } } });
	const refused = (await machineFindings(world, "added")).get("engine:added");
	assert.equal(refused?.status, "fail");
	assert.match(refused?.detail ?? "", /is refused\. The provider's own tools: on, because pi-antigravity lets/);
	assert.match(refused && "fix" in refused ? refused.fix : "", /^Use pi-antigravity-acp-provider for Gemini/);
	assert.deepEqual(modelsAsked(world), []);
});

const LARGE_MODEL_FAILS = (call: Call) =>
	call.argv.includes("large-model")
		? { status: 1, stdout: "", stderr: "Error: Unknown provider\n" }
		: okText(call.argv.includes("--version") ? "1.5.0\n" : "ready\n");

test("limen doctor --engine ends with 1 when one engine fails, names its field and the command to run again, and ends with 0 without the flag", async () => {
	const doctor = async (...args: string[]) => {
		const world = machineWorld(github, { config: TWO_PROFILES, repositories: [repository("octo/alpha")] });
		installBoth(github, "octo", ["alpha"]);
		world.answers.pi = LARGE_MODEL_FAILS;
		const code = await dispatch(["doctor", ...args, "--json"], world.parts);
		const { passed, checks, next } = JSON.parse(world.script.shown());
		const failed = checks.filter((check: { status: string }) => check.status === "fail");
		return { code, passed, failed, next: next.command, asked: modelsAsked(world) };
	};
	const all = await doctor("--engine");
	assert.deepEqual([all.code, all.passed, all.next], [1, false, "limen doctor --engine deep"]);
	assert.deepEqual(all.failed, [
		{
			id: "engine:deep",
			title: "Engine deep",
			required: true,
			status: "fail",
			detail: `provider one, model large-model, thinking high failed: Error: Unknown provider. ${UNKNOWN}`,
			fix: 'Log in to that provider in Pi, or name another model in the field "engines.deep" of the configuration file.',
		},
	]);
	const deep = await doctor("--engine", "deep");
	assert.deepEqual([deep.code, deep.asked], [1, ["large-model"]]);
	const quick = await doctor("--engine", "quick", "--repo", "octo/alpha");
	assert.deepEqual([quick.code, quick.passed, quick.asked], [0, true, ["small-model"]]);
	const without = await doctor();
	assert.deepEqual([without.code, without.asked], [0, []]);
	const unknown = await doctor("--engine", "other");
	assert.deepEqual([unknown.code, unknown.asked], [1, []]);
	assert.equal(
		unknown.failed[0].detail,
		"The configuration defines no engine profile other. Its profiles: deep, quick.",
	);
});

test("limen doctor --engine ends with 1 when the default engine fails, and a second name is wrong usage", async () => {
	const config = { ...TWO_PROFILES, engine: { ...TWO_PROFILES.engine, model: "large-model" }, engines: {} };
	const world = machineWorld(github, { config, repositories: [repository("octo/alpha")] });
	installBoth(github, "octo", ["alpha"]);
	world.answers.pi = LARGE_MODEL_FAILS;
	assert.equal(await dispatch(["doctor", "--engine"], world.parts), 1);
	assert.ok(
		world.script.lines().includes("  limen doctor --engine  Run it again after the fix of the engine."),
		world.script.shown(),
	);
	const wrong = machineWorld(github, { config });
	assert.equal(await dispatch(["doctor", "--engine", "deep", "quick"], wrong.parts), 2);
	assert.match(wrong.script.shown(), /^limen: Unexpected argument 'quick'/);
});

test("gh that is not installed, a key that is not in the key folder and a configuration that the read refuses each fail with what to do", async () => {
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], colour: "red" } });
	world.gh.installed = false;
	world.store.secrets.delete("limen-builder-octo");
	const findings = await machineFindings(world);
	const shown = (id: string) => {
		const finding = findings.get(id);
		return finding === undefined || !("fix" in finding) ? "none" : `${finding.detail} | ${finding.fix}`;
	};
	assert.equal(
		shown("gh"),
		"gh is not on PATH. | Install the GitHub CLI (https://cli.github.com), then run: gh auth login",
	);
	assert.equal(
		shown("builder"),
		"Its private key is not in the key folder ~/.config/limen/keys: No secret limen-builder-octo. | limen apps create --owner <login>, or copy ~/.config/limen/apps.json and the folder ~/.config/limen/keys from a machine that has the Apps",
	);
	assert.match(
		shown("config"),
		/^~\/\.config\/limen\/config\.json: the field "colour" is not known; .* \| Correct the field in ~\/\.config\/limen\/config\.json; README\.md, section "Install", shows each field\.$/,
	);
});
