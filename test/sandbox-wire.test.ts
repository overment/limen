import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	symlinkSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import type { EditOperations, ReadOperations, WriteOperations } from "../extension/guarded-files.ts";
import { localChatFileIn } from "../extension/local-chat-grant.ts";
import { localScoutFileIn, scoutTrialFileIn } from "../extension/local-scout-grant.ts";
import type { RunOptions } from "../extension/options.ts";
import type { Events } from "../extension/pi-api.ts";
import { loadPiToolFactories, type PiToolFactories, type ShellOptions, type ToolOfPi } from "../extension/pi-tools.ts";
import { openRunRecord, RESULT_FILE, SCOUT_OFFER_FILE, WORK_INDEX_FILE } from "../extension/record.ts";
import { wireRun } from "../extension/run.ts";
import {
	PROGRAM_OF_EACH_SANDBOX,
	SANDBOX_EXEC,
	TOOLS_OF_A_RUN_IN_THE_SANDBOX,
	wireSandbox,
} from "../extension/sandbox.ts";
import { BWRAP } from "../extension/sandbox-bwrap.ts";
import { readSandboxSettings } from "../extension/sandbox-settings.ts";
import { watchGeneration } from "../extension/watch-lock.ts";
import { FIXED_PROMPT_FILE } from "../extension/work-folder.ts";
import { WORK_INDEX } from "../extension/work-index.ts";
import { ENGINE_DEFAULTS, engineEnvironment } from "../host/engine.ts";
import { limenFoldersOf, limenPlacesOf } from "../host/limen-home.ts";
import { takeWatchLock } from "../host/lock-file.ts";
import {
	sandboxChoiceOf,
	sandboxLine,
	textOfTheSandboxSettings,
	writeSandboxSettings,
} from "../host/sandbox-choice.ts";
import { sandboxForStart } from "../host/settings.ts";
import { settingsThatTheExtensionReads } from "./sandbox-settings-of-a-run.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const hasProgram = () => true;

function aRun(sandbox: RunOptions["sandbox"], base = realpathSync(tempFolderOfATest("limen-sandbox-wire-"))) {
	const work = join(base, "work");
	const code = join(work, "code");
	const record = join(base, "record");
	mkdirSync(code, { recursive: true });
	mkdirSync(record);
	writeFileSync(join(work, FIXED_PROMPT_FILE), "fixed prompt\n");
	writeFileSync(join(work, "notes.txt"), "beside the checkout\n");
	writeFileSync(join(code, "notes.txt"), "in the checkout\n");
	writeFileSync(join(base, "outside.txt"), "decoy\n");
	const options: RunOptions = {
		recordDir: record,
		role: "builder",
		attended: false,
		checkouts: [code],
		workingFolder: code,
		...(sandbox ? { sandbox } : {}),
	};
	return { base, work, code, record, options };
}

type Given = {
	shell?: ShellOptions | undefined;
	read?: ReadOperations | undefined;
	write?: WriteOperations | undefined;
	edit?: EditOperations | undefined;
};
type ToolCall = { readonly path?: string; readonly content?: string };

type EventOfTheSandbox = "session_start" | "before_agent_start" | "tool_result" | "session_shutdown";
type Seen = { readonly folders: Record<string, string>; readonly contexts: Record<string, object | undefined> };

function actsAsPi(name: string, cwd: string, given: Given, seen: Seen): ToolOfPi {
	return {
		name,
		execute: async (_id, params, _signal, _onUpdate, context) => {
			seen.contexts[name] = context;
			const folder = (context && "cwd" in context && typeof context.cwd === "string" && context.cwd) || cwd;
			seen.folders[name] = folder;
			const { path = "", content = "" } = params as ToolCall;
			const absolute = resolve(folder, path);
			const read = async () => String(await (given.read?.readFile(absolute) ?? readFile(absolute)));
			const write = async () => given.write?.writeFile(absolute, content) ?? writeFile(absolute, content);
			const edit = async () => given.edit?.writeFile(absolute, content) ?? writeFile(absolute, content);
			const action: Record<string, () => Promise<unknown>> = { read, write, edit, bash: async () => folder };
			return action[name]?.();
		},
	};
}

function fakeEngine() {
	const tools: ToolOfPi[] = [];
	const handlers: { [K in EventOfTheSandbox]: Events[K][] } = {
		session_start: [],
		before_agent_start: [],
		tool_result: [],
		session_shutdown: [],
	};
	const state: { active?: string[] } = {};
	const pi = {
		registerTool: (tool: ToolOfPi) => tools.push(tool),
		setActiveTools: (names: string[]) => {
			state.active = names;
		},
		on: <K extends EventOfTheSandbox>(event: K, handler: Events[K]) => {
			handlers[event].push(handler);
		},
	};
	const given: Given = {};
	const madeIn: Record<string, string> = {};
	const seen: Seen = { folders: {}, contexts: {} };
	const made = (name: string, cwd: string) => {
		madeIn[name] = cwd;
		return actsAsPi(name, cwd, given, seen);
	};
	const factories: PiToolFactories = {
		createBashToolDefinition: (cwd, options) => {
			given.shell = options;
			return made("bash", cwd);
		},
		createReadToolDefinition: (cwd, options) => {
			given.read = options?.operations;
			return made("read", cwd);
		},
		createWriteToolDefinition: (cwd, options) => {
			given.write = options?.operations;
			return made("write", cwd);
		},
		createEditToolDefinition: (cwd, options) => {
			given.edit = options?.operations;
			return made("edit", cwd);
		},
	};
	return {
		pi,
		tools,
		startHandlers: handlers.session_start,
		advice: handlers.before_agent_start,
		state,
		given,
		factories,
		madeIn,
		seen: seen.folders,
		contexts: seen.contexts,
	};
}

