import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Call } from "../host/exec.ts";
import type { SandboxChoice } from "../host/sandbox-choice.ts";
import { runsFolderCheck } from "../machine/check-sandbox.ts";

const choice = (name: SandboxChoice["name"]): SandboxChoice => ({
	name,
	readOnly: [],
	writable: [],
	hidden: [],
	machServices: [],
	localSockets: [],
	commandVariables: {},
	why: "",
});

function aMachine() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-runs-folder-")));
	const home = join(base, "home");
	const volume = join(base, "Volumes", "Limen", "runs");
	mkdirSync(join(home, ".local", "share", "limen", "runs"), { recursive: true });
	mkdirSync(volume, { recursive: true });
	const calls: { readonly binary: string; readonly call: Call; readonly probes: readonly string[] }[] = [];
	const answer = { status: 0, stdout: "", stderr: "" };
	const program = (binary: string) => (call: Call) => {
		calls.push({ binary, call, probes: readdirSync(volume) });
		return answer;
	};
	return { base, home, volume, calls, answer, program, environment: { PATH: "/usr/bin:/bin" } };
}

test("runs-folder warns with a fix that names the field runsFolder when the runs are inside the home folder, and starts no program", async () => {
	const machine = aMachine();
	const runs = join(machine.home, ".local", "share", "limen", "runs");
	const check = runsFolderCheck({ ...machine, choice: choice("sandbox-exec"), runs });
	assert.deepEqual([check.id, check.required, check.needs], ["runs-folder", false, "sandbox"]);
	assert.deepEqual(await check.run(), {
		status: "warning",
		detail:
			"~/.local/share/limen/runs is inside your home folder, so a program in a run that opens each folder above its run fails: the sandbox lets no command list your home folder.",
		fix: 'Name a folder outside your home folder in the field "runsFolder" of the configuration file; README.md, section "Install", shows each field.',
	});
	assert.deepEqual(machine.calls, []);
	const none = await runsFolderCheck({ ...machine, choice: choice("none"), runs }).run();
	assert.equal(none.status, "skipped");
});

test("runs-folder outside the home folder lists each folder above a probe run in the real runs folder, then removes the probe", async () => {
	const machine = aMachine();
	const check = runsFolderCheck({ ...machine, choice: choice("sandbox-exec"), runs: machine.volume });
	assert.deepEqual(await check.run(), {
		status: "pass",
		detail: `${machine.volume}: a command in a run lists each folder from / to its run.`,
	});
	const [{ binary, call, probes } = { binary: "", call: { argv: [] }, probes: [] }] = machine.calls;
	assert.equal(binary, "/usr/bin/env");
	assert.equal(probes.length, 1);
	assert.match(probes[0] ?? "", /^\.doctor-/, "a name with a dot, which the loop and run list skip");
	const command = call.argv.at(-1) ?? "";
	for (const folder of ["/", machine.base, join(machine.base, "Volumes", "Limen"), machine.volume]) {
		assert.ok(command.includes(`ls -a '\\''${folder}'\\''`), `${folder} in ${command}`);
	}
	assert.ok(command.includes(`${machine.volume}/${probes[0]}'\\''`), "the run folder of the probe");
	assert.deepEqual(readdirSync(machine.volume), []);
	machine.answer.status = 1;
	machine.answer.stdout = "/Volumes\n";
	const refused = await check.run();
	assert.deepEqual(refused, {
		status: "warning",
		detail: `a command in a run in ${machine.volume} cannot list /Volumes.`,
		fix: 'Name a folder outside your home folder in the field "runsFolder" of the configuration file; README.md, section "Install", shows each field.',
	});
	const missing = join(machine.base, "nowhere");
	const skipped = await runsFolderCheck({ ...machine, choice: choice("sandbox-exec"), runs: missing }).run();
	assert.equal(skipped.status, "skipped");
	assert.equal(existsSync(missing), false);
});
