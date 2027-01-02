import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readMachineConfig } from "../host/config.ts";
import { limenPlacesOf } from "../host/limen-home.ts";
import { type SandboxChoice, sandboxChoiceOf, sandboxLine, textOfTheSandboxSettings } from "../host/sandbox-choice.ts";
import { changeConfig } from "../machine/config-write.ts";
import { settingsThatTheExtensionReads } from "./sandbox-settings-of-a-run.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

const MAC = { platform: "darwin", home: "/home/a" };

test("the extension reads each sandbox setting that the host wrote in the settings file, and refuses a sandbox that its platform lacks", () => {
	const none = { name: "none", readOnly: [], writable: [], hidden: [], machServices: [], localSockets: [] } as const;
	assert.deepEqual(settingsThatTheExtensionReads(sandboxChoiceOf({ sandbox: "none" }, MAC), "darwin"), {
		...none,
		commandVariables: {},
	});
	const settings = {
		name: "sandbox-exec",
		shared: "/Volumes/Some Disk/runs/.shared",
		readOnly: ["/opt/node", "/home/a/.cargo"],
		writable: ["/home/a/Some Lab"],
		hidden: ["/home/a/.config/limen"],
		machServices: ["com.apple.cfprefsd.daemon", "org.chromium.*"],
		localSockets: ["/home/a/Library/Some Helper/helper.sock", "/private/var/run/other.sock"],
		commandVariables: { TOOL_HOME: "/home/a/.tool:a=b" },
	} as const;
	const named: SandboxChoice = { ...settings, why: "" };
	assert.deepEqual(settingsThatTheExtensionReads(named, "darwin"), settings);
	assert.equal(settingsThatTheExtensionReads({ ...named, name: "bwrap" }, "linux").name, "bwrap");
	assert.throws(
		() => settingsThatTheExtensionReads(named, "linux"),
		/sandbox\.json are wrong: the field "name" names sandbox-exec, which needs macOS, and this platform is linux\.$/,
	);
	assert.throws(() => settingsThatTheExtensionReads({ ...named, name: "bwrap" }, "darwin"), /bwrap, which needs Linux/);
});

test("on macOS the sandbox is on by default, and a run reads only the read-only folders that the configuration names, never a guessed one", () => {
	const home = tempFolderOfATest("limen-sandbox-home-");
	mkdirSync(join(home, ".cargo"));
	const choice = sandboxChoiceOf({}, { ...MAC, home });
	const hidden = [join(home, ".config", "limen"), join(home, ".local", "share", "limen")];
	assert.deepEqual(choice, {
		name: "sandbox-exec",
		shared: join(home, ".local", "share", "limen", "runs", ".shared"),
		readOnly: [],
		writable: [],
		hidden,
		machServices: [],
		localSockets: [],
		commandVariables: {},
		why: "",
	});
	assert.deepEqual(JSON.parse(textOfTheSandboxSettings(choice)), {
		name: "sandbox-exec",
		shared: join(home, ".local", "share", "limen", "runs", ".shared"),
		readOnly: [],
		writable: [],
		hidden,
		machServices: [],
		localSockets: [],
		commandVariables: {},
	});
	const named = sandboxChoiceOf({ readOnlyFolders: ["/opt/node", join(home, ".cargo")] }, { ...MAC, home });
	assert.deepEqual(named.readOnly, ["/opt/node", join(home, ".cargo")]);
	const line = sandboxLine(named, "/runs/r/work/code");
	assert.ok(line.includes(`no GitHub login. Configured read-only folders: /opt/node, ${join(home, ".cargo")}.`), line);
	assert.ok(!sandboxLine(choice, "/runs/r/work/code").includes("Configured read-only folders:"));
	assert.ok(sandboxLine(choice, "/runs/r/work/code").includes(`/tmp, and in ${choice.shared}, the folder that`));
	assert.deepEqual(JSON.parse(textOfTheSandboxSettings(named)), {
		name: "sandbox-exec",
		shared: join(home, ".local", "share", "limen", "runs", ".shared"),
		readOnly: ["/opt/node", join(home, ".cargo")],
		writable: [],
		hidden,
		machServices: [],
		localSockets: [],
		commandVariables: {},
	});
});