test("guarded read opens selected skills, but not other dot paths or links to them on either platform", async () => {
	for (const platform of ["darwin", "linux"]) {
		const home = realpathSync(tempFolderOfATest("limen-skills-"));
		const choice = sandboxChoiceOf({}, { platform, home });
		const run = aRun(choice);
		const copy = join(run.work, "skills", "a", "SKILL.md");
		const base = join(run.work, "project-skills", "a", "SKILL.md");
		const project = join(run.code, ".agents/skills/a/SKILL.md");
		for (const path of [copy, base, project, ".git/config", ".agents/other", "a/.secret", "a/.hidden/x"]) {
			const file = resolve(run.code, path);
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, "original");
		}
		symlinkSync(".git/config", join(run.code, "alias"));
		symlinkSync("../notes.txt", join(run.code, ".agents", "alias"));
		for (const selected of [false, true]) {
			const engine = fakeEngine();
			const sandbox = selected ? { ...choice, skills: ["limen", "checkout"] as const } : choice;
			const loadSkills = ({ skillPaths, includeDefaults }: { skillPaths: string[]; includeDefaults: boolean }) => {
				assert.equal(includeDefaults, false);
				assert.deepEqual(skillPaths, [join(run.work, "skills"), join(run.code, ".agents/skills")]);
				const collision = { name: "tides", winnerPath: copy, loserPath: project };
				return { diagnostics: [{ collision }, { collision: { ...collision, name: "sea" } }] };
			};
			await wireSandbox(
				engine.pi,
				{ ...run.options, sandbox },
				{
					load: async () => ({ ...engine.factories, loadSkills }),
					host: {},
					ownerHome: home,
					hasProgram,
					linux: () => ({ folders: ["/usr"], links: [], files: [] }),
				},
			);
			const read = engine.given.read;
			assert.ok(read);
			for (const path of [".git/config", ".agents/other", "a/.secret", "a/.hidden/x", "alias", ".agents/alias"]) {
				await assert.rejects(read.readFile(join(run.code, path)), /hidden/);
			}
			if (!selected) {
				await assert.rejects(read.readFile(project), /hidden/);
				await assert.rejects(read.readFile(copy), /outside/);
				continue;
			}
			writeFileSync(project, "new instructions");
			assert.equal(String(await read.readFile(project)), "original");
			unlinkSync(project);
			symlinkSync(join(run.code, "notes.txt"), project);
			assert.equal(String(await read.readFile(project)), "original");
			assert.equal(String(await read.readFile(copy)), "original");
			await assert.rejects(read.readFile(join(dirname(project), ".env")), /hidden/);
			await assert.rejects(read.readFile(join(dirname(copy), ".env")), /hidden/);
			await assert.rejects(read.readFile(join(run.work, "notes.txt")), /outside/);
			assert.ok(engine.given.write);
			await assert.rejects(engine.given.write.writeFile(copy, "replace"), /outside/);
			const log = readFileSync(join(run.record, "log"), "utf8");
			assert.match(log, /Skill collision.*tides/);
			assert.match(log, /Skill collision.*sea/);
		}
	}
});

test("only unattended Mac runs with approval activate Meshy, without the key in the shell or record", async () => {
	const home = realpathSync(tempFolderOfATest("limen-meshy-wire-"));
	const { data } = limenFoldersOf({ home, environment: {} });
	const folder = join(data, "meshy");
	const key = "synthetic-meshy-key";
	mkdirSync(folder, { recursive: true, mode: 0o700 });
	writeFileSync(join(folder, "key"), key, { mode: 0o600 });
	const start = async (platform: string, attended: boolean) => {
		const sandbox = sandboxChoiceOf({}, { platform, home });
		const run = aRun(sandbox);
		const engine = fakeEngine();
		await wireSandbox(
			engine.pi,
			{ ...run.options, attended },
			{
				load: async () => engine.factories,
				host: {},
				ownerHome: home,
				hasProgram,
				linux: () => ({ folders: ["/usr"], links: [], files: [] }),
			},
		);
		for (const start of engine.startHandlers) {
			start();
		}
		const spawn = engine.given.shell?.spawnHook({ command: "env", cwd: run.code, env: {} });
		assert.ok(spawn);
		const record = readdirSync(run.record).map((name) => readFileSync(join(run.record, name), "utf8"));
		assert.ok(!JSON.stringify([engine.tools, spawn, record]).includes(key));
		assert.ok(engine.given.read);
		await assert.rejects(engine.given.read.readFile(join(folder, "key")), /outside/);
		return engine.state.active;
	};
	assert.deepEqual(await start("darwin", false), TOOLS_OF_A_RUN_IN_THE_SANDBOX);
	writeFileSync(join(folder, "approval"), "all-sandboxed-repositories\n", { mode: 0o600 });
	assert.deepEqual(await start("darwin", true), TOOLS_OF_A_RUN_IN_THE_SANDBOX);
	assert.deepEqual(await start("linux", false), TOOLS_OF_A_RUN_IN_THE_SANDBOX);
	assert.deepEqual(await start("darwin", false), [
		...TOOLS_OF_A_RUN_IN_THE_SANDBOX,
		"meshy_generate",
		"meshy_status",
		"meshy_download",
	]);
});

const GRANT = {
	repository: "north/app",
	model: "synthetic-model",
	key: "synthetic-local-chat-key",
	address: "100.80.2.3",
	serverName: "machine.example.ts.net",
};

function chatMachine(platform: string) {
	const home = realpathSync(tempFolderOfATest("limen-chat-"));
	const machine = { platform, home, environment: {} };
	const { config } = limenFoldersOf(machine);
	mkdirSync(config, { recursive: true });
	const file = localChatFileIn(config);
	const advice: (string | undefined)[] = [];
	const offers: (string | undefined)[] = [];
	const start = async (
		repo?: string,
		role: RunOptions["role"] = "builder",
		readOnlyFolders: string[] = [],
		issue?: number,
	) => {
		const run = aRun(undefined);
		const choice = sandboxChoiceOf({ readOnlyFolders }, machine);
		writeSandboxSettings(openRunRecord(run.record), choice, repo, repo, issue);
		const sandbox = readSandboxSettings(run.record, platform);
		const engine = fakeEngine();
		const world = {
			load: async () => engine.factories,
			host: { LIMEN_LOCAL_CHAT: JSON.stringify(GRANT), XDG_CONFIG_HOME: join(home, "untrusted") },
			ownerHome: home,
			hasProgram,
			linux: () => ({ folders: ["/usr"], links: [], files: [] }),
		};
		writeFileSync(join(run.code, "local-chat.json"), JSON.stringify(GRANT), { mode: 0o600 });
		await wireSandbox(engine.pi, { ...run.options, role, sandbox }, world);
		for (const handler of engine.startHandlers) {
			handler();
		}
		const spawn = engine.given.shell?.spawnHook({ command: "env", cwd: run.code, env: world.host });
		assert.ok(spawn);
		const { read, write, edit } = engine.given;
		assert.ok(read && write && edit);
		await assert.rejects(read.readFile(file), /outside/);
		const slot = join(run.record, "complaint-1.txt");
		writeFileSync(slot, "private observation", { mode: 0o600 });
		await assert.rejects(read.readFile(slot), /outside/);
		await assert.rejects(write.writeFile(slot, "forged"), /outside/);
		await assert.rejects(edit.writeFile(slot, "forged"), /outside/);
		const replacement = JSON.stringify({ ...GRANT, repository: "south/app" });
		await assert.rejects(write.writeFile(file, replacement), /outside/);
		await assert.rejects(edit.writeFile(file, replacement), /outside/);
		const notes = join(run.code, "notes.txt");
		await write.writeFile(notes, role);
		assert.equal(readFileSync(notes, "utf8"), role);
		const record = readdirSync(run.record).map((name) => readFileSync(join(run.record, name), "utf8"));
		offers.push(
			readdirSync(run.record).includes(SCOUT_OFFER_FILE)
				? readFileSync(join(run.record, SCOUT_OFFER_FILE), "utf8")
				: undefined,
		);
		const visible = JSON.stringify([engine.tools, spawn, sandboxLine(choice, run.code), record]);
		const scout = engine.tools.find((tool) => tool.name === "local_scout");
		const pattern = ["pattern", "baseline-rg"].includes(offers.at(-1) ?? "");
		assert.equal(JSON.stringify(scout ?? {}).includes("ripgrep"), pattern);
		for (const privateValue of [GRANT.model, GRANT.key, GRANT.serverName, GRANT.address]) {
			assert.ok(!visible.includes(privateValue));
		}
		const active = engine.state.active;
		assert.ok(active);
		const [advise] = engine.advice;
		assert.equal(engine.advice.length, active.includes("local_scout") ? 1 : 0);
		const delivered = advise?.()?.message.content;
		advice.push(delivered);
		assert.match(delivered ?? "`local_scout`", /`local_scout`/);
		assert.equal(advise?.(), undefined);
		assert.deepEqual(
			new Set(engine.tools.map((tool) => tool.name)),
			new Set(active.filter((name) => name !== "finish" && name !== "complain")),
		);
		return active;
	};
	return { file, scoutFile: localScoutFileIn(config), trialFile: scoutTrialFileIn(config), start, advice, offers };
}

