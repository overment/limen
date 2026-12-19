import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { tempFolderOfATest } from "./temp-folder.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OWNER_EXECUTE = 0o100;
const PRINTS_WHAT_IT_GOT =
	"console.log(JSON.stringify({ execPath: process.execPath, flags: process.execArgv, args: process.argv.slice(2) }));\n";

function copyOfTheLayout(engines: string): string {
	const copy = join(tempFolderOfATest("limen-install-"), "it's a copy of limen");
	mkdirSync(join(copy, "bin"), { recursive: true });
	writeFileSync(join(copy, "install"), readFileSync(join(root, "install")), { mode: 0o777 });
	writeFileSync(join(copy, "package.json"), `${JSON.stringify({ engines: { node: engines } }, null, "\t")}\n`);
	mkdirSync(join(copy, "host"));
	for (const file of [
		"bin/install.ts",
		"host/command-name.ts",
		"host/release-path.ts",
		"host/limen-home.ts",
		"host/build.ts",
	]) {
		copyFileSync(join(root, file), join(copy, file));
	}
	writeFileSync(join(copy, "bin", "limen.ts"), PRINTS_WHAT_IT_GOT);
	return copy;
}

function folderWith(programs: Readonly<Record<string, string>>): string {
	const folder = tempFolderOfATest("limen-path-");
	for (const [name, target] of Object.entries(programs)) {
		symlinkSync(target, join(folder, name));
	}
	return folder;
}

const firstThatExists = (paths: readonly string[]) => paths.find((path) => existsSync(path)) ?? "";
const toolOf = (name: string) => firstThatExists([`/usr/bin/${name}`, `/bin/${name}`]);
const tools = Object.fromEntries(["dirname", "sed"].map((name) => [name, toolOf(name)]));

function install(copy: string, path: string, home = tempFolderOfATest("limen-home-")) {
	const answer = spawnSync(join(copy, "install"), [], { env: { PATH: path, HOME: home }, encoding: "utf8" });
	return {
		status: answer.status,
		stdout: answer.stdout,
		stderr: answer.stderr,
		launcher: join(home, ".local", "bin", "limen"),
	};
}

test("Git tracks install as executable and its owner can run it in this checkout", () => {
	const entry = execFileSync("git", ["ls-files", "--stage", "--", "install"], { cwd: root, encoding: "utf8" });
	assert.match(entry, /^100755 /);
	assert.equal(statSync(join(root, "install")).mode & OWNER_EXECUTE, OWNER_EXECUTE);
});

function checkLauncher(mask: number) {
	const withNode = folderWith({ ...tools, node: process.execPath });
	const copy = copyOfTheLayout(">=24");
	assert.equal(statSync(join(copy, "install")).mode & 0o777, 0o777 & ~mask);
	const installed = install(copy, withNode);
	assert.equal(installed.status, 0, installed.stderr);
	const node = realpathSync(process.execPath);
	const quotedCopy = realpathSync(copy).replaceAll("'", "'\\''");
	assert.equal(
		readFileSync(installed.launcher, "utf8"),
		`#!/bin/sh\nexec '${node}' --disable-warning=ExperimentalWarning '${quotedCopy}/bin/limen.ts' "$@"\n`,
	);
	assert.equal(statSync(installed.launcher).mode & 0o777, 0o755);
	assert.deepEqual(readdirSync(dirname(installed.launcher)), ["limen"]);
	const lines = installed.stdout.split("\n");
	assert.equal(lines[0], `Wrote ${installed.launcher}: it starts ${realpathSync(copy)} with ${node}.`);
	assert.match(lines[1] ?? "", /\.local\/bin is not on PATH: add it in the profile of your shell/);
	assert.deepEqual(lines.slice(2), [
		`Next: Follow the first-task guide at ${realpathSync(copy)}/docs/getting-started.md`,
		"",
	]);
	const started = spawnSync(installed.launcher, ["--yes", "a b", "$HOME"], {
		env: { PATH: "" },
		cwd: tmpdir(),
		encoding: "utf8",
	});
	assert.equal(started.status, 0, started.stderr);
	assert.deepEqual(JSON.parse(started.stdout), {
		execPath: node,
		flags: ["--disable-warning=ExperimentalWarning"],
		args: ["--yes", "a b", "$HOME"],
	});
}