test("on Linux the sandbox is bwrap by default; the hidden folders follow XDG and LIMEN_RUNS_DIR; a run in it is told that a background process ends with its command", () => {
	const environment = { XDG_CONFIG_HOME: "/etc/x", XDG_DATA_HOME: "relative", LIMEN_RUNS_DIR: "/srv/runs" };
	const linux = sandboxChoiceOf({}, { platform: "linux", home: "/home/u", environment });
	assert.deepEqual(linux, {
		name: "bwrap",
		shared: "/srv/runs/.shared",
		readOnly: [],
		writable: [],
		hidden: ["/etc/x/limen", "/home/u/.local/share/limen", "/srv/runs"],
		machServices: [],
		localSockets: [],
		commandVariables: {},
		why: "",
	});
	const line = sandboxLine(linux, "/runs/r/work/code");
	assert.ok(line.startsWith("- Sandbox: bwrap. Each shell command runs in a Linux sandbox of bubblewrap,"), line);
	assert.ok(line.includes("A process that a command starts in the background ends when that command ends"), line);
	assert.ok(line.includes("private writable /tmp"), line);
	assert.ok(line.includes("configured HOME"), line);
});

test("a run on a platform with no sandbox, or on a machine whose configuration names none, has no sandbox and says why", () => {
	const other = sandboxChoiceOf({}, { ...MAC, platform: "freebsd" });
	assert.deepEqual(other, {
		name: "none",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
		why: "This platform (freebsd) has no sandbox yet.",
	});
	assert.equal(
		sandboxLine(other, "/runs/r/work/code"),
		"- Sandbox: none. This platform (freebsd) has no sandbox yet. This run works on the host, with the account and the permissions of the owner.",
	);
	const off = sandboxChoiceOf({ sandbox: "none", readOnlyFolders: ["/opt/tools"] }, MAC);
	assert.deepEqual(off, {
		name: "none",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
		why: "The configuration of this machine names none.",
	});
	assert.deepEqual(JSON.parse(textOfTheSandboxSettings(off)), {
		name: "none",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
	});
});

test("the configuration names the sandbox and the read-only folders, and refuses a sandbox the platform lacks or a folder that holds the home folder", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (content: object, machine = MAC) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], ...content }));
		return readMachineConfig({ path: file }, machine);
	};
	const config = read({ sandbox: "sandbox-exec", readOnlyFolders: ["/opt/node", "/home/a/.cargo"] });
	assert.ok(typeof config === "object");
	assert.deepEqual([config.sandbox, config.readOnlyFolders], ["sandbox-exec", ["/opt/node", "/home/a/.cargo"]]);
	assert.equal(typeof read({ sandbox: "none" }, { ...MAC, platform: "linux" }), "object");
	assert.equal(typeof read({ sandbox: "bwrap" }, { ...MAC, platform: "linux" }), "object");
	for (const [content, machine, message] of [
		[
			{ sandbox: "sandbox-exec" },
			{ ...MAC, platform: "linux" },
			'the field "sandbox" names sandbox-exec, which needs macOS, and this platform is linux',
		],
		[{ sandbox: "bwrap" }, MAC, 'the field "sandbox" names bwrap, which needs Linux, and this platform is darwin'],
		[{ sandbox: "docker" }, MAC, 'the field "sandbox" must be one of sandbox-exec, bwrap, none'],
		[{ readOnlyFolders: ["opt/node"] }, MAC, 'the field "readOnlyFolders[0]" must be text of the form ^\\/'],
		[{ readOnlyFolders: ["/home"] }, MAC, 'the field "readOnlyFolders" names /home, which holds the home folder'],
		[{ readOnlyFolders: ["/home/a"] }, MAC, 'the field "readOnlyFolders" names /home/a, which holds the home folder'],
	] as const) {
		assert.equal(read(content, machine), `${file}: ${message}.`);
	}
});