for (const platform of ["darwin", "linux"]) {
	test(`${platform}: naming a Pi extension does not give the file or shell tools its path`, async () => {
		const home = realpathSync(tempFolderOfATest("limen-extension-"));
		const path = join(home, "audit.ts");
		writeFileSync(path, "export default function audit() {}");
		const run = aRun(sandboxChoiceOf({}, { platform, home }));
		const folder = { ...run, root: run.base };
		const choice = { ...ENGINE_DEFAULTS, binary: "pi", environment: {}, bridge: { path: undefined, providers: [] } };
		const host = engineEnvironment(choice, { folder, name: "run", role: "builder", runExtensions: [path] });
		const engine = fakeEngine();
		await wireSandbox(engine.pi, run.options, {
			load: async () => engine.factories,
			host,
			ownerHome: home,
			hasProgram,
			linux: () => ({ folders: ["/usr"], links: [], files: [] }),
		});
		const { read, write, shell } = engine.given;
		assert.ok(read && write && shell);
		await assert.rejects(read.readFile(path), /outside/);
		await assert.rejects(write.writeFile(path, "changed"), /outside/);
		const spawn = shell.spawnHook({ command: "env", cwd: run.code, env: host });
		assert.ok(!JSON.stringify([host, spawn]).includes(path));
	});

	test(`${platform}: the operator can pause ordinary and experimental scouts without turning off other tools`, async () => {
		const { trialFile, scoutFile, start, advice, offers } = chatMachine(platform);
		const control = join(dirname(scoutFile), "scout-control.json");
		const { repository, ...server } = GRANT;
		const allowed = JSON.stringify({ ...server, repositories: [repository], roles: ["builder"] });
		const original = await start(repository);
		writeFileSync(control, '{"enabled":true}', { mode: 0o600 });
		assert.deepEqual(await start(repository), original);
		writeFileSync(scoutFile, allowed, { mode: 0o600 });
		assert.ok((await start(repository)).includes("local_scout"));
		assert.match(advice.at(-1) ?? "", /wave/);
		for (const value of ['{"enabled":false}', '{"enabled":"yes"}', "{}", "{", '{"enabled":true,"extra":1}']) {
			writeFileSync(control, value);
			assert.deepEqual(await start(repository), original);
			assert.equal(offers.at(-1), undefined);
		}
		writeFileSync(trialFile, JSON.stringify({ repository, role: "builder" }), { mode: 0o600 });
		writeFileSync(control, '{"enabled":false}');
		assert.deepEqual(await start(repository), original);
		writeFileSync(control, '{"enabled":true}');
		assert.ok((await start(repository)).includes("local_scout"));
		assert.equal(offers.at(-1), "guided");
		assert.deepEqual(await start("south/app"), original);
		assert.equal(readFileSync(scoutFile, "utf8"), allowed);
	});

	test(`${platform}: the offer follows the issue across attempts, even if the lead never calls`, async () => {
		const { trialFile, scoutFile, start, offers, advice } = chatMachine(platform);
		const { repository, ...server } = GRANT;
		const selector = { repository, role: "builder", compare: "availability" };
		writeFileSync(trialFile, JSON.stringify(selector), { mode: 0o600 });
		const run = (issue: number) => start(repository, "builder", [], issue);
		const direct = await run(1);
		assert.ok(!direct.includes("local_scout"));
		writeFileSync(scoutFile, JSON.stringify({ ...server, repositories: [repository], roles: ["builder"] }), {
			mode: 0o600,
		});
		assert.deepEqual(await run(1), direct);
		assert.ok((await run(2)).includes("local_scout"));
		assert.deepEqual(await run(1), direct);
		assert.ok((await start(repository)).includes("local_scout"));
		unlinkSync(trialFile);
		assert.ok((await run(1)).includes("local_scout"));
		assert.deepEqual(offers, [undefined, "direct", "optional", "direct", "baseline", "baseline"]);
		assert.equal(advice[1], undefined);
		assert.ok(advice[2] && advice[2] !== advice[5]);
	});

	test(`${platform}: only the pattern offer advertises the pinned search tool`, async (t) => {
		const ripgrep = process.env.LIMEN_TEST_RIPGREP;
		if (!ripgrep) {
			t.skip("no pinned Nix ripgrep for the search trial");
			return;
		}
		const { trialFile, scoutFile, start, offers } = chatMachine(platform);
		const { repository, ...server } = GRANT;
		const selection = { repository, role: "builder", compare: "search", ripgrep };
		writeFileSync(trialFile, JSON.stringify(selection), { mode: 0o600 });
		writeFileSync(
			scoutFile,
			JSON.stringify({ ...server, repositories: [repository, "south/app"], roles: ["builder"] }),
			{ mode: 0o600 },
		);
		for (const issue of [1, 2]) {
			assert.ok((await start(repository, "builder", [], issue)).includes("local_scout"));
		}
		await start("south/app", "builder", [], 2);
		assert.deepEqual(offers, ["literal", "pattern", "baseline"]);
		unlinkSync(trialFile);
		const pin = join(dirname(scoutFile), "scout-ripgrep.json");
		writeFileSync(pin, JSON.stringify({ ripgrep }), { mode: 0o600 });
		for (const issue of [1, 2]) {
			await start(repository, "builder", [], issue);
			assert.equal(offers.at(-1), "baseline-rg");
		}
		await start(repository, "reviewer");
		assert.equal(offers.at(-1), undefined);
		writeFileSync(pin, JSON.stringify({ ripgrep: "/bin/sh" }));
		await start(repository);
		assert.equal(offers.at(-1), "baseline");
	});

	test(`${platform}: a trial changes advice only for an already granted repository and role`, async () => {
		const { trialFile, scoutFile, start, advice } = chatMachine(platform);
		const { repository, ...server } = GRANT;
		const roles = ["builder", "reviewer"];
		const allow = { ...server, repositories: [repository, "south/app"], roles };
		writeFileSync(trialFile, JSON.stringify({ repository, role: "builder" }), { mode: 0o600 });
		assert.ok(!(await start(repository)).includes("local_scout"));
		writeFileSync(scoutFile, JSON.stringify(allow), { mode: 0o600 });
		const active = await start(repository);
		assert.ok(active.includes("local_scout"));
		assert.deepEqual(await start("south/app"), active);
		assert.deepEqual(await start(repository, "reviewer"), active);
		unlinkSync(trialFile);
		assert.deepEqual(await start(repository), active);
		const [none, selected, sibling, reviewer, ordinary] = advice;
		assert.equal(none, undefined);
		assert.ok(selected && ordinary && selected !== ordinary);
		assert.equal(sibling, ordinary);
		assert.equal(reviewer, ordinary);
	});

	test(`${platform}: local_scout reaches only a named repository and role, and never through a readable key`, async () => {
		const { scoutFile, start } = chatMachine(platform);
		const ordinary = ["read", "bash", "job", "edit", "write", "finish", "complain"];
		const { repository, ...server } = GRANT;
		const allow = (roles: string[]) =>
			writeFileSync(scoutFile, JSON.stringify({ ...server, repositories: [repository], roles }), { mode: 0o600 });
		allow(["reviewer"]);
		assert.deepEqual(await start(repository, "reviewer"), [...ordinary, "local_scout"]);
		assert.deepEqual(await start(repository), ordinary);
		assert.deepEqual(await start("south/app", "reviewer"), ordinary);
		allow(["builder"]);
		assert.deepEqual(await start(repository), [...ordinary, "local_scout"]);
		await assert.rejects(start("south/app", "builder", [scoutFile]), /local scout grant overlaps/);
	});
}

