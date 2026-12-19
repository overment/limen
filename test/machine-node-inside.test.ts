import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Call, execOf } from "../host/exec.ts";
import type { SandboxChoice } from "../host/sandbox-choice.ts";
import { COMMAND_OF_THE_CHECK, nodeInsideCheck } from "../machine/check-sandbox.ts";
import { SANDBOX_HERE, whereTheSandboxRuns } from "./sandbox-runs.ts";
import { skippedInsideTheSandbox } from "./sandbox-skip.ts";
import { tempFolderOfATest } from "./temp-folder.ts";

function aNodeInAHome() {
	const home = realpathSync(tempFolderOfATest("limen-node-inside-home-"));
	const installation = join(home, ".nvm", "versions", "node", "v99.0.0");
	const bin = join(installation, "bin");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "node"), "#!/bin/sh\necho v99.0.0\n");
	chmodSync(join(bin, "node"), 0o755);
	const environment = { PATH: `${bin}:/usr/bin:/bin`, GH_TOKEN: "ghs_decoy" };
	return { home, installation, bin, nodePath: join(bin, "node"), environment };
}

const sandboxReading = (
	readOnly: readonly string[],
	name = SANDBOX_HERE,
	writable: readonly string[] = [],
): SandboxChoice => ({
	name,
	readOnly,
	writable,
	hidden: [],
	machServices: [],
	localSockets: [],
	commandVariables: {},
	why: "",
});

test("node-inside starts node --version as a run starts a command: only the variables of a command, the profile of a run, the read-only folders and the writable folders of the machine", async () => {
	const node = aNodeInAHome();
	const lab = join(node.home, "not", "yet", "lab");
	const calls: { readonly binary: string; readonly call: Call; readonly profile: string }[] = [];
	const program = (binary: string) => (call: Call) => {
		const profile = /-f '([^']+)'/.exec(call.argv.at(-1) ?? "")?.[1] ?? "";
		calls.push({ binary, call, profile: readFileSync(profile, "utf8") });
		return { status: 0, stdout: "v99.0.0\n", stderr: "" };
	};
	const choice = sandboxReading([node.installation], "sandbox-exec", [lab]);
	const check = nodeInsideCheck({ choice, program, ...node });
	assert.deepEqual([check.id, check.required, check.needs], ["node-inside", false, "sandbox"]);
	assert.deepEqual(await check.run(), { status: "pass", detail: "node v99.0.0 runs inside the sandbox, as in a run." });
	const [{ binary, call, profile } = { binary: "", call: { argv: [] }, profile: "" }] = calls;
	assert.equal(binary, "/usr/bin/env");
	assert.equal(call.argv[0], "-i");
	const path = call.argv.find((part) => part.startsWith("PATH="))?.slice("PATH=".length) ?? "";
	assert.ok(path.split(":").includes(node.bin), path);
	assert.ok(call.argv.includes("LIMEN_INSIDE_THE_SANDBOX=sandbox-exec"));
	assert.ok(!call.argv.some((part) => part.includes("ghs_decoy")), "no variable of the host but the kept ones");
	assert.match(
		call.argv.at(-1) ?? "",
		new RegExp(`^exec /usr/bin/sandbox-exec -f '.+' /bin/bash -c '${COMMAND_OF_THE_CHECK}'$`),
	);
	assert.ok(profile.includes(`(subpath "${node.installation}")`), profile);
	const rulesThatNameTheLab = profile.split("\n").filter((line) => line.includes(`(subpath "${lab}")`));
	assert.equal(
		rulesThatNameTheLab.length,
		2,
		"the read and the write of a writable folder of the machine, as in a run",
	);
	assert.ok(existsSync(lab), "the probe makes a listed folder that does not exist, as the start of a run does");
});

const NODE_IS_NOT_FOUND = () => () => ({ status: 127, stdout: "", stderr: "/bin/bash: node: command not found\n" });
const ADD_THE_FOLDER_OF_THE_NODE =
	'Add the folder of the Node to the field "readOnlyFolders" of the configuration file.';