test("a read-only folder may hold a space, and the read refuses, with the field and the sign, each path that the variable of the sandbox or its profile cannot carry", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (readOnlyFolders: readonly string[]) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], readOnlyFolders }));
		return readMachineConfig({ path: file }, MAC);
	};
	const app = "/Applications/Some App.app";
	const config = read(["/opt/node", app]);
	assert.ok(typeof config === "object");
	assert.deepEqual(config.readOnlyFolders, ["/opt/node", app]);
	assert.deepEqual(settingsThatTheExtensionReads(sandboxChoiceOf(config, MAC), "darwin").readOnly, ["/opt/node", app]);
	const cannot = "which the sandbox cannot carry";
	for (const [folder, sign] of [
		["/opt/a:b", 'the path delimiter ":"'],
		['/opt/"a"', 'a quote (")'],
		["/opt/a\\b", "a backslash (\\)"],
		["/opt/a\nb", "a line break"],
		["/opt/a\rb", "a line break"],
	] as const) {
		assert.equal(read(["/opt/node", folder]), `${file}: the field "readOnlyFolders[1]" holds ${sign}, ${cannot}.`);
	}
});

test("runsFolder places the runs of a machine: an absolute path that does not hold the home folder, after LIMEN_RUNS_DIR and before the data folder, and hidden from a command; a write is refused by the same rule", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], runsFolder: "/Volumes/Bench/runs" }));
	const config = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof config === "object");
	const facts = { home: MAC.home, runsFolder: config.runsFolder };
	assert.equal(limenPlacesOf({ ...facts, environment: {} }).runs, "/Volumes/Bench/runs");
	assert.equal(limenPlacesOf({ ...facts, environment: { LIMEN_RUNS_DIR: "/x/runs" } }).runs, "/x/runs");
	assert.equal(limenPlacesOf({ home: MAC.home, environment: {} }).runs, "/home/a/.local/share/limen/runs");
	assert.deepEqual(sandboxChoiceOf(config, MAC).hidden, [
		"/home/a/.config/limen",
		"/home/a/.local/share/limen",
		"/Volumes/Bench/runs",
	]);
	for (const [value, message] of [
		["runs", 'the field "runsFolder" must be text of the form ^\\/\\S*$'],
		["/Volumes/Bench runs", 'the field "runsFolder" must be text of the form ^\\/\\S*$'],
		["/home", 'the field "runsFolder" names /home, which holds the home folder'],
	] as const) {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], runsFolder: value }));
		assert.equal(readMachineConfig({ path: file }, MAC), `${file}: ${message}.`);
	}
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"] }));
	const written = changeConfig(file, { kind: "set", field: "runsFolder", value: "/" }, MAC);
	assert.deepEqual(written, {
		refused: `${file}: the field "runsFolder" names /, which holds the home folder. The file stays as it is.`,
	});
});

test("machServices lists the Mach services that a command may look up beside those of every run, a name or a prefix with .*, and reaches the extension and the first message", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const services = ["com.apple.cfprefsd.daemon", "org.chromium.Chromium.MachPortRendezvousServer.*", "a_b-c@1"];
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], machServices: services }));
	const config = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof config === "object");
	assert.deepEqual(config.machServices, services);
	const choice = sandboxChoiceOf(config, MAC);
	assert.deepEqual(choice.machServices, services);
	assert.deepEqual(settingsThatTheExtensionReads(choice, "darwin").machServices, services);
	const line = sandboxLine(choice, "/runs/r/work/code");
	assert.ok(line.includes(`no GitHub login. Allowed Mach service lookups: ${services.join(", ")}.`), line);
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"] }));
	const without = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof without === "object");
	assert.deepEqual(sandboxChoiceOf(without, MAC).machServices, []);
	assert.ok(!sandboxLine(sandboxChoiceOf(without, MAC), "/runs/r/work/code").includes("Mach"));
});