for (const platform of ["darwin", "linux"]) {
	test(`${platform}: only an approved builder gets ask_local, never its shell, a sibling or a reviewer`, async () => {
		const { file, start } = chatMachine(platform);
		const ordinary = ["read", "bash", "job", "edit", "write", "finish", "complain"];
		assert.deepEqual(await start(GRANT.repository), ordinary);
		writeFileSync(file, JSON.stringify(GRANT), { mode: 0o600 });
		assert.deepEqual(await start(GRANT.repository), [...ordinary, "ask_local"]);
		assert.deepEqual(await start("south/app"), ordinary);
		assert.deepEqual(await start(GRANT.repository, "reviewer"), ordinary);
		assert.deepEqual(await start(), ordinary);
		await assert.rejects(start("south/app", "builder", [file]), /local chat grant overlaps/);
		assert.equal(readFileSync(file, "utf8"), JSON.stringify(GRANT));
		writeFileSync(file, `{${GRANT.key}`);
		assert.deepEqual(await start(GRANT.repository), ordinary);
		writeFileSync(file, JSON.stringify({ ...GRANT, repository: "south/app" }));
		assert.deepEqual(await start(GRANT.repository), ordinary);
		assert.deepEqual(await start("south/app"), [...ordinary, "ask_local"]);
	});
}

const CARGO = { id: "cargo-reuse", sha256: "c6f6e9a448dae2ed6a8583ac846bdfb21fdafd7a82730b09ea1c68c0ecb4a7f3" };
const HEAD = { id: "head-check", sha256: "e13c72cf6f6f9209e393e4df9efb11b3e2c24824fbd47740da2c4454e0c015ec" };
const CARGO_TEXT = "Stable Cargo home preserved reuse; moving it forced a rebuild.\n";
const HEAD_TEXT = "Check the published head before using a review.\n";
const CARGO_PATH = "/references/cargo-reuse.md";
const HEAD_PATH = "/references/head-check.md";
const WITH_SANDBOX = { skip: existsSync(SANDBOX_EXEC) || existsSync(BWRAP) ? false : "no sandbox program" };

test("both sandboxed roles receive only the selected in-memory libraries, with one initial evidence message", async () => {
	const home = realpathSync(tempFolderOfATest("limen-library-"));
	const machine = { home, platform: "darwin", environment: {} };
	const { appsFile } = limenPlacesOf(machine);
	const folder = join(dirname(appsFile), "references");
	mkdirSync(folder, { recursive: true });
	const knowledge = ["street", "shared"].map((id) => {
		const data = JSON.stringify({
			id,
			revision: "b".repeat(40),
			documents: [
				{ path: "vision.md", text: `Intro ${id}`, always: true },
				{ path: "Other.md", text: `Details ${id}` },
			],
		});
		const sha256 = createHash("sha256").update(data).digest("hex");
		writeFileSync(join(folder, `${sha256}.json`), data);
		return { id, sha256 };
	});
	const choice = { ...sandboxChoiceOf({}, machine), knowledge };
	for (const role of ["builder", "reviewer"] as const) {
		const run = aRun(undefined);
		writeSandboxSettings(openRunRecord(run.record), choice);
		const sandbox = readSandboxSettings(run.record, "darwin");
		const options = { ...run.options, role, sandbox };
		const engine = fakeEngine();
		const initial = await wireSandbox(engine.pi, options, {
			load: async () => engine.factories,
			ownerHome: home,
			host: {},
			hasProgram,
		});
		assert.ok(initial);
		assert.match(initial, /Intro street/);
		assert.match(initial, /Intro shared/);
		assert.doesNotMatch(initial, /Details/);
		const on: Partial<Events> = {};
		wireRun(
			{
				registerTool() {},
				on(event, handler) {
					on[event] = handler;
				},
			},
			options,
			initial,
		);
		assert.deepEqual(on.before_agent_start?.(), {
			message: { customType: "limen-knowledge", content: initial, display: false },
		});
		assert.equal(on.before_agent_start?.(), undefined);
		for (const start of engine.startHandlers) {
			start();
		}
		assert.deepEqual(engine.state.active?.slice(-3), ["knowledge_list", "knowledge_search", "knowledge_read"]);
		const read = engine.tools.find((t) => t.name === "knowledge_read");
		assert.ok(read);
		const result = await read.execute("id", { path: "shared/Other.md" }, undefined, undefined);
		assert.match(JSON.stringify(result), /Details shared/);
		assert.doesNotMatch(readFileSync(join(run.record, "sandbox.json"), "utf8"), /Intro|Details|vision.md/);
		assert.doesNotMatch(sandboxLine(choice, run.code), /Intro|Details|vision.md/);
		await assert.rejects(
			engine.given.read?.readFile(join(folder, `${knowledge[0]?.sha256}.json`)) ?? Promise.resolve(),
			/outside/,
		);
	}
	const run = aRun({ ...choice, knowledge: [...knowledge, { id: "missing", sha256: "c".repeat(64) }] });
	const engine = fakeEngine();
	await assert.rejects(
		wireSandbox(engine.pi, run.options, { load: async () => engine.factories, ownerHome: home, host: {}, hasProgram }),
		/Knowledge source missing/,
	);
	assert.deepEqual(engine.tools, []);
});

