import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BWRAP, bwrapArguments, bwrapCommand, type LinuxSystem } from "../extension/sandbox-bwrap.ts";
import type { SandboxPlan } from "../extension/sandbox-plan.ts";

const SYSTEM: LinuxSystem = {
	folders: ["/usr", "/etc", "/opt"],
	links: [{ path: "/bin", target: "usr/bin" }],
	files: ["/run/systemd/resolve/stub-resolv.conf"],
};

function planOf(
	readOnly: readonly string[],
	hidden: readonly string[],
	shared: readonly string[] = [],
	writableOfTheMachine: readonly string[] = [],
): SandboxPlan {
	const work = "/home/u/.local/share/limen/runs/r1/work";
	const code = `${work}/code`;
	return {
		code,
		fixedPrompt: `${work}/AGENTS.override.md`,
		home: `${work}/home`,
		temp: `${work}/tmp`,
		path: "/usr/bin:/bin",
		ownerHome: "/home/u",
		folders: {
			work,
			code,
			writable: [code, `${work}/home`, `${work}/tmp`],
			writableOfTheMachine,
			shared,
			readOnly,
			hidden,
			above: [],
			record: "/home/u/.local/share/limen/runs/r1/record",
			localSockets: [],
		},
		machServices: [],
	};
}

const pairAt = (argv: readonly string[], flag: string, path: string) =>
	argv.findIndex((each, index) => each === flag && argv[index + 1] === path);

test("bwrap binds the system read-only, the work folder read-only, then the checkout, its home and its temp folder for writing, and makes the root read-only last", () => {
	const argv = bwrapArguments(planOf(["/home/u/.nvm/versions/node/v24"], []), SYSTEM, { PATH: "/usr/bin" });
	const { work, code } = planOf([], []).folders;
	assert.deepEqual(argv.slice(0, 2), ["--unshare-user", "--unshare-pid"]);
	assert.ok(argv.includes("--die-with-parent") && argv.includes("--new-session"));
	assert.ok(!argv.includes("--unshare-net"), "the network is open, as on the Mac");
	assert.ok(pairAt(argv, "--ro-bind-try", "/usr") >= 0 && pairAt(argv, "--ro-bind", SYSTEM.files[0] ?? "") >= 0);
	assert.ok(pairAt(argv, "--ro-bind-try", "/home/u/.nvm/versions/node/v24") >= 0);
	const homeOnlyPassThrough = argv.findIndex((each, index) => each === "--dir" && argv[index + 1] === "/home/u");
	assert.deepEqual(argv.slice(homeOnlyPassThrough - 2, homeOnlyPassThrough), ["--perms", "0111"]);
	assert.ok(homeOnlyPassThrough < pairAt(argv, "--ro-bind-try", "/home/u/.nvm/versions/node/v24"));
	assert.ok(argv.includes("/home"), "the folder above the home is pass-through too");
	assert.ok(pairAt(argv, "--ro-bind", work) < pairAt(argv, "--bind", code), "the checkout is writable inside the work");
	const git = `${code}/.git`;
	assert.ok(pairAt(argv, "--bind-try", git) < pairAt(argv, "--ro-bind-try", `${git}/config`));
	for (const name of ["config", "hooks", "info", "objects/info"]) {
		assert.ok(pairAt(argv, "--ro-bind-try", `${git}/${name}`) >= 0, name);
	}
	assert.ok(pairAt(argv, "--bind", `${work}/tmp`) >= 0 && pairAt(argv, "--bind", `${work}/home`) >= 0);
	const privateTemp = argv.findIndex((each, index) => each === "--tmpfs" && argv[index + 1] === "/tmp");
	assert.ok(privateTemp >= 0 && privateTemp < pairAt(argv, "--ro-bind", work), "a run under /tmp stays visible");
	assert.deepEqual(argv.slice(-4), ["--remount-ro", "/", "--chdir", code]);
	assert.ok(!argv.includes("/home/u/.local/share/limen/runs/r1/record"), "a record outside each read folder is absent");
});