test("the read refuses a Mach service that is not a name or a prefix, with the field and the index, and a list with a sandbox other than sandbox-exec", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (content: object, machine = MAC) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], ...content }));
		return readMachineConfig({ path: file }, machine);
	};
	const notAName = 'must be a name of letters, digits, ".", "_", "-" and "@", or such a name and ".*"';
	for (const entry of ["com.apple.*.x", "*", "com apple", 'a"b', "com.apple.x*", "a/b", ""]) {
		assert.equal(
			read({ machServices: ["com.apple.cfprefsd.daemon", entry] }),
			`${file}: the field "machServices[1]" ${notAName}.`,
			entry,
		);
	}
	assert.equal(
		read({ machServices: ["com.apple.cfprefsd.daemon", 7] }),
		`${file}: the field "machServices[1]" must be text of the form ^.`,
	);
	const needs = 'the field "machServices" needs the sandbox sandbox-exec, because only it looks up Mach services';
	const linux = { ...MAC, platform: "linux" };
	const services = { machServices: ["com.apple.cfprefsd.daemon"] };
	assert.equal(read(services, linux), `${file}: ${needs}, and the sandbox is bwrap.`);
	assert.equal(read({ sandbox: "bwrap", ...services }, linux), `${file}: ${needs}, and the sandbox is bwrap.`);
	assert.equal(read({ sandbox: "none", ...services }), `${file}: ${needs}, and the sandbox is none.`);
	assert.equal(read({ ...services }, { ...MAC, platform: "freebsd" }), `${file}: ${needs}, and the sandbox is none.`);
	assert.equal(typeof read({ sandbox: "sandbox-exec", ...services }), "object");
});

test("localSockets lists the Unix sockets that a command may connect to, each an absolute path that may hold a space, and reaches the extension and the first message", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const sockets = ["/home/a/Library/Some Helper/helper.sock", "/private/var/run/other.sock"];
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], localSockets: sockets }));
	const config = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof config === "object");
	assert.deepEqual(config.localSockets, sockets);
	const choice = sandboxChoiceOf(config, MAC);
	assert.deepEqual(choice.localSockets, sockets);
	assert.deepEqual(settingsThatTheExtensionReads(choice, "darwin").localSockets, sockets);
	const line = sandboxLine(choice, "/runs/r/work/code");
	assert.ok(line.includes(`no GitHub login. Allowed Unix socket connections: ${sockets.join(", ")}.`), line);
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"] }));
	const without = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof without === "object");
	assert.deepEqual(sandboxChoiceOf(without, MAC).localSockets, []);
	assert.ok(!sandboxLine(sandboxChoiceOf(without, MAC), "/runs/r/work/code").includes("Unix socket"));
});

test("the read refuses a Unix socket that is not an absolute path or holds a sign that the sandbox cannot carry, with the field and the index, and a list with a sandbox other than sandbox-exec", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (content: object, machine = MAC) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], ...content }));
		return readMachineConfig({ path: file }, machine);
	};
	const first = "/home/a/helper.sock";
	const cannot = "which the sandbox cannot carry";
	for (const [entry, sign] of [
		["/tmp/a:b.sock", 'the path delimiter ":"'],
		['/tmp/"a".sock', 'a quote (")'],
		["/tmp/a\\b.sock", "a backslash (\\)"],
		["/tmp/a\nb.sock", "a line break"],
		["/tmp/a\rb.sock", "a line break"],
	] as const) {
		assert.equal(
			read({ localSockets: [first, entry] }),
			`${file}: the field "localSockets[1]" holds ${sign}, ${cannot}.`,
		);
	}
	for (const entry of ["helper.sock", "~/helper.sock", "", 7]) {
		assert.equal(
			read({ localSockets: [first, entry] }),
			`${file}: the field "localSockets[1]" must be text of the form ^\\/.`,
			String(entry),
		);
	}
	assert.equal(read({ localSockets: [] }), `${file}: the field "localSockets" must be a list with at least one entry.`);
	const needs =
		'the field "localSockets" needs the sandbox sandbox-exec, because only its profile opens a Unix socket by its path';
	const linux = { ...MAC, platform: "linux" };
	const sockets = { localSockets: [first] };
	assert.equal(read(sockets, linux), `${file}: ${needs}, and the sandbox is bwrap.`);
	assert.equal(read({ sandbox: "bwrap", ...sockets }, linux), `${file}: ${needs}, and the sandbox is bwrap.`);
	assert.equal(read({ sandbox: "none", ...sockets }), `${file}: ${needs}, and the sandbox is none.`);
	assert.equal(read({ ...sockets }, { ...MAC, platform: "freebsd" }), `${file}: ${needs}, and the sandbox is none.`);
	assert.equal(typeof read({ sandbox: "sandbox-exec", ...sockets }), "object");
});