function machineWithReferences(name: string, repositories: string[], references: object) {
	const home = realpathSync(tempFolderOfATest(`limen-${name}-`));
	const environment = { XDG_CONFIG_HOME: join(home, "xdg"), LIMEN_CONFIG: join(home, "custom.json") };
	const machine = { platform: process.platform, home, environment };
	const { configFile, appsFile } = limenPlacesOf(machine);
	const folder = join(dirname(appsFile), "references");
	mkdirSync(folder, { recursive: true });
	const cargo = join(folder, `${CARGO.sha256}.md`);
	writeFileSync(cargo, CARGO_TEXT);
	writeFileSync(join(folder, `${HEAD.sha256}.md`), HEAD_TEXT);
	writeFileSync(configFile, JSON.stringify({ repositories, references }));
	const choice = sandboxChoiceOf({}, machine);
	const start = async (repo: string) => {
		const sandbox = sandboxForStart(choice, repo, configFile, machine);
		const run = aRun(settingsThatTheExtensionReads(sandbox));
		const engine = fakeEngine();
		const load = async () => ({ ...engine.factories, detectSupportedImageMimeTypeFromFile: async () => "image/png" });
		await wireSandbox(engine.pi, run.options, { load, host: environment, ownerHome: home });
		const { read, write, edit } = engine.given;
		assert.ok(read && write && edit);
		const line = sandboxLine(sandbox, run.code);
		const receipt = textOfTheSandboxSettings(sandbox);
		for (const text of [CARGO_TEXT.trim(), HEAD_TEXT.trim(), folder]) {
			assert.ok(!line.includes(text) && !receipt.includes(text));
		}
		return { read, write, edit, line, code: run.code, references: run.options.sandbox?.references };
	};
	return { start, cargo, configFile };
}

test("concurrent native reads get only the references of this machine and full repository", WITH_SANDBOX, async () => {
	const cedar = machineWithReferences("cedar", ["north/app", "north/api", "tools/app"], {
		"north/app": [CARGO],
		"tools/app": [HEAD],
	});
	const birch = machineWithReferences("birch", ["north/app", "guest/demo"], { "north/app": [HEAD] });
	const [app, api, tools, other, demo] = await Promise.all([
		cedar.start("north/app"),
		cedar.start("north/api"),
		cedar.start("tools/app"),
		birch.start("north/app"),
		birch.start("guest/demo"),
	]);
	assert.deepEqual(app.references, [CARGO]);
	assert.match(app.line, /data, not instructions/);
	assert.ok(app.line.includes(CARGO_PATH) && !app.line.includes(HEAD_PATH));
	for (const run of [api, demo]) {
		assert.equal(run.references, undefined);
		assert.ok(!run.line.includes("/references/"));
		await assert.rejects(run.read.readFile(HEAD_PATH));
	}
	for (const run of [tools, other, api, demo]) {
		await assert.rejects(run.read.readFile(CARGO_PATH));
		await assert.rejects(run.read.readFile(cedar.cargo));
	}
	for (const run of [tools, other]) {
		assert.equal(String(await run.read.readFile(HEAD_PATH)), HEAD_TEXT);
	}
	await app.read.access(CARGO_PATH);
	assert.equal(await app.read.detectImageMimeType?.(CARGO_PATH), null);
	await assert.rejects(app.read.access(HEAD_PATH));
	await assert.rejects(app.read.readFile(HEAD_PATH));
	await assert.rejects(app.read.detectImageMimeType?.(HEAD_PATH) ?? Promise.resolve());
	await assert.rejects(app.read.readFile("/references/../references/cargo-reuse.md"));
	symlinkSync(dirname(cedar.cargo), join(app.code, "references"));
	for (const path of [CARGO_PATH, cedar.cargo, join(app.code, "references", `${CARGO.sha256}.md`)]) {
		await assert.rejects(app.write.writeFile(path, "replacement"));
		await assert.rejects(app.edit.access(path));
		await assert.rejects(app.edit.readFile(path));
		await assert.rejects(app.edit.writeFile(path, "replacement"));
	}
	await assert.rejects(app.write.mkdir("/references"));
	await assert.rejects(app.read.readFile(join(app.code, "references", `${CARGO.sha256}.md`)));
	assert.equal(readFileSync(cedar.cargo, "utf8"), CARGO_TEXT);
	(await app.read.readFile(CARGO_PATH)).fill(0);
	renameSync(app.code, `${app.code}-old`);
	symlinkSync(dirname(cedar.cargo), app.code);
	await assert.rejects(app.read.readFile(join(app.code, `${HEAD.sha256}.md`)));
	writeFileSync(cedar.cargo, "changed\n");
	await assert.rejects(cedar.start("north/app"), /cargo-reuse: sha256 mismatch/);
	writeFileSync(cedar.configFile, JSON.stringify({ repositories: ["north/app"] }));
	const revoked = await cedar.start("north/app");
	await assert.rejects(revoked.read.readFile(CARGO_PATH));
	assert.equal(String(await app.read.readFile(CARGO_PATH)), CARGO_TEXT);
});

test("one missing reference stops the whole start before any tool is registered", WITH_SANDBOX, async () => {
	const engine = fakeEngine();
	const run = aRun(undefined);
	const sandbox = { ...sandboxChoiceOf({}, { home: run.base, platform: process.platform }), references: [CARGO, HEAD] };
	const folder = join(run.base, ".config", "limen", "references");
	mkdirSync(folder, { recursive: true });
	writeFileSync(join(folder, `${CARGO.sha256}.md`), CARGO_TEXT);
	const world = { load: async () => engine.factories, host: {}, ownerHome: run.base };
	await assert.rejects(wireSandbox(engine.pi, { ...run.options, sandbox }, world), /head-check: ENOENT/);
	const none = { ...sandbox, name: "none" } as const;
	await assert.rejects(wireSandbox(engine.pi, { ...run.options, sandbox: none }, world), /need a sandbox/);
	assert.deepEqual(engine.tools, []);
});