for (const mask of [0o022, 0o077]) {
	test(`under umask 0${mask.toString(8)}, install points to the first task and the launcher works off PATH`, () => {
		const previous = process.umask(mask);
		try {
			checkLauncher(mask);
		} finally {
			process.umask(previous);
		}
	});
}

const SERVICE_TEMPLATES = [
	{
		template: join("templates", "service", "limen.watch.plist"),
		startsTheWatch: "\t\t<string>@HOME@/.local/bin/limen</string>\n\t\t<string>watch</string>\n",
	},
	{
		template: join("templates", "service", "limen-watch.service"),
		startsTheWatch: 'ExecStart="@HOME@/.local/bin/limen" "watch"\n',
	},
];

test("each service template starts the launcher @HOME@/.local/bin/limen with the argument watch, and holds no placeholder of Node, no warning flag and no path of a script", () => {
	for (const { template, startsTheWatch } of SERVICE_TEMPLATES) {
		const text = readFileSync(join(root, template), "utf8");
		assert.ok(text.includes(startsTheWatch), template);
		assert.deepEqual([...new Set(text.match(/@[A-Z]+@/g))].toSorted(), ["@HOME@", "@PATH@"], template);
		for (const gone of ["NODE", "node", "--disable-warning", "limen.ts"]) {
			assert.equal(text.includes(gone), false, `${template} holds ${gone}`);
		}
	}
});

function fillOfTheReadme(): string {
	const section = readFileSync(join(root, "README.md"), "utf8").split("**5. Start the watch at login")[1] ?? "";
	return section.split("```sh\n")[1]?.split("```")[0] ?? "";
}