test("writableFolders lists the folders that a command may also write, each an absolute path that may hold a space, and reaches the extension and the first message; a configuration with none names none", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const folders = ["/private/var/folders/x/T/Some Lab", "/home/a/lab"];
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders: folders }));
	const config = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof config === "object", String(config));
	assert.deepEqual(config.writableFolders, folders);
	const choice = sandboxChoiceOf(config, MAC);
	assert.deepEqual([choice.writable, choice.readOnly], [folders, []]);
	assert.deepEqual(settingsThatTheExtensionReads(choice, "darwin").writable, folders);
	const line = sandboxLine(choice, "/runs/r/work/code");
	const shared = "/home/a/.local/share/limen/runs/.shared, the folder that each run of this machine shares";
	const listed = `the writable folders of this machine, which it can also read: ${folders.join(", ")}`;
	assert.ok(line.includes(`/runs/r/work/tmp, and in ${shared}, and in ${listed}. It has no general access`), line);
	assert.ok(
		line.endsWith(
			"Write and edit work only in /runs/r/work/code. Read opens non-hidden checkout paths and /runs/r/work/AGENTS.override.md.",
		),
		line,
	);
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"] }));
	const without = readMachineConfig({ path: file }, MAC);
	assert.ok(typeof without === "object");
	assert.equal("writableFolders" in without, false);
	assert.deepEqual(sandboxChoiceOf(without, MAC).writable, []);
	assert.deepEqual(settingsThatTheExtensionReads(sandboxChoiceOf(without, MAC), "darwin").writable, []);
	assert.ok(!sandboxLine(sandboxChoiceOf(without, MAC), "/runs/r/work/code").includes("writable folders"));
	const off = sandboxChoiceOf({ sandbox: "none", writableFolders: folders }, MAC);
	assert.deepEqual([off.writable, settingsThatTheExtensionReads(off, "darwin").writable], [[], []]);
	assert.doesNotMatch(sandboxLine(off, "/code"), /PATH|Git terminal|network|cache|Playwright|writable folders/);
});

test("the read refuses a writable folder that is not an absolute path, that holds the home folder, or that holds a sign that the sandbox cannot carry, with the field and the index", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (writableFolders: unknown) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders }));
		return readMachineConfig({ path: file }, MAC);
	};
	const first = "/Volumes/Lab";
	for (const entry of ["lab", "~/lab", "./lab", "", 7]) {
		assert.equal(
			read([first, entry]),
			`${file}: the field "writableFolders[1]" must be text of the form ^\\/.`,
			String(entry),
		);
	}
	for (const holdsTheHome of ["/", "/home", "/home/a", "/home/a/"]) {
		assert.equal(
			read([first, holdsTheHome]),
			`${file}: the field "writableFolders" names ${holdsTheHome}, which holds the home folder.`,
		);
	}
	const cannot = "which the sandbox cannot carry";
	for (const [folder, sign] of [
		["/opt/a:b", 'the path delimiter ":"'],
		['/opt/"a"', 'a quote (")'],
		["/opt/a\\b", "a backslash (\\)"],
		["/opt/a\nb", "a line break"],
		["/opt/a\rb", "a line break"],
	] as const) {
		assert.equal(read([first, folder]), `${file}: the field "writableFolders[1]" holds ${sign}, ${cannot}.`);
	}
	assert.equal(read([]), `${file}: the field "writableFolders" must be a list with at least one entry.`);
	assert.equal(read("/Volumes/Lab"), `${file}: the field "writableFolders" must be a list with at least one entry.`);
	assert.equal(read([first, first]), `${file}: the field "writableFolders" names one entry two times.`);
	assert.equal(typeof read([first, "/home/a/lab"]), "object", "a folder inside the home folder is allowed");
});