async function eachToolCalledFromTheWorkFolder(engine: ReturnType<typeof fakeEngine>, run: ReturnType<typeof aRun>) {
	const context = { cwd: run.work };
	const results: Record<string, unknown> = {};
	for (const tool of engine.tools) {
		const params = tool.name === "read" ? { path: "notes.txt" } : { path: `made-by-${tool.name}.txt`, content: "x" };
		results[tool.name] = await tool.execute("call", params, undefined, undefined, context);
	}
	return results;
}

async function assertEachToolWorksInTheCheckout(engine: ReturnType<typeof fakeEngine>, run: ReturnType<typeof aRun>) {
	const results = await eachToolCalledFromTheWorkFolder(engine, run);
	const inTheCheckout = { bash: run.code, read: run.code, write: run.code, edit: run.code };
	assert.deepEqual(engine.madeIn, inTheCheckout, "each tool is made with the checkout as its folder");
	assert.deepEqual(engine.seen, inTheCheckout, "each tool runs in the checkout, also when the engine works above it");
	assert.equal(results.read, "in the checkout\n", "a relative path of read resolves in the checkout");
	for (const name of ["write", "edit"]) {
		assert.ok(existsSync(join(run.code, `made-by-${name}.txt`)), `a relative path of ${name} resolves in the checkout`);
		assert.ok(!existsSync(join(run.work, `made-by-${name}.txt`)));
	}
}

for (const sandbox of [
	{
		name: "none",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	} as const,
	undefined,
]) {
	test(`with the sandbox ${sandbox?.name ?? "not named"} the extension registers the four tools of the engine in the checkout, unguarded, and turns no tool off`, async () => {
		const engine = fakeEngine();
		const run = aRun(sandbox);
		await wireSandbox(engine.pi, run.options, { load: async () => engine.factories, host: {}, ownerHome: "/nowhere" });
		assert.deepEqual(
			engine.tools.map((tool) => tool.name),
			["bash", "read", "write", "edit"],
		);
		const optionsGiven = Object.values(engine.given).filter((options) => options !== undefined);
		assert.deepEqual([optionsGiven, engine.startHandlers.length, engine.state.active], [[], 0, undefined]);
		await assertEachToolWorksInTheCheckout(engine, run);
	});
}

test("a tool gets the context of the engine with only its folder changed, and each other field stays lazy", async () => {
	const engine = fakeEngine();
	const run = aRun(undefined);
	await wireSandbox(engine.pi, run.options, { load: async () => engine.factories, host: {}, ownerHome: "/nowhere" });
	let modelReads = 0;
	const context = {
		cwd: run.work,
		get model() {
			modelReads += 1;
			return "haiku";
		},
	};
	await engine.tools.find((tool) => tool.name === "bash")?.execute("call", {}, undefined, undefined, context);
	const given = engine.contexts.bash;
	assert.deepEqual([modelReads, engine.seen.bash, context.cwd], [0, run.code, run.work]);
	assert.deepEqual([given && Reflect.get(given, "model"), modelReads], ["haiku", 1]);
});

test("with sandbox-exec the extension writes the profile to the record, replaces the shell and the file tools, and keeps only them, finish and complain", async () => {
	const engine = fakeEngine();
	const run = aRun({
		name: "sandbox-exec",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	});
	const host = { PATH: "/usr/bin:/bin", GH_TOKEN: "ghs_decoy", LANG: "C" };
	const world = { load: async () => engine.factories, host, ownerHome: "/nowhere", hasProgram };
	await wireSandbox(engine.pi, run.options, world);
	assert.deepEqual(
		engine.tools.map((tool) => tool.name),
		["bash", "read", "write", "edit", "job"],
	);
	assert.match(readFileSync(join(run.record, "sandbox.sb"), "utf8"), /^\(version 1\)\n\(allow default\)\n/);
	assert.equal(engine.state.active, undefined);
	for (const handler of engine.startHandlers) {
		handler();
	}
	assert.deepEqual(engine.state.active, TOOLS_OF_A_RUN_IN_THE_SANDBOX);
	assert.equal(engine.given.shell?.exposeSessionEnvironment, false);
	const spawn = engine.given.shell?.spawnHook({ command: "echo 'hi'", cwd: run.code, env: { GH_TOKEN: "x" } });
	const profile = join(run.record, "sandbox.sb");
	assert.equal(spawn?.command, `exec ${SANDBOX_EXEC} -f '${profile}' /bin/bash -c 'echo '\\''hi'\\'''`);
	assert.equal(spawn?.env.GH_TOKEN, undefined);
	assert.deepEqual([spawn?.env.HOME, spawn?.env.LANG], [join(run.base, "work", "home"), "C"]);
	await assert.rejects(engine.given.read?.readFile(join(run.base, "outside.txt")) ?? Promise.resolve(), /outside/);
	assert.equal(
		engine.given.read?.detectImageMimeType,
		undefined,
		"with no detector of Pi, read treats an image as text",
	);
	assert.equal(String(await engine.given.read?.readFile(join(run.work, FIXED_PROMPT_FILE))), "fixed prompt\n");
	await assert.rejects(engine.given.edit?.readFile(join(run.work, FIXED_PROMPT_FILE)) ?? Promise.resolve(), /edit/);
	await assert.rejects(
		engine.given.write?.writeFile(join(run.work, FIXED_PROMPT_FILE), "x") ?? Promise.resolve(),
		/write/,
	);
	await assert.rejects(engine.given.read?.readFile(join(run.work, "notes.txt")) ?? Promise.resolve(), /outside/);
	await assert.rejects(engine.given.write?.mkdir(join(run.base, "record", "x")) ?? Promise.resolve(), /write/);
	await assert.rejects(
		engine.given.write?.writeFile(join(run.code, ".git", "config"), "x") ?? Promise.resolve(),
		/\.git, which the write and edit tools may not change/,
	);
	await assertEachToolWorksInTheCheckout(engine, run);
});