const addTheFolder = (folder: string) =>
	`Add "${folder}" to the field "readOnlyFolders" of the configuration file: it is the folder of the Node that runs this command, and it is inside your home folder, which no command of a run reads.`;

test("when node does not run inside the sandbox and the Node of this command is under $HOME/.nvm, the fix names the folder of that install as the entry of readOnlyFolders", async () => {
	const node = aNodeInAHome();
	const check = nodeInsideCheck({ choice: sandboxReading([]), program: NODE_IS_NOT_FOUND, ...node });
	assert.deepEqual(await check.run(), {
		status: "warning",
		detail: "node does not run inside the sandbox: /bin/bash: node: command not found. Read-only folders: none.",
		fix: addTheFolder(join(node.home, ".nvm", "versions", "node", "v99.0.0")),
	});
});

test("the fix of node-inside names the real folder when the home folder or the node is reached through a symbolic link", async () => {
	const node = aNodeInAHome();
	const base = realpathSync(tempFolderOfATest("limen-node-inside-link-"));
	symlinkSync(node.home, join(base, "home"));
	symlinkSync(node.nodePath, join(base, "node"));
	const reached = { ...node, home: join(base, "home"), nodePath: join(base, "node") };
	const check = nodeInsideCheck({ choice: sandboxReading([]), program: NODE_IS_NOT_FOUND, ...reached });
	const result = await check.run();
	assert.equal(result.status === "warning" ? result.fix : "", addTheFolder(node.installation));
});

test("the fix of node-inside names no folder when the Node of this command is outside the home folder, is the home folder, or is read already", async () => {
	const node = aNodeInAHome();
	const fixWith = async (nodePath: string, readOnly: readonly string[] = []) => {
		const facts = { ...node, nodePath, choice: sandboxReading(readOnly), program: NODE_IS_NOT_FOUND };
		const result = await nodeInsideCheck(facts).run();
		return result.status === "warning" ? result.fix : result.status;
	};
	assert.equal(await fixWith("/usr/local/bin/node"), ADD_THE_FOLDER_OF_THE_NODE);
	assert.equal(await fixWith(join(node.home, "bin", "node")), ADD_THE_FOLDER_OF_THE_NODE);
	assert.equal(await fixWith(node.nodePath, [join(node.home, ".nvm")]), ADD_THE_FOLDER_OF_THE_NODE);
	assert.equal(await fixWith(join(node.home, "tools", "node")), addTheFolder(join(node.home, "tools")));
});

test("node-inside is skipped with no sandbox", async () => {
	const node = aNodeInAHome();
	const none = {
		name: "none",
		readOnly: [],
		writable: [],
		hidden: [],
		machServices: [],
		localSockets: [],
		commandVariables: {},
		why: "The configuration of this machine names none.",
	} as const;
	const unused = () => () => assert.fail("no program starts with no sandbox");
	assert.deepEqual(await nodeInsideCheck({ choice: none, program: unused, ...node }).run(), {
		status: "skipped",
		detail: "No sandbox: a command of a run uses the node of the host.",
	});
});

test(
	"node-inside with the real sandbox: node in the home folder runs only when its installation is a read-only folder",
	skippedInsideTheSandbox(
		"the test starts the sandbox of its platform, and sandbox-exec cannot apply a profile inside a sandbox",
		whereTheSandboxRuns("the test starts node in it"),
	),
	async () => {
		const node = aNodeInAHome();
		const read = await nodeInsideCheck({ choice: sandboxReading([node.installation]), program: execOf, ...node }).run();
		assert.deepEqual(read, { status: "pass", detail: "node v99.0.0 runs inside the sandbox, as in a run." });
		const unread = await nodeInsideCheck({ choice: sandboxReading([]), program: execOf, ...node }).run();
		const nodeOfTheSystemOrNone = /node: command not found|runs inside the sandbox/;
		assert.match(unread.detail, nodeOfTheSystemOrNone, "a node in /usr/bin, as on some Linux, may run instead");
		assert.doesNotMatch(unread.detail, /v99\.0\.0 runs/, "the node in the home folder does not run");
	},
);