test("a hidden folder or the record inside a read-only folder is covered by an empty folder after the read-only folder, and the work folder is bound again after it", () => {
	const runs = "/home/u/.local/share/limen";
	const plan = planOf(["/home/u/.local", "/home/u/.config"], ["/home/u/.config/limen", runs, "/home/u/.limen-1"]);
	const argv = bwrapArguments(plan, SYSTEM, {});
	const tmpfsAt = (path: string) => argv.findIndex((each, index) => each === "--tmpfs" && argv[index + 1] === path);
	assert.ok(tmpfsAt("/home/u/.config/limen") > pairAt(argv, "--ro-bind-try", "/home/u/.config"));
	assert.equal(argv[tmpfsAt(runs) - 1], "0111", "only pass through: the work folder inside it is reached");
	assert.equal(tmpfsAt("/home/u/.limen-1"), -1, "a hidden folder in no read folder needs no cover");
	assert.equal(argv[tmpfsAt(plan.folders.record) - 1], "0000");
	assert.ok(pairAt(argv, "--ro-bind", plan.folders.work) > tmpfsAt(runs));
});

test("a read-only bind inside the hidden runs folder cannot expose a sibling's work index", () => {
	const runs = "/home/u/.local/share/limen/runs";
	const sibling = `${runs}/r2/record`;
	const plan = planOf([sibling], [runs]);
	const argv = bwrapArguments(plan, SYSTEM, {});
	const cover = pairAt(argv, "--tmpfs", runs);
	assert.ok(cover > pairAt(argv, "--ro-bind-try", sibling));
	assert.ok(pairAt(argv, "--ro-bind", plan.folders.work) > cover);
});

test("bwrap binds the shared folder of the machine for writing, after the cover of a hidden folder that holds it, and binds none when the plan names none", () => {
	const data = "/home/u/.local/share/limen";
	const shared = `${data}/runs/.shared`;
	const argv = bwrapArguments(planOf(["/home/u/.local"], [data], [shared]), SYSTEM, {});
	const cover = argv.findIndex((each, index) => each === "--tmpfs" && argv[index + 1] === data);
	const bound = pairAt(argv, "--bind", shared);
	assert.deepEqual(argv.slice(bound, bound + 3), ["--bind", shared, shared]);
	assert.ok(cover >= 0 && bound > cover, "the cover of the hidden folder does not cover the shared folder");
	assert.ok(bound < argv.indexOf("--remount-ro"));
	assert.equal(bwrapArguments(planOf(["/home/u/.local"], [data]), SYSTEM, {}).includes(shared), false);
});

test("a token file of cargo in a read-only folder is replaced by an empty file", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-bwrap-")));
	mkdirSync(join(base, ".cargo"));
	writeFileSync(join(base, ".cargo", "credentials.toml"), "decoy\n");
	const argv = bwrapArguments(planOf([base, join(base, ".cargo")], []), SYSTEM, {});
	const covers = argv.filter((_each, index) => argv[index - 1] === "/dev/null");
	assert.deepEqual(covers, [join(base, ".cargo", "credentials.toml"), join(base, ".cargo", "credentials.toml")]);
});

test("a token file of cargo in a writable folder of the machine is replaced by an empty file after the bind of that folder, also when a read-only folder names the .cargo folder inside it", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-bwrap-")));
	const [cargoHome, tools] = [join(base, "home", ".cargo"), join(base, "tools")];
	mkdirSync(cargoHome, { recursive: true });
	mkdirSync(join(tools, ".cargo"), { recursive: true });
	const tokens = [join(cargoHome, "credentials.toml"), join(tools, ".cargo", "credentials")];
	for (const token of tokens) {
		writeFileSync(token, "decoy\n");
	}
	const hidden = join(tools, "limen");
	const argv = bwrapArguments(planOf([join(tools, ".cargo")], [hidden], [], [cargoHome, tools]), SYSTEM, {});
	const coverOf = (file: string) =>
		argv.findLastIndex((each, index) => each === file && argv[index - 1] === "/dev/null");
	for (const token of tokens) {
		assert.deepEqual(argv.slice(coverOf(token) - 2, coverOf(token) + 1), ["--ro-bind", "/dev/null", token]);
	}
	const lastBindOfAListedFolder = Math.max(pairAt(argv, "--bind", cargoHome), pairAt(argv, "--bind", tools));
	const firstCover = argv.indexOf("/dev/null");
	assert.ok(pairAt(argv, "--ro-bind-try", join(tools, ".cargo")) < pairAt(argv, "--bind", tools));
	assert.ok(firstCover > lastBindOfAListedFolder, "no bind of a listed folder comes after a cover and opens the token");
	const coverOfTheHiddenFolder = argv.findIndex((each, index) => each === "--tmpfs" && argv[index + 1] === hidden);
	assert.ok(coverOfTheHiddenFolder > Math.max(...tokens.map(coverOf)), "a token in a hidden folder is still there");
});