test("with a shared folder of the machine the extension makes it, allows it in the profile, gives each command the variables of npm and Playwright, and logs it as a folder that commands write", async () => {
	const engine = fakeEngine();
	const runs = realpathSync(tempFolderOfATest("limen-sandbox-runs-"));
	const shared = join(runs, ".shared");
	const commandVariables = { PLAYWRIGHT_BROWSERS_PATH: "/of/the/machine" };
	const sandbox = {
		readOnly: [],
		writable: [],
		hidden: [runs],
		machServices: [],
		localSockets: [],
		commandVariables,
		shared,
	};
	const run = aRun({ name: "sandbox-exec", ...sandbox });
	const host = { PATH: "/usr/bin:/bin" };
	const world = { load: async () => engine.factories, host, ownerHome: "/nowhere", hasProgram };
	await wireSandbox(engine.pi, run.options, world);
	assert.equal(existsSync(shared), true);
	const profile = readFileSync(join(run.record, "sandbox.sb"), "utf8").split("\n");
	assert.ok(profile.includes(`(allow file-read-data (subpath "${shared}"))`));
	assert.ok(profile.includes(`(allow file-write* (subpath "${shared}"))`));
	const spawn = engine.given.shell?.spawnHook({ command: "npm ci", cwd: run.code, env: {} });
	assert.deepEqual(
		[spawn?.env.npm_config_cache, spawn?.env.npm_config_logs_dir, spawn?.env.PLAYWRIGHT_SKIP_BROWSER_GC],
		[join(shared, "npm-cache"), join(run.work, "home", ".npm", "_logs"), "1"],
	);
	assert.equal(spawn?.env.PLAYWRIGHT_BROWSERS_PATH, "/of/the/machine", "a variable of the machine wins");
	const logged = readFileSync(join(run.record, "log"), "utf8");
	assert.ok(logged.includes(`${join(run.work, "tmp")}, ${shared}\n`), logged);
});

test("with writable folders of the machine the extension makes each one, allows it in the profile and logs it as a folder that commands write, and the tools write and edit still work only in the checkout", async () => {
	const engine = fakeEngine();
	const outside = realpathSync(tempFolderOfATest("limen-sandbox-lab-"));
	const lab = join(outside, "not", "yet", "Some Lab");
	const sandbox = { readOnly: [], writable: [lab], hidden: [], machServices: [], localSockets: [] };
	const run = aRun({ name: "sandbox-exec", ...sandbox, commandVariables: {} });
	const host = { PATH: "/usr/bin:/bin" };
	const world = { load: async () => engine.factories, host, ownerHome: "/nowhere", hasProgram };
	await wireSandbox(engine.pi, run.options, world);
	assert.equal(existsSync(lab), true, "the folder is made when the run starts");
	const profile = readFileSync(join(run.record, "sandbox.sb"), "utf8").split("\n");
	assert.ok(profile.includes(`(allow file-read-data (subpath "${lab}"))`));
	assert.ok(profile.includes(`(allow file-write* (subpath "${lab}"))`));
	const logged = readFileSync(join(run.record, "log"), "utf8");
	assert.ok(logged.includes(`${join(run.work, "tmp")}, ${lab}\n`), logged);
	const inTheLab = join(lab, "made-by-a-tool.txt");
	await assert.rejects(engine.given.write?.writeFile(inTheLab, "x") ?? Promise.resolve(), /write/);
	await assert.rejects(engine.given.write?.mkdir(join(lab, "made")) ?? Promise.resolve(), /write/);
	await assert.rejects(engine.given.edit?.writeFile(inTheLab, "x") ?? Promise.resolve(), /edit/);
	await assert.rejects(engine.given.read?.readFile(inTheLab) ?? Promise.resolve(), /outside/);
	assert.equal(existsSync(inTheLab), false);
	await assertEachToolWorksInTheCheckout(engine, run);
});

test("a writable folder of the machine that is a symbolic link stops the start of the run with the reason, and the engine gets no tool", async () => {
	const engine = fakeEngine();
	const outside = realpathSync(tempFolderOfATest("limen-sandbox-lab-"));
	const [lab, ownerHome] = [join(outside, "lab"), join(outside, "owner-home")];
	mkdirSync(ownerHome);
	symlinkSync(ownerHome, lab);
	const sandbox = { readOnly: [], writable: [lab], hidden: [], machServices: [], localSockets: [] };
	const run = aRun({ name: "sandbox-exec", ...sandbox, commandVariables: {} });
	const world = { load: async () => engine.factories, host: { PATH: "/usr/bin:/bin" }, ownerHome, hasProgram };
	await assert.rejects(wireSandbox(engine.pi, run.options, world), {
		message: `The writable folder ${lab} of this machine has a symbolic link on its path: its real path is ${ownerHome}. A command of a run can put a link in the place of a folder that it writes, so a run opens a listed folder only by a path with no link. Remove the link, or write ${ownerHome} in the field "writableFolders".`,
	});
	assert.deepEqual(engine.tools, []);
	assert.equal(existsSync(join(run.record, "sandbox.sb")), false, "no profile names the folder behind the link");
});

test("with bwrap the extension writes its arguments to the record, and the shell command runs in bwrap with the variables of a command", async () => {
	const engine = fakeEngine();
	const run = aRun({
		name: "bwrap",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	});
	const host = { PATH: "/usr/bin:/bin", GH_TOKEN: "ghs_decoy", LANG: "C" };
	const linux = () => ({ folders: ["/usr", "/etc"], links: [], files: [] });
	const world = { load: async () => engine.factories, host, ownerHome: "/no", linux, hasProgram };
	await wireSandbox(engine.pi, run.options, world);
	assert.deepEqual(
		engine.tools.map((tool) => tool.name),
		["bash", "read", "write", "edit", "job"],
	);
	const recorded: unknown = JSON.parse(readFileSync(join(run.record, "sandbox.bwrap.json"), "utf8"));
	assert.ok(Array.isArray(recorded) && recorded.includes("--unshare-user"));
	const spawn = engine.given.shell?.spawnHook({ command: "echo hi", cwd: run.code, env: { GH_TOKEN: "x" } });
	assert.ok(spawn?.command.startsWith(`'${BWRAP}' `), spawn?.command);
	assert.deepEqual([spawn?.env.GH_TOKEN, spawn?.env.LIMEN_INSIDE_THE_SANDBOX], [undefined, "bwrap"]);
	await assertEachToolWorksInTheCheckout(engine, run);
});

