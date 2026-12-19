import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { machineFactsOf } from "../bin/parts.ts";
import { refusedWritableFolderOf } from "../extension/sandbox-plan.ts";
import { sandboxChoiceOf } from "../host/sandbox-choice.ts";
import { requiredPassed, runChecks } from "../machine/check.ts";
import { sandboxCheck } from "../machine/check-sandbox.ts";
import { doctorChecks } from "../machine/checks.ts";
import { readingOf } from "../machine/reading.ts";
import { fakeGitHubOfThisFile } from "./fake-github-of-this-file.ts";
import { machineWorld } from "./machine-world.ts";

const github = await fakeGitHubOfThisFile();

const WHY_NO_LINK =
	"A command of a run can put a link in the place of a folder that it writes, so a run opens a listed folder only by a path with no link.";
const THE_SANDBOX_RUNS = () => () => ({ status: 0, stdout: "", stderr: "" });

function aFolderBehindALink() {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-writable-folders-")));
	mkdirSync(join(base, "real"));
	symlinkSync(join(base, "real"), join(base, "link"));
	return { base, listed: join(base, "link", "lab"), real: join(base, "real", "lab") };
}

async function doctorOfTheMachine(world: ReturnType<typeof machineWorld>) {
	const findings = await runChecks(doctorChecks(readingOf(machineFactsOf(world.parts)), { engine: false }));
	return { passed: requiredPassed(findings), finding: (id: string) => findings.find((each) => each.id === id) };
}

test("a writable folder of the configuration with a symbolic link on its path fails the doctor, the fix shows the real path, and the doctor makes no folder", async () => {
	const { listed, real } = aFolderBehindALink();
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], writableFolders: [listed] } });
	const { passed, finding } = await doctorOfTheMachine(world);
	assert.equal(passed, false);
	assert.equal(finding("config")?.status, "pass");
	assert.deepEqual(finding("sandbox"), {
		id: "sandbox",
		title: "Sandbox",
		required: true,
		status: "fail",
		detail: `The writable folder ${listed} of this machine has a symbolic link on its path: its real path is ${real}. ${WHY_NO_LINK}`,
		fix: `Remove the link, or write ${real} in the field "writableFolders".`,
	});
	assert.deepEqual(
		[finding("node-inside")?.status, finding("runs-folder")?.status],
		["skipped", "skipped"],
		"no probe run starts with a list that a run refuses",
	);
	assert.equal(
		world.calls.some(({ binary }) => binary === "/usr/bin/env"),
		false,
	);
	assert.equal(existsSync(real), false, "no folder behind the link");
	assert.equal(existsSync(listed), false);
});

test("the same writable folder by its real path passes the doctor, and the probe of node names it in the profile of its run", async () => {
	const { real } = aFolderBehindALink();
	const world = machineWorld(github, { config: { repositories: ["octo/alpha"], writableFolders: [real] } });
	const profiles: string[] = [];
	world.answers["/usr/bin/env"] = (call) => {
		profiles.push(readFileSync(/-f '([^']+)'/.exec(call.argv.at(-1) ?? "")?.[1] ?? "", "utf8"));
		return { status: 0, stdout: "v24.1.0\n", stderr: "" };
	};
	const { passed, finding } = await doctorOfTheMachine(world);
	assert.deepEqual(
		[passed, finding("config")?.status, finding("sandbox")?.status, finding("node-inside")?.status],
		[true, "pass", "pass", "pass"],
	);
	assert.ok(profiles[0]?.includes(`(allow file-write* (subpath "${real}"))`), profiles[0]);
});

test("a writable folder under ~/.config/limen fails the doctor: the read of the configuration refuses it, and the check Sandbox refuses a choice that names it", async () => {
	const world = machineWorld(github);
	const hidden = join(world.home, ".config", "limen");
	const listed = join(hidden, "lab");
	writeFileSync(world.configFile, JSON.stringify({ repositories: ["octo/alpha"], writableFolders: [listed] }));
	const { passed, finding } = await doctorOfTheMachine(world);
	assert.equal(passed, false);
	assert.deepEqual(
		[finding("config")?.status, finding("config")?.detail],
		[
			"fail",
			`~/.config/limen/config.json: the field "writableFolders" names ${listed}, which is inside ${hidden}, a folder of Limen that a command of a run cannot open.`,
		],
	);
	assert.equal(existsSync(listed), false);
	const home = realpathSync(world.home);
	const [realHidden, realListed] = [join(home, ".config", "limen"), join(home, ".config", "limen", "lab")];
	const choice = sandboxChoiceOf({ writableFolders: [realListed] }, { platform: "darwin", home });
	const check = sandboxCheck({ choice, program: THE_SANDBOX_RUNS, environment: {} });
	assert.deepEqual(await check.run(), {
		status: "fail",
		detail: `The writable folder ${realListed} of this machine is inside ${realHidden}, a folder of Limen that a command of a run cannot open.`,
		fix: `Remove ${realListed} from the field "writableFolders".`,
	});
	assert.equal(existsSync(realListed), false);
});

test("the check of the writable folder rules refuses a read-only folder that is reached through a listed folder, names both, and makes no folder", () => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "limen-writable-folders-")));
	const [lab, tools] = [join(base, "lab"), join(base, "lab", "tools")];
	const input = { readOnly: [tools], writable: [lab], hidden: [], localSockets: [], environment: {} };
	assert.deepEqual(refusedWritableFolderOf(input), {
		problem: `The path ${tools}, which the field "readOnlyFolders" names, leads through ${lab}, a writable folder of this machine. A command of a run writes that folder, so it can put a symbolic link on the path, and the next run would open what the link leads to.`,
		fix: `Name a path outside ${lab} in the field "readOnlyFolders", or remove ${lab} from the field "writableFolders".`,
	});
	assert.equal(refusedWritableFolderOf({ ...input, readOnly: [] }), undefined);
	assert.equal(existsSync(lab), false, "the check of a list that a run opens makes no folder either");
});