test("the read refuses a writable folder inside a hidden folder of Limen: its configuration folder, its data folder and the runs folder, as the configuration and the environment name them, and it allows a folder beside one", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (writableFolders: readonly string[], more: object = {}, machine: typeof MAC & object = MAC) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders, ...more }));
		return readMachineConfig({ path: file }, machine);
	};
	const refusal = (folder: string, hidden: string) =>
		`${file}: the field "writableFolders" names ${folder}, which is inside ${hidden}, a folder of Limen that a command of a run cannot open.`;
	const [config, data] = ["/home/a/.config/limen", "/home/a/.local/share/limen"];
	for (const [folder, hidden] of [
		[config, config],
		[`${config}/keys`, config],
		[`${data}/runs/.shared/lab`, data],
		[`${data}/repositories/`, data],
	] as const) {
		assert.equal(read(["/Volumes/Lab", folder]), refusal(folder, hidden));
	}
	const runsFolder = "/Volumes/Bench/runs";
	assert.equal(read([`${runsFolder}/lab`], { runsFolder }), refusal(`${runsFolder}/lab`, runsFolder));
	assert.equal(read([runsFolder], { runsFolder, sandbox: "none" }), refusal(runsFolder, runsFolder));
	assert.equal(typeof read([`${runsFolder}/lab`]), "object", "with no runsFolder that folder is no folder of Limen");
	const environment = { XDG_CONFIG_HOME: "/x/config", XDG_DATA_HOME: "/x/data", LIMEN_RUNS_DIR: "/y/runs" };
	const named = { ...MAC, environment };
	assert.equal(read(["/x/config/limen/a"], {}, named), refusal("/x/config/limen/a", "/x/config/limen"));
	assert.equal(read(["/x/data/limen"], {}, named), refusal("/x/data/limen", "/x/data/limen"));
	assert.equal(read(["/y/runs/r1/work"], { runsFolder }, named), refusal("/y/runs/r1/work", "/y/runs"));
	assert.equal(typeof read([`${config}/keys`, `${runsFolder}/lab`], { runsFolder }, named), "object");
	const allowed = ["/home/a/.config/limen-lab", "/home/a/.local/share-lab", "/Volumes/Bench/lab", "/Volumes/Bench-lab"];
	const withThem = read(allowed, { runsFolder });
	assert.ok(typeof withThem === "object", String(withThem));
	assert.deepEqual(withThem.writableFolders, allowed);
});

test("the read refuses a writable folder that holds a hidden folder of Limen, directly or some levels below, because a command could move a folder between them and open the hidden folder under the new name", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (writableFolders: readonly string[], more: object = {}, machine: typeof MAC & object = MAC) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders, ...more }));
		return readMachineConfig({ path: file }, machine);
	};
	const why =
		"a folder of Limen that a command of a run cannot open: a command that writes the outer folder could move a folder between them, and open the folder of Limen under the new name";
	const refusal = (folder: string, hidden: string) =>
		`${file}: the field "writableFolders" names ${folder}, which holds ${hidden}, ${why}.`;
	const [config, data] = ["/home/a/.config/limen", "/home/a/.local/share/limen"];
	for (const [folder, hidden] of [
		["/home/a/.config", config],
		["/home/a/.config/", config],
		["/home/a/.local", data],
		["/home/a/.local/share", data],
	] as const) {
		assert.equal(read(["/Volumes/Lab", folder]), refusal(folder, hidden));
	}
	const runsFolder = "/Volumes/Bench/runs";
	assert.equal(read(["/Volumes/Bench"], { runsFolder }), refusal("/Volumes/Bench", runsFolder));
	assert.equal(read(["/Volumes"], { runsFolder, sandbox: "none" }), refusal("/Volumes", runsFolder));
	assert.equal(typeof read(["/Volumes/Bench"]), "object", "with no runsFolder that folder holds no folder of Limen");
	const environment = { XDG_CONFIG_HOME: "/x/config", XDG_DATA_HOME: "/x/deep/data", LIMEN_RUNS_DIR: "/y/runs" };
	const named = { ...MAC, environment };
	assert.equal(read(["/x/config"], {}, named), refusal("/x/config", "/x/config/limen"));
	assert.equal(read(["/x/deep"], {}, named), refusal("/x/deep", "/x/deep/data/limen"));
	assert.equal(read(["/y"], { runsFolder }, named), refusal("/y", "/y/runs"));
	assert.equal(typeof read(["/home/a/.config", "/home/a/.local", "/Volumes/Bench"], { runsFolder }, named), "object");
});