test("the command runs bash in bwrap, then removes a commondir that the command made in .git, and ends with the status of the command", () => {
	const plan = planOf([], []);
	const command = bwrapCommand(plan, SYSTEM, { HOME: "/runs/r/work/home" }, "echo 'hi'");
	assert.ok(command.startsWith(`'${BWRAP}' '--unshare-user'`), command);
	assert.ok(command.includes("'--clearenv' '--setenv' 'HOME' '/runs/r/work/home'"), command);
	assert.ok(command.includes(`'/bin/bash' '--norc' '--noprofile' '-c' 'echo '\\''hi'\\'''`), command);
	assert.ok(
		command.endsWith(`; limen_status=$?; rm -f -- '${plan.code}/.git/commondir'; exit "$limen_status"`),
		command,
	);
});

test("a read-only folder whose path holds a space reaches bwrap as one argument, in the arguments and in the command line", () => {
	const app = "/opt/Some App/v1";
	const plan = planOf([app], []);
	const argv = bwrapArguments(plan, SYSTEM, {});
	assert.deepEqual(argv.slice(pairAt(argv, "--ro-bind-try", app), pairAt(argv, "--ro-bind-try", app) + 3), [
		"--ro-bind-try",
		app,
		app,
	]);
	const command = bwrapCommand(plan, SYSTEM, {}, "true");
	assert.ok(command.includes(`'--ro-bind-try' '${app}' '${app}'`), command);
});

test("bwrap binds each writable folder of the machine for writing, after the private /tmp and the read-only folders, covers a hidden folder inside it, binds the work folder after that cover, and binds none when the plan names none", () => {
	const data = "/home/u/.local/share/limen";
	const [lab, wide] = ["/tmp/Some Lab", "/home/u/.local/share"];
	const plan = planOf(["/opt/node"], [data], [], [lab, wide]);
	const argv = bwrapArguments(plan, SYSTEM, {});
	const bound = pairAt(argv, "--bind", lab);
	assert.deepEqual(argv.slice(bound, bound + 6), ["--bind", lab, lab, "--bind", wide, wide]);
	const privateTemp = argv.findIndex((each, index) => each === "--tmpfs" && argv[index + 1] === "/tmp");
	assert.ok(bound > privateTemp, "a writable folder in /tmp is the one of the host, not the private one");
	assert.ok(bound > pairAt(argv, "--ro-bind-try", "/opt/node"));
	const cover = argv.findIndex((each, index) => each === "--tmpfs" && argv[index + 1] === data);
	assert.ok(cover > pairAt(argv, "--bind", wide), "the data folder of Limen stays hidden inside a writable folder");
	assert.equal(argv[cover - 1], "0111");
	assert.equal(argv[argv.indexOf(plan.folders.record) - 2], "0000", "the record inside a writable folder is covered");
	assert.ok(pairAt(argv, "--ro-bind", plan.folders.work) > cover, "the work folder stays read-only");
	assert.ok(bound < argv.indexOf("--remount-ro"));
	const command = bwrapCommand(plan, SYSTEM, {}, "true");
	assert.ok(command.includes(`'--bind' '${lab}' '${lab}'`), command);
	const withNone = bwrapArguments(planOf(["/opt/node"], [data]), SYSTEM, {});
	assert.deepEqual(withNone, bwrapArguments(planOf(["/opt/node"], [data], [], []), SYSTEM, {}));
	assert.equal(withNone.includes(lab), false);
});