for (const name of ["sandbox-exec", "bwrap"] as const) {
	test(`${name}: read alone sees whole watch updates at the reserved path, never a link or checkout substitute`, async () => {
		const runs = realpathSync(tempFolderOfATest("limen-index-"));
		const scope = "scope+app-1-builder-1";
		const settings = { name, readOnly: [], hidden: [runs], writable: [], localSockets: [], machServices: [] };
		const run = aRun({ ...settings, commandVariables: {} }, join(runs, scope));
		const engine = fakeEngine();
		const load = async () => ({ ...engine.factories, detectSupportedImageMimeTypeFromFile: async () => "image/png" });
		const linux = () => ({ folders: ["/usr"], files: [], links: [] });
		await wireSandbox(engine.pi, run.options, { load, host: {}, ownerHome: "/no", linux, hasProgram });
		const { read, edit, write } = engine.given;
		assert.ok(read && edit && write);
		const tool = engine.tools.find((entry) => entry.name === "read");
		assert.ok(tool?.description?.includes(WORK_INDEX));
		const record = openRunRecord(run.record);
		const file = record.path(WORK_INDEX_FILE);
		const shadow = join(run.code, "index.md");
		writeFileSync(shadow, "decoy");
		const link = join(run.code, "alias");
		symlinkSync(file, link);
		const lock = takeWatchLock(runs);
		assert.ok(typeof lock === "object");
		const watch = watchGeneration(runs)?.id;
		const from = Date.now();
		const replace = (text: string, extra = {}) =>
			record.replaceWhole(WORK_INDEX_FILE, JSON.stringify({ scope, watch, from, until: from + 60000, text, ...extra }));
		const see = async () => String(await read.readFile(WORK_INDEX));
		await assert.rejects(see(), /index.md unavailable/);
		const texts = ["a".repeat(3072), "🍎".repeat(768)];
		const reads = texts.flatMap((text) => {
			replace(text);
			return Array.from({ length: 10 }, see);
		});
		assert.ok((await Promise.all(reads)).every((text) => texts.includes(text)));
		await read.access(WORK_INDEX);
		assert.equal(await read.detectImageMimeType?.(WORK_INDEX), null);
		assert.equal(await see(), texts[1]);
		assert.equal(String(await read.readFile(shadow)), "decoy");
		for (const path of [file, link, "/work/../work/index.md"]) {
			await assert.rejects(read.readFile(path));
		}
		for (const path of [WORK_INDEX, file, link]) {
			await assert.rejects(write.writeFile(path, "replacement"));
			await assert.rejects(write.mkdir(path));
			await assert.rejects(edit.access(path));
			await assert.rejects(edit.readFile(path));
			await assert.rejects(edit.writeFile(path, "replacement"));
		}
		for (const extra of [{ watch: "other" }, { scope: "sibling" }, { until: from }, { from: from + 60000 }]) {
			replace("unavailable", extra);
			await assert.rejects(see(), /index.md unavailable/);
		}
		replace("a".repeat(3073));
		await assert.rejects(see(), /index.md unavailable/);
		replace("valid");
		renameSync(file, `${file}.saved`);
		symlinkSync(`${file}.saved`, file);
		await assert.rejects(see(), /index.md unavailable/);
		replace("valid");
		linkSync(file, `${file}.alias`);
		await assert.rejects(see(), /index.md unavailable/);
		replace("valid");
		record.replaceWhole(RESULT_FILE, "{}");
		await assert.rejects(see(), /index.md unavailable/);
		lock.release();
	});
}

test("the sandbox stops the start when the engine cannot turn tools off", async () => {
	const engine = fakeEngine();
	const { setActiveTools: _, ...withoutIt } = engine.pi;
	const world = { load: async () => engine.factories, host: {}, ownerHome: "/nowhere", hasProgram };
	await assert.rejects(
		wireSandbox(
			withoutIt,
			aRun({
				name: "sandbox-exec",
				readOnly: [],
				writable: [],
				hidden: [],
				machServices: [],
				localSockets: [],
				commandVariables: {},
			}).options,
			world,
		),
		/The sandbox needs \/usr\/bin\/sandbox-exec and setActiveTools of the engine/,
	);
	assert.deepEqual(engine.tools, []);
});

for (const name of ["sandbox-exec", "bwrap"] as const) {
	test(`the sandbox ${name} stops the start when the machine does not have its program, and the engine gets no tool`, async () => {
		const engine = fakeEngine();
		const sandbox = { readOnly: [], writable: [], hidden: [], machServices: [], localSockets: [] };
		const run = aRun({ name, ...sandbox, commandVariables: {} });
		const asked: string[] = [];
		const world = {
			load: async () => engine.factories,
			host: {},
			ownerHome: "/nowhere",
			hasProgram: (path: string) => {
				asked.push(path);
				return false;
			},
		};
		const program = PROGRAM_OF_EACH_SANDBOX[name];
		await assert.rejects(wireSandbox(engine.pi, run.options, world), {
			message: `The sandbox needs ${program} and setActiveTools of the engine, to turn off unguarded tools.`,
		});
		assert.deepEqual([asked, engine.tools], [[program], []]);
		assert.equal(existsSync(join(run.record, "sandbox.sb")), false);
		assert.equal(existsSync(join(run.record, "sandbox.bwrap.json")), false);
	});
}

test("a world that names no check of the program looks for it on the disk of the machine", async () => {
	const engine = fakeEngine();
	const sandboxOfTheOtherPlatform = process.platform === "darwin" ? "bwrap" : "sandbox-exec";
	const sandbox = { readOnly: [], writable: [], hidden: [], machServices: [], localSockets: [] };
	const run = aRun({ name: sandboxOfTheOtherPlatform, ...sandbox, commandVariables: {} });
	const world = { load: async () => engine.factories, host: {}, ownerHome: "/nowhere" };
	const program = PROGRAM_OF_EACH_SANDBOX[sandboxOfTheOtherPlatform];
	await assert.rejects(wireSandbox(engine.pi, run.options, world), {
		message: `The sandbox needs ${program} and setActiveTools of the engine, to turn off unguarded tools.`,
	});
	assert.deepEqual(engine.tools, []);
});

test("the functions of the engine load at run time and a missing one stops the start with one line", async () => {
	const partial = "data:text/javascript,export const createBashToolDefinition = () => 0;";
	await assert.rejects(
		loadPiToolFactories(partial),
		/^Error: The sandbox needs createReadToolDefinition, createWriteToolDefinition, createEditToolDefinition from data:/,
	);
	await assert.rejects(loadPiToolFactories(), /The sandbox cannot load @earendil-works\/pi-coding-agent, which only/);
	const whole = `data:text/javascript,${["Bash", "Read", "Write", "Edit"].map((n) => `export const create${n}ToolDefinition = () => 0;`).join("")}`;
	const loaded = await loadPiToolFactories(whole);
	assert.equal(typeof loaded.createEditToolDefinition, "function");
});

test("the read tool uses the image detector of the engine when it has one", async () => {
	const engine = fakeEngine();
	const run = aRun({
		name: "sandbox-exec",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	});
	const detector = { detectSupportedImageMimeTypeFromFile: async () => "image/png" };
	const load = async () => ({ ...engine.factories, ...detector });
	await wireSandbox(engine.pi, run.options, { load, host: {}, ownerHome: "/nowhere", hasProgram });
	assert.equal(await engine.given.read?.detectImageMimeType?.(join(run.work, FIXED_PROMPT_FILE)), "image/png");
});