test("the fill of the README, section Start the watch at login, writes a HOME and a PATH with a space, & and | into both templates as they are, and & as an entity in the plist", () => {
	const home = join(tempFolderOfATest("limen-home-"), "a home & one | pipe");
	mkdirSync(join(home, ".local", "share", "limen"), { recursive: true });
	symlinkSync(root, join(home, ".local", "share", "limen", "app"));
	const path = `${folderWith({ node: process.execPath })}:/a folder & one | pipe/bin`;
	assert.match(fillOfTheReadme(), /^cd ~\/\.local\/share\/limen\/app\nfill\(\) \{\n/);
	assert.equal(fillOfTheReadme().includes("NODE"), false);
	for (const { template } of SERVICE_TEMPLATES) {
		const filled = spawnSync("/bin/sh", ["-c", `${fillOfTheReadme()}fill "$1"`, "sh", template], {
			env: { HOME: home, PATH: path },
			encoding: "utf8",
		});
		assert.equal(filled.status, 0, filled.stderr);
		const written = (value: string) => (template.endsWith(".plist") ? value.replaceAll("&", "&amp;") : value);
		assert.equal(
			filled.stdout,
			readFileSync(join(root, template), "utf8")
				.replaceAll("@HOME@", () => written(home))
				.replaceAll("@PATH@", () => written(path)),
		);
		assert.ok(filled.stdout.includes(written(`${home}/.local/bin/limen`)), template);
	}
});

test("install leaves an identical launcher alone and refuses a different launcher or copy", () => {
	const withNode = folderWith({ ...tools, node: process.execPath });
	const copy = copyOfTheLayout(">=24");
	const home = tempFolderOfATest("limen-home-");
	const { launcher, status } = install(copy, withNode, home);
	assert.equal(status, 0);
	const before = statSync(launcher).ino;
	assert.equal(install(copy, withNode, home).status, 0);
	assert.equal(install(copyOfTheLayout(">=24"), withNode, home).status, 1);
	assert.equal(statSync(launcher).ino, before);
	writeFileSync(launcher, "#!/bin/sh\necho mine\n");
	const refused = install(copy, withNode, home);
	assert.equal(refused.status, 1);
	assert.match(refused.stderr, /limen exists/);
	assert.equal(readFileSync(launcher, "utf8"), "#!/bin/sh\necho mine\n");
});

test("install refuses a lookalike or a link, including a dangling link", () => {
	const path = folderWith({ ...tools, node: process.execPath });
	const copy = copyOfTheLayout(">=24");
	for (const kind of ["lookalike", "link", "dangling"]) {
		const home = tempFolderOfATest("limen-home-");
		const bin = join(home, ".local", "bin");
		const file = join(bin, "limen");
		const target = join(home, "original");
		const text = `other program\nexec '/other/node' '/other/bin/limen.ts' "$@"\n`;
		mkdirSync(bin, { recursive: true });
		if (kind !== "dangling") {
			writeFileSync(kind === "link" ? target : file, text);
		}
		if (kind !== "lookalike") {
			symlinkSync(target, file);
		}
		assert.equal(install(copy, path, home).status, 1);
		if (kind !== "lookalike") {
			assert.equal(readlinkSync(file), target);
		}
		if (kind !== "dangling") {
			assert.equal(readFileSync(file, "utf8"), text);
		}
	}
});

test("install names an earlier limen on PATH without running or overwriting it", () => {
	const path = folderWith({ ...tools, node: process.execPath });
	const copy = copyOfTheLayout(">=24");
	const home = tempFolderOfATest("limen-home-");
	const bin = join(home, ".local", "bin");
	const other = join(path, "limen");
	const text = '#!/bin/sh\necho ran > "$HOME/ran"\n';
	writeFileSync(other, text, { mode: 0o755 });
	for (const dirs of [path, `${path}:${bin}`]) {
		const answer = install(copy, dirs, home);
		assert.equal(answer.status, 1);
		assert.ok(answer.stderr.includes(other) && answer.stderr.includes("PATH"));
		assert.equal(existsSync(answer.launcher), false);
	}
	assert.equal(install(copy, `${bin}:${path}`, home).status, 0);
	assert.equal(readFileSync(other, "utf8"), text);
	assert.equal(existsSync(join(home, "ran")), false);
});

test("with no node, or one older than engines.node, install names what is missing, writes nothing and ends with 1", () => {
	const withNode = folderWith({ ...tools, node: process.execPath });
	const copy = copyOfTheLayout(">=24");
	const noNode = install(copy, folderWith(tools));
	assert.equal(existsSync(noNode.launcher), false);
	assert.deepEqual(noNode.stdout, "");
	assert.equal(noNode.status, 1);
	assert.equal(
		noNode.stderr,
		[
			"Limen needs Node >=24. No program named node is on PATH.",
			"Get it in one of two ways:",
			"  - the installer from https://nodejs.org",
			"  - a version manager, for example nvm: https://github.com/nvm-sh/nvm",
			`Then open a new terminal and run ${realpathSync(copy)}/install again.`,
			"",
		].join("\n"),
	);
	const tooOld = install(copyOfTheLayout(">=999.1"), withNode);
	assert.equal(tooOld.status, 1);
	assert.equal(existsSync(tooOld.launcher), false);
	assert.equal(tooOld.stdout, "");
	const said = `Limen needs Node >=999.1. The node on PATH, ${join(withNode, "node")}, is version v${process.versions.node}.`;
	assert.equal(tooOld.stderr.split("\n")[0], said);
	const unreadable = install(copyOfTheLayout("^24"), withNode);
	assert.equal(unreadable.status, 1);
	assert.match(
		unreadable.stderr,
		/package\.json names no Node version in engines\.node that this script can read\.\n$/,
	);
});