test("the read refuses a writable folder inside another writable folder, because a command that writes the outer one could put a link on the path of the inner one", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (writableFolders: readonly string[]) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders }));
		return readMachineConfig({ path: file }, MAC);
	};
	const why =
		"another folder of the field: a command that writes the outer folder could put a symbolic link on the path of the inner one, and the outer folder opens the inner one already";
	const refusal = (inner: string, outer: string) =>
		`${file}: the field "writableFolders" names ${inner}, which is inside ${outer}, ${why}.`;
	assert.equal(read(["/Volumes/Lab", "/Volumes/Lab/a/b"]), refusal("/Volumes/Lab/a/b", "/Volumes/Lab"));
	assert.equal(read(["/Volumes/Lab/a/b", "/Volumes/Lab"]), refusal("/Volumes/Lab/a/b", "/Volumes/Lab"));
	assert.equal(read(["/Volumes/Lab", "/Volumes/Lab/"]), refusal("/Volumes/Lab", "/Volumes/Lab/"));
	assert.equal(typeof read(["/Volumes/Lab", "/Volumes/Lab-2", "/Volumes/Other/Lab"]), "object");
});

test("the read refuses a read-only folder or a Unix socket inside a writable folder, because a command that writes that folder could put a link in its place, and it allows one beside or around a writable folder", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	const read = (more: object, machine = MAC) => {
		writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders: ["/Volumes/Lab", "/data"], ...more }));
		return readMachineConfig({ path: file }, machine);
	};
	const why =
		'a folder of the field "writableFolders": a command that writes that folder could put a symbolic link in the place of the entry, and the next run would open what the link leads to';
	const refusal = (field: string, entry: string, folder: string) =>
		`${file}: the field "${field}" names ${entry}, which is inside ${folder}, ${why}.`;
	const readOnly = (entry: string) => read({ readOnlyFolders: ["/opt/tools", entry] });
	assert.equal(readOnly("/data/tools"), refusal("readOnlyFolders", "/data/tools", "/data"));
	assert.equal(readOnly("/Volumes/Lab/a/b/"), refusal("readOnlyFolders", "/Volumes/Lab/a/b/", "/Volumes/Lab"));
	assert.equal(readOnly("/data"), refusal("readOnlyFolders", "/data", "/data"));
	assert.equal(readOnly("/data/../data/tools"), refusal("readOnlyFolders", "/data/../data/tools", "/data"));
	const onLinux = { platform: "linux", home: "/home/a" };
	assert.equal(read({ readOnlyFolders: ["/data/tools"] }, onLinux), refusal("readOnlyFolders", "/data/tools", "/data"));
	assert.equal(
		read({ readOnlyFolders: ["/data/tools"], sandbox: "none" }),
		refusal("readOnlyFolders", "/data/tools", "/data"),
	);
	const socket = (entry: string) => read({ localSockets: ["/private/var/run/helper.sock", entry] });
	assert.equal(socket("/data/pg.sock"), refusal("localSockets", "/data/pg.sock", "/data"));
	assert.equal(socket("/Volumes/Lab/run/pg.sock"), refusal("localSockets", "/Volumes/Lab/run/pg.sock", "/Volumes/Lab"));
	const allowed = {
		readOnlyFolders: ["/Volumes", "/data-tools", "/Volumes/Lab-2/tools"],
		localSockets: ["/data.sock", "/Volumes/Other/pg.sock"],
	};
	const withThem = read(allowed);
	assert.ok(typeof withThem === "object", String(withThem));
	assert.deepEqual(withThem.readOnlyFolders, allowed.readOnlyFolders);
	assert.deepEqual(withThem.localSockets, allowed.localSockets);
});

test("the read of this machine takes the runs folder that the environment of the process names as a hidden folder", () => {
	const file = join(tempFolderOfATest("limen-config-"), "config.json");
	writeFileSync(file, JSON.stringify({ repositories: ["o/r"], writableFolders: ["/y/runs/lab"] }));
	const before = process.env.LIMEN_RUNS_DIR;
	process.env.LIMEN_RUNS_DIR = "/y/runs";
	const read = readMachineConfig({ path: file });
	process.env.LIMEN_RUNS_DIR = before ?? "";
	assert.equal(
		read,
		`${file}: the field "writableFolders" names /y/runs/lab, which is inside /y/runs, a folder of Limen that a command of a run cannot open.`,
	);
	assert.equal(typeof readMachineConfig({ path: file }, MAC), "object");
});
